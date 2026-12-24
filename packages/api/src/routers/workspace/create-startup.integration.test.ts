import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { db, eq } from "@gitterm/db";
import { account, user } from "@gitterm/db/schema/auth";
import { agentType, cloudProvider } from "@gitterm/db/schema/cloud";
import { githubAppInstallation, gitIntegration } from "@gitterm/db/schema/integrations";
import {
  providerConfig as providerConfigTable,
  providerType,
} from "@gitterm/db/schema/provider-config";
import { usageSession, workspace } from "@gitterm/db/schema/workspace";
import { UNLIMITED_ENTITLEMENTS } from "@gitterm/schema/billing";
import type { Context } from "../../context";
import * as billing from "../../billing";
import * as providers from "../../providers";
import * as agents from "../../service/agents";
import * as providerConfig from "../../service/config/provider-config";
import * as githubConfig from "../../service/github/config";
import * as catalog from "../../service/integrations/catalog";
import * as proxyCache from "../../service/proxy-cache";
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
    return {
      externalServiceId: `sandbox:e2b:${randomUUID()}`,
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
  // The first create also looks up the app's bot, which later ones reuse.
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
    `GET /app/installations/${installationId}`,
    "GET /repos/acme/app",
    "GET /repos/acme/app/branches/trunk",
    "GET /user/7",
    `POST /app/installations/${installationId}/access_tokens`,
    `POST /app/installations/${installationId}/access_tokens scoped`,
  ]);
  expect(provisioned.at(-1)).toMatchObject({
    repositoryBaseCommit: HEAD,
    provisioningSpec: { repo: { baseCommit: HEAD, authToken: "scoped-token" } },
    environmentVariables: { GITHUB_APP_TOKEN: "scoped-token", USER_GITHUB_USERNAME: "dev" },
  });
});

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

integration("a URL that isn't a GitHub repository issues no token", async () => {
  const [connection] = await db
    .select()
    .from(gitIntegration)
    .where(eq(gitIntegration.userId, userId));
  await expect(
    create({ repo: "https://gitlab.com/acme/app", connections: [connection!.id] }),
  ).rejects.toThrow("Invalid repository URL");
  // The connection was attached and checked, so only the URL kept a token from being issued.
  expect(requests).toContain(`GET /app/installations/${installationId}`);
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

integration("an installation removed on GitHub stops the create and is cleaned up", async () => {
  github = ({ path }) => (path === `/app/installations/${installationId}` ? notFound() : undefined);
  await expect(create()).rejects.toThrow("Can't access repository");
  expect(provisioned).toEqual([]);
  expect(
    await db.select().from(githubAppInstallation).where(eq(githubAppInstallation.userId, userId)),
  ).toHaveLength(0);
});
