import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { randomUUID } from "node:crypto";
import { db, eq, inArray } from "@gitterm/db";
import { SandboxProviderError } from "@gitterm/agent-runtime/sandbox/types";
import * as features from "../config/features";
import { ensureOpenUsageSession } from "../utils/metering";
import { findProjectSnapshot } from "./project-snapshot";
import { isUnderRunningLimit } from "./workspace-provisioning";
import { user } from "@gitterm/db/schema/auth";
import { agentType, cloudProvider, image } from "@gitterm/db/schema/cloud";
import { sandboxProviderConnection } from "@gitterm/db/schema/sandbox-connection";
import {
  sandboxSnapshot,
  usageSession,
  workspace,
  workspaceTermination,
} from "@gitterm/db/schema/workspace";
import { ComputeAccountTRPCError } from "../utils/compute-account-error";
import { getProviderConfigService } from "./config/provider-config";
import {
  completeComputeAccountOAuth,
  computeAccountOAuthEndpoints,
  disconnectComputeAccount,
  getComputeAccountAccessToken,
  getConnectedAccountForUser,
  listUserComputeAccounts,
  markComputeAccountNeedsReauth,
  pkceChallenge,
  refreshStaleComputeAccountConnections,
  requestComputeAccountTokens,
  resolveBoatAccount,
  resolveComputeAccountPayer,
  setComputeAccountFetch,
  startComputeAccountOAuth,
  translateComputeAccountError,
} from "./compute-accounts";

afterEach(() => setComputeAccountFetch());

describe("provider endpoints and helpers", () => {
  test("InstaBox endpoints follow the configured base URL", () => {
    expect(computeAccountOAuthEndpoints("instabox", "https://ib.example/")).toMatchObject({
      authorizeUrl: "https://ib.example/oauth/authorize",
      tokenUrl: "https://ib.example/oauth/token",
      revokeUrl: "https://ib.example/oauth/revoke",
      issuer: "https://ib.example",
    });
    expect(computeAccountOAuthEndpoints("instabox").issuer).toBe("https://api.instabox.sh");
    expect(computeAccountOAuthEndpoints("boat").tokenUrl).toBe(
      "https://boat.dev/api/boat/oauth2/token",
    );
  });

  test("the PKCE challenge is the unpadded base64url SHA-256 of the verifier", () => {
    // Computed with: printf %s VERIFIER | openssl dgst -sha256 -binary | base64 | tr '+/' '-_' | tr -d =
    expect(pkceChallenge("dBjftJeZ4CVP-mJ92K9Yh9ZG-Ar0jrpj4tF4Pd4Afis")).toBe(
      "qi_jq3-8BISIyIPtPZFo0KKrwtOQNJWsQDxYHZVq3qo",
    );
  });

  test("client credentials go in the form body only", async () => {
    let seen: { headers: Headers; body: URLSearchParams } | undefined;
    setComputeAccountFetch(async (_url, init) => {
      seen = { headers: new Headers(init?.headers), body: new URLSearchParams(String(init?.body)) };
      return Response.json({ access_token: "a", refresh_token: "r", expires_in: 60 });
    });
    const result = await requestComputeAccountTokens(
      "https://token.example",
      { clientId: "id", clientSecret: "secret" },
      { grant_type: "refresh_token", refresh_token: "r0" },
    );
    expect(result.ok).toBe(true);
    expect(seen!.headers.has("authorization")).toBe(false);
    expect(Object.fromEntries(seen!.body)).toEqual({
      grant_type: "refresh_token",
      refresh_token: "r0",
      client_id: "id",
      client_secret: "secret",
    });

    await requestComputeAccountTokens(
      "https://token.example",
      { clientId: "id", clientSecret: null },
      { grant_type: "refresh_token", refresh_token: "r0" },
    );
    expect(seen!.body.has("client_secret")).toBe(false);
  });

  test("token errors keep their OAuth error code", async () => {
    setComputeAccountFetch(async () => Response.json({ error: "invalid_grant" }, { status: 400 }));
    expect(
      await requestComputeAccountTokens(
        "https://token.example",
        { clientId: "id", clientSecret: null },
        {},
      ),
    ).toEqual({ ok: false, status: 400, error: "invalid_grant" });
  });

  test("Boat names an organization only when calls need one", () => {
    const me = { id: "acct_1", login: "octo", displayName: "Octo Cat" };
    expect(resolveBoatAccount(me, [{ id: "acct_1", type: "personal", active: true }])).toEqual({
      accountId: "acct_1",
      accountLabel: "Octo Cat",
    });
    expect(resolveBoatAccount(me, [{ id: "team_1", name: "Acme", type: "org" }])).toEqual({
      accountId: "team_1",
      accountLabel: "Acme",
      orgId: "team_1",
    });
    // Several ticked places and the default is not among them: Boat answers org_required.
    expect(
      resolveBoatAccount(me, [
        { id: "acct_1", type: "personal" },
        { id: "team_1", name: "Acme", type: "org" },
      ]),
    ).toEqual({ accountId: "acct_1", accountLabel: "Octo Cat", orgId: "acct_1" });
    expect(resolveBoatAccount(null, [])).toEqual({ accountId: null, accountLabel: "Boat account" });
  });

  test("a Boat reconnect keeps the connected place while it is still ticked", () => {
    const me = { id: "acct_1", login: "octo" };
    const places = [
      { id: "team_1", name: "Acme", type: "org", active: true },
      { id: "team_2", name: "Beta", type: "org" },
    ];
    expect(resolveBoatAccount(me, places, "team_2")).toEqual({
      accountId: "team_2",
      accountLabel: "Beta",
      orgId: "team_2",
    });
    // A place no longer ticked falls back to Boat's choice.
    expect(resolveBoatAccount(me, places, "team_gone").accountId).toBe("team_1");
    expect(resolveBoatAccount(me, places, null).accountId).toBe("team_1");
  });

  test("compute account errors carry a code prefix once", () => {
    const error = new ComputeAccountTRPCError(
      {
        code: "COMPUTE_ACCOUNT_BILLING",
        provider: "boat",
        providerName: "Boat",
        billingUrl: "https://boat.dev",
        canUseGittermCredits: true,
      },
      "COMPUTE_ACCOUNT_BILLING: Add a card",
    );
    expect(error.message).toBe("COMPUTE_ACCOUNT_BILLING: Add a card");
    expect(error.code).toBe("PAYMENT_REQUIRED");
    expect(error.computeAccountError.billingUrl).toBe("https://boat.dev");
  });
});

/**
 * Opt-in: needs a throwaway, migrated database, e.g.
 *   DATABASE_URL=$URL COMPUTE_ACCOUNTS_DATABASE_TEST_URL=$URL bun test ./src/service/compute-accounts.test.ts
 */
const testDatabase = process.env.COMPUTE_ACCOUNTS_DATABASE_TEST_URL;
describe.skipIf(!testDatabase)("compute account OAuth (isolated PostgreSQL)", () => {
  const owner = `compute-test-${randomUUID()}`;
  const other = `compute-test-${randomUUID()}`;
  const providerId = randomUUID();
  const agentId = randomUUID();
  const imageId = randomUUID();

  /** A Boat-like provider: single-use refresh tokens, a replay revokes the grant. */
  class FakeProvider {
    issued = 0;
    tokenCalls: URLSearchParams[] = [];
    revoked: URLSearchParams[] = [];
    validRefresh = new Set<string>();
    codes = new Map<string, string>();
    revokedFamily = false;
    failRefreshWith: string | null = null;
    delayMs = 0;
    orgs: Array<{ id: string; name: string; type: string; active?: boolean }> = [
      { id: "team_9", name: "Acme", type: "org", active: true },
    ];

    fetch = async (url: string, init?: RequestInit) => {
      const body = new URLSearchParams(String(init?.body ?? ""));
      if (url.endsWith("/oauth2/token")) {
        this.tokenCalls.push(body);
        if (this.delayMs) await Bun.sleep(this.delayMs);
        if (body.get("grant_type") === "authorization_code") {
          const challenge = this.codes.get(body.get("code") ?? "");
          if (!challenge || pkceChallenge(body.get("code_verifier") ?? "") !== challenge)
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          this.codes.delete(body.get("code")!);
          return this.issue();
        }
        if (this.failRefreshWith)
          return Response.json(
            { error: this.failRefreshWith },
            { status: this.failRefreshWith === "invalid_client" ? 401 : 400 },
          );
        const refresh = body.get("refresh_token") ?? "";
        if (this.revokedFamily || !this.validRefresh.delete(refresh)) {
          this.revokedFamily = true;
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        return this.issue();
      }
      if (url.endsWith("/oauth2/revoke")) {
        this.revoked.push(body);
        return new Response(null, { status: 200 });
      }
      if (url.endsWith("/api/v1/me"))
        return Response.json({ ok: true, user: { id: "acct_1", login: "octo" } });
      if (url.endsWith("/api/v1/orgs")) return Response.json({ ok: true, orgs: this.orgs });
      return new Response("not found", { status: 404 });
    };

    issue() {
      this.issued++;
      const refresh = `refresh-${this.issued}`;
      this.validRefresh.add(refresh);
      return Response.json({
        access_token: `access-${this.issued}`,
        refresh_token: refresh,
        expires_in: 3600,
        scope: "account.read sandbox.create",
      });
    }

    /** Plays the user approving on the provider's consent page. */
    approve(authorizeUrl: string) {
      const url = new URL(authorizeUrl);
      const code = `code-${randomUUID()}`;
      this.codes.set(code, url.searchParams.get("code_challenge")!);
      return { code, state: url.searchParams.get("state")! };
    }
  }

  let provider: FakeProvider;

  beforeAll(async () => {
    if (process.env.DATABASE_URL !== testDatabase)
      throw new Error("DATABASE_URL must equal COMPUTE_ACCOUNTS_DATABASE_TEST_URL");
    const now = new Date();
    await db.insert(user).values(
      [owner, other].map((id) => ({
        id,
        name: id,
        email: `${id}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      })),
    );
    await db.insert(cloudProvider).values({ id: providerId, name: `compute-test-${providerId}` });
    await db
      .insert(agentType)
      .values({ id: agentId, key: `compute-test-${agentId}`, name: `compute-test-${agentId}` });
    await db.insert(image).values({
      id: imageId,
      name: `compute-test-${imageId}`,
      imageId: "fixture",
      agentTypeId: agentId,
    });
  });

  beforeEach(async () => {
    provider = new FakeProvider();
    setComputeAccountFetch(provider.fetch);
    spyOn(getProviderConfigService(), "getProviderConfigForUse").mockImplementation(
      async (name: string) =>
        name === "boat"
          ? { oauthClientId: "boatapp_1", oauthClientSecret: "boatsecret" }
          : name === "instabox"
            ? { apiKey: "ibk_hosted" }
            : null,
    );
    await db.delete(sandboxProviderConnection).where(eq(sandboxProviderConnection.userId, owner));
  });

  afterAll(async () => {
    await db.delete(user).where(eq(user.id, owner));
    await db.delete(user).where(eq(user.id, other));
    await db.delete(image).where(eq(image.id, imageId));
    await db.delete(agentType).where(eq(agentType.id, agentId));
    await db.delete(cloudProvider).where(eq(cloudProvider.id, providerId));
  });

  async function connect() {
    const { authorizeUrl } = await startComputeAccountOAuth(owner, "boat");
    const approval = provider.approve(authorizeUrl);
    await completeComputeAccountOAuth(owner, "boat", {
      ...approval,
      iss: "https://boat.dev/",
    });
    return (await getConnectedAccountForUser(owner, "boat"))!;
  }

  test("sign-in uses PKCE and checks state and issuer", async () => {
    const { authorizeUrl } = await startComputeAccountOAuth(owner, "boat");
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://boat.dev/api/boat/oauth2/authorize");
    expect(url.searchParams.get("client_id")).toBe("boatapp_1");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toEndWith("/api/compute-accounts/boat/callback");
    expect(url.searchParams.get("scope")).toContain("sandbox.create");

    // A first sign-in that has not completed is not a connection yet.
    const [boat, instabox] = await listUserComputeAccounts(owner);
    expect(boat).toMatchObject({ provider: "boat", available: true, connection: null });
    expect(instabox).toMatchObject({ available: false, gittermHosted: true });

    const approval = provider.approve(authorizeUrl);
    const forged = `${approval.state.split(".")[0]}.${"0".repeat(64)}`;
    await expect(
      completeComputeAccountOAuth(owner, "boat", { code: approval.code, state: forged }),
    ).rejects.toThrow("expired or was already used");
    await expect(completeComputeAccountOAuth(other, "boat", approval)).rejects.toThrow(
      "expired or was already used",
    );
    await expect(
      completeComputeAccountOAuth(owner, "boat", { ...approval, iss: "https://evil.example" }),
    ).rejects.toThrow("unexpected issuer");
    expect(provider.tokenCalls).toHaveLength(0);

    const result = await completeComputeAccountOAuth(owner, "boat", {
      ...approval,
      iss: "https://boat.dev/",
    });
    expect(result.accountLabel).toBe("Acme");
    const exchange = provider.tokenCalls[0]!;
    expect(exchange.get("client_secret")).toBe("boatsecret");
    expect(exchange.get("redirect_uri")).toBe(url.searchParams.get("redirect_uri"));

    const connection = await getConnectedAccountForUser(owner, "boat");
    expect(connection).toMatchObject({ status: "connected", accountId: "team_9" });
    expect(connection!.connectedAt).toBeInstanceOf(Date);
    expect(await getComputeAccountAccessToken(connection!.id)).toEqual({
      accessToken: "access-1",
      orgId: "team_9",
      providerKey: "boat",
    });
    // A fresh token needs no refresh.
    expect(provider.tokenCalls).toHaveLength(1);

    // The state is single-use.
    await expect(completeComputeAccountOAuth(owner, "boat", approval)).rejects.toThrow(
      "expired or was already used",
    );
  });

  test("an expired sign-in is refused", async () => {
    const { authorizeUrl } = await startComputeAccountOAuth(owner, "boat");
    const approval = provider.approve(authorizeUrl);
    const realNow = Date.now;
    Date.now = () => realNow() + 16 * 60_000;
    try {
      await expect(completeComputeAccountOAuth(owner, "boat", approval)).rejects.toThrow(
        "expired or was already used",
      );
    } finally {
      Date.now = realNow;
    }
  });

  test("workers that saw the same rejected token refresh once", async () => {
    const { id } = await connect();
    provider.delayMs = 50;
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        getComputeAccountAccessToken(id, { failedToken: "access-1" }),
      ),
    );
    expect(results.map((r) => r.accessToken)).toEqual(Array(4).fill("access-2"));
    expect(provider.tokenCalls.filter((b) => b.get("grant_type") === "refresh_token")).toHaveLength(
      1,
    );
    expect(provider.revokedFamily).toBe(false);

    // Each refresh spends the previous refresh token.
    await getComputeAccountAccessToken(id, { forceRefresh: true });
    const refreshes = provider.tokenCalls
      .filter((b) => b.get("grant_type") === "refresh_token")
      .map((b) => b.get("refresh_token"));
    expect(refreshes).toEqual(["refresh-1", "refresh-2"]);
  });

  test("a rejected refresh token needs a new sign-in and keeps the account details", async () => {
    const { id } = await connect();
    provider.failRefreshWith = "invalid_grant";
    const error = await getComputeAccountAccessToken(id, { forceRefresh: true }).catch((e) => e);
    expect(error).toBeInstanceOf(ComputeAccountTRPCError);
    expect(error.computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
      provider: "boat",
    });
    const connection = await getConnectedAccountForUser(owner, "boat");
    expect(connection).toMatchObject({ status: "needs_reauth", accountLabel: "Acme" });

    // No further calls reach the provider until the user signs in again.
    const calls = provider.tokenCalls.length;
    await expect(getComputeAccountAccessToken(id)).rejects.toBeInstanceOf(ComputeAccountTRPCError);
    expect(provider.tokenCalls).toHaveLength(calls);

    provider.failRefreshWith = null;
    await connect();
    expect((await getComputeAccountAccessToken(id)).accessToken).toBe("access-2");
  });

  test("a broken client or a provider outage keeps the grant", async () => {
    const { id } = await connect();
    for (const [failure, code] of [
      ["invalid_client", "PRECONDITION_FAILED"],
      ["unauthorized_client", "PRECONDITION_FAILED"],
      ["server_error", "BAD_GATEWAY"],
    ] as const) {
      provider.failRefreshWith = failure;
      await expect(getComputeAccountAccessToken(id, { forceRefresh: true })).rejects.toMatchObject({
        code,
        message: expect.stringContaining("Could not refresh"),
      });
      expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("connected");
    }
    provider.failRefreshWith = null;
    expect((await getComputeAccountAccessToken(id, { forceRefresh: true })).accessToken).toBe(
      "access-2",
    );
  });

  test("an unexpired token is read without the provider config or a refresh", async () => {
    const { id } = await connect();
    const lookups = spyOn(getProviderConfigService(), "getProviderConfigForUse");
    lookups.mockClear();
    expect((await getComputeAccountAccessToken(id)).accessToken).toBe("access-1");
    expect(lookups).not.toHaveBeenCalled();
    expect((await getComputeAccountAccessToken(id, { failedToken: "access-1" })).accessToken).toBe(
      "access-2",
    );
    expect(lookups).toHaveBeenCalled();
  });

  test("an admin removing the OAuth app keeps the grant for when it is back", async () => {
    const { id } = await connect();
    const config = spyOn(getProviderConfigService(), "getProviderConfigForUse");
    config.mockImplementation(async () => ({ apiKey: "boat_hosted" }));
    // Unexpired tokens keep working.
    expect((await getComputeAccountAccessToken(id)).accessToken).toBe("access-1");
    await expect(getComputeAccountAccessToken(id, { forceRefresh: true })).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
      message: expect.stringContaining("turned off Boat accounts"),
    });
    expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("connected");
    expect(provider.tokenCalls.filter((b) => b.get("grant_type") === "refresh_token")).toEqual([]);
    // The user still sees the connection, to disconnect it, though no new one can start.
    expect((await listUserComputeAccounts(owner))[0]).toMatchObject({
      available: false,
      connection: { id, status: "connected" },
    });
  });

  test("reconnecting keeps the current grant until the new sign-in completes", async () => {
    const { id } = await connect();
    const { authorizeUrl } = await startComputeAccountOAuth(owner, "boat");
    // The user cancels on the provider's page: nothing completes.
    expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("connected");
    expect((await getComputeAccountAccessToken(id)).accessToken).toBe("access-1");
    expect((await listUserComputeAccounts(owner))[0]!.connection?.status).toBe("connected");

    // An abandoned sign-in still completes later and replaces the grant.
    await completeComputeAccountOAuth(owner, "boat", provider.approve(authorizeUrl));
    expect((await getComputeAccountAccessToken(id)).accessToken).toBe("access-2");
  });

  test("a reconnect to another account waits for that account's sandboxes", async () => {
    const { id } = await connect();
    const workspaceId = await runningWorkspace(id, providerId);
    const reconnect = async () => {
      const { authorizeUrl } = await startComputeAccountOAuth(owner, "boat");
      return completeComputeAccountOAuth(owner, "boat", provider.approve(authorizeUrl));
    };
    try {
      // Boat now defaults to another org, but the connected one is still ticked: it stays.
      provider.orgs = [
        { id: "team_7", name: "Other", type: "org", active: true },
        { id: "team_9", name: "Acme", type: "org" },
      ];
      expect((await reconnect()).accountLabel).toBe("Acme");
      expect(await getComputeAccountAccessToken(id)).toMatchObject({ orgId: "team_9" });

      // The connected org is gone from the sign-in: switching would strand the sandbox.
      provider.orgs = [{ id: "team_7", name: "Other", type: "org", active: true }];
      await expect(reconnect()).rejects.toMatchObject({
        code: "CONFLICT",
        message: expect.stringContaining("1 sandbox still running or paused"),
      });
      expect(await getConnectedAccountForUser(owner, "boat")).toMatchObject({
        accountId: "team_9",
        status: "connected",
      });
      expect(await getComputeAccountAccessToken(id)).toMatchObject({ orgId: "team_9" });

      // With nothing left in the old org, the switch goes through.
      await db.update(workspace).set({ status: "terminated" }).where(eq(workspace.id, workspaceId));
      expect((await reconnect()).accountLabel).toBe("Other");
      expect(await getComputeAccountAccessToken(id)).toMatchObject({ orgId: "team_7" });
    } finally {
      await db.delete(workspace).where(eq(workspace.id, workspaceId));
    }
  });

  test("a revoked token marks the connection, unless it was already rotated", async () => {
    const { id } = await connect();
    await markComputeAccountNeedsReauth(id, { failedToken: "stale" });
    expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("connected");
    await markComputeAccountNeedsReauth(id, { failedToken: "access-1" });
    expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("needs_reauth");
  });

  test("disconnect waits for sandboxes and snapshots, then revokes the grant", async () => {
    const { id } = await connect();
    const workspaceId = randomUUID();
    await db.insert(workspace).values({
      id: workspaceId,
      userId: owner,
      externalInstanceId: "test",
      imageId,
      cloudProviderId: providerId,
      domain: `${workspaceId}.example.com`,
      status: "running",
      providerConnectionId: id,
      startedAt: new Date(),
      updatedAt: new Date(),
    });
    const [snapshot] = await db
      .insert(sandboxSnapshot)
      .values({ userId: owner, cloudProviderId: providerId, label: "s", providerConnectionId: id })
      .returning();
    await expect(disconnectComputeAccount(owner, "boat")).rejects.toThrow(
      "1 sandbox still running or paused, 1 snapshot",
    );

    await db.update(workspace).set({ status: "terminated" }).where(eq(workspace.id, workspaceId));
    await db.insert(workspaceTermination).values({ workspaceId });
    await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.id, snapshot!.id));
    await expect(disconnectComputeAccount(owner, "boat")).rejects.toThrow(
      "1 sandbox still being deleted",
    );
    expect(provider.revoked).toHaveLength(0);

    await db.delete(workspaceTermination).where(eq(workspaceTermination.workspaceId, workspaceId));
    expect(await disconnectComputeAccount(owner, "boat")).toEqual({ success: true });
    expect(Object.fromEntries(provider.revoked[0]!)).toMatchObject({
      token: "refresh-1",
      token_type_hint: "refresh_token",
      client_id: "boatapp_1",
    });
    expect(await getConnectedAccountForUser(owner, "boat")).toBeNull();
    const [orphan] = await db.select().from(workspace).where(eq(workspace.id, workspaceId));
    expect(orphan!.providerConnectionId).toBeNull();
    await db.delete(workspace).where(eq(workspace.id, workspaceId));

    // Nothing left to disconnect.
    expect(await disconnectComputeAccount(owner, "boat")).toEqual({ success: true });
  });

  test("idle connections are refreshed and one failure does not stop the rest", async () => {
    const { id } = await connect();
    const old = new Date(Date.now() - 20 * 24 * 60 * 60_000);
    await db
      .update(sandboxProviderConnection)
      .set({ lastRefreshedAt: old })
      .where(eq(sandboxProviderConnection.id, id));
    const fresh = await refreshStaleComputeAccountConnections();
    expect(fresh.refreshed).toBeGreaterThanOrEqual(1);
    const [row] = await db
      .select()
      .from(sandboxProviderConnection)
      .where(eq(sandboxProviderConnection.id, id));
    expect(row!.lastRefreshedAt!.getTime()).toBeGreaterThan(old.getTime());

    await db
      .update(sandboxProviderConnection)
      .set({ lastRefreshedAt: old })
      .where(eq(sandboxProviderConnection.id, id));
    provider.failRefreshWith = "server_error";
    const failed = await refreshStaleComputeAccountConnections();
    expect(failed.failed).toBeGreaterThanOrEqual(1);
  });
  /** A running workspace on the owner's Boat connection, or on GitTerm's account with null. */
  async function runningWorkspace(providerConnectionId: string | null, cloudProviderId: string) {
    const id = randomUUID();
    await db.insert(workspace).values({
      id,
      userId: owner,
      externalInstanceId: `sandbox:boat:${id}`,
      imageId,
      cloudProviderId,
      domain: `${id}.example.com`,
      status: "running",
      providerConnectionId,
      startedAt: new Date(),
      updatedAt: new Date(),
    });
    return id;
  }

  test("a rejected Boat sign-in asks for a reconnect; credits are offered only on create", async () => {
    await connect();
    const revoked = new SandboxProviderError("auth", "Boat rejected the credential.", {
      providerCode: "unauthorized",
    });
    const onCreate = await translateComputeAccountError(revoked, {
      provider: "boat",
      canUseGittermCredits: async () => true,
    });
    expect(onCreate).toBeInstanceOf(ComputeAccountTRPCError);
    expect((onCreate as ComputeAccountTRPCError).computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
      canUseGittermCredits: true,
    });
    // Only the transport marks a dead grant, with the token that failed: an error alone could
    // be a stale 401 from before a newer sign-in.
    expect((await getConnectedAccountForUser(owner, "boat"))!.status).toBe("connected");

    const onResume = (await translateComputeAccountError(
      new SandboxProviderError("billing", "Boat needs a plan.", { providerCode: "plan_required" }),
      { provider: "boat", canUseGittermCredits: false },
    )) as ComputeAccountTRPCError;
    expect(onResume.computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_BILLING",
      billingUrl: "https://boat.dev",
      canUseGittermCredits: false,
    });

    // Anything else is not the account's doing and comes back as it was.
    const unrelated = new Error("network down");
    expect(
      await translateComputeAccountError(unrelated, {
        provider: "boat",
        canUseGittermCredits: true,
      }),
    ).toBe(unrelated);
  });

  test("the payer is the connected account, unless the user asks for GitTerm credits", async () => {
    let asked = 0;
    const payer = (useGittermCredits?: boolean) =>
      resolveComputeAccountPayer({
        userId: owner,
        providerKey: "boat",
        useGittermCredits,
        canUseGittermCredits: async () => (asked++, false),
      });
    // Boat here is OAuth-only: without a connection there is nothing to run on.
    await expect(payer()).rejects.toThrow("Connect your Boat account in Compute settings");
    await expect(payer(true)).rejects.toThrow("Connect your Boat account");
    // Providers without user accounts are not this function's concern.
    expect(
      await resolveComputeAccountPayer({
        userId: owner,
        providerKey: "e2b",
        canUseGittermCredits: async () => true,
      }),
    ).toBeNull();
    // InstaBox is hosted on GitTerm's account here.
    expect(
      await resolveComputeAccountPayer({
        userId: owner,
        providerKey: "instabox",
        canUseGittermCredits: async () => true,
      }),
    ).toBeNull();

    const { id } = await connect();
    expect(await payer()).toBe(id);
    expect(asked).toBe(0);

    // A provider an admin turned off takes no new sandboxes, on any account.
    const config = spyOn(getProviderConfigService(), "getProviderConfigForUse");
    const configured = config.getMockImplementation()!;
    config.mockImplementation(async () => null);
    await expect(payer()).rejects.toThrow("Boat is turned off");
    await expect(payer(true)).rejects.toThrow("Boat is turned off");
    config.mockImplementation(configured);

    await markComputeAccountNeedsReauth(id);
    const error = await payer().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ComputeAccountTRPCError);
    expect((error as ComputeAccountTRPCError).computeAccountError).toMatchObject({
      code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
      canUseGittermCredits: false,
    });
    expect(asked).toBe(1);
  });

  test("workspaces on the user's account are not metered or counted against the plan", async () => {
    const { id } = await connect();
    const metering = spyOn(features, "shouldMeterUsage").mockReturnValue(true);
    // Running limits skip local workspaces, so these run on a Boat provider.
    const boatProviderId = randomUUID();
    await db.insert(cloudProvider).values({
      id: boatProviderId,
      name: `compute-test-${boatProviderId}`,
      providerKey: "boat",
    });
    const userPaid = await runningWorkspace(id, boatProviderId);
    const gittermPaid = await runningWorkspace(null, boatProviderId);
    try {
      expect(await ensureOpenUsageSession(userPaid, owner)).toBeNull();
      expect(await ensureOpenUsageSession(gittermPaid, owner)).toEqual(expect.any(String));
      expect(
        await db.select().from(usageSession).where(eq(usageSession.workspaceId, userPaid)),
      ).toHaveLength(0);
      // The fixture image is not the sandbox agent, so both count as workspaces if counted.
      expect(await isUnderRunningLimit(owner, { kind: "workspace", max: 2 })).toBe(true);
      expect(await isUnderRunningLimit(owner, { kind: "workspace", max: 1 })).toBe(false);
    } finally {
      metering.mockRestore();
      await db
        .delete(usageSession)
        .where(inArray(usageSession.workspaceId, [userPaid, gittermPaid]));
      await db.delete(workspace).where(inArray(workspace.id, [userPaid, gittermPaid]));
      await db.delete(cloudProvider).where(eq(cloudProvider.id, boatProviderId));
    }
  });

  test("project snapshots on the user's account and on GitTerm's never mix", async () => {
    const { id } = await connect();
    const repositoryUrl = `https://github.com/example/${randomUUID()}`;
    const saved = await db
      .insert(sandboxSnapshot)
      .values(
        [id, null].map((providerConnectionId) => ({
          userId: owner,
          cloudProviderId: providerId,
          label: "project",
          repositoryUrl,
          externalSnapshotId: `snap-${providerConnectionId ?? "gitterm"}`,
          providerConnectionId,
        })),
      )
      .returning();
    try {
      const find = (providerConnectionId: string | null) =>
        findProjectSnapshot({
          userId: owner,
          repositoryUrl,
          cloudProviderId: providerId,
          providerConnectionId,
        });
      expect((await find(id))?.externalSnapshotId).toBe(`snap-${id}`);
      expect((await find(null))?.externalSnapshotId).toBe("snap-gitterm");
    } finally {
      await db.delete(sandboxSnapshot).where(
        inArray(
          sandboxSnapshot.id,
          saved.map((row) => row.id),
        ),
      );
    }
  });
});
