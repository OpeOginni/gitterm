import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { db, eq } from "@gitterm/db";
import { account, user } from "@gitterm/db/schema/auth";
import { agentType, cloudProvider, image } from "@gitterm/db/schema/cloud";
import { githubAppInstallation, gitIntegration } from "@gitterm/db/schema/integrations";
import {
  providerConfig as providerConfigTable,
  providerType,
} from "@gitterm/db/schema/provider-config";
import {
  sandboxSnapshot,
  usageSession,
  workspace,
  workspaceTermination,
} from "@gitterm/db/schema/workspace";
import { SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import { UNLIMITED_ENTITLEMENTS } from "@gitterm/schema/billing";
import { TRPCError } from "@trpc/server";
import type { Context } from "../../context";
import * as billing from "../../billing";
import * as providers from "../../providers";
import { BeforeAgentSetupError, WorkspaceProvisionError } from "../../providers/compute";
import * as agents from "../../service/agents";
import * as providerConfig from "../../service/config/provider-config";
import * as githubConfig from "../../service/github/config";
import * as catalog from "../../service/integrations/catalog";
import * as mcp from "../../service/integrations/mcp";
import * as proxyCache from "../../service/proxy-cache";
import { settleProviderLifecycleEvent } from "../../service/workspace-lifecycle";
import { workspaceRouter } from "./managment";

/**
 * What a create does before the provider is asked for a machine, against a disposable, migrated
 * and seeded local database, with GitHub and the provider faked:
 *   DATABASE_URL=$URL WORKSPACE_DATABASE_TEST_URL=$URL bun test ...
 * GITHUB_LATENCY_MS delays each GitHub response, to time the path.
 */
const testUrl = process.env.WORKSPACE_DATABASE_TEST_URL;
if (testUrl && testUrl !== process.env.DATABASE_URL)
  throw new Error("DATABASE_URL must equal the explicit disposable WORKSPACE_DATABASE_TEST_URL");
const integration = testUrl ? test : test.skip;

const LATENCY_MS = Number(process.env.GITHUB_LATENCY_MS ?? 0);
const HEAD = "a".repeat(40);
const userId = `create-test-${randomUUID()}`;
const installationId = String(Date.now());
const originalFetch = globalThis.fetch;
const mocks: { mockRestore(): void }[] = [];

/** The seeded provider, put back after the suite enabled it with a config of its own. */
let providerBefore: typeof cloudProvider.$inferSelect | undefined;
let configId: string | undefined;

let requests: string[] = [];
let provisioned: Record<string, any>[] = [];
let provisionedAt = 0;
/** Why the provider can't start a machine with this config, when it can't. */
let refuse: (config: Record<string, any>) => Error | undefined = () => undefined;
/** Runs while the provider sets up a machine whose handle is recorded, and while it deletes one. */
let settingUp: (handle: string, config: Record<string, any>) => Promise<unknown> = async () => {};
let terminating: (handle: string) => Promise<unknown> = async () => {};
const terminated: string[] = [];
/** The handle of a refused machine. New for each test: cleanup of an earlier one may still run. */
let broken = "";
let allowed = true;
/** Overrides GitHub's response for a request. */
let github: (request: { method: string; path: string; body: any }) => Response | undefined;
const notFound = () => Response.json({ message: "Not Found" }, { status: 404 });

const caller = () =>
  workspaceRouter.createCaller({ session: { user: { id: userId } } } as unknown as Context);

async function create(input: Record<string, unknown> = {}) {
  const [agent] = await db.select().from(agentType).where(eq(agentType.key, "opencode"));
  const [provider] = await db
    .select()
    .from(cloudProvider)
    .where(eq(cloudProvider.providerKey, "e2b"));
  return caller().createWorkspace({
    agentTypeId: agent!.id,
    cloudProviderId: provider!.id,
    repo: "https://github.com/acme/app",
    persistent: false,
    ...input,
  } as never);
}

/** The provider reports a machine gone, as Compute's event stream and webhooks do. */
const reportGone = (handle: string) =>
  settleProviderLifecycleEvent({
    where: eq(workspace.externalInstanceId, handle),
    kind: "terminated",
    eventDate: new Date(),
  });

const workspaceRow = async (id: string) =>
  (await db.select().from(workspace).where(eq(workspace.id, id)))[0]!;

/** Runs with a kept project snapshot for the repository, which creates start from by default. */
async function withProjectSnapshot(run: (snapshotId: string) => Promise<void>) {
  const [agent] = await db.select().from(agentType).where(eq(agentType.key, "opencode"));
  const [catalogImage] = await db.select().from(image).where(eq(image.agentTypeId, agent!.id));
  const plain = (await create()).workspace;
  const [snapshot] = await db
    .insert(sandboxSnapshot)
    .values({
      userId,
      cloudProviderId: plain.cloudProviderId,
      machineProfileId: plain.machineProfileId,
      imageId: catalogImage!.id,
      label: "acme/app",
      repositoryUrl: plain.repositoryUrl,
      externalSnapshotId: "snap-1",
    })
    .returning();
  provisioned = [];
  try {
    await run(snapshot!.id);
  } finally {
    await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, snapshot!.id));
  }
}

beforeAll(async () => {
  if (!testUrl) return;
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const app = { mode: "app" as const, appId: "1", slug: "gitterm", source: "database" as const };
  const provision = async (config: Record<string, any>) => {
    provisionedAt = performance.now();
    provisioned.push(config);
    const refusal = refuse(config);
    if (refusal) {
      await config.onProvisioned({ externalServiceId: broken });
      await settingUp(broken, config);
      throw refusal;
    }
    const externalServiceId = `sandbox:e2b:${randomUUID()}`;
    await config.onProvisioned({ externalServiceId });
    await settingUp(externalServiceId, config);
    return {
      externalServiceId,
      upstreamUrl: "https://4096-fake.e2b.app",
      domain: "",
      serviceCreatedAt: new Date(),
    };
  };
  mocks.push(
    spyOn(catalog, "integrationPolicy").mockResolvedValue({
      enabled: true,
      allowPersonal: true,
      allowShared: true,
    } as never),
    spyOn(githubConfig, "githubRepositoryMode").mockResolvedValue(app),
    spyOn(githubConfig, "githubRepositoryAppConfig").mockResolvedValue({
      appId: app.appId,
      slug: app.slug,
      source: app.source,
      privateKey,
      webhookSecret: "secret",
    }),
    spyOn(billing, "getBilling").mockResolvedValue({
      ...billing.unlimitedBilling,
      getEntitlements: async () => UNLIMITED_ENTITLEMENTS,
      checkRunAllowance: async () =>
        allowed ? { allowed: true } : { allowed: false, reason: "No credits left" },
    } as never),
    spyOn(providerConfig, "getProviderConfigService").mockReturnValue({
      getProviderConfigById: async () => ({ config: {} }),
      getProviderConfigForUse: async () => ({}),
    } as never),
    spyOn(providers, "getProviderByCloudProviderId").mockResolvedValue({
      createWorkspace: provision,
      createPersistentWorkspace: provision,
      terminateWorkspace: async (id: string) => {
        terminated.push(id);
        await terminating(id);
      },
      getStatus: async () => ({ status: "terminated" }),
    } as never),
    spyOn(proxyCache, "invalidateProxyCacheForWorkspace").mockResolvedValue(),
    spyOn(proxyCache, "invalidateAllProxyRouteAccessCache").mockResolvedValue(),
  );
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname !== "api.github.com") return originalFetch(input, init);
    const path = decodeURIComponent(url.pathname);
    const body = request.method === "POST" ? JSON.parse((await request.text()) || "{}") : null;
    requests.push(`${request.method} ${path}${body?.repositories ? " scoped" : ""}`);
    if (LATENCY_MS) await Bun.sleep(LATENCY_MS);
    const override = github({ method: request.method, path, body });
    if (override) return override;
    if (path === `/app/installations/${installationId}`)
      return Response.json({
        id: Number(installationId),
        account: { id: 1, login: "acme", type: "Organization" },
        repository_selection: "all",
        permissions: {},
      });
    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: body?.repositories ? "scoped-token" : "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    if (path === "/repos/acme/app")
      return Response.json({ name: "app", owner: { login: "acme" }, default_branch: "trunk" });
    if (path.startsWith("/repos/acme/app/branches/"))
      return Response.json({ commit: { sha: HEAD } });
    if (path.startsWith("/repos/acme/app/commits/")) return Response.json({ sha: HEAD });
    if (path.startsWith("/repos/acme/app/git/trees/")) return Response.json({ tree: [] });
    if (path === "/user/7") return Response.json({ id: 7, login: "dev", name: "Dev" });
    if (path === "/app") return Response.json({ id: 1, slug: "gitterm" });
    if (path.startsWith("/users/"))
      return Response.json({ id: 2, login: "gitterm[bot]", type: "Bot" });
    return notFound();
  }) as typeof fetch;

  const [provider] = await db
    .select()
    .from(cloudProvider)
    .where(eq(cloudProvider.providerKey, "e2b"));
  const [type] = await db.select().from(providerType).where(eq(providerType.name, "e2b"));
  const [config] = await db
    .insert(providerConfigTable)
    .values({ providerTypeId: type!.id, encryptedCredentials: "unused" })
    .returning();
  providerBefore = provider;
  configId = config!.id;
  await db
    .update(cloudProvider)
    .set({ isEnabled: true, providerConfigId: configId })
    .where(eq(cloudProvider.id, provider!.id));
  const now = new Date();
  await db.insert(user).values({
    id: userId,
    name: "Create test",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  // Signed in with GitHub, so commits credit that account.
  await db.insert(account).values({
    id: randomUUID(),
    userId,
    providerId: "github",
    accountId: "7",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(githubAppInstallation).values({
    userId,
    installationId,
    accountId: "1",
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "all",
    installedAt: now,
  });
  await db.insert(gitIntegration).values({
    userId,
    provider: "github",
    providerInstallationId: installationId,
    providerAccountId: "1",
    providerAccountLogin: "acme",
  });
});

beforeEach(() => {
  requests = [];
  provisioned = [];
  allowed = true;
  github = () => undefined;
  refuse = () => undefined;
  settingUp = async () => {};
  terminating = async () => {};
  terminated.length = 0;
  broken = `sandbox:e2b:broken-${randomUUID()}`;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  for (const mock of mocks) mock.mockRestore();
  if (!testUrl) return;
  await db.delete(usageSession).where(eq(usageSession.userId, userId));
  await db.delete(workspace).where(eq(workspace.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
  if (providerBefore)
    await db
      .update(cloudProvider)
      .set({
        isEnabled: providerBefore.isEnabled,
        providerConfigId: providerBefore.providerConfigId,
      })
      .where(eq(cloudProvider.id, providerBefore.id));
  if (configId) await db.delete(providerConfigTable).where(eq(providerConfigTable.id, configId));
});

integration("asks GitHub for each fact once before provisioning", async () => {
  // The first create also looks up the app's bot and the user, which later ones reuse.
  await create();
  requests = [];
  const samples: number[] = [];
  const runs = LATENCY_MS ? 10 : 1;
  for (let run = 0; run < runs; run++) {
    const startedAt = performance.now();
    await create();
    samples.push(performance.now() - startedAt - (performance.now() - provisionedAt));
  }
  if (LATENCY_MS) {
    const sorted = samples.toSorted((a, b) => a - b);
    console.info(
      `before provider: median ${sorted[runs / 2]!.toFixed(0)} ms, ` +
        `range ${sorted[0]!.toFixed(0)}-${sorted.at(-1)!.toFixed(0)} ms, ` +
        `${requests.length / runs} GitHub requests at ${LATENCY_MS} ms`,
    );
    console.info(requests.slice(0, requests.length / runs).join("\n"));
  }
  expect(requests.slice(0, requests.length / runs).toSorted()).toEqual([
    "GET /repos/acme/app",
    "GET /repos/acme/app/branches/trunk",
    `POST /app/installations/${installationId}/access_tokens scoped`,
  ]);
  expect(provisioned.at(-1)).toMatchObject({
    repositoryBaseCommit: HEAD,
    provisioningSpec: { repo: { baseCommit: HEAD, authToken: "scoped-token" } },
    environmentVariables: { GITHUB_APP_TOKEN: "scoped-token", USER_GITHUB_USERNAME: "dev" },
  });
});

integration("lists the user's connections once, and logs how long each step took", async () => {
  const listed = spyOn(mcp, "listMcpConnections");
  const info = spyOn(console, "info");
  const summary = () =>
    info.mock.calls.map(([line]) => String(line)).find((line) => line.includes("create-workspace"));
  try {
    const [connection] = await db
      .select()
      .from(gitIntegration)
      .where(eq(gitIntegration.userId, userId));
    await create({ connections: [connection!.id] });
    expect(listed).toHaveBeenCalledTimes(1);
    expect(summary()).toMatch(
      /outcome=success provider=e2b steps=\{.*"check-repository":\d+.*"provision-workspace":\d+.*\} totalMs=\d+$/,
    );
    info.mockClear();
    allowed = false;
    await expect(create()).rejects.toThrow("No credits left");
    expect(summary()).toMatch(/outcome=failure provider=e2b steps=\{.*"check-allowance":\d+/);
  } finally {
    listed.mockRestore();
    info.mockRestore();
  }
});

integration("a kept project snapshot is used by default, but never decides a create", async () => {
  await withProjectSnapshot(async (snapshotId) => {
    expect((await create()).workspace.snapshotId).toBe(snapshotId);
    await create({ useProjectSnapshot: true });
    expect(provisioned.map((config) => config.snapshot)).toEqual(["snap-1", "snap-1"]);

    // Turned off; and a bot gets none of its owner's files unless it asks.
    provisioned = [];
    await create({ useProjectSnapshot: false });
    await create({ provisioningProfile: "bot" });
    expect(provisioned.map((config) => config.snapshot)).toEqual([undefined, undefined]);

    // One that no longer starts: the machine it left is deleted and a fresh one is started.
    provisioned = [];
    refuse = (config) =>
      config.snapshot
        ? new WorkspaceProvisionError("SERVICE_UNAVAILABLE", "E2B couldn't start a machine.")
        : undefined;
    const fresh = await create();
    expect(provisioned.map((config) => config.snapshot)).toEqual(["snap-1", undefined]);
    expect(terminated).toEqual([broken]);
    expect(fresh.workspace).toMatchObject({ status: "running", snapshotId: null });
    expect(fresh.workspace.externalInstanceId).not.toBe(broken);

    // A caller that asked for it is told instead.
    provisioned = [];
    await expect(create({ useProjectSnapshot: true })).rejects.toThrow("PROJECT_SNAPSHOT_FAILED");
    expect(provisioned).toHaveLength(1);

    // What a fresh machine wouldn't fix is not tried on one, and is reported as itself.
    for (const [error, message] of [
      [new BeforeAgentSetupError("install.sh: not found"), "Before-agent setup failed"],
      [new WorkspaceProvisionError("BAD_REQUEST", "Couldn't clone acme/app."), "Couldn't clone"],
      [new SandboxProviderError("billing", "E2B needs a plan."), "Failed to create workspace"],
      [new TRPCError({ code: "FORBIDDEN", message: "Reconnect E2B." }), "Reconnect E2B."],
    ] as const) {
      provisioned = [];
      refuse = () => error;
      await expect(create()).rejects.toThrow(message);
      expect(provisioned.map((config) => config.snapshot)).toEqual(["snap-1"]);
    }
  });
});

const brokenCheckout = (config: Record<string, any>) =>
  config.snapshot
    ? new WorkspaceProvisionError(
        "INTERNAL_SERVER_ERROR",
        "Couldn't refresh the project snapshot's checkout: Unable to create '.git/index.lock'",
      )
    : undefined;

integration(
  "losing the snapshot's machine doesn't end the workspace that replaces it",
  async () => {
    await withProjectSnapshot(async () => {
      refuse = brokenCheckout;
      const settled: unknown[] = [];
      let polled: unknown;
      // While the first attempt deletes its machine, whose handle the workspace still has.
      settingUp = async (_handle, config) => {
        if (config.snapshot) {
          settled.push(await reportGone(broken));
          // A client waiting for the workspace asks the provider, which says the same.
          polled = await caller()
            .ensureRunning({ workspaceId: config.workspaceId, timeoutMs: 1_000 })
            .catch((error: unknown) => error);
        } else {
          expect((await workspaceRow(config.workspaceId)).operationLeaseUntil).not.toBeNull();
          settled.push(await reportGone(broken));
        }
      };
      // While the fallback makes sure it is gone.
      terminating = async (handle) => settled.push(await reportGone(handle));
      const { workspace: fresh } = await create();
      // And once the workspace runs on the fresh machine.
      settled.push(await reportGone(broken));

      expect(settled).toEqual([[], [], [], []]);
      expect(String(polled)).toContain("WORKSPACE_START_TIMEOUT");
      expect(provisioned.map((config) => config.snapshot)).toEqual(["snap-1", undefined]);
      expect(terminated.filter((handle) => handle === broken)).toHaveLength(1);
      const row = await workspaceRow(fresh.id);
      expect(row).toMatchObject({
        status: "running",
        snapshotId: null,
        terminatedAt: null,
        operationLeaseUntil: null,
        externalInstanceId: fresh.externalInstanceId,
      });
      expect(row.externalInstanceId).not.toBe(broken);

      // Its own machine going still ends it.
      expect(await reportGone(row.externalInstanceId)).toHaveLength(1);
      expect((await workspaceRow(fresh.id)).status).toBe("terminated");
    });
  },
  15_000,
);

integration("a snapshot's machine that can't be deleted stays queued for cleanup", async () => {
  await withProjectSnapshot(async () => {
    refuse = brokenCheckout;
    terminating = async () => {
      throw new Error("E2B is unavailable");
    };
    await expect(create()).rejects.toThrow("Couldn't refresh the project snapshot's checkout");
    expect(provisioned).toHaveLength(1);
    const { workspaceId } = provisioned[0]!;
    expect(await workspaceRow(workspaceId)).toMatchObject({
      status: "terminated",
      externalInstanceId: broken,
    });
    expect(
      await db
        .select()
        .from(workspaceTermination)
        .where(eq(workspaceTermination.workspaceId, workspaceId)),
    ).toHaveLength(1);
  });
});

integration("deleting the workspace while its snapshot fails starts no fresh machine", async () => {
  await withProjectSnapshot(async () => {
    refuse = brokenCheckout;
    settingUp = (_handle, config) => caller().deleteWorkspace({ workspaceId: config.workspaceId });
    await expect(create()).rejects.toThrow();
    expect(provisioned).toHaveLength(1);
    expect(terminated.filter((handle) => handle === broken)).toHaveLength(1);
    expect((await workspaceRow(provisioned[0]!.workspaceId)).status).toBe("terminated");
  });
});

integration(
  "deleting the workspace while cleaning up its failed snapshot starts no fresh machine",
  async () => {
    await withProjectSnapshot(async () => {
      refuse = brokenCheckout;
      terminating = async () => {
        await caller().deleteWorkspace({ workspaceId: provisioned[0]!.workspaceId });
      };
      await expect(create()).rejects.toThrow();
      expect(provisioned).toHaveLength(1);
      expect(terminated.filter((handle) => handle === broken)).toHaveLength(1);
      expect((await workspaceRow(provisioned[0]!.workspaceId)).status).toBe("terminated");
    });
  },
);

integration(
  "a named branch resolves to its own head, and a missing one stops the create",
  async () => {
    await create({ branch: "feature" });
    expect(requests).toContain("GET /repos/acme/app/branches/feature");
    expect(requests).not.toContain("GET /repos/acme/app/branches/trunk");
    expect(provisioned[0]).toMatchObject({
      repositoryBranch: "feature",
      repositoryBaseCommit: HEAD,
    });

    github = ({ path }) => (path.includes("/branches/") ? notFound() : undefined);
    await expect(create({ branch: "gone" })).rejects.toThrow('Branch "gone" not found');
    expect(provisioned).toHaveLength(1);
  },
);

integration("a requested commit is kept, and a missing one stops the create", async () => {
  const commit = "b".repeat(40);
  await create({ baseCommit: commit });
  expect(provisioned[0]!.repositoryBaseCommit).toBe(commit);
  expect(requests.some((request) => request.includes("/branches/"))).toBe(false);

  github = ({ path }) => (path.includes("/commits/") ? notFound() : undefined);
  await expect(create({ baseCommit: commit })).rejects.toThrow("not found in this repository");
  expect(provisioned).toHaveLength(1);
});

integration("an unreachable repository or refused allowance reserves nothing", async () => {
  const before = await db.select().from(workspace).where(eq(workspace.userId, userId));
  github = ({ path }) => (path === "/repos/acme/app" ? notFound() : undefined);
  await expect(create()).rejects.toThrow("Can't access repository");

  requests = [];
  allowed = false;
  await expect(create()).rejects.toThrow("No credits left");
  expect(requests).toEqual([]);

  expect(provisioned).toEqual([]);
  const after = await db.select().from(workspace).where(eq(workspace.userId, userId));
  expect(after).toHaveLength(before.length);
});

integration(
  "a create whose repository token can't be issued still starts without one",
  async () => {
    github = ({ path, body }) =>
      path.endsWith("/access_tokens") && body?.repositories
        ? Response.json({ message: "Unprocessable" }, { status: 422 })
        : undefined;
    await create();
    expect(provisioned[0]).toMatchObject({ repositoryBaseCommit: HEAD });
    expect(provisioned[0]!.environmentVariables.GITHUB_APP_TOKEN).toBeUndefined();
  },
);

integration("a private repository the installation doesn't cover is still refused", async () => {
  github = ({ path, body }) =>
    path.endsWith("/access_tokens") && body?.repositories
      ? Response.json({ message: "Unprocessable" }, { status: 422 })
      : path === "/repos/acme/app"
        ? notFound()
        : undefined;
  await expect(create()).rejects.toThrow(
    "Can't access repository. Check the URL, or connect GitHub with access to it at",
  );
  expect(provisioned).toEqual([]);
});

integration("a URL that isn't a GitHub repository issues no token", async () => {
  const [connection] = await db
    .select()
    .from(gitIntegration)
    .where(eq(gitIntegration.userId, userId));
  await expect(
    create({ repo: "https://gitlab.com/acme/app", connections: [connection!.id] }),
  ).rejects.toThrow("Invalid repository URL");
  expect(requests.filter((request) => request.includes("access_tokens"))).toEqual([]);
  expect(provisioned).toEqual([]);
});

integration("a credential failure reserves and provisions nothing", async () => {
  const before = await db.select().from(workspace).where(eq(workspace.userId, userId));
  const credentials = spyOn(agents, "resolveWorkspaceProviderCredentials").mockRejectedValue(
    new Error("credential store unavailable"),
  );
  try {
    await expect(create()).rejects.toThrow("Failed to create workspace");
  } finally {
    credentials.mockRestore();
  }
  expect(provisioned).toEqual([]);
  const after = await db.select().from(workspace).where(eq(workspace.userId, userId));
  expect(after).toHaveLength(before.length);
});

integration("an installation GitHub still has is kept when it issues no token", async () => {
  github = ({ path }) => (path.endsWith("/access_tokens") ? notFound() : undefined);
  await expect(create()).rejects.toThrow("Can't access repository");
  expect(requests).toContain(`GET /app/installations/${installationId}`);
  expect(
    await db.select().from(githubAppInstallation).where(eq(githubAppInstallation.userId, userId)),
  ).toHaveLength(1);
});

integration("an installation removed on GitHub stops the create and is cleaned up", async () => {
  github = ({ path }) =>
    path.startsWith(`/app/installations/${installationId}`) ? notFound() : undefined;
  await expect(create()).rejects.toThrow("Can't access repository");
  expect(provisioned).toEqual([]);
  expect(
    await db.select().from(githubAppInstallation).where(eq(githubAppInstallation.userId, userId)),
  ).toHaveLength(0);
});
