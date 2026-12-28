/**
 * Links a stand-in GitTerm workspace to this machine's T3 Code as `gitterm t3 link` does, then
 * moves threads there with T3 Code's own move: one from a cloned repository, one from a
 * repository with no remote into a workspace with no checkout. Two local T3 servers and no
 * model: a stub `codex` fails each thread's run, and git makes the changes that move.
 *
 *   bun scripts/t3-cloud-smoke.ts          (KEEP=1 keeps the scratch directory)
 *
 * T3_SMOKE_BINARY overrides the t3 command (default ~/.t3/bin/t3).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { remoteMachine } from "../packages/move/src/machine";

const run = promisify(execFile);
const t3bin = process.env.T3_SMOKE_BINARY ?? join(homedir(), ".t3", "bin", "t3");
const root = realpathSync(mkdtempSync(join(tmpdir(), "gitterm-t3-cloud-")));
const servers: ChildProcess[] = [];
const check = (ok: unknown, message: string) => {
  if (!ok) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
};

// A `codex` that exits at once: threads exist and their runs fail, with no model or login.
mkdirSync(join(root, "bin"));
writeFileSync(join(root, "bin", "codex"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
const env = {
  ...process.env,
  PATH: `${join(root, "bin")}:${process.env.PATH}`,
  T3CODE_CLI_PATH: t3bin,
};

async function startServer(name: string, port: number, cwd: string) {
  const base = join(root, name);
  const child = spawn(
    t3bin,
    ["serve", "--base-dir", base, "--port", String(port), "--no-browser", cwd],
    { cwd, env, stdio: ["ignore", "ignore", "ignore"] },
  );
  servers.push(child);
  for (let i = 0; i < 60; i++) {
    const up = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`).then(
      (r) => r.ok,
      () => false,
    );
    if (up) return base;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${name} T3 server did not start`);
}

const t3 = (base: string, ...args: string[]) =>
  run(t3bin, [...args, "--base-dir", base], { cwd: root, env, maxBuffer: 64 << 20 }).then(
    (r) => r.stdout,
  );
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], { cwd }).then((r) =>
    r.stdout.trim(),
  );

/** A thread in the checkout's project, once its run has ended (in failure). */
async function thread(base: string, checkout: string) {
  await t3(base, "project", "add", checkout);
  const { threadId } = JSON.parse(
    await t3(
      base,
      "thread",
      "start",
      checkout,
      "hello",
      "--provider",
      "codex",
      "--model",
      "gpt-5.5",
      "--json",
    ),
  ) as { threadId: string };
  for (let i = 0; i < 60; i++) {
    const shown = JSON.parse(await t3(base, "thread", "show", threadId, "--json")) as {
      thread: { activeRunId: string | null; runCount: number };
    };
    if (shown.thread.runCount > 0 && !shown.thread.activeRunId) return threadId;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${threadId} kept running`);
}

/** A commit and an uncommitted file, the work a move has to carry. */
async function work(checkout: string) {
  writeFileSync(join(checkout, "README.md"), "local\n");
  await git(checkout, "add", ".");
  await git(checkout, "commit", "-q", "-m", "local commit");
  writeFileSync(join(checkout, "notes.txt"), "uncommitted\n");
}

/** One request over T3's WebSocket RPC, as its apps send it. */
async function rpc(origin: string, base: string, tag: string, payload: unknown) {
  const token = (await t3(base, "auth", "session", "issue", "--ttl", "10m", "--token-only")).trim();
  const response = await fetch(`${origin}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "x-t3-orchestration-protocol": "2" },
  });
  const { ticket } = (await response.json()) as { ticket: string };
  const socket = new WebSocket(
    `${origin.replace(/^http/, "ws")}/ws?orchestrationProtocol=2&wsTicket=${ticket}`,
  );
  return new Promise<any>((resolve, reject) => {
    socket.onopen = () =>
      socket.send(JSON.stringify({ _tag: "Request", id: "1", tag, payload, headers: [] }));
    socket.onerror = () => reject(new Error(`${tag}: WebSocket error`));
    socket.onmessage = (event) => {
      for (const message of [JSON.parse(String(event.data))].flat()) {
        if (message._tag === "Ping") socket.send(JSON.stringify({ _tag: "Pong" }));
        if (message._tag !== "Exit" || message.requestId !== "1") continue;
        socket.close();
        if (message.exit._tag === "Success") resolve(message.exit.value);
        else reject(new Error(`${tag} failed: ${JSON.stringify(message.exit).slice(0, 500)}`));
      }
    };
  });
}

try {
  const origin = join(root, "origin.git");
  const repo = join(root, "local", "repo");
  const lone = join(root, "local", "lone");
  const cloudRepo = join(root, "cloud", "repo");
  const cloudEmpty = join(root, "cloud", "workspace");
  for (const dir of [repo, lone, cloudEmpty]) mkdirSync(dir, { recursive: true });
  for (const checkout of [repo, lone]) {
    await git(checkout, "init", "-q", "-b", "main");
    await git(checkout, "commit", "-q", "--allow-empty", "-m", "init");
  }
  // The workspace clones `repo` from its remote; `lone` has none.
  await git(root, "clone", "-q", "--bare", repo, origin);
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "fetch", "-q", "origin");
  await git(join(root, "cloud"), "clone", "-q", origin, cloudRepo);

  const localUrl = "http://127.0.0.1:47911";
  const cloudUrl = "http://127.0.0.1:47912";
  const localBase = await startServer("local-t3", 47911, repo);
  const cloudBase = await startServer("cloud-t3", 47912, cloudRepo);

  // The workspace's commands run in its shell, as `workspace.execCommand` runs them.
  const cloud = remoteMachine(async (command) => {
    const child = spawn("bash", ["-c", command], {
      cwd: root,
      env: { ...env, T3CODE_HOME: cloudBase },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const exitCode = await new Promise<number>((resolve) =>
      child.on("close", (code) => resolve(code ?? 1)),
    );
    return { exitCode, stdout };
  });
  process.env.HOME = root;
  process.env.T3CODE_HOME = localBase;
  process.env.T3CODE_CLI_PATH = t3bin;
  const { pairEnvironment, unpairEnvironment } = await import("../packages/move/src/agents/t3");

  const workspaceId = crypto.randomUUID();
  const cases = [
    { name: "a cloned repository", label: "repo · GitTerm", checkout: repo, cwd: cloudRepo },
    {
      name: "a repository with no remote, to a workspace with no checkout",
      label: "lone · GitTerm",
      checkout: lone,
      cwd: cloudEmpty,
    },
  ];
  for (const { name, label, checkout, cwd } of cases) {
    console.log(`# Move ${name}`);
    // As `gitterm t3 link` does: pair the workspace and link it here.
    const environment = await pairEnvironment(cloud, {
      workspaceId,
      url: cloudUrl,
      cwd,
      access: "full-access",
      name: label,
    });
    check(environment.environmentName === label, `T3 Code shows it as "${label}"`);
    const threadId = await thread(localBase, checkout);
    await work(checkout);
    const moved = await rpc(localUrl, localBase, "threadHandoff.start", {
      threadId,
      environmentId: environment.environmentId,
      projectId: environment.projectId,
    });
    check(moved.state === "departed", `thread moved (${moved.state})`);
    const shown = JSON.parse(await t3(cloudBase, "thread", "show", moved.threadId, "--json")) as {
      thread: { worktreePath: string };
    };
    const there = shown.thread.worktreePath;
    check((await git(there, "log", "-1", "--format=%s")) === "local commit", "the commit is there");
    check(existsSync(join(there, "notes.txt")), "the uncommitted file is there");
  }

  await unpairEnvironment(workspaceId, async () => {
    throw new Error("Unlink should use the saved environment ID");
  });
  const links = JSON.parse(await t3(localBase, "environment", "list", "--json")) as unknown[];
  check(links.length === 0, "unlinked");
  console.log("PASS");
} finally {
  for (const server of servers) server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  if (process.env.KEEP) console.log(`kept ${root}`);
  else rmSync(root, { recursive: true, force: true });
}
