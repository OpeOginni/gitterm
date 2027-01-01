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
function context(
  sessions: Record<string, { parentID?: string }> = {},
  latest?: { id: string; title: string },
) {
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
        // Either the newest top-level session (read once when the plugin loads), or pages of
        // top-level sessions for the count; the test sets how many exist.
        list: mock(
          async (input: {
            cursor?: string;
            parentID?: null;
            archived?: boolean;
            order?: string;
            limit?: number;
          }) =>
            input.order === "desc"
              ? { data: latest ? [latest] : [], cursor: {} }
              : input.cursor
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
  expect(harness.subscribe.mock.calls[0]![0].types).toEqual(["session.created", "session.renamed"]);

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
  harness.emit({ type: "session.created", data: { sessionID: "ses_child", title: "Other" } });
  harness.emit({ type: "session.created", data: { sessionID: "ses_root" } });
  await flush();

  expect(fetch).not.toHaveBeenCalled();
});

test("sends the newest session's title when it loads after that session was titled", async () => {
  const fetch = trpcFetch(ok("Fix CI"));
  const harness = context({ ses_root: {} }, { id: "ses_root", title: "Fix CI" });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  expect(harness.ctx.session.list.mock.calls[0]).toEqual([
    { parentID: null, archived: false, order: "desc", limit: 1 },
  ]);
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([
    { activity: "Fix CI" },
  ]);
});

test("resends a title after a failure, even when it is the one sent before", async () => {
  let fail = false;
  const fetch = trpcFetch(() => {
    if (fail) throw new Error("connection reset");
    return ok("x")();
  });
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  await renamed(harness, "ses_root", "Fix CI");
  // This one may have reached the server even though the reply was lost.
  fail = true;
  await renamed(harness, "ses_root", "Ship docs");
  fail = false;
  await renamed(harness, "ses_root", "Fix CI");
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string).activity)).toEqual([
    "Fix CI",
    "Ship docs",
    "Fix CI",
  ]);
  warn.mockRestore();
});

test("stops sending queued titles once unloaded", async () => {
  const releases: Array<() => void> = [];
  const fetch = mock(
    (_url: string, _init: RequestInit) =>
      new Promise<Response>((resolve) => releases.push(() => resolve(ok("x")()))),
  );
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const harness = context({ ses_root: {} });
  const dispose = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  await renamed(harness, "ses_root", "Old A");
  await renamed(harness, "ses_root", "Old B");
  dispose?.();
  releases.shift()!();
  await flush();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("posts the title a root session was created with", async () => {
  const fetch = trpcFetch(ok("Fix CI"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  harness.emit({ type: "session.created", data: { sessionID: "ses_root", title: "Fix CI" } });
  await flush();

  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ activity: "Fix CI" });
});

test("sends one title at a time, then only the newest", async () => {
  const release: Array<() => void> = [];
  const fetch = mock(
    (_url: string, _init: RequestInit) =>
      new Promise<Response>((resolve) => release.push(() => resolve(ok("x")()))),
  );
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_root", "First");
  await renamed(harness, "ses_root", "Second");
  await renamed(harness, "ses_root", "Third");
  expect(fetch).toHaveBeenCalledTimes(1);

  release.shift()!();
  await flush();
  release.shift()!();
  await flush();

  const sent = fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string).activity);
  expect(sent).toEqual(["First", "Third"]);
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
    "session.created",
    "session.renamed",
    "session.forked",
    "session.deleted",
    "session.archived",
    "session.unarchived",
  ]);
  // The first list call reads the newest session's title; the second counts.
  expect(harness.ctx.session.list.mock.calls[1]![0]).toEqual({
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

test("recounts after a fork, which emits no session.created", async () => {
  jest.useFakeTimers();
  const fetch = trpcFetch(() => Response.json({ result: { data: { json: { applied: true } } } }));
  const harness = context();
  harness.sessionCount = 1;
  cleanup = await (await loadPlugin(true)).setup(harness.ctx);
  await settle();
  harness.sessionCount = 2;
  harness.emit({ type: "session.forked", data: {} });
  // The first settle lets the event reach the plugin, the second runs its count delay.
  await settle();
  await settle();
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([
    { count: 1 },
    { count: 2 },
  ]);
});

test("sends one count at a time, then the newest", async () => {
  jest.useFakeTimers();
  const releases: Array<() => void> = [];
  const fetch = mock(
    (_url: string, _init: RequestInit) =>
      new Promise<Response>((resolve) =>
        releases.push(() => resolve(Response.json({ result: { data: { json: {} } } }))),
      ),
  );
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  const harness = context();
  harness.sessionCount = 1;
  cleanup = await (await loadPlugin(true)).setup(harness.ctx);
  await settle();
  expect(fetch).toHaveBeenCalledTimes(1);

  // The first report is still in flight when the next counts come due.
  harness.sessionCount = 2;
  harness.emit({ type: "session.created", data: {} });
  await settle();
  harness.sessionCount = 0;
  harness.emit({ type: "session.deleted", data: {} });
  await settle();
  expect(fetch).toHaveBeenCalledTimes(1);

  releases.shift()!();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  releases.shift()?.();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const sent = fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string));
  expect(sent).toEqual([{ count: 1 }, { count: 0 }]);
});

test("leaves the session count alone unless asked to report it", async () => {
  jest.useFakeTimers();
  const fetch = trpcFetch(ok("x"));
  const harness = context();
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  jest.advanceTimersByTime(2000);
  await Promise.resolve();
  // Only the newest session's title is read; nothing is counted.
  expect(harness.ctx.session.list.mock.calls.map(([input]) => input)).toEqual([
    { parentID: null, archived: false, order: "desc", limit: 1 },
  ]);
  expect(fetch).not.toHaveBeenCalled();
});

test("does nothing without a workspace identity", async () => {
  delete process.env.WORKSPACE_AUTH_TOKEN;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  expect(harness.subscribe).not.toHaveBeenCalled();
});
