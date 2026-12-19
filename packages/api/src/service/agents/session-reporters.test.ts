import { afterAll, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PI_SESSIONS_SOURCE, T3_SESSIONS_SOURCE } from "./session-reporters";

const root = mkdtempSync(join(tmpdir(), "gitterm-session-reporters-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Loads a reporter as the workspace's Node does, without starting it. */
function load<T>(name: string, source: string): T {
  const file = join(root, name);
  writeFileSync(file, source);
  return createRequire(import.meta.url)(file) as T;
}

const lineage = (fields: Record<string, unknown> = {}) => ({
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: "t",
  ...fields,
});

test("T3 counts the threads its sidebar lists", () => {
  const { countThreads } = load<{ countThreads(shell: unknown): number }>(
    "t3-sessions.cjs",
    T3_SESSIONS_SOURCE,
  );
  expect(
    countThreads({
      threads: [
        { lineage: lineage() },
        { lineage: lineage({ relationshipToParent: "fork", parentThreadId: "a" }) },
        { lineage: lineage({ relationshipToParent: "subagent", parentThreadId: "a" }) },
        { lineage: lineage({ sideChat: true }) },
        { lineage: lineage({ workflowStep: true }) },
      ],
      archivedThreads: [{ lineage: lineage() }],
    }),
  ).toBe(2);
  expect(countThreads({})).toBe(0);
});

test("Pi counts its session files in every project", () => {
  const { countSessions } = load<{ countSessions(dir: string): number }>(
    "pi-sessions.cjs",
    PI_SESSIONS_SOURCE,
  );
  const sessions = join(root, "sessions");
  expect(countSessions(sessions)).toBe(0);
  for (const [dir, file] of [
    ["--workspace-repo--", "2026-12-19T10-00-00-000Z_a.jsonl"],
    ["--workspace-repo--", "2026-12-19T11-00-00-000Z_b.jsonl"],
    ["--workspace-other--", "2026-12-19T12-00-00-000Z_c.jsonl"],
    ["--workspace-other--", "notes.txt"],
  ] as const) {
    mkdirSync(join(sessions, dir), { recursive: true });
    writeFileSync(join(sessions, dir, file), "{}\n");
  }
  expect(countSessions(sessions)).toBe(3);
});

type Pi = {
  pollSessions(count: () => number): void;
  sessionsDir(env: Record<string, string>, cwd: string): string;
};

test("Pi finds its session folder as Pi does", () => {
  const { sessionsDir } = load<Pi>("pi-sessions.cjs", PI_SESSIONS_SOURCE);
  const agentDir = join(root, "agent");
  mkdirSync(agentDir, { recursive: true });
  const project = join(root, "project");
  mkdirSync(join(project, ".pi"), { recursive: true });
  const env = { PI_CODING_AGENT_DIR: agentDir };
  expect(sessionsDir({}, project)).toBe(join(homedir(), ".pi", "agent", "sessions"));
  expect(sessionsDir(env, project)).toBe(join(agentDir, "sessions"));
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ sessionDir: "~/pi-sessions" }));
  expect(sessionsDir(env, project)).toBe(join(homedir(), "pi-sessions"));
  // The project's own settings win, with relative paths from the project.
  writeFileSync(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: "logs/pi" }));
  expect(sessionsDir(env, project)).toBe(join(project, "logs", "pi"));
  expect(sessionsDir({ ...env, PI_CODING_AGENT_SESSION_DIR: "/srv/sessions" }, project)).toBe(
    "/srv/sessions",
  );
});

/** Lets the poll's awaits run, as fake timers stop Bun.sleep. */
async function settle() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

test("a poll waits for the last report to finish", async () => {
  const { pollSessions } = load<Pi>("pi-sessions.cjs", PI_SESSIONS_SOURCE);
  const sent: number[] = [];
  const replies: Array<(response: Response) => void> = [];
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).count);
    return new Promise<Response>((resolve) => replies.push(resolve));
  }) as typeof fetch;
  process.env.WORKSPACE_API_URL = "http://api.test";
  process.env.WORKSPACE_AUTH_TOKEN = "token";
  jest.useFakeTimers();
  try {
    let count = 1;
    pollSessions(() => count);
    await settle();
    expect(sent).toEqual([1]);
    count = 2;
    jest.advanceTimersByTime(30000);
    await settle();
    expect(sent).toEqual([1]);
    replies[0]!(new Response(null, { status: 200 }));
    await settle();
    jest.advanceTimersByTime(10000);
    await settle();
    expect(sent).toEqual([1, 2]);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = realFetch;
    process.env = env;
  }
});

test("after a failed report, the next count is sent even if it matches the last one sent", async () => {
  const { pollSessions } = load<Pi>("pi-sessions.cjs", PI_SESSIONS_SOURCE);
  const sent: number[] = [];
  let status = 200;
  const realFetch = globalThis.fetch;
  const env = { ...process.env };
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).count);
    return new Response(null, { status });
  }) as typeof fetch;
  process.env.WORKSPACE_API_URL = "http://api.test";
  process.env.WORKSPACE_AUTH_TOKEN = "token";
  jest.useFakeTimers();
  try {
    let count = 1;
    pollSessions(() => count);
    await settle();
    // The server may have stored 2 even though the reply failed.
    count = 2;
    status = 502;
    jest.advanceTimersByTime(10000);
    await settle();
    count = 1;
    status = 200;
    jest.advanceTimersByTime(10000);
    await settle();
    expect(sent).toEqual([1, 2, 1]);
  } finally {
    jest.useRealTimers();
    globalThis.fetch = realFetch;
    process.env = env;
    warn.mockRestore();
  }
});
