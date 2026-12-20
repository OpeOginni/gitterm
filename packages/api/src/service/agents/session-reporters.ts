/**
 * Session counts for the dashboard from agents that have no OpenCode plugin to send them:
 * small Node scripts that poll the agent and call `workspaceOps.reportSessions` when the count
 * changes. They run only in workspaces (they need `WORKSPACE_API_URL` and `WORKSPACE_AUTH_TOKEN`)
 * and import nothing, so they need only the Node the agent already runs on.
 */

export const T3_SESSIONS_PATH = "~/.gitterm/t3-sessions.cjs";
export const PI_SESSIONS_PATH = "~/.gitterm/pi-sessions.cjs";

// Polls `count` 10 s after the last poll finished and reports a changed count. Polls never
// overlap, so an older count can't land after a newer one. A failure is logged once until it changes.
const REPORTER = String.raw`
function pollSessions(count) {
  const url = process.env.WORKSPACE_API_URL;
  const token = process.env.WORKSPACE_AUTH_TOKEN;
  if (!url || !token) return;
  let sent;
  let failure;
  const tick = async () => {
    try {
      const value = await count();
      if (value === undefined || value === sent) return;
      const response = await fetch(url.replace(/\/$/, "") + "/workspaceOps.reportSessions", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ count: value }),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error("status " + response.status);
      sent = value;
      failure = undefined;
    } catch (error) {
      // The report may still have landed, so send the next count even if it matches.
      sent = undefined;
      const message = String(error?.message ?? error);
      if (message !== failure) console.warn("[gitterm-sessions] could not report the session count: " + message);
      failure = message;
    } finally {
      setTimeout(tick, 10000);
    }
  };
  void tick();
}
`;

/**
 * Counts T3 Code's listed threads, as its sidebar does: live threads that are not subagents,
 * side chats or workflow steps. Archived threads are a separate list and deleted ones are absent.
 * The origin bridge starts it with the `t3` binary and T3's loopback port.
 */
export const T3_SESSIONS_SOURCE = `${REPORTER}${String.raw`
const { execFile } = require("node:child_process");

function countThreads(shell) {
  return (shell.threads ?? []).filter((thread) => {
    const lineage = thread.lineage ?? {};
    return lineage.relationshipToParent !== "subagent" && lineage.sideChat !== true && lineage.workflowStep !== true;
  }).length;
}

function start(binary, port) {
  const base = "http://127.0.0.1:" + port;
  let token;
  const issue = () => new Promise((resolve, reject) => {
    execFile(binary, ["auth", "session", "issue", "--scope", "orchestration:read", "--ttl", "1d", "--label", "gitterm-sessions", "--token-only"],
      { encoding: "utf8", timeout: 60000 }, (error, stdout) => (error ? reject(error) : resolve(stdout.trim())));
  });
  return pollSessions(async () => {
    if (!token) {
      // Wait for T3 to answer before asking its CLI for a token.
      const ready = await fetch(base + "/.well-known/t3/environment", { signal: AbortSignal.timeout(15000) })
        .then((response) => response.ok, () => false);
      if (!ready) return undefined;
      token = await issue();
    }
    const response = await fetch(base + "/api/orchestration/shell?omitIdleSubagents=1", {
      headers: { Authorization: "Bearer " + token, "x-t3-orchestration-protocol": "2" },
      signal: AbortSignal.timeout(15000),
    });
    // Expired (it lives a day) or revoked: issue a new one next time.
    if (response.status === 401) token = undefined;
    if (!response.ok) throw new Error("T3 answered " + response.status);
    return countThreads(await response.json());
  });
}

module.exports = { countThreads, start };
`}`;

/**
 * Counts Pi's session files, `~/.pi/agent/sessions/--<cwd>--/<time>_<id>.jsonl` by default. Pi has
 * no archive, and deleting a session in its picker removes the file. Started in the background by
 * Pi's serve command, it exits when that command (ttyd) does.
 */
export const PI_SESSIONS_SOURCE = `${REPORTER}${String.raw`
const fs = require("node:fs");
const path = require("node:path");

function countSessions(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true }).filter((name) => String(name).endsWith(".jsonl")).length;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

// Pi's session folder, found as Pi finds it: PI_CODING_AGENT_SESSION_DIR, then sessionDir in the
// project's .pi/settings.json, then in the global settings.json, then sessions/ in its agent folder
// (PI_CODING_AGENT_DIR or ~/.pi/agent). Read on every poll, as the settings can change.
function sessionsDir(env = process.env, cwd = process.cwd()) {
  const home = require("node:os").homedir();
  const expand = (dir) =>
    path.resolve(cwd, dir === "~" ? home : dir.startsWith("~/") ? path.join(home, dir.slice(2)) : dir);
  if (env.PI_CODING_AGENT_SESSION_DIR) return expand(env.PI_CODING_AGENT_SESSION_DIR);
  const agentDir = env.PI_CODING_AGENT_DIR ? expand(env.PI_CODING_AGENT_DIR) : path.join(home, ".pi", "agent");
  const setting = (file) => {
    try {
      return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")).sessionDir;
    } catch {}
  };
  // Pi runs in this process's directory, and its project settings win over the global ones.
  const dir = setting(path.join(cwd, ".pi", "settings.json")) ?? setting(path.join(agentDir, "settings.json"));
  return dir ? expand(dir) : path.join(agentDir, "sessions");
}

module.exports = { countSessions, pollSessions, sessionsDir };

if (require.main === module) {
  const parent = process.ppid;
  pollSessions(() => {
    if (process.ppid !== parent) process.exit(0);
    return countSessions(sessionsDir());
  });
}
`}`;
