/**
 * Links a stand-in GitTerm workspace to this machine's T3 Code as `gitterm t3 link` does, then
 * checks what the link is for: `delegate_task` runs there, and T3 Code's own move takes a thread
 * there with its commits and uncommitted changes. Two local T3 servers, Claude Code (Haiku) with
 * your login.
 *
 *   bun scripts/t3-cloud-smoke.ts          (KEEP=1 keeps the scratch directory)
 *
 * T3_SMOKE_BINARY overrides the t3 command (default ~/.t3/bin/t3).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { remoteMachine } from "../packages/move/src/machine";

const run = promisify(execFile);
const realHome = homedir();
const t3bin = process.env.T3_SMOKE_BINARY ?? join(realHome, ".t3", "bin", "t3");
const claudeHome = process.env.CLAUDE_CONFIG_DIR ?? join(realHome, ".claude");
const root = realpathSync(mkdtempSync(join(tmpdir(), "gitterm-t3-cloud-")));
const servers: ChildProcess[] = [];
const check = (ok: unknown, message: string) => {
  if (!ok) throw new Error(`FAILED: ${message}`);
  console.log(`ok - ${message}`);
};

async function startServer(name: string, port: number, cwd: string) {
  const base = join(root, name);
  const child = spawn(
    t3bin,
    ["serve", "--base-dir", base, "--port", String(port), "--no-browser", cwd],
    { cwd, stdio: ["ignore", "ignore", "ignore"] },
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
  run(t3bin, [...args, "--base-dir", base], {
    cwd: root,
    maxBuffer: 64 << 20,
    timeout: 600_000,
  }).then((r) => r.stdout);
const start = async (base: string, project: string, message: string) =>
  JSON.parse(
    await t3(
      base,
      "thread",
      "start",
      project,
      message,
      "--provider",
      "claudeAgent",
      "--model",
      "claude-haiku-4-5",
      "--wait",
      "--json",
    ),
  ) as { threadId: string; status: string; reply: string };
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-c", "user.email=t@example.com", "-c", "user.name=T", ...args], {
    cwd,
  }).then((r) => r.stdout.trim());

/** One request over T3's WebSocket RPC, as its apps send it. */
async function rpc(origin: string, base: string, tag: string, payload: unknown) {
  const token = (await t3(base, "auth", "session", "issue", "--ttl", "10m", "--token-only")).trim();
  const response = await fetch(`${origin}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "x-t3-orchestration-protocol": "2",
    },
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
  // The same repository on both machines, as a workspace clones it.
  const origin = join(root, "origin.git");
  const repo = join(root, "local", "repo");
  const cloudDir = join(root, "cloud", "repo");
  mkdirSync(repo, { recursive: true });
  await git(repo, "init", "-q", "-b", "main");
  await git(repo, "commit", "-q", "--allow-empty", "-m", "init");
  await git(root, "clone", "-q", "--bare", repo, origin);
  await git(repo, "remote", "add", "origin", origin);
  mkdirSync(join(root, "cloud"), { recursive: true });
  await git(join(root, "cloud"), "clone", "-q", origin, cloudDir);

  const localBase = await startServer("local-t3", 47911, repo);
  const cloudBase = await startServer("cloud-t3", 47912, cloudDir);
  const cloudUrl = "http://127.0.0.1:47912";
  await t3(localBase, "project", "add", repo);

  console.log("# 1. Link the workspace, as `gitterm t3 link` does");
  // The workspace's commands run in its shell, as `workspace.execCommand` runs them.
  const cloud = remoteMachine(async (command) => {
    const child = spawn("bash", ["-c", command], {
      cwd: root,
      env: { ...process.env, T3CODE_HOME: cloudBase },
    });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    const exitCode = await new Promise<number>((resolve) =>
      child.on("close", (code) => resolve(code ?? 1)),
    );
    return { exitCode, stdout };
  });
  process.env.T3CODE_HOME = localBase;
  process.env.T3CODE_CLI_PATH = t3bin;
  const { pairEnvironment, unpairEnvironment } = await import("../packages/move/src/agents/t3");
  const environment = await pairEnvironment(cloud, {
    url: cloudUrl,
    cwd: cloudDir,
    access: "full-access",
  });
  console.log("  environment:", JSON.stringify(environment));

  console.log("# 2. delegate_task runs in the workspace");
  const delegated = await start(
    localBase,
    repo,
    `Use the delegate_task tool (load it with ToolSearch first if needed) with target.environmentId "${environment.environmentId}", target.projectId "${environment.projectId}", provider claudeAgent, model claude-haiku-4-5, mode wait, and the task 'Run pwd and reply with only its output.' Then reply with exactly the delegated result.`,
  );
  check(
    delegated.reply?.includes(cloudDir),
    `delegated task ran in the workspace (${delegated.reply})`,
  );

  console.log("# 3. T3 Code's own move takes a thread there");
  const thread = await start(
    localBase,
    repo,
    "Append 'local' to README.md, commit it as 'local commit', then create notes.txt containing 'uncommitted' and leave it uncommitted. Reply done.",
  );
  check(thread.status === "completed", "local thread made a commit and an uncommitted file");
  const moved = await rpc("http://127.0.0.1:47911", localBase, "threadHandoff.start", {
    threadId: thread.threadId,
    environmentId: environment.environmentId,
    projectId: environment.projectId,
  });
  check(moved.state === "departed", `thread moved (${JSON.stringify(moved)})`);
  const shown = JSON.parse(await t3(cloudBase, "thread", "show", moved.threadId, "--json")) as {
    thread: { worktreePath: string };
  };
  const there = shown.thread.worktreePath;
  // The thread starts working there right away, so it may have committed more by now.
  check(
    (await git(there, "log", "--format=%s")).split("\n").includes("local commit"),
    "the commit is there",
  );
  check(existsSync(join(there, "notes.txt")), "the uncommitted file is there");

  await unpairEnvironment(cloudUrl);
  const links = JSON.parse(await t3(localBase, "environment", "list", "--json")) as unknown[];
  check(links.length === 0, "unlinked");
  console.log("PASS");
} finally {
  for (const server of servers) server.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 1500));
  if (!process.env.KEEP) {
    rmSync(root, { recursive: true, force: true });
    // Claude Code keeps sessions per directory; drop the ones for this run's checkouts.
    const prefix = root.replace(/[^a-zA-Z0-9]/g, "-");
    for (const name of readdirSync(join(claudeHome, "projects")))
      if (name.startsWith(prefix))
        rmSync(join(claudeHome, "projects", name), {
          recursive: true,
          force: true,
        });
  } else console.log(`kept ${root}`);
}
