import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SANDBOX_PROVIDER_PROFILES, type SandboxProviderKey, type SandboxTransport } from "./types";
import {
  cloneCommand,
  provisionWorkspace,
  readAgentExit,
  startAgentCommand,
  type WorkspacePlan,
} from "./workspace";

test("startAgentCommand records OOM exit and fails fast when the agent exits 137", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-oom-"));
  const workdir = path.join(home, "repo");
  await Bun.$`mkdir -p ${workdir}`;
  try {
    // Pick an unlikely unused localhost port; the agent exits 137 immediately without binding it.
    const command = startAgentCommand({ command: "exit 137", port: 59_137 }, workdir);
    const started = Date.now();
    const proc = Bun.spawn(["bash", "-c", command], {
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
    const elapsedMs = Date.now() - started;

    expect(exitCode).toBe(1);
    expect(elapsedMs).toBeLessThan(10_000);
    expect(stderr).toContain("ran out of memory");
    expect(stderr).toContain("larger machine");
    expect((await readFile(path.join(home, ".gitterm", "agent.exit"), "utf8")).trim()).toBe("137");
    expect((await readFile(path.join(home, ".gitterm", "agent.oom"), "utf8")).trim()).toBe("1");

    // A non-OOM crash also fails fast and clears any stale agent.oom from the previous run.
    const crashCommand = startAgentCommand({ command: "exit 2", port: 59_137 }, workdir);
    const crashStarted = Date.now();
    const crashProc = Bun.spawn(["bash", "-c", crashCommand], {
      env: { ...process.env, HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [crashExit, crashStderr] = await Promise.all([
      crashProc.exited,
      new Response(crashProc.stderr).text(),
    ]);
    expect(crashExit).toBe(1);
    expect(Date.now() - crashStarted).toBeLessThan(10_000);
    expect(crashStderr).toContain("exited unexpectedly (exit 2)");
    expect(crashStderr).not.toContain("ran out of memory");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

/** A transport whose `run` executes the command with bash under `home`. */
function localTransport(home: string, calls: { timeoutMs?: number }[] = []) {
  return {
    async run(_id: string, command: string, options?: { timeoutMs?: number }) {
      calls.push({ timeoutMs: options?.timeoutMs });
      const proc = Bun.spawn(["bash", "-c", command], {
        env: { ...process.env, HOME: home },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      return { exitCode, stdout, stderr };
    },
  } as unknown as SandboxTransport;
}

test("readAgentExit reads the recorded exit code and OOM marker", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-exit-"));
  try {
    const calls: { timeoutMs?: number }[] = [];
    const transport = localTransport(home, calls);

    // Nothing recorded yet: the agent is running or never started.
    expect(await readAgentExit(transport, "sbx")).toBeNull();
    expect(calls[0]?.timeoutMs).toBe(10_000);

    await Bun.$`mkdir -p ${path.join(home, ".gitterm")}`;
    await Bun.write(path.join(home, ".gitterm", "agent.exit"), "2\n");
    expect(await readAgentExit(transport, "sbx")).toEqual({
      exitCode: 2,
      oom: false,
    });

    await Bun.write(path.join(home, ".gitterm", "agent.exit"), "137\n");
    await Bun.write(path.join(home, ".gitterm", "agent.oom"), "1\n");
    expect(await readAgentExit(transport, "sbx")).toEqual({
      exitCode: 137,
      oom: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("readAgentExit returns null when the sandbox cannot be reached", async () => {
  const unreachable = {
    run: async () => {
      throw new Error("sandbox is gone");
    },
  } as unknown as SandboxTransport;
  expect(await readAgentExit(unreachable, "sbx")).toBeNull();

  const failing = {
    run: async () => ({
      exitCode: 255,
      stdout: "",
      stderr: "connection refused",
    }),
  } as unknown as SandboxTransport;
  expect(await readAgentExit(failing, "sbx")).toBeNull();
});

test("readAgentExit reads what startAgentCommand records for an OOM kill", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-exit-oom-"));
  const workdir = path.join(home, "repo");
  await Bun.$`mkdir -p ${workdir}`;
  try {
    const command = startAgentCommand({ command: "exit 137", port: 59_138 }, workdir);
    const proc = Bun.spawn(["bash", "-c", command], {
      env: { ...process.env, HOME: home },
      stdout: "ignore",
      stderr: "ignore",
    });
    await proc.exited;
    expect(await readAgentExit(localTransport(home), "sbx")).toEqual({
      exitCode: 137,
      oom: true,
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 15_000);

describe("cloneCommand", () => {
  let root: string;
  let origin: string;
  const commits: string[] = [];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  /** Runs the clone in a new directory; `trace` lists the git commands that reached the origin. */
  async function clone(
    input: Partial<Parameters<typeof cloneCommand>[0]>,
    options: { files?: Record<string, string>; path?: string } = {},
  ) {
    const directory = await mkdtemp(path.join(root, "clone-"));
    for (const [name, text] of Object.entries(options.files ?? {}))
      await writeFile(path.join(directory, name), text);
    const command = cloneCommand({ url: `file://${origin}`, ...input });
    const proc = Bun.spawn(["sh", "-c", `set -eu\n${command}`], {
      cwd: directory,
      env: { ...process.env, PATH: `${options.path ?? ""}${process.env.PATH}`, GIT_TRACE: "1" },
      stdout: "ignore",
      stderr: "pipe",
    });
    const stderr = await new Response(proc.stderr).text();
    return { directory, exitCode: await proc.exited, stderr };
  }

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "gitterm-clone-"));
    origin = path.join(root, "origin");
    git(root, "init", "-q", "-b", "main", origin);
    git(origin, "config", "uploadpack.allowFilter", "true");
    git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
    git(origin, "config", "user.name", "Test");
    git(origin, "config", "user.email", "test@example.com");
    for (const text of ["one", "two"]) {
      await writeFile(path.join(origin, "file.txt"), text);
      git(origin, "add", ".");
      git(origin, "commit", "-q", "-m", text);
      commits.push(git(origin, "rev-parse", "HEAD"));
    }
    git(origin, "checkout", "-q", "-b", "other");
    git(origin, "commit", "-q", "--allow-empty", "-m", "other");
    commits.push(git(origin, "rev-parse", "HEAD"));
    git(origin, "checkout", "-q", "--detach");
    git(origin, "commit", "-q", "--allow-empty", "-m", "unnamed");
    commits.push(git(origin, "rev-parse", "HEAD"));
    git(origin, "update-ref", "refs/pull/1/head", "HEAD");
    git(origin, "checkout", "-q", "main");
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  const missing = (directory: string) =>
    git(directory, "rev-list", "--objects", "--all", "--missing=print").includes("?");

  test("a feature branch's clone has the other branches and the default one", async () => {
    for (const partial of [true, false]) {
      const { directory, exitCode } = await clone({ ref: "other", partial });
      expect(exitCode).toBe(0);
      expect(git(directory, "branch", "--show-current")).toBe("other");
      expect(git(directory, "rev-parse", "origin/main")).toBe(commits[1]!);
      expect(git(directory, "symbolic-ref", "--short", "refs/remotes/origin/HEAD")).toBe(
        "origin/main",
      );
      expect(git(directory, "log", "--format=%s", "origin/main..HEAD")).toBe("other");
      expect(git(directory, "diff", "origin/main...HEAD", "--name-only")).toBe("");
      git(directory, "checkout", "-q", "main");
      expect(git(directory, "rev-parse", "HEAD")).toBe(commits[1]!);
    }
  });

  test("leaves out old contents unless told that git can't fetch them later", async () => {
    const { directory } = await clone({ ref: "main" });
    expect(git(directory, "log", "--format=%s")).toBe("two\none");
    expect(missing(directory)).toBe(true);
    // They come when asked for.
    expect(git(directory, "show", `${commits[0]}:file.txt`)).toBe("one");

    const full = await clone({ ref: "main", partial: false });
    expect(full.exitCode).toBe(0);
    expect(missing(full.directory)).toBe(false);
  });

  test("fetches a pinned commit only when the clone didn't bring it", async () => {
    const present = await clone({ ref: "main", baseCommit: commits[1] });
    expect(present.exitCode).toBe(0);
    expect(git(present.directory, "rev-parse", "HEAD")).toBe(commits[1]!);
    expect(present.stderr).not.toContain(`git fetch --depth 1 origin ${commits[1]}`);
    expect(git(present.directory, "rev-parse", "--is-shallow-repository")).toBe("false");

    // On no branch, like the head of a pull request from a fork.
    const absent = await clone({ ref: "main", baseCommit: commits[3] });
    expect(absent.exitCode).toBe(0);
    expect(absent.stderr).toContain(`git fetch --depth 1 origin ${commits[3]}`);
    expect(git(absent.directory, "rev-parse", "HEAD")).toBe(commits[3]!);
  });

  test("falls back to a plain clone, even after a first attempt that left files", async () => {
    const bin = await mkdtemp(path.join(root, "bin-"));
    const real = Bun.which("git")!;
    await writeFile(
      path.join(bin, "git"),
      `#!/bin/sh\ncase "$*" in *--filter*) mkdir .git; touch .git/config file.txt; exit 128;; esac\nexec '${real}' "$@"\n`,
      { mode: 0o755 },
    );
    const { directory, exitCode } = await clone({ ref: "main" }, { path: `${bin}:` });
    expect(exitCode).toBe(0);
    expect(git(directory, "rev-parse", "HEAD")).toBe(commits[1]!);
  });

  test("never clears a directory that already had files", async () => {
    const { directory, exitCode, stderr } = await clone({}, { files: { "work.txt": "keep" } });
    expect(exitCode).not.toBe(0);
    expect(stderr).toContain("not an empty directory");
    expect(await readFile(path.join(directory, "work.txt"), "utf8")).toBe("keep");
  });
});

describe("provisionWorkspace", () => {
  const encode = (text: string) => Buffer.from(text).toString("base64");
  const plan: WorkspacePlan = {
    create: { labels: {}, timeoutMs: 60_000 },
    name: "app",
    setupCommands: ["npm install -g agent"],
    checkout: { auth: "sign-in", command: "git clone url .", filesDuringClone: true },
    files: [],
    serve: { command: "serve", port: 4096 },
  };
  type Run = { command: string; env?: Record<string, string> };
  /** A sandbox where each command takes a few ms, or `slow`'s; the ones matching `fail` exit 1. */
  function sandbox(provider: SandboxProviderKey = "daytona", fail?: RegExp, slow?: RegExp) {
    const events: string[] = [];
    const runs: Run[] = [];
    const uploaded = new Map<string, string>();
    const name = (command: string) =>
      /npm install|apt-get/.test(command)
        ? "install"
        : command.includes("git clone")
          ? "clone"
          : command.includes("/dev/tcp/")
            ? "start"
            : command.includes("agent.pid")
              ? "stop"
              : "write";
    const transport = {
      provider,
      home: SANDBOX_PROVIDER_PROFILES[provider].home,
      async create() {
        return { id: "sbx", state: "running", labels: {}, startedAt: null, expiresAt: null };
      },
      async run(_id: string, command: string, options: { env?: Record<string, string> } = {}) {
        runs.push({ command, env: options.env });
        const step = name(command);
        events.push(`${step}:start`);
        await Bun.sleep(slow?.test(command) ? 60 : 5);
        events.push(`${step}:end`);
        if (fail?.test(command)) return { exitCode: 1, stdout: "", stderr: `${step} broke` };
        return {
          exitCode: 0,
          stdout: command.endsWith('printf %s "$HOME"') ? "/root" : "",
          stderr: "",
        };
      },
      async writeFile(_id: string, target: string, data: Uint8Array) {
        events.push("upload");
        uploaded.set(target, Buffer.from(data).toString());
      },
      async preview() {
        events.push("preview");
        return { url: "https://preview.example", headers: {} };
      },
      async destroy() {
        events.push("destroy");
      },
    } as unknown as SandboxTransport;
    return { transport, events, runs, uploaded };
  }
  const targets = (runs: Run[]) =>
    runs.flatMap(({ command, env }) => (env ? [command] : [])).join();

  test("install, clone, files and the preview overlap, and don't wait for the created hook", async () => {
    const { transport, events, runs } = sandbox();
    let recorded = false;
    await provisionWorkspace(transport, plan, {
      created: async () => {
        await Bun.sleep(50);
        recorded = true;
      },
    });
    expect(recorded).toBe(true);
    const firstEnd = events.findIndex((event) => event.endsWith(":end"));
    expect(events.slice(0, firstEnd).toSorted()).toEqual([
      "clone:start",
      "install:start",
      "preview",
      "write:start",
    ]);
    // One exec each for the install, the checkout, the files and the start.
    expect(runs).toHaveLength(4);
    expect(targets(runs)).toContain(`"$HOME"'/.gitterm/resume.sh'`);
  });

  test("a clone waits only for setup commands that may install git", async () => {
    const cloneWaits = async (...setupCommands: string[]) => {
      const { transport, events } = sandbox();
      await provisionWorkspace(transport, { ...plan, setupCommands });
      expect(events.indexOf("write:start")).toBeLessThan(events.indexOf("install:end"));
      return events.lastIndexOf("install:end") < events.indexOf("clone:start");
    };
    // Blaxel's, as in packages/db/src/seed.ts.
    const blaxel = "command -v git >/dev/null || (apt-get update && apt-get install -y git)";
    expect(await cloneWaits(blaxel, "npm install")).toBe(true);
    expect(await cloneWaits("apt-get install -y \\\n  curl \\\n  git")).toBe(true);
    expect(await cloneWaits("apt-get install -y ca-certificates")).toBe(true);
    expect(await cloneWaits("curl -fsSL https://example.com/setup | sudo bash; npm install")).toBe(
      true,
    );
    // Pi's, as in packages/schema/src/terminal.ts.
    const pi = [
      `curl -fsSL -o "$HOME/.local/bin/ttyd" "https://github.com/tsl0922/ttyd/releases/ttyd"`,
      "command -v tmux >/dev/null || { command -v apt-get >/dev/null && $SUDO apt-get update -qq && $SUDO apt-get install -y -qq tmux; } || { command -v dnf >/dev/null && $SUDO dnf install -y -q tmux; }",
      "npm install -g @gitterm/cli",
    ].join("\n");
    expect(await cloneWaits(pi)).toBe(false);
  });

  test("no file is written before the clone ends unless the machine is known to be new", async () => {
    const { filesDuringClone: _, ...checkout } = plan.checkout!;
    const files = [{ path: "~/.claude/settings.json", contentBase64: "" }];
    const cases: Record<string, Partial<WorkspacePlan>> = {
      "not asked for": { checkout },
      "asked not to": { checkout: { ...checkout, filesDuringClone: false } },
      "from a snapshot": { create: { ...plan.create, snapshot: "snap" } },
      "borrowed sandbox": { existingId: "vm" },
    };
    for (const [name, change] of Object.entries(cases)) {
      const { transport, events, runs } = sandbox("daytona", undefined, /git clone/);
      await provisionWorkspace(transport, { ...plan, files, ...change });
      expect([name, events.filter((event) => /^(clone|write)/.test(event))]).toEqual([
        name,
        ["clone:start", "clone:end", "write:start", "write:end"],
      ]);
      expect(targets(runs)).toContain("settings.json");
      // The preview needn't wait.
      expect(events.indexOf("preview")).toBeLessThan(events.indexOf("clone:end"));
    }
  });

  test("on a new machine only files in agents' own directories are written during the clone", async () => {
    const { transport, events, runs } = sandbox("daytona", undefined, /git clone/);
    const early = ["~/.claude/a", "~/.config/opencode/b", "/run/gitterm/c"];
    const late = ["~/.gitconfig", "~/.claude/../app/d", "~/.config/e"];
    await provisionWorkspace(transport, {
      ...plan,
      files: [...early, ...late].map((name) => ({ path: name, contentBase64: "" })),
    });
    expect(events.filter((event) => /^(clone|write)/.test(event))).toEqual([
      "clone:start",
      "write:start",
      "write:end",
      "clone:end",
      "write:start",
      "write:end",
    ]);
    const [first, second] = runs.filter(({ env }) => env).map(({ command }) => command);
    for (const name of [...early, "~/.gitterm/resume.sh"])
      expect(first).toContain(name.replace("~", ""));
    for (const name of late) {
      expect(first).not.toContain(name.replace("~", ""));
      expect(second).toContain(name.replace("~", ""));
    }
  });

  test("a checkout in the home can take an agent directory's name", async () => {
    // Boat clones into the home directory. macOS ignores case.
    for (const name of [".claude", ".Claude"]) {
      const { transport, runs } = sandbox("boat", undefined, /git clone/);
      await provisionWorkspace(transport, {
        ...plan,
        name,
        files: [{ path: "~/.claude/settings.json", contentBase64: "" }],
      });
      const [first, second] = runs.filter(({ env }) => env).map(({ command }) => command);
      expect(first).toContain("resume.sh");
      expect(first).not.toContain("settings.json");
      expect(second).toContain("settings.json");
    }
  });

  test("files inside the checkout wait for the clone, however their path is written", async () => {
    const file = (name: string, more = {}) => ({ path: name, contentBase64: "", ...more });
    const { transport, runs } = sandbox();
    await provisionWorkspace(transport, {
      ...plan,
      files: [
        file("in-repo", { relativeToRepo: true }),
        file("/workspace/app/absolute"),
        // The image's home may be /workspace, so this can be the checkout.
        file("~/app/home"),
        file("~/.config/opencode/outside"),
      ],
    });
    const clone = runs.findIndex(({ command }) => command.includes("git clone"));
    const start = runs.findIndex(({ command }) => command.includes("/dev/tcp/"));
    const [first, second] = runs.filter(({ env }) => env).map(({ command }) => command);
    expect(first).toContain("outside");
    expect(first).not.toMatch(/in-repo|absolute|app\/home/);
    for (const name of ["in-repo", "absolute", "app/home"]) expect(second).toContain(name);
    const late = runs.findIndex(({ command }) => command === second);
    expect(late).toBeGreaterThan(clone);
    expect(late).toBeLessThan(start);
  });

  test("batches stay under Boat's 32 KB of env, and bigger files are uploaded", async () => {
    const files = Array.from({ length: 12 }, (_, index) => ({
      path: `~/.config/${index}`,
      contentBase64: encode("x".repeat(6_000)),
    }));
    const { transport, runs, uploaded } = sandbox("boat");
    await provisionWorkspace(transport, {
      ...plan,
      files: [
        ...files,
        { path: "~/large", contentBase64: encode("y".repeat(40_000)), mode: 0o600 },
      ],
    });
    const batches = runs.flatMap(({ env }) => (env ? [env] : []));
    expect(batches.flatMap((env) => Object.keys(env))).toHaveLength(13);
    for (const env of batches) expect(JSON.stringify(env).length).toBeLessThan(32_000);
    expect([...uploaded]).toEqual([["/root/large", "y".repeat(40_000)]]);
    expect(runs.some(({ command }) => command === `chmod 600 "$HOME"'/large'`)).toBe(true);
  });

  test("Windows gets no batches: files go through the file API", async () => {
    const { transport, runs, uploaded } = sandbox();
    await provisionWorkspace(transport, {
      ...plan,
      create: { ...plan.create, machine: { windows: true } },
      files: [{ path: "~/a", contentBase64: encode("a") }],
    });
    expect(runs.some(({ env }) => env)).toBe(false);
    expect([...uploaded.keys()].toSorted()).toEqual(["/root/.gitterm/resume.sh", "/root/a"]);
  });

  test("Vercel gets no batches, whose env it caps: all files are one upload", async () => {
    const { transport, runs } = sandbox("vercel");
    const uploads: Record<string, string>[] = [];
    transport.writeFiles = async (_id, files) => {
      uploads.push(
        Object.fromEntries(files.map(({ path, data }) => [path, Buffer.from(data).toString()])),
      );
    };
    await provisionWorkspace(transport, {
      ...plan,
      checkout: { command: "git clone url ." },
      files: [
        { path: "~/a", contentBase64: encode("a") },
        { path: "~/b", contentBase64: encode("b"), mode: 0o600 },
        { path: "/run/gitterm/token", contentBase64: encode("secret"), mode: 0o600 },
      ],
    });
    expect(uploads).toEqual([
      {
        "/root/a": "a",
        "/root/b": "b",
        "/tmp/GITTERM_FILE_2": "secret",
        "/root/.gitterm/resume.sh": expect.any(String),
      },
    ]);
    expect(runs.some(({ env }) => env)).toBe(false);
    // The secret reaches /run without being part of a command.
    expect(runs.some(({ command }) => command.includes(encode("secret")))).toBe(false);
    expect(
      runs.some(({ command }) =>
        command.startsWith(
          "(umask 077; cat /tmp/GITTERM_FILE_2 > '/run/gitterm/token') && rm -f /tmp/GITTERM_FILE_2",
        ),
      ),
    ).toBe(true);
  });

  test("the post-start command runs with the first start, not after a resume", async () => {
    const { transport, runs } = sandbox();
    await provisionWorkspace(transport, { ...plan, postStart: "register-project" });
    expect(runs.at(-1)!.command).toContain("register-project");
    const script = runs.flatMap(({ env }) => Object.values(env ?? {})).at(-1)!;
    expect(Buffer.from(script, "base64").toString()).not.toContain("register-project");
  });

  test("a failed clone deletes the sandbox without waiting for the install", async () => {
    const { transport, events } = sandbox("daytona", /git clone/, /npm install/);
    await expect(provisionWorkspace(transport, plan)).rejects.toMatchObject({
      stage: "clone",
      output: "clone broke",
    });
    expect(events).toContain("install:start");
    expect(events).not.toContain("install:end");
    expect(events.at(-1)).toBe("destroy");
    // What was still running ends later, and fails nothing.
    await Bun.sleep(80);
    expect(events).not.toContain("start:start");
  });

  test("a sandbox that could not be recorded is deleted, and a borrowed one is only stopped", async () => {
    const created = () => Promise.reject(new Error("database is down"));
    const owned = sandbox();
    await expect(provisionWorkspace(owned.transport, plan, { created })).rejects.toThrow(
      "database is down",
    );
    expect(owned.events.at(-1)).toBe("destroy");
    expect(owned.events).not.toContain("start:start");

    // Nothing may still be running in it, so this one waits for the install.
    const borrowed = sandbox("exedev", /git clone/, /npm install/);
    await expect(
      provisionWorkspace(borrowed.transport, { ...plan, existingId: "vm" }),
    ).rejects.toMatchObject({ stage: "clone" });
    expect(borrowed.events).not.toContain("destroy");
    expect(borrowed.events).toContain("install:end");
    expect(borrowed.events.at(-1)).toBe("stop:end");
  });
});
