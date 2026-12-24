import { afterAll, expect, mock, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PI_EXTENSION } from "./pi";

// The extension's imports from Pi, which only Pi provides.
mock.module("@earendil-works/pi-ai", () => ({ StringEnum: (values: unknown) => values }));
mock.module("typebox", () => ({
  Type: new Proxy({}, { get: () => (value: unknown) => value ?? {} }),
}));

const root = mkdtempSync(path.join(tmpdir(), "gitterm-pi-ext-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Exec = { stdout: string; stderr: string; code: number };
type Tool = { execute: (...args: unknown[]) => Promise<unknown> };

/**
 * Loads the extension with `PATH` as given and a fake Pi whose `exec` answers with `respond`.
 * Returns its tools and every command it ran.
 */
async function load(name: string, pathEnv: string, respond: (args: string[]) => Exec) {
  const saved = {
    path: process.env.PATH,
    home: process.env.HOME,
    token: process.env.GITTERM_API_TOKEN,
  };
  process.env.PATH = pathEnv;
  process.env.HOME = path.join(root, "home");
  process.env.GITTERM_API_TOKEN = "gt_test";
  const file = path.join(root, `${name}.ts`);
  writeFileSync(file, PI_EXTENSION);
  const calls: string[][] = [];
  const tools: Record<string, Tool> = {};
  try {
    const { default: extension } = await import(file);
    extension({
      on: () => {},
      registerCommand: () => {},
      registerTool: (tool: Tool & { name: string }) => void (tools[tool.name] = tool),
      sendMessage: () => {},
      exec: async (command: string, args: string[]) => {
        calls.push([command, ...args]);
        return respond(args);
      },
    });
  } finally {
    process.env.PATH = saved.path;
    process.env.HOME = saved.home;
    if (saved.token === undefined) delete process.env.GITTERM_API_TOKEN;
    else process.env.GITTERM_API_TOKEN = saved.token;
  }
  return { tools, calls };
}

const needsApproval = (question: string, always: boolean | string): Exec => ({
  stdout: "",
  stderr: JSON.stringify({
    error: { code: "NEEDS_APPROVAL", message: "Needs approval", question, always },
  }),
  code: 1,
});
const ok = (value: unknown): Exec => ({ stdout: JSON.stringify(value), stderr: "", code: 0 });
const record = { id: "sbx", name: "Pi sandbox", state: "running", account: "e2b", provider: "e2b" };
/** The CLI asks until a run carries --yes or --always. */
const cliAsks = (args: string[]) =>
  args.includes("--yes") || args.includes("--always")
    ? ok({ ...record, projectDir: "/work", snapshot: { id: "s" }, verified: true })
    : needsApproval("Create a billable sandbox charged to your E2B account?", true);
const ctx = (answer?: string) => ({
  cwd: root,
  hasUI: answer !== undefined,
  sessionManager: { getSessionId: () => "ses-1" },
  ui: {
    select: async (title: string, options: string[]) => (asked.push({ title, options }), answer),
  },
});
const asked: { title: string; options: string[] }[] = [];

test("Pi passes no approval flag the user did not give in Pi", async () => {
  const { tools, calls } = await load("no-ui", "/nonexistent", cliAsks);
  // No UI: the CLI's question comes back to the agent and nothing is created.
  await expect(tools.sandbox_create!.execute("1", {}, undefined, undefined, ctx())).rejects.toThrow(
    /cannot ask them/,
  );
  await expect(
    tools.sandbox_sync!.execute("2", { sandboxId: "sbx" }, undefined, undefined, ctx()),
  ).rejects.toThrow(/cannot ask them/);
  expect(calls.flat()).not.toContain("--yes");
  expect(calls.flat()).not.toContain("--always");
});

test("Pi asks the CLI's question and runs again with the answer", async () => {
  asked.length = 0;
  const { tools, calls } = await load("ui", "/nonexistent", cliAsks);
  await tools.sandbox_create!.execute("1", {}, undefined, undefined, ctx("Always in this project"));
  expect(asked).toEqual([
    {
      title: "Create a billable sandbox charged to your E2B account?",
      options: ["Yes", "Always in this project", "No"],
    },
  ]);
  expect(
    calls.map((call) => call.filter((arg) => arg.startsWith("--") && arg !== "--json")),
  ).toEqual([
    ["--dir", "--session"],
    ["--dir", "--session", "--always"],
  ]);
  // "No" runs nothing more.
  await expect(
    tools.sandbox_sync!.execute("2", { sandboxId: "sbx" }, undefined, undefined, ctx("No")),
  ).rejects.toThrow(/did not approve/);
  expect(calls).toHaveLength(3);
});

test("Pi says what 'Always' covers when the CLI does", async () => {
  asked.length = 0;
  const always = "Always on gitterm/gpu-t4 in this project";
  const { tools, calls } = await load("scope", "/nonexistent", (args) =>
    args.includes("--always") ? cliAsks(args) : needsApproval("Create on gpu-t4?", always),
  );
  await tools.sandbox_create!.execute(
    "1",
    { machine: "gpu-t4" },
    undefined,
    undefined,
    ctx(always),
  );
  expect(asked[0]!.options).toEqual(["Yes", always, "No"]);
  expect(calls.at(-1)).toContain("--always");
});

test("Pi runs gitterm from PATH, or through npx when setup ran from npx", async () => {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "gitterm"), "#!/bin/sh\n");
  chmodSync(path.join(bin, "gitterm"), 0o755);
  const list = () => ok([]);
  const onPath = await load("on-path", bin, list);
  await onPath.tools.sandbox_pause!.execute("1", { sandboxId: "sbx" });
  expect(onPath.calls[0]!.slice(0, 3)).toEqual(["gitterm", "sandbox", "pause"]);
  const viaNpx = await load("via-npx", "/nonexistent", list);
  await viaNpx.tools.sandbox_pause!.execute("1", { sandboxId: "sbx" });
  expect(viaNpx.calls[0]!.slice(0, 5)).toEqual([
    "npx",
    "-y",
    "@gitterm/cli@latest",
    "sandbox",
    "pause",
  ]);
});

test("sandbox_create passes the agent's choice of public previews, false too", async () => {
  const { tools, calls } = await load("previews", "/nonexistent", () =>
    ok({ ...record, projectDir: "/work", snapshot: { id: "s" }, verified: true }),
  );
  const create = (params: Record<string, unknown>) =>
    tools.sandbox_create!.execute("1", params, undefined, undefined, ctx("Yes"));
  await create({ publicPreviews: false });
  await create({ publicPreviews: true });
  await create({});
  // An explicit false must reach the CLI: the saved default may be public.
  expect(calls.map((call) => call.filter((arg) => arg.endsWith("public")))).toEqual([
    ["--no-public"],
    ["--public"],
    [],
  ]);
});

test("sandbox_preview passes the preview's name to the CLI", async () => {
  const { tools, calls } = await load("preview-name", "/nonexistent", () =>
    ok({ url: "https://3000.example", ready: true, public: false, jobId: null }),
  );
  const preview = (params: Record<string, unknown>) =>
    tools.sandbox_preview!.execute(
      "1",
      { sandboxId: "sbx", port: 3000, ...params },
      undefined,
      undefined,
      ctx(),
    );
  await preview({ name: "Web app" });
  await preview({});
  expect(
    calls.map((call) => call.slice(call.indexOf("--name"), call.indexOf("--name") + 2)),
  ).toEqual([["--name", "Web app"], []]);
});

test("sandbox_rename hands the activity to the CLI", async () => {
  const { tools, calls } = await load("rename", "/nonexistent", () =>
    ok({ ...record, name: "run e2e" }),
  );
  const result = (await tools.sandbox_rename!.execute(
    "1",
    { sandboxId: "sbx", activity: "run e2e" },
    undefined,
    undefined,
    ctx(),
  )) as { content: Array<{ text: string }> };
  expect(calls[0]!.slice(3)).toEqual(["sandbox", "rename", "sbx", "run e2e", "--json"]);
  expect(result.content[0]!.text).toBe('Renamed sandbox sbx to "run e2e".');
});

test("sandbox tools refuse text the CLI would read as a flag", async () => {
  const { tools, calls } = await load("flags", "/nonexistent", () => ok(record));
  await expect(
    tools.sandbox_rename!.execute(
      "1",
      { sandboxId: "sbx", activity: "--name=Hijack" },
      undefined,
      undefined,
      ctx(),
    ),
  ).rejects.toThrow('"--name=Hijack" can\'t start with a dash.');
  await expect(
    tools.sandbox_exec!.execute(
      "1",
      { sandboxId: "sbx", command: "ls", cwd: "--yes", secretEnv: ["TOKEN"] },
      undefined,
      undefined,
      ctx(),
    ),
  ).rejects.toThrow("can't start with a dash");
  expect(calls).toEqual([]);
});

test("sandbox_rename reports a name the user set", async () => {
  const { tools } = await load("rename-locked", "/nonexistent", () =>
    ok({ ...record, name: "My sandbox", applied: false }),
  );
  const result = (await tools.sandbox_rename!.execute(
    "1",
    { sandboxId: "sbx", activity: "run e2e" },
    undefined,
    undefined,
    ctx(),
  )) as { content: Array<{ text: string }> };
  expect(result.content[0]!.text).toBe(
    'The user named sandbox sbx "My sandbox", so it keeps that name.',
  );
});
