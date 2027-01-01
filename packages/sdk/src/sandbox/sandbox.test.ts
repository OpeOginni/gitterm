import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MachineOffer } from "../types";
import type { SandboxSettings } from "./config";
import { gunzipSync } from "node:zlib";
import { formatAgentActivity } from "@gitterm/schema/sandbox-name";

/** Built from parts so this file is not itself synced as a private key. */
const KEY_HEADER = (kind: string) => `-----BEGIN ${kind}PRIVATE ` + "KEY-----";

/**
 * Deterministic account-isolation tests. The `e2b` module is replaced by an in-memory
 * provider that scopes sandboxes by API key, like real E2B teams.
 */
class AuthenticationError extends Error {}
class NotFoundError extends Error {}
class CommandExitError extends Error {}
class RateLimitError extends Error {}
class TimeoutError extends Error {}

type FakeSandbox = { id: string; key: string; metadata: Record<string, string>; state: "running" };
const sandboxes = new Map<string, FakeSandbox>();
const VALID_KEYS = new Set(["key-team-1", "key-team-2"]);
let failSetup = false;
const calls: string[] = [];
const templates: string[] = [];

function auth(apiKey: string) {
  calls.push(`auth:${apiKey}`);
  if (!VALID_KEYS.has(apiKey)) throw new AuthenticationError("401 invalid key");
}
function find(id: string, apiKey: string) {
  auth(apiKey);
  const sandbox = sandboxes.get(id);
  if (!sandbox || sandbox.key !== apiKey) throw new NotFoundError("404");
  return sandbox;
}
const info = (sandbox: FakeSandbox) => ({
  sandboxId: sandbox.id,
  state: sandbox.state,
  metadata: sandbox.metadata,
  templateId: "base",
  startedAt: new Date(),
  endAt: new Date(Date.now() + 3_600_000),
});

// Loaded first and put back after, because other test files in this process need the real one.
const realE2b = { ...(await import("e2b")) };
afterAll(() => void mock.module("e2b", () => realE2b));
mock.module("e2b", () => ({
  ...realE2b,
  ApiClient: class {},
  ConnectionConfig: class {},
  SandboxError: class extends Error {},
  AuthenticationError,
  NotFoundError,
  CommandExitError,
  RateLimitError,
  TimeoutError,
  Sandbox: {
    async create(template: string, options: { apiKey: string; metadata: Record<string, string> }) {
      auth(options.apiKey);
      templates.push(template);
      const sandbox: FakeSandbox = {
        id: `sbx${sandboxes.size + 1}`,
        key: options.apiKey,
        metadata: options.metadata,
        state: "running",
      };
      sandboxes.set(sandbox.id, sandbox);
      return {
        sandboxId: sandbox.id,
        commands: {
          run: async () => {
            if (failSetup) throw new Error("setup failed");
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      };
    },
    async getInfo(id: string, options: { apiKey: string }) {
      return info(find(id, options.apiKey));
    },
    async connect(id: string, options: { apiKey: string }) {
      find(id, options.apiKey);
      return {
        commands: {
          run: async (command: string) => ({ exitCode: 0, stdout: `ran ${command}`, stderr: "" }),
        },
      };
    },
    list(options: { apiKey: string; query: { metadata: Record<string, string> } }) {
      auth(options.apiKey);
      let done = false;
      return {
        get hasNext() {
          return !done;
        },
        async nextItems() {
          done = true;
          return [...sandboxes.values()]
            .filter(
              (sandbox) =>
                sandbox.key === options.apiKey &&
                Object.entries(options.query.metadata).every(([k, v]) => sandbox.metadata[k] === v),
            )
            .map(info);
        },
      };
    },
    async kill(id: string, options: { apiKey: string }) {
      find(id, options.apiKey);
      sandboxes.delete(id);
      return true;
    },
  },
}));

const { createSandboxBackend, describeSandboxAccount, machineApproval, resolveSandboxAccount } =
  await import("./config");
const { createSandboxClient } = await import("./client");
const backendModule = await import("./backend");
const { SandboxAccountError } = backendModule;
const { accountHash } = await import("@gitterm/agent-runtime/sandbox/types");
const { SandboxProviderError } = await import("@gitterm/agent-runtime/sandbox/types");
const { createFileSandboxStore } = await import("./store");
const { captureSource, checkoutName, globToRegExp, sourceLimitBytes } = await import("./source");
const { createTarGz } = await import("./tar");

const settings = {
  accounts: {
    personal: { provider: "e2b" as const, apiKey: "key-team-1" },
    // Same provider, same key, different account name.
    alias: { provider: "e2b" as const, apiKey: "key-team-1" },
    work: { provider: "e2b" as const, apiKey: "key-team-2" },
    broken: { provider: "e2b" as const, apiKey: "wrong" },
    empty: { provider: "e2b" as const, apiKey: "" },
    hosted: { serverUrl: "http://127.0.0.1:9", token: "gt_test" },
  },
};

const backendFor = async (account: string) =>
  createSandboxBackend(await resolveSandboxAccount(settings, account));

async function clientFor(account: string) {
  const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
  return createSandboxClient({
    backend: await backendFor(account),
    store,
    limits: { maxSandboxes: 10 },
  });
}

describe("sandbox account isolation", () => {
  test("two credential identities cannot see or operate each other's sandboxes", async () => {
    const personal = await clientFor("personal");
    const work = await clientFor("work");
    const mine = await personal.create({ name: "a", lifetimeMinutes: 10 });
    expect(mine).toMatchObject({ mode: "direct", provider: "e2b", account: "personal" });
    expect(sandboxes.get(mine.id)?.key).toBe("key-team-1");

    // A ref for another account is rejected before any provider call.
    calls.length = 0;
    await expect(work.get(mine)).rejects.toBeInstanceOf(SandboxAccountError);
    expect(calls).toEqual([]);
    // Forging the account name makes the other team's provider answer "not found".
    expect((await work.get({ ...mine, account: "work" })).state).toBe("terminated");
    await expect(work.destroy({ ...mine, account: "work" })).resolves.toMatchObject({
      state: "terminated",
    });
    expect(sandboxes.has(mine.id)).toBe(true);
    expect((await work.list()).map((item) => item.id)).not.toContain(mine.id);
  });

  test("using a sandbox that no longer exists fails as not_found, so job watchers stop", async () => {
    const personal = await clientFor("personal");
    const mine = await personal.create({ name: "gone", lifetimeMinutes: 10 });
    sandboxes.delete(mine.id);
    expect((await personal.get(mine)).state).toBe("terminated");
    await expect(personal.exec(mine, { command: "true" })).rejects.toMatchObject({
      name: "SandboxProviderError",
      code: "not_found",
    });
  });

  test("a different account name on the same provider key is still a different account", async () => {
    const personal = await clientFor("personal");
    const alias = await clientFor("alias");
    const mine = await personal.create({ name: "b", lifetimeMinutes: 10 });
    await expect(alias.get({ ...mine, account: "alias" })).rejects.toThrow(
      /not created by direct account "alias"/,
    );
    expect((await alias.list()).map((item) => item.id)).not.toContain(mine.id);
  });

  test("managed and direct references never cross", async () => {
    const personal = await clientFor("personal");
    const managedRef = {
      mode: "managed" as const,
      provider: "e2b" as const,
      account: "hosted",
      id: "x",
    };
    calls.length = 0;
    await expect(personal.get(managedRef)).rejects.toThrow(/managed account "hosted"/);
    expect(calls).toEqual([]);
  });

  test("invalid credentials fail clearly without switching modes or accounts", async () => {
    const broken = await clientFor("broken");
    const error = await broken.create({ name: "c", lifetimeMinutes: 10 }).catch((e) => e);
    expect(error).toBeInstanceOf(SandboxProviderError);
    expect(error.code).toBe("auth");
    expect(error.message).not.toContain("wrong");
    // Only the selected account's key was tried.
    expect(calls.filter((call) => call.startsWith("auth:") && call !== "auth:wrong")).toEqual([]);
    await expect(backendFor("empty")).rejects.toThrow(
      /"apiKey" is empty.*opencode service set env/,
    );
    await expect(backendFor("missing")).rejects.toThrow(/not configured/);
    await expect(resolveSandboxAccount({ accounts: {} })).rejects.toThrow(/No sandbox accounts/);
  });

  test("an own-key account runs a medium machine unless its settings choose one", async () => {
    const machine = async (config: object) =>
      describeSandboxAccount(
        await resolveSandboxAccount({ apiKey: "k", ...config } as SandboxSettings),
      ).machine;
    const vercel = { provider: "vercel", teamId: "t", projectId: "p" };
    const medium = "4 vCPU, 8 GB memory (medium, the default)";
    for (const config of [
      { provider: "e2b" },
      vercel,
      { provider: "boat" },
      { provider: "instabox", snapshot: "" },
    ])
      expect(await machine(config)).toStartWith(`${medium}.`);
    // What the settings add to the default machine is still named.
    expect(await machine({ provider: "daytona", target: "eu" })).toStartWith(
      `${medium}, 10 GiB disk, in eu.`,
    );
    expect(await machine({ provider: "namespace", arch: "arm64", region: "eu" })).toStartWith(
      `${medium}, arm64, in eu.`,
    );
    expect(await machine({ provider: "computesdk", providerOrder: ["e2b"] })).toStartWith(
      `${medium}, on e2b.`,
    );
    expect(await machine({ provider: "boxd", region: "fra" })).toStartWith(
      "4 vCPU, 16 GB memory (medium, the default), in fra.",
    );

    // A Vercel snapshot has no size of its own, so it starts on the default too.
    expect(await machine({ ...vercel, snapshot: "s" })).toStartWith(
      '4 vCPU, 8 GB memory (medium, the default), from snapshot "s".',
    );

    // Settings that choose a machine are kept.
    expect(await machine({ ...vercel, vcpus: 2 })).toStartWith("2 vCPU, 4 GB memory.");
    // A size with a part missing takes that part from the default.
    expect(await machine({ provider: "daytona", resources: { disk: 5 } })).toStartWith(
      "4 vCPU, 8 GiB memory, 5 GiB disk.",
    );
    // boxd restores a snapshot at the size it was saved at.
    expect(await machine({ provider: "boxd", snapshot: "s" })).toStartWith(
      'The size its snapshot was saved at, from snapshot "s".',
    );
    expect(await machine({ provider: "boat", snapshot: "s" })).toStartWith(
      'The size its snapshot was saved at, from snapshot "s".',
    );
    expect(await machine({ provider: "instabox", gpu: "l4" })).toContain("GPU (l4)");
    // These providers keep their own default.
    expect(await machine({ provider: "modal", tokenId: "i" })).toContain("Modal's default");
    expect(await machine({ provider: "blaxel", workspace: "w" })).toContain("4096 MB");
    expect(await machine({ provider: "exedev" })).toContain("exe.dev's default");

    templates.length = 0;
    const request = { lifetimeMs: 600_000, labels: {}, publicPreviews: false };
    const create = async (config: object) =>
      createSandboxBackend(
        await resolveSandboxAccount({
          provider: "e2b",
          apiKey: "key-team-1",
          ...config,
        } as SandboxSettings),
      ).create(request);
    await create({});
    await create({ template: "mine" });
    expect(templates).toEqual(["brightoginni123/gitterm-sandbox:1", "mine"]);

    // The size reaches the provider's create call.
    const sent: { shape?: unknown; type?: string; from?: string }[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _url: string,
      init: RequestInit,
    ) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 500 });
    }) as never);
    try {
      for (const config of [{}, { vcpus: 2 }, { memoryMb: 16384 }])
        await expect(
          createSandboxBackend(
            await resolveSandboxAccount({ provider: "namespace", apiKey: "k", ...config }),
          ).create(request),
        ).rejects.toThrow();
      // A machine named for one sandbox replaces the account's size.
      const namespace = createSandboxBackend(
        await resolveSandboxAccount({ provider: "namespace", apiKey: "k", vcpus: 2 }),
      );
      await expect(namespace.create({ ...request, machine: "large" })).rejects.toThrow();
      expect(sent.pop()?.shape).toMatchObject({ virtualCpu: 8, memoryMegabytes: 16384 });
      await expect(namespace.create({ ...request, machine: "gpu-h100" })).rejects.toThrow(
        'Namespace has no machine "gpu-h100"',
      );
      // Boat starts a snapshot at its own size when none is sent, so only a chosen size is sent.
      for (const [config, snapshot] of [
        [{}, undefined],
        [{}, "setup"],
        [{ snapshot: "pinned" }, undefined],
        [{ size: "large" }, "setup"],
        [{ size: "large", snapshot: "pinned" }, undefined],
      ] as const)
        await expect(
          createSandboxBackend(
            await resolveSandboxAccount({ provider: "boat", apiKey: "k", ...config }),
          ).create({ ...request, snapshot }),
        ).rejects.toThrow();
    } finally {
      fetchSpy.mockRestore();
    }
    expect(sent.slice(0, 3).map((body) => body.shape)).toMatchObject([
      { virtualCpu: 4, memoryMegabytes: 8192 },
      { virtualCpu: 2, memoryMegabytes: 4096 },
      { virtualCpu: 4, memoryMegabytes: 16384 },
    ]);
    expect(sent.slice(3).map(({ type, from }) => [type, from])).toEqual([
      ["default", undefined],
      [undefined, "setup"],
      [undefined, "pinned"],
      ["large", "setup"],
      ["large", "pinned"],
    ]);
  });

  test("an own key needs no Gitterm login", async () => {
    const saved = { token: process.env.GITTERM_API_TOKEN, home: process.env.HOME };
    delete process.env.GITTERM_API_TOKEN;
    process.env.HOME = await mkdtemp(path.join(tmpdir(), "gitterm-nohome-"));
    try {
      const personal = await clientFor("personal");
      const created = await personal.create({ name: "d", lifetimeMinutes: 10 });
      expect(created.mode).toBe("direct");
      const account = await resolveSandboxAccount(settings, "personal");
      expect(describeSandboxAccount(account)).toMatchObject({
        mode: "direct",
        credentialSource: "apiKey setting",
        credentialPresent: true,
      });
      expect(JSON.stringify(describeSandboxAccount(account))).not.toContain("key-team-1");
      // One account inline, named after its provider.
      const inline = await resolveSandboxAccount({
        provider: "e2b",
        apiKey: "key-team-1",
        maxSourceMiB: 512,
      });
      expect(inline).toMatchObject({ name: "e2b", provider: "e2b", ownKey: true });
      expect(inline.config).not.toHaveProperty("maxSourceMiB");
      // `{env:VAR}` and `{file:path}` work as in OpenCode config.
      process.env.GITTERM_TEST_E2B_KEY = "key-team-1";
      const keyFile = path.join(process.env.HOME!, "e2b-key");
      await writeFile(keyFile, "key-team-2\n");
      for (const [apiKey, source] of [
        ["{env:GITTERM_TEST_E2B_KEY}", "environment variable GITTERM_TEST_E2B_KEY"],
        [`{file:${keyFile}}`, `file ${keyFile}`],
      ]) {
        const referenced = await resolveSandboxAccount({ provider: "e2b", apiKey });
        expect(describeSandboxAccount(referenced)).toMatchObject({
          credentialSource: source,
          credentialPresent: true,
        });
        expect((await createSandboxBackend(referenced).list()).length).toBeGreaterThanOrEqual(0);
      }
      delete process.env.GITTERM_TEST_E2B_KEY;
    } finally {
      process.env.GITTERM_API_TOKEN = saved.token;
      process.env.HOME = saved.home;
    }
  });

  test("a sandbox is deleted when setup fails after the provider created it", async () => {
    const before = new Set(sandboxes.keys());
    failSetup = true;
    try {
      const work = await clientFor("work");
      await expect(work.create({ name: "g", lifetimeMinutes: 10 })).rejects.toThrow(
        /prepare the sandbox/,
      );
    } finally {
      failSetup = false;
    }
    expect([...sandboxes.keys()].filter((id) => !before.has(id))).toEqual([]);
  });

  test("limits cap concurrency and lifetime", async () => {
    const work = createSandboxClient({
      backend: await backendFor("work"),
      store: createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-"))),
      limits: { maxSandboxes: 1, maxLifetimeMinutes: 15 },
    });
    await expect(work.create({ name: "e", lifetimeMinutes: 16 })).rejects.toThrow(/approved limit/);
    for (const item of await work.list()) await work.destroy(item);
    await work.create({ name: "e", lifetimeMinutes: 15 });
    await expect(work.create({ name: "f", lifetimeMinutes: 5 })).rejects.toThrow(
      /approved limit is 1/,
    );
  });
});

describe("GitTerm accounts", () => {
  /** A GitTerm server that answers only `sandbox.providers`. */
  async function withServer(
    offered: { providers: string[]; default: string | null },
    run: (serverUrl: string) => Promise<void>,
  ) {
    const server = Bun.serve({
      port: 0,
      fetch: () => Response.json([{ result: { data: offered } }]),
    });
    try {
      await run(`http://127.0.0.1:${server.port}`);
    } finally {
      server.stop(true);
    }
  }

  test("an account without a key uses the server's default provider", async () => {
    await withServer({ providers: ["daytona", "e2b"], default: "daytona" }, async (serverUrl) => {
      const account = await resolveSandboxAccount({ serverUrl, token: "gt_test", size: "large" });
      expect(account).toMatchObject({ name: "gitterm", provider: "daytona", ownKey: false });
      expect(describeSandboxAccount(account).chargedTo).toContain("Gitterm account");
    });
  });

  test("a provider the server doesn't offer points at the forgotten key", async () => {
    await withServer({ providers: ["gitterm"], default: "gitterm" }, async (serverUrl) => {
      await expect(
        resolveSandboxAccount({ provider: "e2b", serverUrl, token: "gt_test" }),
      ).rejects.toThrow(/doesn't offer E2B .* add "apiKey" to sandbox account "e2b"/);
    });
  });

  test("several providers and no default asks for one", async () => {
    await withServer({ providers: ["daytona", "e2b"], default: null }, async (serverUrl) => {
      await expect(resolveSandboxAccount({ serverUrl, token: "gt_test" })).rejects.toThrow(
        /daytona, e2b sandboxes and no default. Set "provider"/,
      );
    });
  });
});

describe("providers without labels or expiry", () => {
  const { createDirectSandboxBackend } = backendModule;
  const fakeTransport = (provider: "boat" | "exedev", expiry: "archive" | "none") => {
    const boxes = new Map<string, Record<string, string>>();
    return {
      provider,
      home: "/home/user",
      capabilities: {
        expiry,
        previews: "private" as const,
        pause: "stateful" as const,
        maxLifetimeMs: 86_400_000,
        snapshots: "none" as const,
      },
      async create(input: { labels: Record<string, string> }) {
        // Like Boat and exe.dev: only a hash of the account survives, in the name.
        const id = `box${boxes.size}`;
        boxes.set(id, {
          gitterm_account_hash: accountHash(input.labels.gitterm_account!),
          gitterm_workload: "sandbox",
        });
        return {
          id,
          state: "running" as const,
          labels: boxes.get(id)!,
          startedAt: null,
          expiresAt: null,
        };
      },
      async info(id: string) {
        const labels = boxes.get(id);
        return labels
          ? { id, state: "running" as const, labels, startedAt: null, expiresAt: null }
          : { id, state: "terminated" as const, labels: {}, startedAt: null, expiresAt: null };
      },
      async list() {
        return [];
      },
      async destroy(id: string) {
        boxes.delete(id);
      },
      pause: async () => {},
      resume: async () => {},
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      writeFile: async () => {},
      readFile: async () => new Uint8Array(),
      preview: async () => ({ url: "https://x", headers: {} }),
    };
  };

  test("ownership survives as a hashed account name", async () => {
    const transport = fakeTransport("boat", "archive");
    const mine = createDirectSandboxBackend({ account: "personal", transport });
    const other = createDirectSandboxBackend({ account: "work", transport });
    const created = await mine.create({
      name: "x",
      lifetimeMs: 600_000,
      labels: {},
      publicPreviews: false,
    });
    expect((await mine.get(created.id)).state).toBe("running");
    await expect(other.get(created.id)).rejects.toThrow(/not created by direct account "work"/);
  });

  test("a provider that never deletes sandboxes needs explicit consent", async () => {
    const transport = fakeTransport("exedev", "none");
    const refused = createDirectSandboxBackend({ account: "personal", transport });
    await expect(
      refused.create({ name: "x", lifetimeMs: 600_000, labels: {}, publicPreviews: false }),
    ).rejects.toThrow(/allowUnboundedLifetime/);
    const allowed = createDirectSandboxBackend({
      account: "personal",
      transport,
      allowUnboundedLifetime: true,
    });
    expect(
      (await allowed.create({ name: "x", lifetimeMs: 600_000, labels: {}, publicPreviews: false }))
        .state,
    ).toBe("running");
  });
});

describe("paused direct sandboxes", () => {
  const { createDirectSandboxBackend } = backendModule;
  function transport(provider: "e2b" | "vercel", expiresAt: string) {
    const box = { state: "running" as "running" | "paused" | "terminated", destroyed: 0 };
    const labels = { gitterm_account: "personal", gitterm_workload: "sandbox" };
    const info = () => ({ id: "sbx", state: box.state, labels, startedAt: null, expiresAt });
    return {
      box,
      transport: {
        provider,
        home: "/home/user",
        capabilities: {
          expiry: "hard" as const,
          previews: "private" as const,
          pause: "stateful" as const,
          maxLifetimeMs: 86_400_000,
          snapshots: "none" as const,
        },
        info: async () => info(),
        list: async () => [info()],
        destroy: async () => {
          box.destroyed++;
          box.state = "terminated";
        },
        pause: async () => {
          box.state = "paused";
        },
        resume: async () => {
          box.state = "running";
        },
      } as unknown as Parameters<typeof createDirectSandboxBackend>[0]["transport"],
    };
  }
  const later = () => new Date(Date.now() + 600_000).toISOString();
  const earlier = () => new Date(Date.now() - 1_000).toISOString();

  test("pause and resume within the lifetime", async () => {
    const { box, transport: t } = transport("e2b", later());
    const backend = createDirectSandboxBackend({ account: "personal", transport: t });
    await backend.pause!("sbx");
    expect((await backend.get("sbx")).state).toBe("paused");
    await backend.resume!("sbx");
    expect(box.state).toBe("running");
  });

  test("a sandbox paused past its lifetime is deleted, not resumed", async () => {
    const { box, transport: t } = transport("e2b", earlier());
    const backend = createDirectSandboxBackend({ account: "personal", transport: t });
    box.state = "paused";
    await expect(backend.resume!("sbx")).rejects.toThrow(/lifetime limit/);
    expect((await backend.list())[0]!.state).toBe("terminated");
    expect(box.destroyed).toBe(1);
  });

  test("direct Vercel sandboxes cannot pause: stopping discards them", () => {
    const backend = createDirectSandboxBackend({
      account: "personal",
      transport: transport("vercel", later()).transport,
    });
    expect(backend.pause).toBeUndefined();
  });
});

describe("verified direct sandboxes", () => {
  const { createDirectSandboxBackend } = backendModule;
  type Transport = Parameters<typeof createDirectSandboxBackend>[0]["transport"];

  /** One sandbox of account "personal", counting how often the provider is asked about it. */
  function setup(lifetimeMs = 600_000) {
    const box = {
      state: "running" as "running" | "paused" | "terminated",
      expiresAt: new Date(Date.now() + lifetimeMs).toISOString(),
      infos: 0,
      runs: 0,
    };
    const info = () => ({
      id: "sbx",
      state: box.state,
      labels: { gitterm_account: "personal", gitterm_workload: "sandbox" },
      startedAt: null,
      expiresAt: box.expiresAt,
    });
    const operation = async () => {
      box.runs++;
      if (box.state === "terminated") throw new SandboxProviderError("provider", "HTTP 500");
      if (box.state === "paused") throw new SandboxProviderError("provider", "It is paused");
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const transport = {
      provider: "e2b",
      home: "/home/user",
      capabilities: { expiry: "hard", previews: "private", pause: "stateful", snapshots: "none" },
      create: async () => info(),
      info: async () => {
        box.infos++;
        return info();
      },
      list: async () => [info()],
      destroy: async () => {
        box.state = "terminated";
      },
      pause: async () => {
        box.state = "paused";
      },
      resume: async () => {
        box.state = "running";
      },
      run: operation,
      writeFile: operation,
      readFile: operation,
      preview: operation,
    } as unknown as Transport;
    return {
      box,
      transport,
      backend: createDirectSandboxBackend({ account: "personal", transport }),
    };
  }
  const request = { lifetimeMs: 600_000, labels: {}, publicPreviews: false };

  test("a created sandbox is used without asking the provider before each call", async () => {
    const { box, backend } = setup();
    await backend.create(request);
    await backend.run("sbx", "true");
    await backend.writeFile("sbx", "/f", new Uint8Array());
    await backend.readFile("sbx", "/f");
    await backend.preview("sbx", 3000);
    expect(box.infos).toBe(0);
    // Reading the sandbox always asks.
    await backend.get("sbx");
    expect(box.infos).toBe(1);
  });

  test("one account's check never covers another account", async () => {
    const { transport, backend, box } = setup();
    await backend.create(request);
    const other = createDirectSandboxBackend({ account: "work", transport });
    for (const attempt of [
      () => other.run("sbx", "true"),
      () => other.run("sbx", "true"),
      () => other.writeFile("sbx", "/f", new Uint8Array()),
      () => other.readFile("sbx", "/f"),
      () => other.preview("sbx", 3000),
      () => other.pause!("sbx"),
      () => other.destroy("sbx"),
    ])
      await expect(attempt()).rejects.toBeInstanceOf(SandboxAccountError);
    expect(box).toMatchObject({ runs: 0, state: "running" });
    // Listed by a provider that ignores the label filter, it is still not usable.
    await other.list();
    await expect(other.run("sbx", "true")).rejects.toBeInstanceOf(SandboxAccountError);
  });

  test("the check lapses after a minute and at the sandbox's expiry", async () => {
    const { box, backend } = setup(90_000);
    const start = Date.now();
    const clock = spyOn(Date, "now");
    try {
      clock.mockReturnValue(start);
      await backend.create(request);
      clock.mockReturnValue(start + 59_000);
      await backend.run("sbx", "true");
      expect(box.infos).toBe(0);
      clock.mockReturnValue(start + 60_000);
      await backend.run("sbx", "true");
      expect(box.infos).toBe(1);
      // Checked 30 s ago, but past its lifetime: the provider is asked, and it is gone.
      box.state = "terminated";
      clock.mockReturnValue(start + 90_001);
      await expect(backend.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
      expect(box.runs).toBe(2);
    } finally {
      clock.mockRestore();
    }
  });

  test("a sandbox that ended since the check fails as not_found, and other errors stand", async () => {
    const { box, backend } = setup();
    await backend.create(request);
    box.state = "paused";
    await expect(backend.run("sbx", "true")).rejects.toThrow("It is paused");
    // The failure dropped the check, so the next call asks first.
    const asked = box.infos;
    box.state = "running";
    await backend.run("sbx", "true");
    expect(box.infos).toBe(asked + 1);
    box.state = "terminated";
    await expect(backend.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
  });

  test("pausing, resuming and destroying drop the check", async () => {
    const { box, backend } = setup();
    await backend.create(request);
    await backend.pause!("sbx");
    await backend.resume!("sbx");
    const asked = box.infos;
    await backend.run("sbx", "true");
    expect(box.infos).toBe(asked + 1);
    await backend.destroy("sbx");
    await expect(backend.run("sbx", "true")).rejects.toMatchObject({ code: "not_found" });
    expect(box.runs).toBe(1);
  });
});

describe("large managed uploads", () => {
  const CHUNK = 6 * 1024 * 1024;
  function setup(failOn?: string) {
    const files = new Map<string, Uint8Array>();
    const commands: string[] = [];
    let active = 0;
    let peak = 0;
    const client = {
      sandboxes: {
        writeFile: async (_id: string, file: string, data: Uint8Array) => {
          peak = Math.max(peak, ++active);
          // Later parts finish first.
          await Bun.sleep(file.endsWith("0") ? 20 : 5);
          active--;
          if (file === failOn) throw new Error("upload refused");
          files.set(file, data);
        },
        run: async (_id: string, command: string) => {
          commands.push(command);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    } as unknown as Parameters<typeof backendModule.createManagedSandboxBackend>[0]["client"];
    const backend = backendModule.createManagedSandboxBackend({
      account: "hosted",
      provider: "e2b",
      client,
    });
    return { backend, files, commands, peak: () => peak };
  }
  const data = new Uint8Array(CHUNK * 5 + 10);
  for (let index = 0; index < 6; index++) data[index * CHUNK] = index + 1;
  const parts = Array.from({ length: 6 }, (_, index) => `'/a.part${index}'`).join(" ");

  test("go up four chunks at a time and are joined in order", async () => {
    const { backend, files, commands, peak } = setup();
    await backend.writeFile("sbx", "/a", data);
    expect(peak()).toBe(4);
    expect(
      Array.from({ length: 6 }, (_, index) => {
        const part = files.get(`/a.part${index}`)!;
        return [part[0], part.byteLength];
      }),
    ).toEqual([1, 2, 3, 4, 5, 6].map((mark) => [mark, mark === 6 ? 10 : CHUNK]));
    expect(commands).toEqual([`cat ${parts} > '/a' && rm -f ${parts}`]);
  });

  test("a failed chunk fails the upload and removes the others", async () => {
    const { backend, files, commands } = setup("/a.part1");
    await expect(backend.writeFile("sbx", "/a", data)).rejects.toThrow("upload refused");
    expect(commands).toEqual([`rm -f ${parts}`]);
    // Nothing is still uploading after the parts were removed.
    const uploaded = files.size;
    await Bun.sleep(40);
    expect(files.size).toBe(uploaded);
  });
});

describe("paused managed sandboxes", () => {
  async function pausedClient(pause: "stateful" | "state-losing") {
    const identity = { mode: "managed" as const, provider: "e2b" as const, account: "hosted" };
    const sandbox = { state: "paused" as "paused" | "running", resumes: 0 };
    const backend = {
      identity,
      home: "/home/user",
      capabilities: { expiry: "idle" as const, previews: "private" as const, pause },
      get: async (id: string) => ({
        ...identity,
        id,
        state: sandbox.state,
        name: "s",
        createdAt: null,
        expiresAt: null,
        labels: {},
      }),
      pause: async () => {
        sandbox.state = "paused";
      },
      resume: async () => {
        sandbox.resumes++;
        sandbox.state = "running";
      },
    } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
    const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
    const client = createSandboxClient({ backend, store });
    const ref = { ...identity, id: "sbx1" };
    await store.put({
      ...ref,
      name: "s",
      purpose: "",
      project: null,
      sessionId: null,
      state: "paused",
      publicPreviews: false,
      createdAt: new Date().toISOString(),
      expiresAt: null,
      snapshot: { id: "snap", digest: "d", root: "/r", syncedAt: new Date().toISOString() },
      jobs: {},
      previews: {},
      updatedAt: new Date().toISOString(),
    });
    return { client, ref, sandbox, store };
  }

  test("are resumed on use instead of asking the agent to resume them", async () => {
    const { client, ref, sandbox } = await pausedClient("stateful");
    // Reaching the job lookup means the sandbox was resumed and accepted as running.
    await expect(client.job(ref, "missing")).rejects.toThrow(/Unknown job missing/);
    expect(sandbox.resumes).toBe(1);
  });

  test("a provider that discards files on pause asks for a new sync", async () => {
    const { client, ref, sandbox, store } = await pausedClient("state-losing");
    await expect(client.job(ref, "missing")).rejects.toThrow(/Sync again/);
    expect(sandbox.resumes).toBe(1);
    expect((await store.get(ref))?.snapshot).toBeNull();
  });

  test("pause stops a running sandbox and keeps its files", async () => {
    const { client, ref } = await pausedClient("stateful");
    await client.resume(ref);
    const paused = await client.pause(ref);
    expect(paused.state).toBe("paused");
    expect(paused.snapshot).not.toBeNull();
  });

  test("a provider that discards files on pause is not paused on request", async () => {
    const { client, ref, sandbox } = await pausedClient("state-losing");
    await client.resume(ref);
    expect(client.canPause).toBe(false);
    await expect(client.pause(ref)).rejects.toThrow(/cannot be paused/);
    expect(sandbox.state).toBe("running");
  });

  test("an explicit resume also forgets files the provider discarded", async () => {
    const { client, ref, store } = await pausedClient("state-losing");
    expect((await client.resume(ref)).snapshot).toBeNull();
    expect((await store.get(ref))?.snapshot).toBeNull();
  });
});

test("create checks the sandbox limit before creating anything", async () => {
  const identity = { mode: "managed" as const, provider: "gitterm" as const, account: "a" };
  const calls: string[] = [];
  const info = (id: string) => ({
    ...identity,
    id,
    state: "running",
    name: "s",
    createdAt: null,
    expiresAt: null,
    labels: {},
  });
  let live = 1;
  let repo: string | undefined;
  const backend = {
    identity,
    home: "/home/user",
    capabilities: { expiry: "hard", previews: "either", pause: "stateful" },
    list: async () => {
      calls.push("list");
      return Array.from({ length: live }, (_, index) => info(`old${index}`));
    },
    create: async (input: { labels: Record<string, string> }) => {
      calls.push("create");
      repo = input.labels.gitterm_repo;
      return info("sbx1");
    },
    run: async (_id: string, command: string) => {
      calls.push(command);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
  const project = path.join(await mkdtemp(path.join(tmpdir(), "gitterm-create-")), "my-app");
  await mkdir(project);
  try {
    const store = createFileSandboxStore(path.join(path.dirname(project), "store"));
    const client = createSandboxClient({ backend, store, limits: { maxSandboxes: 2 } });
    await client.create({ project });
    expect(calls).toEqual(["list", "create", "mkdir -p '/home/user/project'"]);
    expect(repo).toBe("my-app");
    calls.length = 0;
    live = 2;
    await expect(client.create({ project })).rejects.toThrow(/approved limit is 2/);
    expect(calls).toEqual(["list"]);
  } finally {
    await rm(path.dirname(project), { recursive: true, force: true });
  }
});

test("a preview server is stopped with its sandbox, not at the job limit", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const identity = { mode: "direct" as const, provider: "e2b" as const, account: "a" };
  const runs: string[] = [];
  const backend = {
    identity,
    home: "/home/user",
    capabilities: {
      expiry: "hard" as const,
      previews: "either" as const,
      pause: "stateful" as const,
    },
    get: async (id: string) => ({
      ...identity,
      id,
      state: "running",
      name: "s",
      createdAt: null,
      expiresAt: null,
      labels: {},
    }),
    run: async (_id: string, command: string) => {
      runs.push(command);
      return { exitCode: 0, stdout: "started", stderr: "" };
    },
    writeFile: async () => {},
    readFile: async () => new Uint8Array(),
    preview: async () => ({ url: `http://localhost:${server.port}/`, headers: {} }),
  } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
  const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
  const ref = { ...identity, id: "sbx1" };
  const now = Date.now();
  await store.put({
    ...ref,
    name: "s",
    purpose: "",
    project: null,
    sessionId: null,
    state: "running",
    publicPreviews: false,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 120 * 60_000).toISOString(),
    snapshot: null,
    jobs: {},
    previews: {},
    updatedAt: new Date(now).toISOString(),
  });
  try {
    const client = createSandboxClient({ backend, store, limits: { maxJobMinutes: 30 } });
    const preview = await client.preview(ref, { port: 3000, command: "bun run dev" });
    const minutes = (await store.get(ref))!.jobs[preview.jobId!]!.timeoutMs / 60_000;
    expect(minutes).toBeGreaterThan(119);
    expect(minutes).toBeLessThanOrEqual(120);
    // Ordinary jobs keep the job limit.
    await expect(client.exec(ref, { command: "x", timeoutMinutes: 60 })).rejects.toThrow(
      /30 minutes/,
    );
  } finally {
    server.stop(true);
  }
});

test("a starting sandbox and a starting server are noticed within a second", async () => {
  let requests = 0;
  // Not listening for the first two checks, as a provider's edge reports it.
  const server = Bun.serve({
    port: 0,
    fetch: () => new Response("", { status: ++requests <= 2 ? 502 : 200 }),
  });
  const identity = { mode: "direct" as const, provider: "boat" as const, account: "a" };
  let reads = 0;
  const backend = {
    identity,
    home: "/home/user",
    capabilities: { expiry: "hard", previews: "private", pause: "stateful" },
    get: async (id: string) => ({
      ...identity,
      id,
      state: ++reads <= 2 ? "pending" : "running",
      name: "s",
      createdAt: null,
      expiresAt: null,
      labels: {},
    }),
    preview: async () => ({ url: `http://localhost:${server.port}/`, headers: {} }),
  } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
  const directory = await mkdtemp(path.join(tmpdir(), "gitterm-store-"));
  try {
    const client = createSandboxClient({ backend, store: createFileSandboxStore(directory) });
    const started = performance.now();
    const preview = await client.preview({ ...identity, id: "sbx1" }, { port: 3000 });
    // 200 + 400 ms for the sandbox and 150 + 300 ms for the server; fixed 1 s waits took 4 s.
    expect(performance.now() - started).toBeLessThan(2_500);
    expect(preview.ready).toBe(true);
    expect(reads).toBe(3);
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true });
  }
});

describe("preview visibility", () => {
  async function previewOn(
    previews: "private" | "either",
    publicPreviews: boolean,
    viaGitterm = false,
  ) {
    const asked: unknown[] = [];
    const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
    const gittermUrl = viaGitterm ? `http://127.0.0.1:${server.port}/gitterm` : undefined;
    const identity = { mode: "direct" as const, provider: "boat" as const, account: "a" };
    const backend = {
      identity,
      home: "/home/user",
      capabilities: { expiry: "hard" as const, previews, pause: "stateful" as const },
      get: async (id: string) => ({
        ...identity,
        id,
        state: "running",
        name: "s",
        createdAt: null,
        expiresAt: null,
        labels: {},
      }),
      preview: async (_id: string, _port: number, options: unknown) => {
        asked.push(options);
        return { url: `http://localhost:${server.port}/`, headers: { token: "t" }, gittermUrl };
      },
    } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
    const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
    const ref = { ...identity, id: "sbx1" };
    await store.put({
      ...ref,
      name: "s",
      purpose: "",
      project: null,
      sessionId: null,
      state: "running",
      publicPreviews,
      createdAt: new Date().toISOString(),
      expiresAt: null,
      snapshot: null,
      jobs: {},
      previews: {},
      updatedAt: new Date().toISOString(),
    });
    try {
      const preview = await createSandboxClient({ backend, store }).preview(ref, { port: 3000 });
      const stored = (await store.get(ref))!.previews["3000"]!;
      return gittermUrl
        ? { preview, stored, asked }
        : { reported: preview.public, stored: stored.public };
    } finally {
      server.stop(true);
    }
  }

  test("a provider without a public mode never reports a preview as public", async () => {
    expect(await previewOn("private", true)).toEqual({ reported: false, stored: false });
  });

  test("a preview served by Gitterm is the URL to open; direct access stays for proxies", async () => {
    const { preview, stored, asked } = (await previewOn("either", true, true)) as {
      preview: Awaited<ReturnType<ReturnType<typeof createSandboxClient>["preview"]>>;
      stored: { url: string; viaGitterm?: boolean };
      asked: unknown[];
    };
    expect(asked).toEqual([{ public: true }]);
    expect(preview).toMatchObject({
      public: true,
      viaGitterm: true,
      access: { headers: { token: "t" } },
    });
    expect(preview.url).toEndWith("/gitterm");
    expect(preview.access.url).toStartWith("http://localhost:");
    expect(stored.url).toBe(preview.url);
    expect(stored.viaGitterm).toBe(true);
  });

  test("a provider that can do either follows the sandbox's choice", async () => {
    expect(await previewOn("either", true)).toEqual({ reported: true, stored: true });
    expect(await previewOn("either", false)).toEqual({ reported: false, stored: false });
  });
});

test("a preview keeps its name until a new one replaces it or a blank one removes it", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const identity = { mode: "direct" as const, provider: "boat" as const, account: "a" };
  const backend = {
    identity,
    home: "/home/user",
    capabilities: { expiry: "hard" as const, previews: "private", pause: "stateful" as const },
    get: async (id: string) => ({
      ...identity,
      id,
      state: "running",
      name: "s",
      createdAt: null,
      expiresAt: null,
      labels: {},
    }),
    preview: async () => ({ url: `http://localhost:${server.port}/`, headers: {} }),
  } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
  const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
  const ref = { ...identity, id: "sbx1" };
  await store.put({
    ...ref,
    name: "s",
    purpose: "",
    project: null,
    sessionId: null,
    state: "running",
    publicPreviews: false,
    createdAt: new Date().toISOString(),
    expiresAt: null,
    snapshot: null,
    jobs: {},
    previews: {},
    updatedAt: new Date().toISOString(),
  });
  const client = createSandboxClient({ backend, store });
  const nameAfter = async (input: { name?: string }) => {
    await client.preview(ref, { port: 3000, ...input });
    return (await store.get(ref))!.previews["3000"]!.name;
  };
  try {
    expect(await nameAfter({})).toBeUndefined();
    expect(await nameAfter({ name: "  Web app  " })).toBe("Web app");
    expect(await nameAfter({})).toBe("Web app");
    expect(await nameAfter({ name: "Storybook" })).toBe("Storybook");
    expect(await nameAfter({ name: "x".repeat(60) })).toBe("x".repeat(40));
    expect(await nameAfter({ name: "   " })).toBeUndefined();
    expect("name" in (await store.get(ref))!.previews["3000"]!).toBe(false);
  } finally {
    server.stop(true);
  }
});

describe("source snapshots", () => {
  test("sync limit defaults to 100 MiB and accepts only whole MiB from 1 to 1024", () => {
    expect(sourceLimitBytes()).toBe(104857600);
    expect(sourceLimitBytes(512)).toBe(536870912);
    expect(sourceLimitBytes(1)).toBe(1024 * 1024);
    expect(sourceLimitBytes(1024)).toBe(1024 * 1024 * 1024);
    for (const invalid of [0, -1, 1.5, NaN, Infinity, 1025, "512", null])
      expect(() => sourceLimitBytes(invalid as number)).toThrow(/maxSourceMiB/);
  });

  test("a checkout over the limit is refused until the user raises it", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "pipe" });
      const file = path.join(repo, "large.dat");
      const bytes = 101 * 1024 * 1024;
      await writeFile(file, "");
      await truncate(file, bytes);
      await expect(captureSource(repo)).rejects.toThrow(
        /100 MiB sandbox sync limit.*raise "maxSourceMiB".*up to 1024 MiB/,
      );
      const { snapshot } = await captureSource(repo, { maxBytes: sourceLimitBytes(512) });
      expect(snapshot.bytes).toBe(bytes);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("many files keep their byte order, and only files before the limit are read", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "pipe" });
      const names = Array.from({ length: 60 }, (_, index) => `f${index}.txt`);
      names.push("Z.txt", "é.txt", "a b.txt");
      for (const name of names) await writeFile(path.join(repo, name), `content of ${name}`);
      const { snapshot, archive } = await captureSource(repo);
      const sorted = names.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      expect(snapshot.files.map((file) => file.path)).toEqual(sorted);
      for (const file of snapshot.files)
        expect(file.sha256).toBe(sha256(`content of ${file.path}`));
      const tar = gunzipSync(archive).toString();
      const positions = sorted.map((name) => tar.indexOf(`content of ${name}\0`));
      expect(positions).toEqual(positions.toSorted((a, b) => a - b));
      expect(positions[0]).toBeGreaterThan(0);

      // A key file is left out, so its size doesn't count towards the limit.
      const key = `${KEY_HEADER("")}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n`;
      await writeFile(path.join(repo, "0-key.txt"), key);
      const limited = await captureSource(repo, { maxBytes: snapshot.bytes });
      expect(limited.snapshot.digest).toBe(snapshot.digest);
      expect(limited.snapshot.bytes).toBe(snapshot.bytes);
      await expect(captureSource(repo, { maxBytes: snapshot.bytes - 1 })).rejects.toThrow(
        /sandbox sync limit/,
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("an unresolved merge conflict is refused", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      const file = path.join(repo, "a.txt");
      const commit = async (text: string) => {
        await writeFile(file, text);
        gitAt(repo, "add", ".");
        gitAt(repo, "commit", "-qm", text);
      };
      gitAt(repo, "init", "-q", "-b", "main");
      await commit("base");
      gitAt(repo, "checkout", "-qb", "side");
      await commit("side");
      gitAt(repo, "checkout", "-q", "main");
      await commit("main");
      expect(() => gitAt(repo, "merge", "side")).toThrow();
      await expect(captureSource(repo)).rejects.toThrow(/Resolve merge conflicts/);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("glob exclusions", () => {
    expect(globToRegExp("*.log").test("a/b/build.log")).toBe(true);
    expect(globToRegExp("fixtures/**").test("fixtures/x/y")).toBe(true);
    expect(globToRegExp("fixtures/*").test("fixtures/x/y")).toBe(false);
  });

  test("captures deletions, binaries, executables, and excludes secrets", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      await writeFile(path.join(repo, "keep.txt"), "keep\n");
      await writeFile(path.join(repo, "gone.txt"), "gone\n");
      git("add", ".");
      git("commit", "-qm", "init");
      await rm(path.join(repo, "gone.txt"));
      await writeFile(path.join(repo, "bin.dat"), Buffer.from([0, 255, 1, 254]));
      await writeFile(path.join(repo, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(path.join(repo, "server.pem"), "x");
      await writeFile(
        path.join(repo, "notes.txt"),
        `${KEY_HEADER("OPENSSH ")}\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\n`,
      );
      await writeFile(
        path.join(repo, "service.json"),
        JSON.stringify({
          private_key: `${KEY_HEADER("")}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n`,
        }),
      );
      // A key detector names the header but holds no key.
      await writeFile(
        path.join(repo, "detect.ts"),
        'export const hasKey = (s: string) => s.includes("-----BEGIN PRIVATE KEY-----");\n',
      );
      const { snapshot, archive } = await captureSource(repo, { exclude: ["*.dat"] });
      expect(snapshot.files.map((file) => [file.path, file.kind])).toEqual([
        ["detect.ts", "file"],
        ["keep.txt", "file"],
        ["run.sh", "executable"],
      ]);
      expect(snapshot.deleted).toEqual(["gone.txt"]);
      expect(snapshot.excluded.map((item) => `${item.path}:${item.reason}`).toSorted()).toEqual([
        "bin.dat:excluded by configuration",
        "notes.txt:contains private key material",
        "server.pem:secret-like file name",
        "service.json:contains private key material",
      ]);
      // Same tree, same digest.
      expect((await captureSource(repo, { exclude: ["*.dat"] })).snapshot.digest).toBe(
        snapshot.digest,
      );
      expect(archive.byteLength).toBeGreaterThan(0);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("submodules are skipped and reported, and nothing inside them is uploaded", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      const child = path.join(directory, "child");
      const repo = path.join(directory, "outer");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      const childGit = (...args: string[]) =>
        execFileSync("git", args, { cwd: child, stdio: "pipe" });
      await mkdir(child);
      await mkdir(repo);
      for (const runGit of [childGit, git]) {
        runGit("init", "-q");
        runGit("config", "user.email", "t@example.com");
        runGit("config", "user.name", "T");
      }
      await writeFile(path.join(child, "tracked.txt"), "child\n");
      childGit("add", "tracked.txt");
      childGit("commit", "-qm", "init");
      const childSha = childGit("rev-parse", "HEAD").toString().trim();

      await writeFile(path.join(repo, "keep.txt"), "keep\n");
      git("add", "keep.txt");
      git("-c", "protocol.file.allow=always", "submodule", "add", "../child", "vendor/lib");
      const orphaned = ["orphan/dir", "orphan/file", "orphan/link", "orphan/missing"];
      for (const file of orphaned)
        git("update-index", "--add", "--cacheinfo", `160000,${childSha},${file}`);
      const dirSentinel = "orphan-dir-sentinel";
      const fileSentinel = "orphan-file-sentinel";
      await mkdir(path.join(repo, "orphan/dir"), { recursive: true });
      await writeFile(path.join(repo, "orphan/dir/inside.txt"), dirSentinel);
      await writeFile(path.join(repo, "orphan/file"), fileSentinel);
      await symlink(child, path.join(repo, "orphan/link"), "dir");
      git("commit", "-qm", "init");

      const submodule = path.join(repo, "vendor/lib");
      const childSentinel = "submodule-content-sentinel";
      await writeFile(path.join(submodule, "new.txt"), childSentinel);
      await writeFile(path.join(submodule, ".env"), `TOKEN=${childSentinel}`);
      await writeFile(path.join(submodule, "tracked.txt"), `${childSentinel}\n`);
      execFileSync(
        "git",
        ["-c", "user.email=t@example.com", "-c", "user.name=T", "commit", "-qam", "move"],
        { cwd: submodule, stdio: "pipe" },
      );
      expect(git("ls-files", "--modified", "-z").toString().split("\0")).toContain("vendor/lib");

      const { snapshot, archive } = await captureSource(repo);
      expect(snapshot.files.map((file) => file.path)).toEqual([".gitmodules", "keep.txt"]);
      expect(snapshot.deleted).toEqual([]);
      expect(snapshot.modified).toEqual([]);
      expect(snapshot.untracked).toEqual([]);
      expect(snapshot.excluded).toEqual(
        [...orphaned, "vendor/lib"].map((file) => ({
          path: file,
          reason: "submodule (not synced)",
        })),
      );
      const tar = gunzipSync(archive);
      expect(tar.includes(childSentinel)).toBe(false);
      expect(tar.includes(dirSentinel)).toBe(false);
      expect(tar.includes(fileSentinel)).toBe(false);
      expect((await captureSource(repo)).snapshot.digest).toBe(snapshot.digest);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("an orphaned gitlink without .gitmodules does not change the digest", async () => {
    const repo = await mkdtemp(path.join(tmpdir(), "gitterm-src-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "T");
      await writeFile(path.join(repo, "keep.txt"), "keep\n");
      git("add", "keep.txt");
      git("commit", "-qm", "init");
      const before = (await captureSource(repo)).snapshot;

      const sha = git("rev-parse", "HEAD").toString().trim();
      git("update-index", "--add", "--cacheinfo", `160000,${sha},orphan`);
      await mkdir(path.join(repo, "orphan"));
      const after = (await captureSource(repo)).snapshot;
      expect(after.digest).toBe(before.digest);
      expect(after.files).toEqual(before.files);
      expect(after.excluded).toEqual([{ path: "orphan", reason: "submodule (not synced)" }]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("tar archives extract with the system tar, including long names and binary data", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "gitterm-tar-"));
    try {
      const long = `${"nested/".repeat(20)}file-é.txt`;
      const binary = Buffer.from([0, 1, 2, 255, 254, 10, 13]);
      await writeFile(
        path.join(directory, "a.tgz"),
        createTarGz([
          { path: long, type: "file", data: Buffer.from("long"), executable: false },
          { path: "bin/tool", type: "file", data: binary, executable: true },
          { path: "link", type: "symlink", target: "bin/tool" },
        ]),
      );
      execFileSync("mkdir", ["out"], { cwd: directory });
      execFileSync("tar", ["-xzf", "a.tgz", "-C", "out"], { cwd: directory });
      expect(await readFile(path.join(directory, "out", long), "utf8")).toBe("long");
      expect(Buffer.compare(await readFile(path.join(directory, "out/bin/tool")), binary)).toBe(0);
      expect(await readFile(path.join(directory, "out/link"))).toEqual(binary);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

test("a port can be made public and private again where Gitterm serves previews", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const asked: unknown[] = [];
  const directories: string[] = [];
  const previewBackend = (mode: "direct" | "managed", previews: "private" | "either") => {
    const identity = { mode, provider: "e2b" as const, account: "a" };
    return {
      identity,
      home: "/home/user",
      capabilities: { expiry: "hard" as const, previews, pause: "stateful" as const },
      get: async (id: string) => ({
        ...identity,
        id,
        state: "running",
        name: "s",
        createdAt: null,
        expiresAt: null,
        labels: {},
      }),
      preview: async (_id: string, _port: number, options: unknown) => {
        asked.push(options);
        return { url: `http://localhost:${server.port}/`, headers: {} };
      },
    } as unknown as Parameters<typeof createSandboxClient>[0]["backend"];
  };
  const previewClient = async (mode: "direct" | "managed", previews: "private" | "either") => {
    const backend = previewBackend(mode, previews);
    const directory = await mkdtemp(path.join(tmpdir(), "gitterm-store-"));
    directories.push(directory);
    const store = createFileSandboxStore(directory);
    const ref = { ...backend.identity, id: "sbx1" };
    await store.put({
      ...ref,
      name: "s",
      purpose: "",
      project: null,
      sessionId: null,
      state: "running",
      publicPreviews: false,
      createdAt: new Date().toISOString(),
      expiresAt: null,
      snapshot: null,
      jobs: {},
      previews: {},
      updatedAt: new Date().toISOString(),
    });
    return { client: createSandboxClient({ backend, store }), ref };
  };
  try {
    const managed = await previewClient("managed", "either");
    expect((await managed.client.preview(managed.ref, { port: 3000 })).public).toBe(false);
    expect((await managed.client.preview(managed.ref, { port: 3000, public: true })).public).toBe(
      true,
    );
    expect((await managed.client.preview(managed.ref, { port: 3000 })).public).toBe(true);
    expect((await managed.client.preview(managed.ref, { port: 3000, public: false })).public).toBe(
      false,
    );
    expect(asked).toEqual([
      { public: false },
      { public: true },
      { public: true },
      { public: false },
    ]);

    const direct = await previewClient("direct", "either");
    await expect(direct.client.preview(direct.ref, { port: 3000, public: true })).rejects.toThrow(
      "e2b sets preview access when a sandbox is created. Create a new sandbox with publicPreviews.",
    );
    const closed = await previewClient("managed", "private");
    await expect(closed.client.preview(closed.ref, { port: 3000, public: true })).rejects.toThrow(
      "e2b previews are always private.",
    );
  } finally {
    server.stop(true);
    await Promise.all(
      directories.map((directory) => rm(directory, { recursive: true, force: true })),
    );
  }
});

test("readJobState flags OOM-killed jobs (exit 137 or cgroup oom marker) without flagging cancels or timeouts", async () => {
  const { newJobId, readJobState } = await import("./jobs.js");
  const mockBackend = (files: Record<string, string>) =>
    ({
      run: async () => {
        const lines: string[] = [];
        for (const [key, value] of Object.entries(files)) lines.push(`${key}=${value}`);
        return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
      },
    }) as unknown as Parameters<typeof readJobState>[0];

  expect(
    await readJobState(mockBackend({ exit: "137", oom: "1" }), "sbx", newJobId()),
  ).toMatchObject({
    status: "failed",
    exitCode: 137,
    oomKilled: true,
  });
  expect(await readJobState(mockBackend({ exit: "137" }), "sbx", newJobId())).toMatchObject({
    status: "failed",
    exitCode: 137,
    oomKilled: true,
  });
  const cancelled = await readJobState(
    mockBackend({ exit: "137", cancelled: "1" }),
    "sbx",
    newJobId(),
  );
  expect(cancelled).toMatchObject({ status: "cancelled", exitCode: 137 });
  expect(cancelled?.oomKilled).toBeUndefined();

  const timedOut = await readJobState(
    mockBackend({ exit: "137", timed_out: "1" }),
    "sbx",
    newJobId(),
  );
  expect(timedOut).toMatchObject({ status: "timed_out", exitCode: 137 });
  expect(timedOut?.oomKilled).toBeUndefined();

  const succeeded = await readJobState(mockBackend({ exit: "0", oom: "1" }), "sbx", newJobId());
  expect(succeeded).toMatchObject({ status: "succeeded", exitCode: 0 });
  expect(succeeded?.oomKilled).toBeUndefined();
});

const gitAt = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    cwd,
    stdio: "pipe",
  });
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

describe("sandbox names", () => {
  async function managedClient() {
    const sandbox = {
      id: "sbx1",
      provider: "e2b",
      status: "running",
      deleted: false,
      name: "Run tests",
      createdAt: null,
      expiresAt: null,
      metadata: {},
    };
    const renames: unknown[] = [];
    type Create = { name?: string; activity?: string; metadata?: Record<string, string> };
    const creates: Create[] = [];
    const locked = { value: false };
    const gitterm = {
      sandboxes: {
        get: async () => sandbox,
        list: async () => [],
        create: async (input: Create) => {
          creates.push(input);
          const name = input.name ?? formatAgentActivity(input.activity) ?? "Sandbox";
          return Object.assign(sandbox, { name: name.replace(/[\n\t]+/g, " ").trim() });
        },
        run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
        rename: async (_id: string, input: { name?: string; activity?: string }) => {
          renames.push(input);
          if (locked.value && input.activity) return { ...sandbox, applied: false };
          sandbox.name = input.name ?? input.activity ?? "";
          return { ...sandbox, applied: true };
        },
      },
    } as unknown as Parameters<typeof backendModule.createManagedSandboxBackend>[0]["client"];
    const backend = backendModule.createManagedSandboxBackend({
      account: "hosted",
      provider: "e2b",
      client: gitterm,
    });
    const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
    const client = createSandboxClient({ backend, store });
    const ref = { ...backend.identity, id: "sbx1" };
    return { client, ref, sandbox, renames, creates, store, locked };
  }

  test("an account pinned by a short name takes the machine it stands for, and no other", async () => {
    const offers = [
      { id: "1", key: "medium", vcpus: 4, memoryGb: 8, isDefault: true },
      { id: "2", key: "windows-micro", vcpus: 1, memoryGb: 4, isDefault: false },
      { id: "3", key: "windows-small", vcpus: 2, memoryGb: 8, isDefault: false },
    ];
    const created: (string | undefined)[] = [];
    const backend = backendModule.createManagedSandboxBackend({
      account: "hosted",
      provider: "e2b",
      machine: "windows",
      client: {
        sandboxes: {
          machines: async () => offers,
          create: async ({ machine }: { machine?: string }) => {
            created.push(machine);
            return { id: "sbx", provider: "e2b", status: "running", metadata: {} };
          },
        },
      } as never,
    });
    const request = { lifetimeMs: 600_000, labels: {}, publicPreviews: false };
    await backend.create(request);
    await backend.create({ ...request, machine: "windows-micro" });
    expect(created).toEqual(["windows", "windows-micro"]);
    for (const machine of ["windows-small", "medium", "gone"])
      await expect(backend.create({ ...request, machine })).rejects.toThrow("pinned to windows");
  });

  test("an approval names the machine's size, so a name that moves to another asks again", () => {
    const offer = (key: string, vcpus: number | null, memoryGb: number | null, isDefault = false) =>
      ({ key, vcpus, memoryGb, isDefault }) as MachineOffer;
    const before = [offer("small", 2, 4, true), offer("large", 4, 8), offer("mac-m4", null, null)];
    expect(machineApproval(before, "large")).toBe("large@4vcpu-8gb");
    expect(machineApproval([offer("large", 8, 16)], "large")).toBe("large@8vcpu-16gb");
    expect(machineApproval(before, "small")).toBe("@default");
    expect(machineApproval(before, "mac-m4")).toBe("mac-m4");
    expect(machineApproval([], "large")).toBe("large");
    // An admin can name any machine `default`: that isn't approving the account's default one.
    expect(machineApproval([offer("default", 16, 32)], "default")).toBe("default@16vcpu-32gb");
  });

  test("a snapshot's machine comes from the server, not from this computer's records", async () => {
    const offers = [
      { id: "p-medium", key: "medium", isDefault: true },
      { id: "p-gpu", key: "gpu-t4", isDefault: false },
      // An admin can call any machine this.
      { id: "p-named", key: "default", isDefault: false },
    ];
    const backend = backendModule.createManagedSandboxBackend({
      account: "hosted",
      provider: "e2b",
      client: {
        sandboxes: {
          machines: async () => offers,
          listSnapshots: async () => [
            { id: "gpu", machineProfileId: "p-gpu" },
            { id: "deps", machineProfileId: "p-medium" },
            { id: "named", machineProfileId: "p-named" },
            { id: "retired", machineProfileId: "p-gone" },
            { id: "old", machineProfileId: null },
          ],
        },
      } as never,
    });
    const store = createFileSandboxStore(await mkdtemp(path.join(tmpdir(), "gitterm-store-")));
    const client = createSandboxClient({ backend, store });
    expect(await client.snapshotMachine("gpu")).toBe("gpu-t4");
    expect(await client.snapshotMachine("deps")).toBe("@default");
    expect(await client.snapshotMachine("named")).toBe("default");
    for (const id of ["retired", "old", "missing"])
      expect(await client.snapshotMachine(id)).toBeUndefined();
  });

  test("create keeps the name the server stored", async () => {
    const { client, ref, store } = await managedClient();
    const created = await client.create({ name: "  run\ttests\n" });
    expect(created.name).toBe("run tests");
    expect((await store.get(ref))?.name).toBe("run tests");
  });

  test("create names it after the purpose and labels the repo", async () => {
    const { client, creates } = await managedClient();
    const project = path.join(await mkdtemp(path.join(tmpdir(), "gitterm-name-")), "my-app");
    await mkdir(project);
    const created = await client.create({ project, purpose: "run e2e." });
    expect(created).toMatchObject({ name: "run e2e", repo: "my-app" });
    // Only a name the caller gave is sent as one, so the server locks only that.
    expect(creates[0]).toMatchObject({ name: undefined, activity: "run e2e." });
    expect(creates[0]?.metadata).toMatchObject({ gitterm_repo: "my-app" });
    expect((await client.create({ project })).name).toBe("Sandbox");
    expect((await client.create({})).name).toBe("Sandbox");
    expect(creates[2]?.metadata?.gitterm_repo).toBeUndefined();
    // Blank text would fail the server's validation, so it is left out.
    await client.create({ name: "My box", purpose: "" });
    expect(creates[3]).toMatchObject({ name: "My box", activity: undefined });
    await rm(path.dirname(project), { recursive: true, force: true });
  });

  test("rename reports whether the name changed and stores only the record", async () => {
    const { client, ref, store, locked } = await managedClient();
    await client.get(ref);
    expect(await client.rename(ref, { activity: "debug" })).toMatchObject({
      name: "debug",
      applied: true,
    });
    locked.value = true;
    expect(await client.rename(ref, { activity: "other" })).toMatchObject({
      name: "debug",
      applied: false,
    });
    const stored = await store.get(ref);
    expect(stored?.name).toBe("debug");
    expect(stored && "applied" in stored).toBe(false);
  });

  test("managed sandboxes rename by activity or literal name", async () => {
    const { client, ref, renames, store } = await managedClient();
    expect(client.canRename).toBe(true);
    await client.get(ref);
    const renamed = await client.rename(ref, { activity: "debug flaky e2e" });
    expect(renamed.name).toBe("debug flaky e2e");
    expect((await client.rename(ref, "Release checks")).name).toBe("Release checks");
    expect(renames).toEqual([{ activity: "debug flaky e2e" }, { name: "Release checks" }]);
    expect((await store.get(ref))?.name).toBe("Release checks");
  });

  test("a rename from another client reaches the local record", async () => {
    const { client, ref, sandbox } = await managedClient();
    await client.get(ref);
    sandbox.name = "Renamed in dashboard";
    expect((await client.get(ref)).name).toBe("Renamed in dashboard");
  });

  test("a given name is sent as the name, with the purpose as activity", async () => {
    const { client, creates } = await managedClient();
    await client.create({ name: "Mine", purpose: "run e2e" });
    expect(creates[0]).toMatchObject({ name: "Mine", activity: "run e2e" });
  });

  test("a direct sandbox without a name or purpose is titled by its id", async () => {
    const created = await (await clientFor("personal")).create({ lifetimeMinutes: 10 });
    expect(created.name).toBe(created.id);
  });

  test("a sandbox on another provider is refused before it is renamed", async () => {
    const { client, ref, renames, sandbox } = await managedClient();
    await client.get(ref);
    sandbox.provider = "daytona";
    await expect(client.rename(ref, { activity: "x" })).rejects.toBeInstanceOf(SandboxAccountError);
    expect(renames).toEqual([]);
  });

  test("direct accounts cannot rename", async () => {
    const client = await clientFor("personal");
    expect(client.canRename).toBe(false);
    await expect(
      client.rename({ ...client.identity, id: "sbx1" }, { activity: "x" }),
    ).rejects.toThrow("Renaming sandboxes needs a managed GitTerm account.");
  });

  test("checkoutName prefers origin, then the main checkout's folder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "gitterm-name-"));
    const main = path.join(root, "my-app");
    await mkdir(main);
    gitAt(main, "init", "-q");
    gitAt(main, "commit", "-q", "--allow-empty", "-m", "init");
    gitAt(main, "worktree", "add", "-q", path.join(root, "feature-x"));
    expect(await checkoutName(path.join(root, "feature-x"))).toBe("my-app");
    gitAt(main, "remote", "add", "origin", "git@github.com:owner/gitterm.git");
    expect(await checkoutName(path.join(root, "feature-x"))).toBe("gitterm");
    const plain = path.join(root, "plain-dir");
    await mkdir(plain);
    expect(await checkoutName(plain)).toBe("plain-dir");
    await rm(root, { recursive: true, force: true });
  });
});
