import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  approveProject,
  computerSettings,
  setMonthlyLimit,
  setProjectFeatures,
} from "@gitterm/sdk";

let state: { status: string; exitCode: number | null; oomKilled?: boolean } = {
  status: "failed",
  exitCode: 7,
};
/** Client calls that start or resume compute, and pauses. */
const woke: string[] = [];
const renames: unknown[] = [];
let listed: unknown[] = [];
let setupSnapshots: {
  record: { snapshotId: string; project: string; machine?: string };
  changed: string[];
}[] = [];
let offers: { key: string; vcpus: number; memoryGb: number }[] = [];
const machines: unknown[] = [];
const view = () => ({
  job: { id: "job_1", snapshotId: null },
  state: {
    status: "succeeded",
    exitCode: 0,
    startedAt: null,
    finishedAt: null,
    processAlive: false,
  },
  log: { text: "", offset: 0, nextOffset: 0, totalBytes: 0 },
});
const actual = await import("@gitterm/sdk/sandbox");
const captures: Parameters<typeof actual.captureSource>[1][] = [];
const execs: {
  command: string;
  env?: Record<string, string>;
  waitMs?: number;
  sessionId?: string;
}[] = [];
mock.module("@gitterm/sdk/sandbox", () => ({
  ...actual,
  listSandboxMachines: async () => offers,
  captureSource: async (directory: string, options: Parameters<typeof actual.captureSource>[1]) => {
    captures.push(options);
    return {
      snapshot: { id: "snap_1", digest: "digest", root: directory, files: [] },
      archive: Buffer.alloc(0),
    };
  },
  // The provider rejects the key "bad-key" when setup checks it. Setup must not list: listing
  // deletes expired paused sandboxes.
  createSandboxBackend: (account: { ownKey: boolean; config: { apiKey?: string } }) => ({
    check: async () => {
      if (account.ownKey && account.config.apiKey === "bad-key")
        throw new Error("E2B rejected the key");
    },
    list: async () => {
      throw new Error("setup listed the account's sandboxes");
    },
  }),
  createSandboxClient: () => ({
    identity: { mode: "direct", account: "e2b", provider: "e2b" },
    capabilities: { previews: "either" },
    create: async (input: { machine?: string; project: string; purpose: string }) => {
      woke.push("create");
      machines.push(input.machine);
      const record = { id: "sbx", account: "e2b", expiresAt: null };
      listed.push({ ...record, ...input, state: "running" });
      return record;
    },
    list: async () => listed,
    snapshotEffect: "pauses",
    setupSnapshots: async () => setupSnapshots,
    snapshotMachine: async (id: string) =>
      setupSnapshots.find(({ record }) => record.snapshotId === id)?.record.machine,
    rename: async (ref: { id: string }, input: unknown) => (
      renames.push(input),
      { id: ref.id, name: typeof input === "string" ? input : "renamed" }
    ),
    job: async () => (woke.push("job"), view()),
    wait: async () => (woke.push("job"), view()),
    cancel: async () => (woke.push("cancel"), view()),
    resume: async () => (woke.push("resume"), { id: "sbx", state: "running" }),
    pause: async () => (woke.push("pause"), { id: "sbx", state: "paused" }),
    exec: async (_ref: unknown, input: (typeof execs)[number]) => (
      execs.push(input),
      {
        job: { id: "job_1", snapshotId: null },
        state: { ...state, startedAt: null, finishedAt: null, processAlive: false },
        log: { text: "", offset: 0, nextOffset: 0, totalBytes: 0 },
      }
    ),
    limits: { maxLifetimeMinutes: 1440, defaultLifetimeMinutes: 30, maxJobMinutes: 30 },
    sync: async (_ref: unknown, captured: Awaited<ReturnType<typeof actual.captureSource>>) => ({
      snapshot: captured.snapshot,
      verified: true,
    }),
  }),
}));
/** Answers for the setup prompts, in order. */
const answers: unknown[] = [];
const next = async () => answers.shift();
const actualUi = await import("../ui.js");
mock.module("../ui.js", () => ({ ...actualUi, choose: next, ask: next, confirm: next }));
// Signing in sets a token for the test server; nothing is written to this machine's login.
mock.module("./auth.js", () => ({
  signIn: async () => {
    process.env.GITTERM_API_TOKEN = "gt_test";
  },
}));
const {
  runSandboxCreate,
  runSandboxExec,
  runSandboxJob,
  runSandboxList,
  runSandboxPause,
  runSandboxRename,
  runSandboxResume,
  runSandboxSetup,
  runSandboxSync,
  setUpOwnProvider,
} = await import("./sandbox.js");

const { runCommand } = await import("./run.js");
const { runSandboxAuto } = await import("./auto.js");

afterEach(() => {
  process.exitCode = 0;
});

async function withSettings<T>(options: Record<string, unknown>, run: () => Promise<T>) {
  const directory = await mkdtemp(path.join(tmpdir(), "gitterm-cli-"));
  const previous = process.env.GITTERM_SANDBOX_CONFIG;
  process.env.GITTERM_SANDBOX_CONFIG = path.join(directory, "sandbox.json");
  try {
    await writeFile(
      process.env.GITTERM_SANDBOX_CONFIG,
      JSON.stringify({
        account: "e2b",
        accounts: { e2b: { provider: "e2b", apiKey: "{env:E2B_API_KEY}" } },
        ...options,
      }),
    );
    return await run();
  } finally {
    if (previous === undefined) delete process.env.GITTERM_SANDBOX_CONFIG;
    else process.env.GITTERM_SANDBOX_CONFIG = previous;
    await rm(directory, { recursive: true, force: true });
  }
}

async function exec() {
  return withSettings({}, async () => {
    await runSandboxExec({ sandboxId: "sbx", command: "npm test", json: true });
    return process.exitCode;
  });
}

test("exec exits with the job's exit code when the command fails", async () => {
  state = { status: "failed", exitCode: 7 };
  expect(await exec()).toBe(7);
});

test("exec fails when the job timed out without an exit code", async () => {
  state = { status: "timed_out", exitCode: null };
  expect(await exec()).toBe(1);
});

test("exec exits 0 when the command succeeds", async () => {
  state = { status: "succeeded", exitCode: 0 };
  expect(await exec()).toBe(0);
});

test("exec prints an OOM warning with larger-machine guidance when oomKilled is true", async () => {
  state = { status: "failed", exitCode: 137, oomKilled: true };
  const stdout: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    stdout.push(args.map(String).join(" "));
  });
  try {
    await withSettings({}, async () => {
      await runSandboxExec({ sandboxId: "sbx", command: "bun run build" });
    });
    expect(process.exitCode).toBe(137);
    const out = stdout.join("\n");
    expect(out).toContain("out of memory");
    expect(out).toContain("Run fewer tasks in parallel");
    expect(out).toContain("NODE_OPTIONS=--max-old-space-size=2560");
    expect(out).not.toMatch(/--max-old-space-size(?!=\d)/);
    expect(out).toContain("larger machine");
  } finally {
    spy.mockRestore();
  }
});

test("sync takes the source limit from the settings file", async () => {
  const exclude = ["fixtures/large/**"];
  captures.length = 0;
  await withSettings({ exclude, maxSourceMiB: 512 }, () =>
    runSandboxSync({ sandboxId: "sbx", json: true, yes: true }),
  );
  expect(captures).toEqual([{ exclude, maxBytes: 536870912 }]);
});

test("sync exits with an error for an invalid source limit without capturing source", async () => {
  captures.length = 0;
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withSettings({ maxSourceMiB: 0 }, () =>
        runSandboxSync({ sandboxId: "sbx", json: true, yes: true }),
      ),
    ).rejects.toThrow("exit");
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("maxSourceMiB"));
    expect(captures).toHaveLength(0);
  } finally {
    error.mockRestore();
    exit.mockRestore();
  }
});

test("a literal key in the settings file is refused; {env:VAR} is the way to give one", async () => {
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withSettings({ accounts: { e2b: { provider: "e2b", apiKey: "e2b_literal" } } }, () =>
        runSandboxSync({ sandboxId: "sbx", json: true, yes: true }),
      ),
    ).rejects.toThrow("exit");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("{env:VAR}"));
    expect(error).not.toHaveBeenCalledWith(expect.stringContaining("e2b_literal"));
  } finally {
    error.mockRestore();
    exit.mockRestore();
  }
});

test("exec in the background returns at once, for the session, with env files and approved secrets", async () => {
  state = { status: "running", exitCode: null };
  execs.length = 0;
  const directory = await mkdtemp(path.join(tmpdir(), "gitterm-checkout-"));
  await writeFile(path.join(directory, ".env.test"), "FROM_FILE=1\n");
  process.env.GITTERM_TEST_SECRET = "s3cret-value";
  try {
    await withSettings({ envFiles: [".env.test"] }, () =>
      runSandboxExec({
        sandboxId: "sbx",
        command: "bun test",
        background: true,
        session: "ses-1",
        secretEnv: ["GITTERM_TEST_SECRET"],
        dir: directory,
        yes: true,
        json: true,
      }),
    );
    expect(execs).toEqual([
      expect.objectContaining({
        command: "bun test",
        waitMs: 0,
        sessionId: "ses-1",
        env: { FROM_FILE: "1", GITTERM_TEST_SECRET: "s3cret-value" },
      }),
    ]);
  } finally {
    delete process.env.GITTERM_TEST_SECRET;
    await rm(directory, { recursive: true, force: true });
  }
});

test("exec refuses to pass a secret without approval", async () => {
  execs.length = 0;
  process.env.GITTERM_TEST_SECRET = "s3cret-value";
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(
      withSettings({}, () =>
        runSandboxExec({
          sandboxId: "sbx",
          command: "bun test",
          secretEnv: ["GITTERM_TEST_SECRET"],
          json: true,
        }),
      ),
    ).rejects.toThrow("exit");
    expect(error).toHaveBeenCalledWith(expect.stringContaining("--yes"));
    expect(execs).toHaveLength(0);
  } finally {
    delete process.env.GITTERM_TEST_SECRET;
    error.mockRestore();
    exit.mockRestore();
  }
});

test("sync asks once per project: NEEDS_APPROVAL, then --always, then no more asking", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-home-"));
  const checkout = await mkdtemp(path.join(tmpdir(), "gitterm-checkout-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const error = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await withSettings({}, async () => {
      captures.length = 0;
      // No terminal, no --yes: the agent is told to ask.
      await expect(runSandboxSync({ sandboxId: "sbx", dir: checkout, json: true })).rejects.toThrow(
        "exit",
      );
      expect(error).toHaveBeenCalledWith(expect.stringContaining("NEEDS_APPROVAL"));
      // "Always in this project", then a later sync there runs without --yes.
      await runSandboxSync({ sandboxId: "sbx", dir: checkout, json: true, always: true });
      await runSandboxSync({ sandboxId: "sbx", dir: checkout, json: true });
      expect(captures).toHaveLength(3);
    });
  } finally {
    process.env.HOME = previousHome;
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
    await rm(home, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
  }
});

/** Runs `run` in a throwaway HOME and checkout, catching the CLI's exit and its errors. */
async function inProject(
  run: (checkout: string, errors: string[]) => Promise<void>,
  settings: Record<string, unknown> = {},
) {
  const home = await mkdtemp(path.join(tmpdir(), "gitterm-home-"));
  const checkout = await mkdtemp(path.join(tmpdir(), "gitterm-checkout-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  const errors: string[] = [];
  const exit = spyOn(process, "exit").mockImplementation(() => {
    throw new Error("exit");
  });
  const error = spyOn(console, "error").mockImplementation((text) => void errors.push(text));
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await withSettings(settings, () => run(checkout, errors));
  } finally {
    process.env.HOME = previousHome;
    log.mockRestore();
    error.mockRestore();
    exit.mockRestore();
    await rm(home, { recursive: true, force: true });
    await rm(checkout, { recursive: true, force: true });
  }
}

test("with sandboxes off for the project, nothing wakes a sandbox; pausing still works", async () => {
  await inProject(async (checkout) => {
    setProjectFeatures(checkout, ["sandbox"], false);
    woke.length = 0;
    const base = { sandboxId: "sbx", dir: checkout, json: true };
    await expect(runSandboxJob({ ...base, jobId: "job_1", wait: 5 })).rejects.toThrow("exit");
    await expect(runSandboxResume(base)).rejects.toThrow("exit");
    await expect(runSandboxCreate({ ...base, yes: true })).rejects.toThrow("exit");
    await runSandboxPause(base);
    expect(woke).toEqual(["pause"]);
  });
});

/** The CLI's NEEDS_APPROVAL question for `create`, or null when it created without asking. */
async function questionOf(args: Parameters<typeof runSandboxCreate>[0], errors: string[]) {
  woke.length = 0;
  await runSandboxCreate({ ...args, json: true }).catch(() => {});
  if (woke.length) return null;
  return JSON.parse(errors.at(-1)!).error as { code: string; question: string; always: string };
}

test("'Always' is for one machine: another one, such as a GPU, asks again", async () => {
  await inProject(async (dir, errors) => {
    expect(await questionOf({ dir }, errors)).toMatchObject({
      code: "NEEDS_APPROVAL",
      always: "Always on e2b's default machine in this project",
    });
    expect(await questionOf({ dir, always: true }, errors)).toBeNull();
    expect(await questionOf({ dir }, errors)).toBeNull();
    // Uploading to that account is covered too.
    await runSandboxSync({ sandboxId: "sbx", dir, json: true });

    // A machine an admin named `default` isn't the account's default one.
    expect((await questionOf({ dir, machine: "default" }, errors))?.always).toBe(
      "Always on e2b/default in this project",
    );
    const gpu = await questionOf({ dir, machine: "gpu-t4" }, errors);
    expect(gpu?.question).toContain("on gpu-t4 charged to");
    expect(gpu?.always).toBe("Always on e2b/gpu-t4 in this project");
    // Approving it once doesn't approve it for good; "Always" does.
    expect(await questionOf({ dir, machine: "gpu-t4", yes: true }, errors)).toBeNull();
    expect(await questionOf({ dir, machine: "gpu-t4" }, errors)).not.toBeNull();
    expect(await questionOf({ dir, machine: "gpu-t4", always: true }, errors)).toBeNull();
    expect(await questionOf({ dir, machine: "gpu-t4" }, errors)).toBeNull();
    expect(await questionOf({ dir, machine: "gpu-h100" }, errors)).not.toBeNull();
  });
});

test("a short machine name asks for, and creates, the machine it stands for", async () => {
  await inProject(async (dir, errors) => {
    offers = [
      { key: "windows-large", vcpus: 8, memoryGb: 16 },
      { key: "windows-medium", vcpus: 4, memoryGb: 8 },
    ];
    machines.length = 0;
    try {
      const asked = await questionOf({ dir, machine: "windows" }, errors);
      expect(asked?.question).toContain("on windows-medium (4vcpu-8gb) charged to");
      expect(await questionOf({ dir, machine: "windows", always: true }, errors)).toBeNull();
      expect(await questionOf({ dir, machine: "windows-medium" }, errors)).toBeNull();
      expect(machines).toEqual(["windows-medium", "windows-medium"]);
      // The same name on a bigger machine is another approval.
      offers = [{ key: "windows-medium", vcpus: 8, memoryGb: 16 }];
      expect(await questionOf({ dir, machine: "windows-medium" }, errors)).not.toBeNull();
      // So is a machine an admin named `default`, once the account's default one is approved.
      offers = [{ key: "default", vcpus: 16, memoryGb: 32 }];
      expect(await questionOf({ dir, always: true }, errors)).toBeNull();
      const named = await questionOf({ dir, machine: "default" }, errors);
      expect(named?.always).toBe("Always on e2b/default (16vcpu-32gb) in this project");
    } finally {
      offers = [];
    }
  });
});

test("'Always' for an upload doesn't approve creating sandboxes", async () => {
  await inProject(async (dir, errors) => {
    await runSandboxSync({ sandboxId: "sbx", dir, json: true, always: true });
    expect(await questionOf({ dir }, errors)).not.toBeNull();
  });
});

test("a sandbox from a snapshot asks for the machine the snapshot starts on", async () => {
  await inProject(
    async (dir, errors) => {
      const project = await realpath(dir);
      setupSnapshots = [
        { record: { snapshotId: "cuda", project, machine: "gpu-t4" }, changed: [] },
      ];
      try {
        expect(await questionOf({ dir, snapshot: "none", always: true }, errors)).toBeNull();
        // The project's newest snapshot is used without being named, so it must be asked about.
        for (const args of [{ dir }, { dir, snapshot: "cuda" }, { dir, machine: "" }])
          expect((await questionOf(args, errors))?.question).toContain("on gpu-t4 charged to");

        // Without a record of its machine, the default's approval doesn't cover it.
        const old = (snapshotId: string) => ({ record: { snapshotId, project }, changed: [] });
        setupSnapshots = [old("old"), old("older")];
        const asked = await questionOf({ dir }, errors);
        expect(asked?.question).toContain(
          "from setup snapshot old, on the machine it was saved on",
        );
        expect(asked?.always).toBe("Always on e2b/old in this project");
        expect(await questionOf({ dir, always: true }, errors)).toBeNull();
        expect(await questionOf({ dir }, errors)).toBeNull();
        expect(await questionOf({ dir, snapshot: "older" }, errors)).not.toBeNull();
      } finally {
        setupSnapshots = [];
      }
    },
    { snapshots: true },
  );
});

test("create with public previews asks one question that --always cannot answer", async () => {
  await inProject(async (checkout, errors) => {
    woke.length = 0;
    const args = { dir: checkout, json: true, public: true };
    await expect(runSandboxCreate({ ...args, always: true })).rejects.toThrow("exit");
    const { error } = JSON.parse(errors.at(-1)!);
    expect(error).toMatchObject({ code: "NEEDS_APPROVAL", always: false });
    expect(error.question).toContain("public");
    expect(woke).toEqual([]);
    await runSandboxCreate({ ...args, yes: true });
    expect(woke).toEqual(["create"]);
  });
});

test("rename sends the activity, or a literal --name", async () => {
  await inProject(async () => {
    renames.length = 0;
    await runSandboxRename({ sandboxId: "sbx", activity: "debug flaky e2e", json: true });
    await runSandboxRename({ sandboxId: "sbx", name: "Release checks", json: true });
    expect(renames).toEqual([{ activity: "debug flaky e2e" }, "Release checks"]);
    await expect(runSandboxRename({ sandboxId: "sbx", json: true })).rejects.toThrow("exit");
  });
});

test("list shows the repository a sandbox was made for, else its folder", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const base = { state: "running", account: "e2b", name: "x", createdAt: null, expiresAt: null };
  listed = [
    { ...base, id: "a", project: "/work/feature-worktree", repo: "gitterm" },
    { ...base, id: "b", project: "/work/older-record" },
  ];
  try {
    await withSettings({}, () => runSandboxList({}));
    const [first, second] = log.mock.calls.map(([line]) => String(line));
    expect(first).toContain("gitterm");
    expect(first).not.toContain("feature-worktree");
    expect(second).toContain("older-record");
  } finally {
    log.mockRestore();
    listed = [];
  }
});

test("setup with a rejected key leaves the working account and writes no key", async () => {
  await inProject(async () => {
    const file = process.env.GITTERM_SANDBOX_CONFIG!;
    const before = await readFile(file, "utf8");
    // E2B, paste a key.
    answers.push(0, 0, "bad-key");
    await expect(setUpOwnProvider()).rejects.toThrow("E2B rejected the key");
    expect(await readFile(file, "utf8")).toBe(before);
    expect(existsSync(path.join(path.dirname(file), "keys"))).toBe(false);
    // A key the provider accepts is saved, and the account before it is kept.
    answers.push(0, 0, "good-key");
    await setUpOwnProvider();
    const saved = JSON.parse(await readFile(file, "utf8"));
    const keyFile = path.join(path.dirname(file), "keys", "e2b");
    expect(saved).toMatchObject({
      account: "e2b",
      accounts: { e2b: { apiKey: `{file:${keyFile}}` } },
    });
    expect(await readFile(keyFile, "utf8")).toBe("good-key\n");

    // Rotating the key changes the key only: the account's other settings stay.
    saved.accounts.e2b = { ...saved.accounts.e2b, template: "big", snapshot: "snap_1" };
    await writeFile(file, JSON.stringify(saved));
    answers.push(0, 0, "new-key");
    await setUpOwnProvider();
    expect(JSON.parse(await readFile(file, "utf8")).accounts.e2b).toEqual({
      provider: "e2b",
      apiKey: `{file:${keyFile}}`,
      template: "big",
      snapshot: "snap_1",
    });
    expect(await readFile(keyFile, "utf8")).toBe("new-key\n");
    // A rejected rotation leaves that account and its key as they were.
    const rotated = await readFile(file, "utf8");
    answers.push(0, 0, "bad-key");
    await expect(setUpOwnProvider()).rejects.toThrow("E2B rejected the key");
    expect(await readFile(file, "utf8")).toBe(rotated);
    expect(await readFile(keyFile, "utf8")).toBe("new-key\n");
  });
});

test("ComputeSDK setup saves a provider order, and Enter clears it for saved routing", async () => {
  await inProject(async () => {
    const file = process.env.GITTERM_SANDBOX_CONFIG!;
    // ComputeSDK (index 10, after InstaBox), from an environment variable, COMPUTE_API_KEY, then the order.
    const computesdk = 10;
    answers.push(computesdk, 1, "COMPUTE_API_KEY", " e2b, daytona ");
    await setUpOwnProvider();
    expect(JSON.parse(await readFile(file, "utf8")).accounts.computesdk).toEqual({
      provider: "computesdk",
      apiKey: "{env:COMPUTE_API_KEY}",
      providerOrder: ["e2b", "daytona"],
    });
    answers.push(computesdk, 1, "COMPUTE_API_KEY", "");
    await setUpOwnProvider();
    expect(JSON.parse(await readFile(file, "utf8")).accounts.computesdk).toEqual({
      provider: "computesdk",
      apiKey: "{env:COMPUTE_API_KEY}",
    });
  });
});

test("setup on the GitTerm plan signs in first, and a non-default provider stays a GitTerm account", async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (request) =>
      new URL(request.url).pathname.endsWith("/sandbox.providers")
        ? Response.json([
            { result: { data: { providers: ["gitterm", "e2b"], default: "gitterm" } } },
          ])
        : new Response("not found", { status: 404 }),
  });
  const saved = {
    url: process.env.GITTERM_SERVER_URL,
    token: process.env.GITTERM_API_TOKEN,
    tty: process.stdin.isTTY,
  };
  process.env.GITTERM_SERVER_URL = server.url.origin;
  delete process.env.GITTERM_API_TOKEN;
  process.stdin.isTTY = true;
  try {
    await inProject(async () => {
      // GitTerm plan, sign in, E2B (not the default), the plan's size.
      answers.push(0, true, 1, "");
      await runSandboxSetup();
      const settings = JSON.parse(await readFile(process.env.GITTERM_SANDBOX_CONFIG!, "utf8"));
      expect(settings.accounts.gitterm).toEqual({ serverUrl: server.url.origin, provider: "e2b" });
      const { loadSandboxSettingsFile, resolveSandboxAccount } = actual;
      const account = await resolveSandboxAccount(loadSandboxSettingsFile()!, "gitterm");
      expect(account).toMatchObject({ ownKey: false, provider: "e2b" });

      // Run again: the default provider, which clears E2B, and a size.
      answers.push(0, true, 0, "small");
      await runSandboxSetup();
      expect(
        JSON.parse(await readFile(process.env.GITTERM_SANDBOX_CONFIG!, "utf8")).accounts.gitterm,
      ).toEqual({ serverUrl: server.url.origin, size: "small" });
    });
  } finally {
    server.stop(true);
    process.stdin.isTTY = saved.tty;
    for (const [name, value] of [
      ["GITTERM_SERVER_URL", saved.url],
      ["GITTERM_API_TOKEN", saved.token],
    ] as const)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
});

test("commands run at once share one sandbox, and the next one reuses it", async () => {
  await inProject(async (checkout) => {
    listed = [];
    woke.length = 0;
    execs.length = 0;
    const run = (command: string) => runCommand({ command: [command], dir: checkout, yes: true });
    await Promise.all([run("npm test"), run("npm run build")]);
    await run("npm run lint");
    expect(woke.filter((call) => call === "create")).toHaveLength(1);
    expect(execs.map((item) => item.command.split("\n").at(-1)).sort()).toEqual([
      "npm run build",
      "npm run lint",
      "npm test",
    ]);
  });
});

/** `inProject` on a Gitterm account whose sandboxes cost `spent.cents` this month. */
async function onGitterm(spent: { cents: number }, run: Parameters<typeof inProject>[0]) {
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      const { pathname } = new URL(request.url);
      const answer = (data: unknown) => Response.json([{ result: { data } }]);
      if (pathname.endsWith("/sandbox.providers"))
        return answer({ providers: ["gitterm"], default: "gitterm" });
      if (pathname.endsWith("/sandbox.spend")) return answer({ usedCents: spent.cents });
      return new Response("not found", { status: 404 });
    },
  });
  const settings = {
    account: "gitterm",
    accounts: { gitterm: { serverUrl: server.url.origin } },
  };
  const token = process.env.GITTERM_API_TOKEN;
  process.env.GITTERM_API_TOKEN = "gt_test";
  try {
    await inProject(run, settings);
  } finally {
    server.stop(true);
    if (token === undefined) delete process.env.GITTERM_API_TOKEN;
    else process.env.GITTERM_API_TOKEN = token;
  }
}

test("'Always' on a Gitterm account stops at the month's limit, which the user can raise", async () => {
  const spent = { cents: 499 };
  await onGitterm(spent, async (checkout, errors) => {
    const run = (extra: object = {}) =>
      runCommand({ command: ["npm test"], dir: checkout, ...extra });
    await run({ everywhere: true });
    await run();
    spent.cents = 500;
    await expect(run()).rejects.toThrow("exit");
    expect(errors.at(-1)).toContain("$5.00 of the $5 you allowed");
    // Only a yes for this one run, not another "always", gets past the limit.
    expect(errors.at(-1)).not.toContain("--always");
    setMonthlyLimit(10);
    await run();
  });
});

test("approving automatic sending covers nothing else, and turning it off takes it back", async () => {
  const spent = { cents: 0 };
  const names = ["PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
  const saved = names.map((name) => [name, process.env[name]] as const);
  await onGitterm(spent, async (checkout, errors) => {
    await writeFile(path.join(checkout, "gitterm"), "");
    process.env.PATH = `${checkout}${path.delimiter}${process.env.PATH}`;
    process.env.CLAUDE_CONFIG_DIR = path.join(checkout, "no-claude");
    process.env.CODEX_HOME = path.join(checkout, "no-codex");
    // Passes here too, so `execs` tells whether it was sent.
    await writeFile(
      path.join(checkout, "package.json"),
      JSON.stringify({ scripts: { test: "node -e 0" } }),
    );
    try {
      const sent = async (extra: object = {}) => {
        execs.length = 0;
        await runCommand({ command: ["npm test"], dir: checkout, ...extra }).catch(() => {});
        return execs.length === 1;
      };
      const automatic = { orLocal: "busy" } as const;
      const before = computerSettings();
      await runSandboxAuto({ state: "on", yes: true, json: true });
      expect(await sent(automatic)).toBe(true);
      // --or-local on anything else doesn't get that approval.
      for (const command of ["true", "npm test; echo done", "npm test && git --version"])
        expect([command, await sent({ ...automatic, command: [command] })]).toEqual([
          command,
          false,
        ]);
      expect(await sent({ json: true })).toBe(false);
      expect(errors.at(-1)).toContain("NEEDS_APPROVAL");
      expect(await questionOf({ dir: checkout }, errors)).toMatchObject({ code: "NEEDS_APPROVAL" });
      spent.cents = 500;
      expect(await sent(automatic)).toBe(false);
      spent.cents = 0;

      await runSandboxAuto({ state: "off", json: true });
      expect(computerSettings()).toEqual(before);
      expect(await sent(automatic)).toBe(false);

      // What the user approved otherwise outlives it.
      approveProject(checkout, "gitterm/@default");
      await runSandboxAuto({ state: "on", yes: true, json: true });
      await runSandboxAuto({ state: "off", json: true });
      expect(await sent()).toBe(true);
    } finally {
      for (const [name, value] of saved)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    }
  });
});
