import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { opencodeWorkspacePlugin } from "./opencode-workspace";

type Event = { type: string; data?: unknown };

const dirs: string[] = [];
const originalFetch = globalThis.fetch;
let cleanup: (() => void) | void;

beforeEach(() => {
  process.env.WORKSPACE_API_URL = "https://api.gitterm.test/trpc/";
  process.env.WORKSPACE_AUTH_TOKEN = "workspace-token";
});

afterEach(() => {
  jest.useRealTimers();
  cleanup?.();
  cleanup = undefined;
  globalThis.fetch = originalFetch;
  delete process.env.WORKSPACE_API_URL;
  delete process.env.WORKSPACE_AUTH_TOKEN;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Loads the plugin from a file, as OpenCode does. */
async function loadPlugin(reportSessions = false) {
  const dir = mkdtempSync(join(tmpdir(), "gitterm-opencode-workspace-"));
  dirs.push(dir);
  const file = join(dir, "gitterm-workspace.js");
  writeFileSync(file, opencodeWorkspacePlugin({ reportSessions }));
  const mod = await import(`${file}?${Date.now()}${Math.random()}`);
  return mod.default as { id: string; setup(ctx: unknown): Promise<(() => void) | void> };
}

/** A plugin context whose event stream the test pushes into. */
function context(sessions: Record<string, { parentID?: string }> = {}) {
  const queue: Event[] = [];
  let wake: (() => void) | undefined;
  const subscribe = mock((options: { types?: string[]; signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      while (!options.signal.aborted) {
        const event = queue.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  }));
  const harness = {
    sessionCount: 0,
    subscribe,
    emit(event: Event) {
      queue.push(event);
      wake?.();
    },
    ctx: {
      event: { subscribe },
      session: {
        get: mock(async ({ sessionID }: { sessionID: string }) => {
          const session = sessions[sessionID];
          if (!session) throw new Error("not found");
          return { id: sessionID, ...session };
        }),
        // Pages of top-level sessions; the test sets how many exist.
        list: mock(
          async (input: { cursor?: string; parentID?: null; archived?: boolean; limit?: number }) =>
            input.cursor
              ? { data: listed(harness.sessionCount - 2), cursor: {} }
              : {
                  data: listed(Math.min(2, harness.sessionCount)),
                  cursor: harness.sessionCount > 2 ? { next: "page-2" } : {},
                },
        ),
      },
    },
  };
  return harness;
}

function trpcFetch(response: () => Response) {
  const fetch = mock(async (_url: string, _init: RequestInit) => response());
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

const ok = (name: string) => () =>
  Response.json({ result: { data: { json: { name, applied: true } } } });

const listed = (count: number) => Array.from({ length: Math.max(0, count) }, () => ({}));

/** Runs the plugin's 2 s count delay and lets the list and report settle. */
async function settle() {
  jest.advanceTimersByTime(2000);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

/** Lets queued events reach the plugin and its requests settle. */
const flush = () => Bun.sleep(5);

async function renamed(harness: ReturnType<typeof context>, sessionID: string, title: string) {
  harness.emit({ type: "session.renamed", data: { sessionID, title } });
  await flush();
}

test("posts a root-session title to workspaceOps.setTitle", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix login redirect"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  expect(harness.subscribe.mock.calls[0]![0].types).toEqual(["session.renamed"]);

  await renamed(harness, "ses_root", "Fix login redirect");

  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0]!;
  expect(url).toBe("https://api.gitterm.test/trpc/workspaceOps.setTitle");
  expect(init.method).toBe("POST");
  expect((init.headers as Record<string, string>).Authorization).toBe("Bearer workspace-token");
  expect(JSON.parse(init.body as string)).toEqual({ activity: "Fix login redirect" });
});

test("skips subagent sessions, unknown sessions and placeholder titles", async () => {
  const fetch = trpcFetch(ok("x"));
  const harness = context({ ses_root: {}, ses_child: { parentID: "ses_root" } });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_child", "Explore the auth module");
  await renamed(harness, "ses_missing", "Something");
  await renamed(harness, "ses_root", "New session - 2026-12-18T10:00:00Z");
  await renamed(harness, "ses_root", "Child session");
  await renamed(harness, "ses_root", "   ");
  harness.emit({ type: "session.created", data: { sessionID: "ses_root", title: "Other" } });
  await flush();

  expect(fetch).not.toHaveBeenCalled();
});

test("does not resend the title it last sent", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix CI"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_root", "Fix CI");
  await renamed(harness, "ses_root", "Fix CI");
  expect(fetch).toHaveBeenCalledTimes(1);

  await renamed(harness, "ses_root", "Ship release");
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("warns and retries the same title after a failure", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  let fail = true;
  const fetch = trpcFetch(() =>
    fail
      ? Response.json(
          { error: { json: { message: "Insufficient workspace scope" } } },
          { status: 403 },
        )
      : ok("gitterm: Fix CI")(),
  );
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_root", "Fix CI");
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]![0])).toContain("Insufficient workspace scope");

  fail = false;
  await renamed(harness, "ses_root", "Fix CI");
  expect(fetch).toHaveBeenCalledTimes(2);
  warn.mockRestore();
});

test("swallows network errors", async () => {
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  globalThis.fetch = mock(async () => {
    throw new TypeError("fetch failed");
  }) as unknown as typeof globalThis.fetch;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_root", "Fix CI");
  expect(String(warn.mock.calls[0]![0])).toContain("fetch failed");
  warn.mockRestore();
});

test("reports the session count after events settle, only when it changes", async () => {
  jest.useFakeTimers();
  const fetch = trpcFetch(() => Response.json({ result: { data: { json: { applied: true } } } }));
  const harness = context();
  harness.sessionCount = 3;
  cleanup = await (await loadPlugin(true)).setup(harness.ctx);
  const sent = () => fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string));

  await settle();
  expect(harness.subscribe.mock.calls[0]![0].types).toEqual([
    "session.renamed",
    "session.created",
    "session.deleted",
    "session.archived",
    "session.unarchived",
  ]);
  expect(harness.ctx.session.list.mock.calls[0]![0]).toEqual({
    parentID: null,
    archived: false,
    limit: 200,
  });
  expect(fetch.mock.calls[0]![0]).toBe("https://api.gitterm.test/trpc/workspaceOps.reportSessions");
  expect(sent()).toEqual([{ count: 3 }]);

  harness.emit({ type: "session.created", data: {} });
  await settle();
  expect(sent()).toEqual([{ count: 3 }]);

  harness.sessionCount = 1;
  harness.emit({ type: "session.deleted", data: {} });
  harness.emit({ type: "session.archived", data: {} });
  await settle();
  expect(sent()).toEqual([{ count: 3 }, { count: 1 }]);
});

test("leaves the session count alone unless asked to report it", async () => {
  jest.useFakeTimers();
  const fetch = trpcFetch(ok("x"));
  const harness = context();
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  jest.advanceTimersByTime(2000);
  await Promise.resolve();
  expect(harness.ctx.session.list).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

test("does nothing without a workspace identity", async () => {
  delete process.env.WORKSPACE_AUTH_TOKEN;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  expect(harness.subscribe).not.toHaveBeenCalled();
});
