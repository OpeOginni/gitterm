import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { GittermPlugin, type GittermPluginOptions } from "./index";
import { checkoutRoot, git } from "@gitterm/move/checkout/snapshot";
import { saveRecord, type MoveRecord } from "@gitterm/move/records";
import { createFileSandboxStore, type SandboxRecord } from "@gitterm/sdk/sandbox/store";

let root: string;
let home: string;
const saved = {
  HOME: process.env.HOME,
  GITTERM_API_TOKEN: process.env.GITTERM_API_TOKEN,
  GITTERM_SANDBOX_CONFIG: process.env.GITTERM_SANDBOX_CONFIG,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
};
beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "gitterm-plugin-test-"));
  await git(root, ["init", "-b", "main"]);
  root = await checkoutRoot(root);
  // Signed out, and move records in this HOME: nothing of whoever runs the tests is seen.
  home = await mkdtemp(path.join(tmpdir(), "gitterm-plugin-home-"));
  process.env.HOME = home;
  delete process.env.GITTERM_API_TOKEN;
  delete process.env.GITTERM_SANDBOX_CONFIG;
  delete process.env.XDG_STATE_HOME;
});
afterEach(async () => {
  process.env.HOME = saved.HOME;
  if (saved.GITTERM_API_TOKEN !== undefined)
    process.env.GITTERM_API_TOKEN = saved.GITTERM_API_TOKEN;
  if (saved.GITTERM_SANDBOX_CONFIG !== undefined)
    process.env.GITTERM_SANDBOX_CONFIG = saved.GITTERM_SANDBOX_CONFIG;
  if (saved.XDG_STATE_HOME !== undefined) process.env.XDG_STATE_HOME = saved.XDG_STATE_HOME;
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

type Context = Parameters<typeof GittermPlugin.setup>[0];
type Transform = Context["command"]["transform"];
type ToolTransform = Context["tool"]["transform"];

/** Sets the plugin up over GitTerm's move records; returns the commands, hooks and tools it adds. */
async function setup(options: GittermPluginOptions = {}) {
  const commands: string[] = [];
  const run: Record<string, (input: { sessionID: string }) => Promise<void>> = {};
  const hooks: string[] = [];
  const rpc: string[] = [];
  const handlers: Record<string, (input: unknown) => Promise<unknown>> = {};
  const tools: string[] = [];
  const context = {
    options,
    location: { directory: root },
    command: {
      transform: async (transform: Parameters<Transform>[0]) => {
        transform({
          add: (definition) => {
            commands.push(definition.name);
            run[definition.name] = definition.execute as (typeof run)[string];
          },
        } as Parameters<Parameters<Transform>[0]>[0]);
      },
    },
    session: {
      hook: async (name: string) => {
        hooks.push(name);
      },
    },
    rpc: {
      register: async (
        definition: { id: string; methods: object },
        methods: Record<string, (input: unknown) => Promise<unknown>>,
      ) => {
        rpc.push(`${definition.id}: ${Object.keys(definition.methods).join(", ")}`);
        for (const [name, handler] of Object.entries(methods))
          handlers[`${definition.id}.${name}`] = handler;
        return { events: { emit: async () => {} }, dispose: async () => {} };
      },
    },
    tool: {
      transform: async (transform: Parameters<ToolTransform>[0]) => {
        transform({
          namespace: () => {},
          add: (definition: { name: string }) => {
            tools.push(definition.name);
          },
        } as unknown as Parameters<Parameters<ToolTransform>[0]>[0]);
      },
    },
  } as unknown as Context;
  const cleanup = await GittermPlugin.setup(context);
  if (cleanup) await cleanup();
  return { commands, hooks, rpc, handlers, tools, run };
}

/** A move recorded by @gitterm/move, from /move or from the CLI alike. */
const moved = (changes: Partial<MoveRecord>) =>
  saveRecord({
    workspaceId: "workspace-test",
    agent: "opencode",
    localRef: "ses_test",
    localMark: 0,
    localCwd: root,
    root,
    head: "0".repeat(40),
    state: "state",
    cloudRef: "ses_test",
    cloudCwd: "/w",
    cloudDirectory: "/w",
    movedAt: "2026-01-01T00:00:00.000Z",
    ...changes,
  });

test("signed out, no sandbox account: commands and the phone handoff can sign in", async () => {
  expect(await setup()).toMatchObject({
    commands: ["move", "cloud", "return", "cloud-return"],
    hooks: ["prompt", "fork"],
    rpc: ["gitterm.sandboxes: list", "gitterm.cloud: cancel"],
    tools: ["gitterm_cloud"],
  });
});

test("the desktop app's Sandboxes panel gets this checkout's sandboxes from the local records", async () => {
  const sandbox = (id: string, project: string): SandboxRecord => ({
    mode: "direct",
    provider: "e2b",
    account: "e2b",
    id,
    name: `gitterm: ${id}`,
    purpose: "",
    project,
    sessionId: null,
    state: "running",
    publicPreviews: true,
    createdAt: "2026-11-03T10:00:00.000Z",
    expiresAt: null,
    snapshot: null,
    jobs: {},
    previews: { p: { port: 3000, jobId: null, url: `https://3000-${id}.example`, public: true } },
    updatedAt: "2026-11-03T10:00:00.000Z",
  });
  const store = createFileSandboxStore();
  await store.put(sandbox("here", root));
  await store.put(sandbox("elsewhere", "/other"));
  const { handlers } = await setup();
  expect(await handlers["gitterm.sandboxes.list"]!({})).toEqual({
    rows: [
      {
        id: "here",
        title: "gitterm: here",
        detail: ":3000 · E2B",
        state: "running",
        where: "E2B",
        running: 0,
        createdAt: "2026-11-03T10:00:00.000Z",
        expiresAt: null,
        previews: [
          {
            port: 3000,
            url: "https://3000-here.example",
            label: null,
            public: true,
            viaGitterm: false,
          },
        ],
      },
    ],
  });
});

const SANDBOX_TOOLS = ["sandbox_create", "sandbox_list", "sandbox_sync", "sandbox_exec"];

test("a provider key and no GitTerm login: sandbox tools, and no /move", async () => {
  const result = await setup({
    sandbox: { provider: "e2b", apiKey: "{env:GITTERM_TEST_UNSET_KEY}" },
  });
  expect(result.tools).toEqual(expect.arrayContaining(SANDBOX_TOOLS));
  expect(result.commands).toEqual([]);
  expect(result.hooks).toEqual([]);
});

test("signed in to GitTerm: sandbox tools through that account, and /move", async () => {
  // A server that refuses at once: nothing here needs it to answer.
  const result = await setup({ serverUrl: "http://127.0.0.1:9", token: "test-token" });
  expect(result.tools).toEqual(expect.arrayContaining(SANDBOX_TOOLS));
  expect(result.commands).toEqual(["move", "cloud", "return", "cloud-return"]);
});

test("/return finds a move made after the plugin started, from the CLI too", async () => {
  // Nothing reaches an OpenCode server: this port is closed.
  const { run } = await setup({ localServerUrl: "http://127.0.0.1:9" });
  await expect(run["return"]!({ sessionID: "ses_test" })).rejects.toThrow(
    "not in a cloud workspace",
  );
  // A session that came back, one of another agent: nothing to return.
  await moved({ workspaceId: "w-back", returnedAt: "2026-01-02T00:00:00.000Z" });
  await moved({ workspaceId: "w-pi", agent: "pi" });
  await expect(run["return"]!({ sessionID: "ses_test" })).rejects.toThrow(
    "not in a cloud workspace",
  );
  // Moved now: the return goes on, to the (closed) OpenCode server.
  await moved({ workspaceId: "w-1" });
  const error = await run["return"]!({ sessionID: "ses_test" }).catch((e: Error) => e);
  expect(String(error)).not.toContain("not in a cloud workspace");
});

test("a project turned off on this machine gets no sandbox tools and no /move", async () => {
  await mkdir(path.join(home, ".config", "gitterm"), { recursive: true });
  await writeFile(
    path.join(home, ".config", "gitterm", "projects.json"),
    JSON.stringify({ [root]: { sandbox: false, cloud: false } }),
  );
  const result = await setup({ serverUrl: "http://127.0.0.1:9", token: "test-token" });
  expect(result.tools).toEqual([]);
  expect(result.commands).toEqual([]);
});

test("the gitterm CLI's sandbox settings count when the plugin has no sandbox option", async () => {
  await mkdir(path.join(home, ".config", "gitterm"), { recursive: true });
  await writeFile(
    path.join(home, ".config", "gitterm", "sandbox.json"),
    JSON.stringify({ provider: "e2b", apiKey: "{env:GITTERM_TEST_UNSET_KEY}" }),
  );
  const result = await setup();
  expect(result.tools).toEqual(expect.arrayContaining(SANDBOX_TOOLS));
  // A provider key and no GitTerm login: nothing to move a session with.
  expect(result.commands).toEqual([]);
});

test("the options can turn each part off, as a project's own opencode.json does", async () => {
  const signedIn = { serverUrl: "http://127.0.0.1:9", token: "test-token" };
  const noSandbox = await setup({ ...signedIn, sandbox: false });
  expect(noSandbox.tools).toEqual(["gitterm_cloud"]);
  expect(noSandbox.commands).toEqual(["move", "cloud", "return", "cloud-return"]);
  const noCloud = await setup({ ...signedIn, cloud: false });
  expect(noCloud.tools).toEqual(expect.arrayContaining(SANDBOX_TOOLS));
  expect(noCloud.tools).not.toContain("gitterm_cloud");
  expect(noCloud.commands).toEqual([]);
});
