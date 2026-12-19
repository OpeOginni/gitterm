import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPENCODE_WORKSPACE_PLUGIN_PATH,
  renderOpencodeWorkspacePlugin,
} from "./opencode-workspace";

type Event = { type: string; data?: unknown };
type Tool = {
  name: string;
  execute(input: unknown): Promise<{ content: string }>;
};

const dirs: string[] = [];
const originalFetch = globalThis.fetch;
let cleanup: (() => void) | void;

beforeEach(() => {
  jest.useFakeTimers();
  process.env.WORKSPACE_API_URL = "https://api.gitterm.test/trpc/";
  process.env.WORKSPACE_AUTH_TOKEN = "workspace-token";
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  jest.useRealTimers();
  globalThis.fetch = originalFetch;
  delete process.env.WORKSPACE_API_URL;
  delete process.env.WORKSPACE_AUTH_TOKEN;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Loads the plugin from a file, as OpenCode does. */
async function loadPlugin() {
  const dir = mkdtempSync(join(tmpdir(), "gitterm-opencode-workspace-"));
  dirs.push(dir);
  const file = join(dir, "gitterm-workspace.js");
  writeFileSync(file, renderOpencodeWorkspacePlugin());
  const mod = await import(`${file}?${Date.now()}${Math.random()}`);
  return mod.default as { id: string; setup(ctx: unknown): Promise<(() => void) | void> };
}

/** A plugin context whose event stream the test pushes into. */
function context(sessions: Record<string, { parentID?: string }> = {}) {
  const queue: Event[] = [];
  let wake: (() => void) | undefined;
  const tools: Tool[] = [];
  const subscribe = mock((options: { types?: string[]; signal: AbortSignal }) => ({
    async *[Symbol.asyncIterator]() {
      while (!options.signal.aborted) {
        const event = queue.shift();
        if (event) yield event;
        else await new Promise<void>((resolve) => (wake = resolve));
      }
    },
  }));
  return {
    tools,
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
      },
      tool: {
        transform: async (callback: (editor: { add(tool: Tool): void }) => void) => {
          callback({ add: (tool) => tools.push(tool) });
          return { dispose: async () => {} };
        },
      },
    },
  };
}

function trpcFetch(response: () => Response) {
  const fetch = mock(async (_url: string, _init: RequestInit) => response());
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

const ok =
  (name: string, applied = true) =>
  () =>
    Response.json({ result: { data: { json: { name, applied } } } });

/** Lets queued events reach the plugin and its async session lookups settle. */
async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

async function renamed(harness: ReturnType<typeof context>, sessionID: string, title: string) {
  harness.emit({ type: "session.renamed", data: { sessionID, title } });
  await flush();
}

async function settle() {
  jest.advanceTimersByTime(1500);
  await flush();
}

test("ships at the OpenCode plugins path", () => {
  expect(OPENCODE_WORKSPACE_PLUGIN_PATH).toBe("~/.config/opencode/plugins/gitterm-workspace.js");
  expect(renderOpencodeWorkspacePlugin()).not.toMatch(/^\s*import /m);
});

test("posts a debounced root-session title to workspaceOps.setTitle", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix login redirect"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  expect(harness.subscribe.mock.calls[0]![0].types).toEqual(["session.renamed"]);

  await renamed(harness, "ses_root", "Fix login");
  await renamed(harness, "ses_root", "Fix login redirect");
  jest.advanceTimersByTime(1000);
  await flush();
  expect(fetch).not.toHaveBeenCalled();
  await settle();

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
  await settle();

  expect(fetch).not.toHaveBeenCalled();
});

test("does not resend the title it last sent", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix CI"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();

  await renamed(harness, "ses_root", "Fix CI");
  await settle();
  await renamed(harness, "ses_root", "Fix CI");
  await settle();
  expect(fetch).toHaveBeenCalledTimes(1);

  await renamed(harness, "ses_root", "Ship release");
  await settle();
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
  await settle();
  expect(warn).toHaveBeenCalledTimes(1);
  expect(String(warn.mock.calls[0]![0])).toContain("Insufficient workspace scope");

  fail = false;
  await renamed(harness, "ses_root", "Fix CI");
  await settle();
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
  await settle();
  expect(String(warn.mock.calls[0]![0])).toContain("fetch failed");
  warn.mockRestore();
});

test("workspace_rename tool sets the title and reports a user lock", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix CI"));
  const harness = context();
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  const tool = harness.tools.find((entry) => entry.name === "workspace_rename")!;

  expect((await tool.execute({ activity: " Fix CI " })).content).toBe(
    "Workspace renamed to gitterm: Fix CI",
  );
  expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ activity: "Fix CI" });

  trpcFetch(ok("My name", false));
  expect((await tool.execute({ activity: "Other" })).content).toContain("'My name'");
  await expect(tool.execute({ activity: "  " })).rejects.toThrow("activity is required");
});

test("an explicit workspace_rename is never overwritten by session titles", async () => {
  const fetch = trpcFetch(ok("gitterm: Fix CI"));
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  const tool = harness.tools.find((entry) => entry.name === "workspace_rename")!;

  // A title already debounced, and one whose session lookup resolves after the rename.
  await renamed(harness, "ses_root", "Debounced title");
  let resolveLookup!: (session: { id: string }) => void;
  harness.ctx.session.get.mockImplementationOnce(
    () => new Promise((resolve) => (resolveLookup = resolve)),
  );
  await renamed(harness, "ses_root", "Late title");

  const result = tool.execute({ activity: "Fix CI" });
  resolveLookup({ id: "ses_root" });
  await flush();
  await settle();
  expect((await result).content).toBe("Workspace renamed to gitterm: Fix CI");
  await renamed(harness, "ses_root", "Even later title");
  await settle();

  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body as string))).toEqual([
    { activity: "Fix CI" },
  ]);
});

test("an explicit rename waits for an automatic title already being sent", async () => {
  const bodies: string[] = [];
  let finishAuto!: () => void;
  globalThis.fetch = mock(async (_url: string, init: RequestInit) => {
    const { activity } = JSON.parse(init.body as string);
    if (activity === "Auto title") await new Promise<void>((resolve) => (finishAuto = resolve));
    bodies.push(activity);
    return ok(`gitterm: ${activity}`)();
  }) as unknown as typeof globalThis.fetch;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  await flush();
  const tool = harness.tools.find((entry) => entry.name === "workspace_rename")!;

  await renamed(harness, "ses_root", "Auto title");
  await settle();
  const result = tool.execute({ activity: "Fix CI" });
  await flush();
  expect(bodies).toEqual([]);
  finishAuto();
  await result;

  expect(bodies).toEqual(["Auto title", "Fix CI"]);
});

test("does nothing without a workspace identity", async () => {
  delete process.env.WORKSPACE_AUTH_TOKEN;
  const harness = context({ ses_root: {} });
  cleanup = await (await loadPlugin()).setup(harness.ctx);
  expect(harness.subscribe).not.toHaveBeenCalled();
  expect(harness.tools).toHaveLength(0);
});
