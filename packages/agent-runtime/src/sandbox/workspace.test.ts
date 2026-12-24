import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SandboxTransport } from "./types";
import {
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

/** A transport that records when each call starts and ends, with the clone held until released. */
function heldClone(
  calls: string[],
  options: { hold?: boolean; clone?: "fails"; files?: "fail" } = {},
) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  const transport = {
    provider: "e2b",
    home: "/home/user",
    create: async () => ({ id: "sbx", startedAt: null }),
    async run(_id: string, command: string) {
      const ok = { exitCode: 0, stdout: "", stderr: "" };
      if (command === "clone") {
        calls.push("clone start");
        if (options.hold !== false) await released;
        calls.push("clone end");
        return options.clone ? { ...ok, exitCode: 1, stderr: "no such branch" } : ok;
      }
      if (command.includes('> "$HOME/.gitterm/resume.sh"')) {
        calls.push("resume script");
        release();
      } else if (command.endsWith("; install")) calls.push("install");
      else if (command.endsWith("; before")) calls.push("before-agent");
      else if (command.includes("agent.pid")) calls.push("start agent");
      return command.endsWith('"$HOME"') ? { ...ok, stdout: "/home/user" } : ok;
    },
    async writeFile(_id: string, target: string) {
      calls.push(`write ${target}`);
      if (options.files) {
        // The clone is still running when the write fails.
        setTimeout(release, 20);
        throw new Error("disk full");
      }
    },
    preview: async () => ({ url: "https://preview.example", headers: {} }),
    destroy: async () => void calls.push("destroy"),
  } as unknown as SandboxTransport;
  return transport;
}

const overlapPlan: WorkspacePlan = {
  create: { labels: {}, timeoutMs: 60_000 },
  name: "app",
  checkout: { command: "clone", filesDuringClone: true },
  files: [
    { path: "~/.claude/settings.json", contentBase64: "e30=" },
    { path: "~/.gitconfig", contentBase64: "e30=" },
    { path: "~/.claude/../workspace/app/escape.txt", contentBase64: "e30=" },
    { path: "/home/user/workspace/app/absolute.txt", contentBase64: "e30=" },
    { path: "relative.txt", relativeToRepo: true, contentBase64: "e30=" },
  ],
  beforeAgent: "before",
  serve: { command: "serve", port: 4096 },
};

test("files in agent directories are written during the clone, and every other file after it", async () => {
  const calls: string[] = [];
  // The clone ends only once the resume script is written, so a serial setup would hang.
  await provisionWorkspace(heldClone(calls), overlapPlan);
  expect(calls).toEqual([
    "clone start",
    "write /home/user/.claude/settings.json",
    "resume script",
    "clone end",
    "write /home/user/.gitconfig",
    "write /home/user/.claude/../workspace/app/escape.txt",
    "write /home/user/workspace/app/absolute.txt",
    "write /home/user/workspace/app/relative.txt",
    "before-agent",
    "start agent",
  ]);
});

test("nothing is written during the clone unless asked for, nor into a checkout in the home", async () => {
  // As the SDK's direct providers call it: setup commands still run, then every step in turn.
  const direct: string[] = [];
  await provisionWorkspace(heldClone(direct, { hold: false }), {
    ...overlapPlan,
    setupCommands: ["install"],
    checkout: { command: "clone" },
  });
  expect(direct.slice(0, 4)).toEqual([
    "install",
    "clone start",
    "clone end",
    "write /home/user/.claude/settings.json",
  ]);
  expect(direct.indexOf("resume script")).toBe(direct.indexOf("before-agent") - 1);

  // Boat clones into the home directory, so a repository can take an agent directory's name.
  for (const [name, during] of [
    [".gitterm", []],
    [".claude", ["resume script"]],
  ] as const) {
    const calls: string[] = [];
    const transport = { ...heldClone(calls, { hold: name === ".claude" }), provider: "boat" };
    await provisionWorkspace(transport as SandboxTransport, { ...overlapPlan, name });
    expect(calls.slice(0, calls.indexOf("clone end"))).toEqual(["clone start", ...during]);
  }
});

test("batched files stay in one exec: during the clone when all are safe, otherwise after it", async () => {
  const safe = [
    { path: "~/.claude/settings.json", contentBase64: "e30=" },
    { path: "/run/gitterm/secret", contentBase64: "cw==" },
  ];
  for (const [files, order] of [
    [safe, ["clone start", "batch of 2", "clone end"]],
    [
      [...safe, { path: "~/.gitconfig", contentBase64: "e30=" }],
      ["clone start", "clone end", "batch of 3"],
    ],
  ] as const) {
    const calls: string[] = [];
    const base = heldClone(calls, { hold: false });
    const transport: SandboxTransport = {
      ...base,
      provider: "gitterm",
      async run(id, command, options) {
        if (options?.env) calls.push(`batch of ${Object.keys(options.env).length}`);
        // Long enough for a batch sent beside the clone to be seen before the clone ends.
        if (command === "clone") {
          calls.push("clone start");
          await Bun.sleep(20);
          calls.push("clone end");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return base.run(id, command, options);
      },
    };
    await provisionWorkspace(transport, { ...overlapPlan, files: [...files] });
    expect(calls).toEqual([...order, "before-agent", "start agent"]);
  }
});

test("a failure on either side waits for the other before the sandbox is deleted", async () => {
  const cloneFailed: string[] = [];
  await expect(
    provisionWorkspace(heldClone(cloneFailed, { clone: "fails" }), overlapPlan),
  ).rejects.toMatchObject({ stage: "clone", output: "no such branch" });
  expect(cloneFailed.slice(-2)).toEqual(["clone end", "destroy"]);

  const writeFailed: string[] = [];
  await expect(
    provisionWorkspace(heldClone(writeFailed, { files: "fail" }), overlapPlan),
  ).rejects.toThrow("disk full");
  expect(writeFailed.slice(-2)).toEqual(["clone end", "destroy"]);
});

test("an agent that opens its port is noticed in well under a second", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-ws-poll-"));
  // Opens the port after 0.3 s: polling once a second would take over a second.
  let server: ReturnType<typeof Bun.serve> | undefined;
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = probe.port!;
  await probe.stop(true);
  try {
    const timer = Bun.sleep(300).then(() => {
      server = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
    });
    const started = Date.now();
    const result = await localTransport(home).run(
      "sbx",
      startAgentCommand({ command: "sleep 2", port }, home),
    );
    await timer;
    expect(result.exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(950);
  } finally {
    await server?.stop(true);
    await rm(home, { recursive: true, force: true });
  }
});
