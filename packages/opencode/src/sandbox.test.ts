import { expect, mock, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { saveConfig } from "@gitterm/sdk";

const created: { publicPreviews?: boolean; snapshot?: string }[] = [];
let setupSnapshots: unknown[] = [];
let offers: unknown[] = [];
let jobStatus = "running";
let jobExitCode: number | null | undefined;
let jobOomKilled: boolean | undefined;
let saved: unknown[] = [];
let pushes = false;
let pushed: ((event: { sandboxId: string; jobId: string }) => void) | undefined;
let failRead: { code: string; message: string } | undefined;
let canPause = false;
let canRename = false;
const renamed: Array<{ id: string; input: unknown }> = [];
let renameLocked = false;
let jobReads = 0;
/** While set, job reads wait for it, like a slow read still under way when a pause starts. */
let heldRead: Promise<void> | undefined;
const events: string[] = [];
let lists = 0;
const paused: string[] = [];
let execEnv: Record<string, string> | undefined;
const previewed: Array<{ port: number; public?: boolean; name?: string }> = [];
let previewEnv: Record<string, string> | undefined;
const jobView = (status: string) => ({
  job: { id: "job1", command: "bun run build", cwd: "/w", snapshotId: null, timeoutMs: 60_000 },
  state: {
    status,
    exitCode: status === "running" ? null : (jobExitCode ?? 1),
    ...(jobOomKilled ? { oomKilled: true } : {}),
    startedAt: null,
    finishedAt: null,
    processAlive: status === "running",
  },
  log: { offset: 0, nextOffset: 5, totalBytes: 5, truncated: false, text: "boom\n" },
});
let previews = "either";
/** Account resolutions that fail first, like a GitTerm server that is down at startup. */
let resolveFailures = 0;
let resolveError: Error | undefined;
let resolves = 0;
const actual = await import("@gitterm/sdk/sandbox");
// Kept before mocking: mock.module also replaces it on `actual`.
const realResolve = actual.resolveSandboxAccount;
const captures: Parameters<typeof actual.captureSource>[1][] = [];
const sandboxGet = mock(async () => ({}));
mock.module("@gitterm/sdk/sandbox", () => ({
  ...actual,
  captureSource: async (directory: string, options: Parameters<typeof actual.captureSource>[1]) => {
    captures.push(options);
    return {
      snapshot: {
        id: "snap_1",
        digest: "digest",
        root: directory,
        files: [],
        bytes: 0,
        modified: [],
        untracked: [],
        deleted: [],
        excluded: [],
      },
      archive: Buffer.alloc(0),
    };
  },
  resolveSandboxAccount: async (...args: Parameters<typeof realResolve>) => {
    resolves++;
    if (resolveError) throw resolveError;
    if (resolveFailures > 0) {
      resolveFailures--;
      throw new Error("connect ECONNREFUSED");
    }
    return realResolve(...args);
  },
  createSandboxBackend: () => ({}),
  listSandboxMachines: async () => offers,
  createSandboxClient: () => ({
    identity: { mode: "direct", account: "e2b", provider: "e2b" },
    home: "/home/sandbox",
    get: sandboxGet,
    sync: async () => ({ verified: true }),
    limits: { defaultLifetimeMinutes: 30, maxSandboxes: 2 },
    get capabilities() {
      return { previews };
    },
    list: async () => {
      lists++;
      return [];
    },
    snapshotEffect: "pauses",
    get canPause() {
      return canPause;
    },
    get canRename() {
      return canRename;
    },
    rename: async (ref: { id: string }, input: { activity: string }) => {
      renamed.push({ id: ref.id, input });
      return renameLocked
        ? { id: ref.id, name: "My sandbox", applied: false }
        : { id: ref.id, name: input.activity, applied: true };
    },
    pause: async (ref: { id: string }) => {
      events.push("pause");
      paused.push(ref.id);
      return { id: ref.id, state: "paused", jobs: { job1: { id: "job1", status: "running" } } };
    },
    setupSnapshots: async () => setupSnapshots,
    snapshotMachine: async (id: string) =>
      (setupSnapshots as { record: { snapshotId: string; machine?: string } }[]).find(
        ({ record }) => record.snapshotId === id,
      )?.record.machine,
    store: { list: async () => saved },
    get onJobFinished() {
      return pushes
        ? (listener: (event: { sandboxId: string; jobId: string }) => void) => {
            pushed = listener;
            return () => (pushed = undefined);
          }
        : undefined;
    },
    exec: async (_ref: unknown, input: { env: Record<string, string> }) => {
      execEnv = input.env;
      return jobView("running");
    },
    preview: async (
      _ref: unknown,
      input: { port: number; public?: boolean; env?: Record<string, string> },
    ) => {
      previewEnv = input.env;
      previewed.push(input);
      return {
        url: "http://localhost:8000",
        ready: true,
        public: input.public === true,
        jobId: "job1",
      };
    },
    job: async () => {
      jobReads++;
      if (heldRead) {
        events.push("read started");
        await heldRead;
        events.push("read finished");
      }
      if (failRead) throw Object.assign(new Error(failRead.message), { code: failRead.code });
      return jobView(jobStatus);
    },
    create: async (input: { publicPreviews?: boolean; snapshot?: string }) => {
      created.push(input);
      return {
        id: "sbx",
        name: "s",
        state: "running",
        mode: "direct",
        account: "e2b",
        provider: "e2b",
        sessionId: "ses",
        createdAt: new Date().toISOString(),
        expiresAt: null,
        snapshot: null,
        jobs: {},
        previews: {},
      };
    },
  }),
}));
const { registerSandboxTools } = await import("./sandbox");

async function createSandbox(options: Record<string, unknown>, input: Record<string, unknown>) {
  const asked: string[] = [];
  const resources: string[] = [];
  const names: string[] = [];
  let create: ((input: unknown, context: unknown) => Promise<{ content: string }>) | undefined;
  const ctx = {
    tool: {
      transform: async (transform: (editor: unknown) => void) =>
        transform({
          namespace: () => {},
          add: (tool: { name: string; execute: typeof create }) => {
            names.push(tool.name);
            if (tool.name === "sandbox_create") create = tool.execute;
          },
        }),
    },
    session: { get: async () => ({ location: { directory: process.cwd() } }) },
    permission: {
      assert: async (request: { action: string; resources: string[] }) => {
        asked.push(request.action);
        resources.push(...request.resources);
      },
    },
  };
  // One account inline, as most users write it.
  const settings = { provider: "e2b", apiKey: "k", ...options };
  await registerSandboxTools(ctx as never, settings as never, () => {});
  created.length = 0;
  const result = await create!(input, { sessionID: "ses", agent: "a", messageID: "m", id: "t" });
  return {
    asked,
    resources,
    publicPreviews: created[0]?.publicPreviews,
    snapshot: created[0]?.snapshot,
    names,
    content: result.content,
  };
}

test("publicPreviews in the options makes every sandbox public without asking", async () => {
  expect(await createSandbox({ publicPreviews: true }, {})).toMatchObject({
    asked: ["gitterm.sandbox.provision"],
    publicPreviews: true,
  });
});

test("an explicit false keeps a sandbox private when the options make previews public", async () => {
  expect(await createSandbox({ publicPreviews: true }, { publicPreviews: false })).toMatchObject({
    publicPreviews: false,
  });
});

test("without the option, previews are private unless the agent asks and you approve", async () => {
  expect(await createSandbox({}, {})).toMatchObject({
    asked: ["gitterm.sandbox.provision"],
    publicPreviews: false,
  });
  expect(await createSandbox({}, { publicPreviews: true })).toMatchObject({
    asked: ["gitterm.sandbox.provision", "gitterm.sandbox.public"],
    // Permission rules name the account, e.g. `e2b:*`.
    resources: ["e2b:e2b", "e2b"],
    publicPreviews: true,
  });
});

test("where previews are always private, nothing is asked and nothing is made public", async () => {
  previews = "private";
  try {
    expect(await createSandbox({}, { publicPreviews: true })).toMatchObject({
      asked: ["gitterm.sandbox.provision"],
      publicPreviews: false,
    });
  } finally {
    previews = "either";
  }
});

async function tools(reconcileMs?: number, options: Record<string, unknown> = {}) {
  const added = new Map<string, (input: unknown, context: unknown) => Promise<any>>();
  const posted: Record<string, any>[] = [];
  const asked: string[] = [];
  const signedOut: number[] = [];
  const ctx = {
    tool: {
      transform: async (transform: (editor: unknown) => void) =>
        transform({
          namespace: () => {},
          add: (tool: {
            name: string;
            execute: (input: unknown, context: unknown) => Promise<any>;
          }) => added.set(tool.name, tool.execute),
        }),
    },
    session: {
      get: async () => ({ location: { directory: process.cwd() } }),
      synthetic: async (input: Record<string, any>) => posted.push(input),
    },
    permission: { assert: async (request: { action: string }) => asked.push(request.action) },
  };
  const settings = {
    account: "e2b",
    accounts: { e2b: { provider: "e2b", apiKey: "k" } },
    ...options,
  };
  const unload = await registerSandboxTools(
    ctx as never,
    settings as never,
    (login) => signedOut.push(login),
    10,
    reconcileMs,
  );
  const call = (name: string, input: unknown) =>
    added.get(name)!(input, { sessionID: "ses", agent: "a", messageID: "m", id: "t" });
  return { call, posted, unload, names: [...added.keys()], asked, signedOut };
}

test("sandbox_sync takes the source limit from settings", async () => {
  const exclude = ["fixtures/large/**"];
  captures.length = 0;
  const { call, unload } = await tools(undefined, { exclude, maxSourceMiB: 512 });
  try {
    await call("sandbox_sync", { sandboxId: "sbx" });
    expect(captures).toEqual([{ exclude, maxBytes: 536870912 }]);
  } finally {
    await unload();
  }
});

test("sandbox_sync rejects an invalid source limit before contacting the sandbox, capture, or approval", async () => {
  captures.length = 0;
  const { call, asked, unload } = await tools(undefined, { maxSourceMiB: 0 });
  sandboxGet.mockClear();
  try {
    await expect(call("sandbox_sync", { sandboxId: "sbx" })).rejects.toThrow(/maxSourceMiB/);
    expect(sandboxGet).not.toHaveBeenCalled();
    expect(captures).toHaveLength(0);
    expect(asked).toHaveLength(0);
  } finally {
    await unload();
  }
});

test("live sandboxes are reconciled, so a pause made in the dashboard reaches the sidebar", async () => {
  saved = [];
  const idle = await tools(10);
  await Bun.sleep(20);
  lists = 0;
  await Bun.sleep(50);
  expect(lists).toBe(0);
  await idle.unload();
  saved = [record({})];
  const live = await tools(10);
  await Bun.sleep(20);
  lists = 0;
  await Bun.sleep(50);
  expect(lists).toBeGreaterThan(0);
  await live.unload();
  lists = 0;
  await Bun.sleep(30);
  expect(lists).toBe(0);
  saved = [];
});

test("a rejected login is reported once and not used again until the user signs in", async () => {
  const home = process.env.HOME;
  process.env.HOME = await mkdtemp(path.join(tmpdir(), "gitterm-login-"));
  const signIn = (token: string, createdAt: number) =>
    saveConfig({ serverUrl: "https://gitterm.test", token, createdAt });
  await signIn("gt_old", 1);
  // Not a GittermError from here: the built SDK has one class per entry point.
  resolveError = Object.assign(new Error("expired"), { code: "UNAUTHORIZED" });
  const plugin = await tools(10);
  try {
    await Bun.sleep(50);
    resolves = 0;
    await Bun.sleep(50);
    expect(resolves).toBe(0);
    expect(plugin.signedOut).toEqual([1]);

    resolveError = undefined;
    await signIn("gt_new", 2);
    await Bun.sleep(50);
    expect(resolves).toBe(1);

    await signIn("gt_newer", 3);
    await Bun.sleep(50);
    expect(resolves).toBe(2);
    expect(plugin.signedOut).toEqual([1]);
  } finally {
    resolveError = undefined;
    await plugin.unload();
    await rm(process.env.HOME!, { recursive: true });
    process.env.HOME = home;
  }
});

test("sandbox_pause is offered only where the account can pause", async () => {
  canPause = false;
  const direct = await tools();
  expect(direct.names).not.toContain("sandbox_pause");
  await direct.unload();
  canPause = true;
  const managed = await tools();
  expect(managed.names).toContain("sandbox_pause");
  await managed.unload();
  canPause = false;
});

test("sandbox_rename is offered only where the account can rename", async () => {
  canRename = false;
  const direct = await tools();
  expect(direct.names).not.toContain("sandbox_rename");
  await direct.unload();
  canRename = true;
  try {
    const managed = await tools();
    expect(managed.names).toContain("sandbox_rename");
    renamed.length = 0;
    const result = await managed.call("sandbox_rename", {
      sandboxId: "sbx",
      activity: "debug flaky e2e",
    });
    expect(renamed).toEqual([{ id: "sbx", input: { activity: "debug flaky e2e" } }]);
    expect(result.content).toBe('Renamed sandbox sbx to "debug flaky e2e".');
    expect(result.metadata).toEqual({ sandbox: "sbx", name: "debug flaky e2e", applied: true });

    renameLocked = true;
    const locked = await managed.call("sandbox_rename", { sandboxId: "sbx", activity: "other" });
    expect(locked.content).toBe('The user named sandbox sbx "My sandbox", so it keeps that name.');
    expect(locked.metadata).toEqual({ sandbox: "sbx", name: "My sandbox", applied: false });
    await managed.unload();
  } finally {
    canRename = false;
    renameLocked = false;
  }
});

test("pausing stops the job watch, which would otherwise resume the sandbox", async () => {
  canPause = true;
  jobStatus = "running";
  paused.length = 0;
  const { call, posted, unload } = await tools();
  await call("sandbox_exec", { sandboxId: "sbx", command: "bun run build", background: true });
  const result = await call("sandbox_pause", { sandboxId: "sbx" });
  expect(paused).toEqual(["sbx"]);
  expect(result.content).toContain("Frozen job(s): job1");
  jobReads = 0;
  await Bun.sleep(60);
  expect(jobReads).toBe(0);
  expect(posted).toHaveLength(0);
  await unload();
  canPause = false;
});

test("pausing waits for a job read already under way, which would resume the sandbox", async () => {
  canPause = true;
  jobStatus = "running";
  events.length = 0;
  let release = () => {};
  heldRead = new Promise((resolve) => (release = resolve));
  const { call, unload } = await tools();
  await call("sandbox_exec", { sandboxId: "sbx", command: "bun run build", background: true });
  await Bun.sleep(30);
  expect(events).toEqual(["read started"]);
  const pausing = call("sandbox_pause", { sandboxId: "sbx" });
  await Bun.sleep(20);
  expect(events).toEqual(["read started"]);
  release();
  await pausing;
  expect(events).toEqual(["read started", "read finished", "pause"]);
  heldRead = undefined;
  await unload();
  canPause = false;
});

test("a job left running posts one message to the session when it finishes", async () => {
  jobStatus = "running";
  const { call, posted, unload } = await tools();
  const result = await call("sandbox_exec", {
    sandboxId: "sbx",
    command: "bun run build",
    background: true,
  });
  expect(result.output).toMatchObject({ sandboxId: "sbx", jobId: "job1", status: "running" });
  expect(result.content).toContain("A message will arrive when it finishes");
  await Bun.sleep(40);
  expect(posted).toHaveLength(0);
  jobStatus = "failed";
  await Bun.sleep(40);
  expect(posted).toHaveLength(1);
  expect(posted[0]).toMatchObject({
    sessionID: "ses",
    description: "Sandbox job failed (exit 1): bun run build",
    metadata: { source: "gitterm.sandbox", sandboxId: "sbx", jobId: "job1", state: "failed" },
  });
  expect(posted[0]!.text).toStartWith('<sandbox-job id="job1" sandbox="sbx" state="failed">');
  expect(posted[0]!.text).toContain('untrusted="true"');
  await Bun.sleep(40);
  expect(posted).toHaveLength(1);
  await unload();
});

test("no message when sandbox_job already saw the job finish", async () => {
  jobStatus = "running";
  const { call, posted, unload } = await tools();
  await call("sandbox_exec", { sandboxId: "sbx", command: "bun run build", background: true });
  jobStatus = "succeeded";
  const seen = await call("sandbox_job", { sandboxId: "sbx", jobId: "job1" });
  expect(seen.output.status).toBe("succeeded");
  await Bun.sleep(60);
  expect(posted).toHaveLength(0);
  await unload();
});

const record = (jobs: Record<string, unknown>, servers: Record<string, unknown> = {}) => ({
  id: "sbx",
  mode: "direct",
  account: "e2b",
  provider: "e2b",
  state: "running",
  sessionId: "ses_creator",
  jobs,
  previews: servers,
});

test("after a reload, a job saved as running still gets its message", async () => {
  jobStatus = "running";
  saved = [
    record(
      {
        job1: { id: "job1", status: "running" },
        job2: { id: "job2", status: "running", sessionId: "ses_other" },
        server: { id: "server", status: "running" },
      },
      { "3000": { port: 3000, jobId: "server", url: "", public: false } },
    ),
    { ...record({ old: { id: "old", status: "running" } }), state: "terminated" },
  ];
  try {
    const { posted, unload } = await tools();
    jobStatus = "failed";
    await Bun.sleep(60);
    expect(posted.map((message) => [message.sessionID, message.metadata.jobId])).toEqual([
      ["ses_creator", "job1"],
      ["ses_other", "job2"],
    ]);
    await unload();
  } finally {
    saved = [];
  }
});

test("a slow sandbox doesn't lose the job; a vanished one is reported", async () => {
  jobStatus = "running";
  const { call, posted, unload } = await tools();
  await call("sandbox_exec", { sandboxId: "sbx", command: "bun run build", background: true });
  failRead = { code: "timeout", message: "E2B timed out while trying to run a command." };
  await Bun.sleep(300);
  expect(posted).toHaveLength(0);
  failRead = undefined;
  jobStatus = "succeeded";
  for (let i = 0; i < 40 && posted.length === 0; i++) await Bun.sleep(50);
  expect(posted.map((message) => message.metadata.state)).toEqual(["succeeded"]);
  await unload();

  jobStatus = "running";
  const second = await tools();
  await second.call("sandbox_exec", {
    sandboxId: "sbx",
    command: "bun run build",
    background: true,
  });
  failRead = { code: "not_found", message: "The sandbox no longer exists." };
  for (let i = 0; i < 40 && second.posted.length === 0; i++) await Bun.sleep(50);
  expect(second.posted.map((message) => message.metadata.state)).toEqual(["unknown"]);
  failRead = undefined;
  await second.unload();
});

test("where the account pushes job completions, the event sends the message at once", async () => {
  pushes = true;
  jobStatus = "running";
  try {
    const { call, posted, unload } = await tools();
    await call("sandbox_exec", { sandboxId: "sbx", command: "bun run build", background: true });
    jobStatus = "succeeded";
    // Polling is down to once a minute here, so only the push can deliver this quickly.
    await Bun.sleep(100);
    expect(posted).toHaveLength(0);
    pushed!({ sandboxId: "sbx", jobId: "job1" });
    for (let i = 0; i < 20 && posted.length === 0; i++) await Bun.sleep(25);
    expect(posted.map((message) => message.metadata.state)).toEqual(["succeeded"]);
    await unload();
    expect(pushed).toBeUndefined();
  } finally {
    pushes = false;
  }
});

test("a short machine name is approved and created as the machine it stands for", async () => {
  offers = [
    { key: "windows-large", vcpus: 8, memoryGb: 16 },
    { key: "windows-medium", vcpus: 4, memoryGb: 8 },
  ];
  try {
    const result = await createSandbox({}, { machine: "windows" });
    expect(result.resources).toEqual(["e2b:e2b:windows-medium@4vcpu-8gb"]);
    expect(created[0]).toMatchObject({ machine: "windows-medium" });
    await expect(createSandbox({}, { machine: "gpu" })).rejects.toThrow("unavailable");
  } finally {
    offers = [];
  }
});

test("a sandbox from a snapshot is approved for the machine the snapshot starts on", async () => {
  const { realpath } = await import("node:fs/promises");
  const project = await realpath(process.cwd());
  const record = { snapshotId: "cuda", label: "cuda", project, note: "", createdAt: "2026-12-23" };
  setupSnapshots = [{ record: { ...record, machine: "gpu-t4" }, changed: [] }];
  try {
    expect((await createSandbox({ snapshots: true }, {})).resources).toEqual(["e2b:e2b:gpu-t4"]);
    expect((await createSandbox({ snapshots: true }, { machine: " " })).resources).toEqual([
      "e2b:e2b:gpu-t4",
    ]);
    expect((await createSandbox({ snapshots: true }, { snapshot: "none" })).resources).toEqual([
      "e2b:e2b",
    ]);
    // Without a record of its machine, the default's approval doesn't cover it.
    setupSnapshots = [{ record, changed: [] }];
    expect((await createSandbox({ snapshots: true }, {})).resources).toEqual(["e2b:e2b:cuda"]);
    setupSnapshots = [{ record: { ...record, machine: "@default" }, changed: [] }];
    expect((await createSandbox({ snapshots: true }, {})).resources).toEqual(["e2b:e2b"]);
    // A machine an admin named `default` isn't the account's default one.
    setupSnapshots = [{ record: { ...record, machine: "default" }, changed: [] }];
    expect((await createSandbox({ snapshots: true }, {})).resources).toEqual(["e2b:e2b:default"]);
  } finally {
    setupSnapshots = [];
  }
});

test("with snapshots on, a sandbox starts from the checkout's newest snapshot unless told otherwise", async () => {
  const { realpath } = await import("node:fs/promises");
  const here = await realpath(process.cwd());
  const snapshot = (id: string, project: string | null, changed: string[] = []) => ({
    record: { snapshotId: id, label: id, project, note: "", createdAt: "2026-11-09" },
    changed,
  });
  setupSnapshots = [
    snapshot("shared", null),
    snapshot("newest", here, ["bun.lock"]),
    snapshot("older", here),
  ];
  try {
    const defaulted = await createSandbox({ snapshots: true }, {});
    expect(defaulted.snapshot).toBe("newest");
    expect(defaulted.names).toContain("sandbox_snapshot");
    expect(defaulted.content).toContain("OUT OF DATE: bun.lock");
    expect((await createSandbox({ snapshots: true }, { snapshot: "shared" })).snapshot).toBe(
      "shared",
    );
    expect(
      (await createSandbox({ snapshots: true }, { snapshot: "none" })).snapshot,
    ).toBeUndefined();
    await expect(createSandbox({ snapshots: true }, { snapshot: "gone" })).rejects.toThrow(
      "No setup snapshot gone",
    );
    // An account that can't be resolved at startup still gets snapshots once it recovers.
    resolveFailures = 1;
    const recovered = await createSandbox({ snapshots: true }, {});
    expect(resolveFailures).toBe(0);
    expect(recovered.names).toContain("sandbox_snapshot");
    expect(recovered.snapshot).toBe("newest");
    // Off unless the user turns it on.
    const off = await createSandbox({}, {});
    expect(off.snapshot).toBeUndefined();
    expect(off.names).not.toContain("sandbox_snapshot");
  } finally {
    setupSnapshots = [];
  }
});

test("envFiles go to every command as secrets, with secretEnv values from the local environment", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gitterm-env-files-"));
  await writeFile(path.join(dir, ".env"), "API_KEY=earlier-file\nAPP_ENV=dev\n");
  await writeFile(path.join(dir, ".gitterm.env"), "API_KEY=from-file\n");
  const original = Object.fromEntries(
    ["GITTERM_TEST_LOCAL", "API_KEY", "constructor"].map((name) => [name, process.env[name]]),
  );
  process.env.GITTERM_TEST_LOCAL = "from-process";
  process.env.API_KEY = "shadowed";
  Reflect.set(process.env, "constructor", "from-process");
  let unload: (() => Promise<void>) | undefined;
  try {
    const registered = await tools(undefined, {
      envFiles: [path.join(dir, ".env"), path.join(dir, ".gitterm.env")],
    });
    unload = registered.unload;
    await registered.call("sandbox_exec", {
      sandboxId: "sbx",
      command: "bun run build",
      background: true,
      secretEnv: ["API_KEY", "GITTERM_TEST_LOCAL", "constructor"],
    });
    expect({ ...execEnv }).toEqual({
      API_KEY: "shadowed",
      APP_ENV: "dev",
      GITTERM_TEST_LOCAL: "from-process",
      constructor: "from-process",
    });
    await registered.call("sandbox_exec", { sandboxId: "sbx", command: "true", background: true });
    expect({ ...execEnv }).toEqual({ API_KEY: "from-file", APP_ENV: "dev" });
    await writeFile(path.join(dir, ".gitterm.env"), "API_KEY=edited-file\n");
    await registered.call("sandbox_preview", {
      sandboxId: "sbx",
      command: "bun run dev",
      port: 8000,
    });
    expect({ ...previewEnv }).toEqual({ API_KEY: "edited-file", APP_ENV: "dev" });
  } finally {
    await unload?.();
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
});

test("sandbox_preview can make a port public, asking first unless publicPreviews is set, and passes its name", async () => {
  for (const publicPreviews of [false, true]) {
    previewed.length = 0;
    const asked: string[] = [];
    const added = new Map<string, (input: unknown, context: unknown) => Promise<any>>();
    const ctx = {
      tool: {
        transform: async (transform: (editor: unknown) => void) =>
          transform({
            namespace: () => {},
            add: (tool: { name: string; execute: any }) => added.set(tool.name, tool.execute),
          }),
      },
      session: {
        get: async () => ({ location: { directory: process.cwd() } }),
        synthetic: async () => {},
      },
      permission: { assert: async (request: { action: string }) => asked.push(request.action) },
    };
    const unload = await registerSandboxTools(
      ctx as never,
      {
        provider: "e2b",
        apiKey: "k",
        publicPreviews,
      } as never,
      () => {},
    );
    const result = await added.get("sandbox_preview")!(
      { sandboxId: "sbx", port: 3000, public: true, name: "Web app" },
      { sessionID: "ses", agent: "a", messageID: "m", id: "t" },
    );
    expect(previewed).toMatchObject([{ port: 3000, public: true, name: "Web app" }]);
    expect(result.output.public).toBe(true);
    expect(asked.includes("gitterm.sandbox.public")).toBe(!publicPreviews);
    await unload?.();
  }
});

test("OOM-killed jobs report oomKilled and larger-machine guidance in sandbox_job and notifications", async () => {
  jobStatus = "running";
  jobExitCode = 137;
  jobOomKilled = true;
  let unload: (() => Promise<void>) | undefined;
  try {
    const registered = await tools();
    unload = registered.unload;
    await registered.call("sandbox_exec", {
      sandboxId: "sbx",
      command: "bun run build",
      background: true,
    });
    jobStatus = "failed";
    for (let i = 0; i < 30 && registered.posted.length === 0; i++) await Bun.sleep(25);
    expect(registered.posted).toHaveLength(1);
    expect(registered.posted[0]!.description).toContain("[out of memory]");
    expect(registered.posted[0]!.text).toContain('oom="true"');
    expect(registered.posted[0]!.text).toContain("larger machine");
    expect(registered.posted[0]!.metadata).toMatchObject({
      state: "failed",
      exitCode: 137,
      oomKilled: true,
    });

    const inspected = await registered.call("sandbox_job", { sandboxId: "sbx", jobId: "job1" });
    expect(inspected.output).toMatchObject({ status: "failed", exitCode: 137, oomKilled: true });
    expect(inspected.content).toContain("out of memory");
    expect(inspected.content).toContain("Run fewer tasks in parallel");
    // Node rejects --max-old-space-size without a value.
    expect(inspected.content).toContain("NODE_OPTIONS=--max-old-space-size=2560");
    expect(inspected.content).not.toMatch(/--max-old-space-size(?!=\d)/);
    expect(inspected.content).toContain("larger machine");
    // Direct accounts are not told to buy Gitterm credits.
    expect(inspected.content).not.toContain("Settings → Account");
  } finally {
    jobStatus = "running";
    jobExitCode = undefined;
    jobOomKilled = undefined;
    await unload?.();
  }
});
