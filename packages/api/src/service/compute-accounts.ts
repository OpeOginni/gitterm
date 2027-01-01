/**
 * Users' own Boat and InstaBox accounts, connected with OAuth. Refreshes run under the
 * connection's row lock: both providers rotate refresh tokens and revoke the grant on a replay.
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, db, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "@gitterm/db";
import {
  sandboxProviderConnection,
  type SandboxProviderConnection,
} from "@gitterm/db/schema/sandbox-connection";
import { sandboxSnapshot, workspace, workspaceTermination } from "@gitterm/db/schema/workspace";
import env from "@gitterm/env/server";
import {
  isOAuthSandboxProvider,
  OAUTH_SANDBOX_PROVIDERS,
  type OAuthSandboxProviderKey,
} from "@gitterm/schema/provider-registry";
import { apiPath } from "@gitterm/schema/url";
import { z } from "zod";
import type { Entitlements } from "@gitterm/schema/billing";
import { canUseProvider, getBilling } from "../billing";
import {
  ComputeAccountTRPCError,
  computeAccountFailure,
  computeAccountNeedsReauthError,
  computeAccountProviderName,
} from "../utils/compute-account-error";
import { getProviderConfigService } from "./config/provider-config";
import { isUnderRunningLimit, runningLimit, type ComputeKind } from "./workspace-provisioning";
import { encryptionContext, getEncryptionService } from "./encryption";

const PENDING_TTL_MS = 15 * 60_000;
const REFRESH_MARGIN_MS = 5 * 60_000;
/** InstaBox refresh tokens live 30 days; refresh idle connections well before that. */
const DEFAULT_STALE_AFTER_MS = 14 * 24 * 60 * 60_000;
const DEFAULT_INSTABOX_BASE_URL = "https://api.instabox.sh";
const BOAT_API_URL = "https://boat.dev/api/v1";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (input, init) => fetch(input, init);
/** Tests replace the provider HTTP calls; pass nothing to restore `fetch`. */
export function setComputeAccountFetch(next?: FetchLike) {
  fetchImpl = next ?? ((input, init) => fetch(input, init));
}

export interface ComputeAccountOAuthEndpoints {
  authorizeUrl: string;
  tokenUrl: string;
  revokeUrl: string;
  issuer: string;
  scopes: string;
}

export function computeAccountOAuthEndpoints(
  provider: OAuthSandboxProviderKey,
  baseURL?: string | null,
): ComputeAccountOAuthEndpoints {
  if (provider === "boat")
    return {
      authorizeUrl: "https://boat.dev/api/boat/oauth2/authorize",
      tokenUrl: "https://boat.dev/api/boat/oauth2/token",
      revokeUrl: "https://boat.dev/api/boat/oauth2/revoke",
      issuer: "https://boat.dev",
      scopes:
        "account.read sandbox.create sandbox.read sandbox.update sandbox.stop sandbox.resume sandbox.delete-own exec file.read file.write host snapshot.read snapshot.write",
    };
  const base = instaboxBaseUrl(baseURL);
  return {
    authorizeUrl: `${base}/oauth/authorize`,
    tokenUrl: `${base}/oauth/token`,
    revokeUrl: `${base}/oauth/revoke`,
    issuer: base,
    scopes: "machines:read machines:write machines:delete images:read images:write images:delete",
  };
}

const instaboxBaseUrl = (baseURL?: string | null) =>
  (baseURL?.trim() || DEFAULT_INSTABOX_BASE_URL).replace(/\/+$/, "");

export const computeAccountCallbackUrl = (provider: OAuthSandboxProviderKey) =>
  apiPath(
    env.API_URL || env.BASE_URL || `http://${env.BASE_DOMAIN}`,
    `compute-accounts/${provider}/callback`,
  );

export interface ComputeAccountProviderAvailability {
  enabled: boolean;
  /** Sandboxes run only on users' own accounts, connected through the OAuth app. */
  oauthConfigured: boolean;
  /** Sandboxes run on the deployment's own account. Never true alongside oauthConfigured. */
  gittermHosted: boolean;
  oauthClientId: string | null;
  oauthClientSecret: string | null;
  baseURL: string | null;
}

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

export async function getComputeAccountProviderAvailability(
  provider: OAuthSandboxProviderKey,
): Promise<ComputeAccountProviderAvailability> {
  const config = await getProviderConfigService().getProviderConfigForUse(provider);
  const oauthClientId = text(config?.oauthClientId);
  const oauthConfigured = Boolean(config && oauthClientId);
  // A config saved before the two became exclusive may hold both: the OAuth app wins.
  const gittermHosted = Boolean(config && text(config.apiKey)) && !oauthConfigured;
  return {
    enabled: Boolean(config),
    oauthConfigured,
    gittermHosted,
    oauthClientId,
    oauthClientSecret: text(config?.oauthClientSecret),
    baseURL: text(config?.baseURL),
  };
}

export interface ComputeAccountOAuthClient {
  clientId: string | null;
  clientSecret: string | null;
  baseURL: string | null;
}

/**
 * Read even while the provider is off: existing connections must still refresh, pause,
 * terminate and revoke. Only new sign-ins and sandboxes check that it is on.
 */
export async function getComputeAccountOAuthClient(
  provider: OAuthSandboxProviderKey,
): Promise<ComputeAccountOAuthClient> {
  const config = (await getProviderConfigService().getProviderConfigByName(provider))?.config;
  return {
    clientId: text(config?.oauthClientId),
    clientSecret: text(config?.oauthClientSecret),
    baseURL: text(config?.baseURL),
  };
}

// ---- Stored auth ----

const storedAuth = z.object({
  accessToken: z.string().optional(),
  refreshToken: z.string().optional(),
  /** Epoch milliseconds. */
  expiresAt: z.number().optional(),
  scope: z.string().optional(),
  /** Boat organization to name on each call, when the grant needs one. */
  orgId: z.string().optional(),
  /** A sign-in in progress. It replaces the grant only when its callback completes. */
  pendingOAuth: z
    .object({
      state: z.string(),
      verifier: z.string(),
      redirectUri: z.string(),
      expiresAt: z.number(),
    })
    .optional(),
});
export type StoredComputeAccountAuth = z.infer<typeof storedAuth>;

export const computeAccountAuthContext = (row: { userId: string; id: string }) =>
  encryptionContext("sandbox-connection", row.userId, row.id);

function encryptAuth(row: { userId: string; id: string }, auth: StoredComputeAccountAuth) {
  return getEncryptionService().encryptForRecord(
    JSON.stringify(auth),
    computeAccountAuthContext(row),
  );
}

function decryptAuth(row: {
  userId: string;
  id: string;
  encryptedAuth: string | null;
}): StoredComputeAccountAuth {
  if (!row.encryptedAuth) return {};
  const parsed = storedAuth.safeParse(
    JSON.parse(
      getEncryptionService().decryptForRecord(row.encryptedAuth, computeAccountAuthContext(row)),
    ),
  );
  return parsed.success ? parsed.data : {};
}

function asProvider(key: string): OAuthSandboxProviderKey {
  if (!(OAUTH_SANDBOX_PROVIDERS as readonly string[]).includes(key))
    throw new Error(`Unknown compute account provider: ${key}`);
  return key as OAuthSandboxProviderKey;
}

// ---- Provider HTTP ----

interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  expiresAt: number;
  scope?: string;
}

type TokenResult =
  | { ok: true; tokens: TokenSet }
  | { ok: false; status: number; error: string | null };

/** Posts to the token endpoint. Client credentials go in the form body, never also as Basic. */
export async function requestComputeAccountTokens(
  tokenUrl: string,
  client: { clientId: string; clientSecret: string | null },
  params: Record<string, string>,
): Promise<TokenResult> {
  const body = new URLSearchParams({ ...params, client_id: client.clientId });
  if (client.clientSecret) body.set("client_secret", client.clientSecret);
  const response = await fetchImpl(tokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body,
    signal: AbortSignal.timeout(30_000),
  });
  const json = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!response.ok || typeof json?.access_token !== "string")
    return {
      ok: false,
      status: response.status,
      error: typeof json?.error === "string" ? json.error : null,
    };
  const expiresIn = typeof json.expires_in === "number" ? json.expires_in : 3600;
  return {
    ok: true,
    tokens: {
      accessToken: json.access_token,
      refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
      expiresAt: Date.now() + expiresIn * 1000,
      scope: typeof json.scope === "string" ? json.scope : undefined,
    },
  };
}

interface BoatPlace {
  id: string;
  name?: string;
  type?: string;
  active?: boolean;
}

/**
 * Picks the Boat wallet a connection bills. With one ticked place Boat uses it; with several,
 * it uses the person's default only when that is ticked, so name the place otherwise. A
 * reconnect keeps `preferredAccountId`, the place already connected, while it is still ticked.
 */
export function resolveBoatAccount(
  user: { id?: string; login?: string; email?: string | null; displayName?: string } | null,
  places: BoatPlace[],
  preferredAccountId?: string | null,
): { accountId: string | null; accountLabel: string; orgId?: string } {
  const userLabel = user?.displayName || user?.login || user?.email || "Boat account";
  const chosen =
    (preferredAccountId ? places.find((place) => place.id === preferredAccountId) : undefined) ??
    places.find((place) => place.active) ??
    places.find((place) => place.type === "personal") ??
    places[0];
  if (!chosen) return { accountId: user?.id ?? null, accountLabel: userLabel };
  const isOrg = chosen.type === "org";
  const named = isOrg || (places.length > 1 && !chosen.active);
  return {
    accountId: chosen.id,
    accountLabel: isOrg && chosen.name ? chosen.name : userLabel,
    ...(named ? { orgId: chosen.id } : {}),
  };
}

async function getJson(url: string, accessToken: string): Promise<any> {
  const response = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

type ComputeAccountIdentity = { accountId: string; accountLabel: string; orgId?: string };

/**
 * The account and Boat organization the grant reaches, or null when the provider didn't say:
 * without them a switch to another account would go unnoticed.
 */
async function fetchAccount(
  provider: OAuthSandboxProviderKey,
  accessToken: string,
  baseURL: string | null,
  preferredAccountId: string | null,
): Promise<ComputeAccountIdentity | null> {
  if (provider === "boat") {
    const [me, orgs] = await Promise.all([
      getJson(`${BOAT_API_URL}/me`, accessToken).catch(() => null),
      getJson(`${BOAT_API_URL}/orgs`, accessToken).catch(() => null),
    ]);
    // Without the places, the organization to bill is unknown.
    if (!Array.isArray(orgs?.orgs)) return null;
    const account = resolveBoatAccount(me?.user ?? null, orgs.orgs, preferredAccountId);
    return account.accountId ? { ...account, accountId: account.accountId } : null;
  }
  // A grant reaches the one workspace the user picked, which is what the account is.
  const base = instaboxBaseUrl(baseURL);
  const [me, orgs] = await Promise.all([
    getJson(`${base}/v1/me`, accessToken).catch(() => null),
    getJson(`${base}/v1/orgs`, accessToken).catch(() => null),
  ]);
  const workspace =
    Array.isArray(orgs?.orgs) && orgs.orgs.length === 1
      ? orgs.orgs[0]
      : me?.orgId
        ? { id: me.orgId, name: me.org?.name }
        : null;
  if (!workspace?.id) return null;
  return {
    accountId: String(workspace.id),
    accountLabel:
      (workspace.personal ? me?.name || me?.login : workspace.name) || "InstaBox workspace",
  };
}

const base64url = (value: Buffer) => value.toString("base64url");
export const pkceChallenge = (verifier: string) =>
  base64url(createHash("sha256").update(verifier).digest());

// ---- Connections ----

export interface ComputeAccountSummary {
  provider: OAuthSandboxProviderKey;
  providerName: "Boat" | "InstaBox";
  /** Users can connect their own account. */
  available: boolean;
  gittermHosted: boolean;
  connection: {
    id: string;
    label: string | null;
    status: "connected" | "needs_reauth";
    connectedAt: Date | null;
    pauseWhenIdle: boolean;
  } | null;
}

export async function listUserComputeAccounts(userId: string): Promise<ComputeAccountSummary[]> {
  const rows = await db
    .select()
    .from(sandboxProviderConnection)
    .where(eq(sandboxProviderConnection.userId, userId));
  return Promise.all(
    OAUTH_SANDBOX_PROVIDERS.map(async (provider) => {
      const availability = await getComputeAccountProviderAvailability(provider);
      const row = rows.find((candidate) => candidate.providerKey === provider);
      return {
        provider,
        providerName: computeAccountProviderName(provider),
        available: availability.oauthConfigured,
        gittermHosted: availability.gittermHosted,
        connection:
          row && row.status !== "pending"
            ? {
                id: row.id,
                label: row.accountLabel,
                status: row.status as "connected" | "needs_reauth",
                connectedAt: row.connectedAt,
                pauseWhenIdle: row.pauseWhenIdle,
              }
            : null,
      };
    }),
  );
}

/** Whether idle workspaces on the user's own account are paused like GitTerm-billed ones. */
export async function setComputeAccountPauseWhenIdle(
  userId: string,
  provider: OAuthSandboxProviderKey,
  pauseWhenIdle: boolean,
): Promise<{ pauseWhenIdle: boolean }> {
  const [row] = await db
    .update(sandboxProviderConnection)
    .set({ pauseWhenIdle, updatedAt: new Date() })
    .where(
      and(
        eq(sandboxProviderConnection.userId, userId),
        eq(sandboxProviderConnection.providerKey, provider),
        ne(sandboxProviderConnection.status, "pending"),
      ),
    )
    .returning({ pauseWhenIdle: sandboxProviderConnection.pauseWhenIdle });
  if (!row)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: `Connect your ${computeAccountProviderName(provider)} account first.`,
    });
  return row;
}

/** The user's connection, or null when there is none or its first sign-in never completed. */
export async function getConnectedAccountForUser(
  userId: string,
  providerKey: OAuthSandboxProviderKey,
): Promise<Omit<SandboxProviderConnection, "encryptedAuth"> | null> {
  const [row] = await db
    .select()
    .from(sandboxProviderConnection)
    .where(
      and(
        eq(sandboxProviderConnection.userId, userId),
        eq(sandboxProviderConnection.providerKey, providerKey),
      ),
    );
  if (!row || row.status === "pending") return null;
  const { encryptedAuth: _encryptedAuth, ...connection } = row;
  return connection;
}

/** Starts sign-in and returns the provider's authorization URL. */
export async function startComputeAccountOAuth(
  userId: string,
  provider: OAuthSandboxProviderKey,
): Promise<{ authorizeUrl: string }> {
  const availability = await getComputeAccountProviderAvailability(provider);
  if (!availability.oauthConfigured || !availability.oauthClientId)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Connecting a ${computeAccountProviderName(provider)} account is not set up on this GitTerm.`,
    });
  const endpoints = computeAccountOAuthEndpoints(provider, availability.baseURL);
  const verifier = base64url(randomBytes(48));
  const redirectUri = computeAccountCallbackUrl(provider);

  const state = await db.transaction(async (tx) => {
    // A reconnect keeps the current grant and status: workspaces keep using it until the new
    // sign-in completes, and a cancelled one leaves it as it was.
    await tx
      .insert(sandboxProviderConnection)
      .values({ id: randomUUID(), userId, providerKey: provider, status: "pending" })
      .onConflictDoNothing({
        target: [sandboxProviderConnection.userId, sandboxProviderConnection.providerKey],
      });
    const [row] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(
        and(
          eq(sandboxProviderConnection.userId, userId),
          eq(sandboxProviderConnection.providerKey, provider),
        ),
      )
      .for("update");
    if (!row) throw new Error("Compute account connection vanished during sign-in");
    const nextState = `${row.id}.${randomBytes(32).toString("hex")}`;
    await tx
      .update(sandboxProviderConnection)
      .set({
        encryptedAuth: encryptAuth(row, {
          ...decryptAuth(row),
          pendingOAuth: {
            state: nextState,
            verifier,
            redirectUri,
            expiresAt: Date.now() + PENDING_TTL_MS,
          },
        }),
        updatedAt: new Date(),
      })
      .where(eq(sandboxProviderConnection.id, row.id));
    return nextState;
  });

  const url = new URL(endpoints.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: availability.oauthClientId,
    redirect_uri: redirectUri,
    scope: endpoints.scopes,
    state,
    code_challenge: pkceChallenge(verifier),
    code_challenge_method: "S256",
  }).toString();
  return { authorizeUrl: url.toString() };
}

const stripSlashes = (value: string) => value.replace(/\/+$/, "");
const signInExpired = () =>
  new TRPCError({
    code: "BAD_REQUEST",
    message: "This sign-in expired or was already used. Start it again.",
  });

export async function completeComputeAccountOAuth(
  userId: string,
  provider: OAuthSandboxProviderKey,
  input: { code: string; state: string; iss?: string | null },
): Promise<{ connectionId: string; accountLabel: string }> {
  const id = input.state.split(".")[0] ?? "";
  if (!z.uuid().safeParse(id).success) throw signInExpired();
  const name = computeAccountProviderName(provider);
  const availability = await getComputeAccountProviderAvailability(provider);
  if (!availability.oauthConfigured || !availability.oauthClientId)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Connecting a ${name} account is not set up on this GitTerm.`,
    });
  const endpoints = computeAccountOAuthEndpoints(provider, availability.baseURL);
  if (input.iss && stripSlashes(input.iss) !== stripSlashes(endpoints.issuer))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "The sign-in came back from an unexpected issuer.",
    });

  // Claim the sign-in before the exchange: a callback that arrives twice (a reload, a retry)
  // must not send the code twice, since a provider may revoke the grant on a reused code.
  const pending = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(
        and(
          eq(sandboxProviderConnection.id, id),
          eq(sandboxProviderConnection.userId, userId),
          eq(sandboxProviderConnection.providerKey, provider),
        ),
      )
      .for("update");
    if (!row) return null;
    const { pendingOAuth, ...auth } = decryptAuth(row);
    if (
      !pendingOAuth ||
      pendingOAuth.expiresAt < Date.now() ||
      pendingOAuth.state.length !== input.state.length ||
      !timingSafeEqual(Buffer.from(pendingOAuth.state), Buffer.from(input.state))
    )
      return null;
    await tx
      .update(sandboxProviderConnection)
      .set({ encryptedAuth: encryptAuth(row, auth), updatedAt: new Date() })
      .where(eq(sandboxProviderConnection.id, row.id));
    return { ...pendingOAuth, accountId: row.accountId };
  });
  if (!pending) throw signInExpired();

  let result: TokenResult;
  try {
    result = await requestComputeAccountTokens(
      endpoints.tokenUrl,
      { clientId: availability.oauthClientId, clientSecret: availability.oauthClientSecret },
      {
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: pending.redirectUri,
        code_verifier: pending.verifier,
      },
    );
  } catch (error) {
    console.warn(`[compute-accounts] ${provider} code exchange failed for ${id}:`, error);
    result = { ok: false, status: 0, error: null };
  }
  if (!result.ok)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${name} refused the sign-in. Try again.`,
    });
  const tokens = result.tokens;
  // InstaBox's consent page lets users untick permissions, and its token answer lists the ones
  // granted; without all of them GitTerm could create machines it can't stop or delete.
  const granted = new Set(tokens.scope?.split(/\s+/) ?? endpoints.scopes.split(" "));
  const missing =
    provider === "instabox"
      ? endpoints.scopes.split(" ").filter((scope) => !granted.has(scope))
      : [];
  if (missing.length) {
    await revokeGrant(provider, tokens);
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `${name} didn't grant every permission GitTerm needs (missing ${missing.join(", ")}). Connect again and leave them all ticked.`,
    });
  }
  const account = await fetchAccount(
    provider,
    tokens.accessToken,
    availability.baseURL,
    pending.accountId,
  ).catch(() => null);

  const outcome = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(eq(sandboxProviderConnection.id, id))
      .for("update");
    if (!locked) return { error: signInExpired() };
    const existing = decryptAuth(locked);
    // Without the account the tokens reach, a switch to another one would go unnoticed, so the
    // sign-in is refused and any current connection kept as it is.
    const identity = account;
    if (!identity)
      return {
        error: new TRPCError({
          code: "BAD_GATEWAY",
          message: `Could not read your ${name} account. Try again.`,
        }),
      };
    // Sandboxes and snapshots live in the account (Boat place, InstaBox workspace) they were
    // made in, so a reconnect to another one would strand them.
    const switched = Boolean(locked.accountId) && locked.accountId !== identity.accountId;
    if (locked.status !== "pending" && switched) {
      const blockers = await connectionBlockers(tx, locked.id);
      if (blockers.length)
        return {
          error: new TRPCError({
            code: "CONFLICT",
            message: `This sign-in is for a different ${name} account or organization than ${locked.accountLabel ?? "the connected one"}, which still has ${blockers.join(", ")}. Sign in to ${locked.accountLabel ?? "that account"} again, or delete them first.`,
          }),
        };
    }
    const now = new Date();
    await tx
      .update(sandboxProviderConnection)
      .set({
        encryptedAuth: encryptAuth(locked, {
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          scope: tokens.scope,
          orgId: identity.orgId,
          // A sign-in started since this one was claimed can still complete.
          ...(existing.pendingOAuth ? { pendingOAuth: existing.pendingOAuth } : {}),
        }),
        status: "connected",
        accountId: identity.accountId,
        accountLabel: identity.accountLabel,
        connectedAt: now,
        lastRefreshedAt: now,
        updatedAt: now,
      })
      .where(eq(sandboxProviderConnection.id, id));
    return { replaced: switched ? existing : null, accountLabel: identity.accountLabel };
  });
  if ("error" in outcome) {
    // The new grant is not kept, so nothing may hold it.
    await revokeGrant(provider, tokens);
    throw outcome.error;
  }
  // Only another account's grant is surely separate: a provider may treat a same-account sign-in
  // as the same grant, and revoking the old token would end the new one too.
  if (outcome.replaced) await revokeGrant(provider, outcome.replaced);
  return { connectionId: id, accountLabel: outcome.accountLabel };
}

export interface ComputeAccountAccess {
  accessToken: string;
  /** Boat organization to name on each call (`X-Boat-Org`), when the grant needs one. */
  orgId?: string;
  providerKey: OAuthSandboxProviderKey;
}

/** The grant is dead. Client errors are the deployment's OAuth app instead, not this grant. */
const REAUTH_ERRORS = new Set(["invalid_grant"]);
const CLIENT_ERRORS = new Set(["invalid_client", "unauthorized_client"]);
const disconnectedError = () =>
  new TRPCError({
    code: "PRECONDITION_FAILED",
    message: "This compute account was disconnected. Connect it again in GitTerm.",
  });

/**
 * Returns an access token, refreshing under the connection's row lock. Pass `failedToken` after a
 * rejection: if another worker already rotated it, the new token comes back without a refresh,
 * since replaying a rotated refresh token revokes the whole grant.
 */
export async function getComputeAccountAccessToken(
  connectionId: string,
  options: { failedToken?: string; forceRefresh?: boolean } = {},
): Promise<ComputeAccountAccess> {
  // Most calls find an unexpired token: read it without the row lock.
  const [unlocked] = await db
    .select()
    .from(sandboxProviderConnection)
    .where(eq(sandboxProviderConnection.id, connectionId));
  if (!unlocked) throw disconnectedError();
  const provider = asProvider(unlocked.providerKey);
  if (!options.forceRefresh && !options.failedToken && unlocked.status === "connected") {
    const auth = decryptAuth(unlocked);
    if (auth.accessToken && auth.expiresAt && auth.expiresAt - Date.now() > REFRESH_MARGIN_MS)
      return { accessToken: auth.accessToken, orgId: auth.orgId, providerKey: provider };
  }
  // Read before the lock, so the locked transaction never waits for a second pool connection.
  const client = await getComputeAccountOAuthClient(provider);

  const outcome = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(eq(sandboxProviderConnection.id, connectionId))
      .for("update");
    if (!row) throw disconnectedError();
    const auth = decryptAuth(row);
    if (row.status !== "connected" || !auth.accessToken) return { reauth: provider };

    const current = { accessToken: auth.accessToken, orgId: auth.orgId, providerKey: provider };
    if (options.failedToken && auth.accessToken !== options.failedToken) return current;
    if (
      !options.forceRefresh &&
      !options.failedToken &&
      auth.expiresAt &&
      auth.expiresAt - Date.now() > REFRESH_MARGIN_MS
    )
      return current;

    const markNeedsReauth = async () => {
      // The sign-in in progress, if any, stays: it is the way back.
      const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...kept } = auth;
      await tx
        .update(sandboxProviderConnection)
        .set({
          encryptedAuth: encryptAuth(row, kept),
          status: "needs_reauth",
          updatedAt: new Date(),
        })
        .where(eq(sandboxProviderConnection.id, row.id));
      // Throw after commit so the needs_reauth update survives.
      return { reauth: provider };
    };
    if (!auth.refreshToken) return markNeedsReauth();

    // The grant is fine; only the deployment's OAuth app is gone. Keep the grant for when an
    // admin restores it, instead of asking for a sign-in that cannot start.
    if (!client.clientId)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `An admin removed the ${computeAccountProviderName(provider)} OAuth app on this GitTerm, so your sign-in can't be renewed. Ask an admin to restore it.`,
      });
    const endpoints = computeAccountOAuthEndpoints(provider, client.baseURL);
    let result: TokenResult;
    try {
      result = await requestComputeAccountTokens(
        endpoints.tokenUrl,
        { clientId: client.clientId, clientSecret: client.clientSecret },
        { grant_type: "refresh_token", refresh_token: auth.refreshToken },
      );
    } catch (error) {
      // A timeout or network failure: handled as a provider outage below.
      console.warn(`[compute-accounts] ${provider} refresh request failed for ${row.id}:`, error);
      result = { ok: false, status: 0, error: null };
    }
    if (!result.ok) {
      if (result.error && REAUTH_ERRORS.has(result.error)) return markNeedsReauth();
      // A client error is the deployment's OAuth app, not this grant: the refresh token was not
      // used, so keep it for when an admin fixes the client credentials.
      console.warn(
        `[compute-accounts] ${provider} refresh failed for ${row.id}: ${result.status} ${result.error ?? ""}`,
      );
      throw new TRPCError({
        code:
          result.error && CLIENT_ERRORS.has(result.error) ? "PRECONDITION_FAILED" : "BAD_GATEWAY",
        message: `Could not refresh the ${computeAccountProviderName(provider)} sign-in. Try again shortly.`,
      });
    }
    const now = new Date();
    const next: StoredComputeAccountAuth = {
      ...auth,
      accessToken: result.tokens.accessToken,
      refreshToken: result.tokens.refreshToken ?? auth.refreshToken,
      expiresAt: result.tokens.expiresAt,
      scope: result.tokens.scope ?? auth.scope,
    };
    // Saved before the lock is released, so no other worker can replay the old refresh token.
    await tx
      .update(sandboxProviderConnection)
      .set({
        encryptedAuth: encryptAuth(row, next),
        status: "connected",
        lastRefreshedAt: now,
        updatedAt: now,
      })
      .where(eq(sandboxProviderConnection.id, row.id));
    return { accessToken: result.tokens.accessToken, orgId: next.orgId, providerKey: provider };
  });
  if ("reauth" in outcome) throw computeAccountNeedsReauthError(outcome.reauth);
  return outcome;
}

/**
 * Marks a connection for re-authentication after the provider revoked its token. A `failedToken`
 * that was already rotated away is ignored.
 */
export async function markComputeAccountNeedsReauth(
  connectionId: string,
  options: { failedToken?: string } = {},
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(eq(sandboxProviderConnection.id, connectionId))
      .for("update");
    if (!row) return;
    if (options.failedToken && decryptAuth(row).accessToken !== options.failedToken) return;
    await tx
      .update(sandboxProviderConnection)
      .set({ status: "needs_reauth", updatedAt: new Date() })
      .where(eq(sandboxProviderConnection.id, connectionId));
  });
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const count = () => sql<number>`count(*)::int`;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

type ConnectionResources = { live: number; teardowns: number; snapshots: number };

/** What GitTerm still manages in a connected account. */
async function connectionResources(
  tx: Transaction,
  connectionId: string,
): Promise<ConnectionResources> {
  const [[live], [teardowns], [snapshots]] = await Promise.all([
    tx
      .select({ n: count() })
      .from(workspace)
      .where(
        and(eq(workspace.providerConnectionId, connectionId), ne(workspace.status, "terminated")),
      ),
    tx
      .select({ n: count() })
      .from(workspaceTermination)
      .innerJoin(workspace, eq(workspace.id, workspaceTermination.workspaceId))
      .where(eq(workspace.providerConnectionId, connectionId)),
    tx
      .select({ n: count() })
      .from(sandboxSnapshot)
      .where(eq(sandboxSnapshot.providerConnectionId, connectionId)),
  ]);
  return { live: live?.n ?? 0, teardowns: teardowns?.n ?? 0, snapshots: snapshots?.n ?? 0 };
}

const describeResources = ({ live, teardowns, snapshots }: ConnectionResources) =>
  [
    live ? `${plural(live, "sandbox")} still running or paused` : null,
    teardowns ? `${plural(teardowns, "sandbox")} still being deleted` : null,
    snapshots ? plural(snapshots, "snapshot") : null,
  ].filter((phrase): phrase is string => phrase !== null);

const connectionBlockers = async (tx: Transaction, connectionId: string) =>
  describeResources(await connectionResources(tx, connectionId));

/**
 * Disconnects once nothing GitTerm manages lives in the account. A connection that needs a new
 * sign-in can't reach it: it waits only for workspaces and drops pending deletions and snapshots.
 */
export async function disconnectComputeAccount(
  userId: string,
  provider: OAuthSandboxProviderKey,
): Promise<{ success: true; message?: string }> {
  const name = computeAccountProviderName(provider);
  const removed = await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(sandboxProviderConnection)
      .where(
        and(
          eq(sandboxProviderConnection.userId, userId),
          eq(sandboxProviderConnection.providerKey, provider),
        ),
      )
      .for("update");
    if (!row) return null;
    const resources = await connectionResources(tx, row.id);
    const dead = row.status === "needs_reauth";
    const blockers = describeResources(
      dead ? { live: resources.live, teardowns: 0, snapshots: 0 } : resources,
    );
    if (blockers.length)
      throw new TRPCError({
        code: "CONFLICT",
        message: `Your ${name} account still has ${blockers.join(", ")}. Delete them before disconnecting.`,
      });
    const abandoned = describeResources({ ...resources, live: 0 });
    if (dead && abandoned.length) {
      const onConnection = tx
        .select({ id: workspace.id })
        .from(workspace)
        .where(eq(workspace.providerConnectionId, row.id));
      await tx
        .delete(workspaceTermination)
        .where(inArray(workspaceTermination.workspaceId, onConnection));
      await tx.delete(sandboxSnapshot).where(eq(sandboxSnapshot.providerConnectionId, row.id));
    }
    await tx.delete(sandboxProviderConnection).where(eq(sandboxProviderConnection.id, row.id));
    return { auth: decryptAuth(row), abandoned: dead ? abandoned : [] };
  });
  if (!removed) return { success: true };
  await revokeGrant(provider, removed.auth);
  return removed.abandoned.length
    ? {
        success: true,
        message: `GitTerm no longer manages the ${removed.abandoned.join(" and ")} on your ${name} account. Remove anything left there in ${name}.`,
      }
    : { success: true };
}

/** Best effort: a provider that is down never blocks a disconnect. */
async function revokeGrant(provider: OAuthSandboxProviderKey, auth: StoredComputeAccountAuth) {
  const token = auth.refreshToken ?? auth.accessToken;
  if (!token) return;
  try {
    const client = await getComputeAccountOAuthClient(provider);
    if (!client.clientId) return;
    const body = new URLSearchParams({
      token,
      token_type_hint: auth.refreshToken ? "refresh_token" : "access_token",
      client_id: client.clientId,
    });
    if (client.clientSecret) body.set("client_secret", client.clientSecret);
    const response = await fetchImpl(
      computeAccountOAuthEndpoints(provider, client.baseURL).revokeUrl,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
        signal: AbortSignal.timeout(5_000),
      },
    );
    await response.body?.cancel().catch(() => undefined);
  } catch (error) {
    console.warn(`[compute-accounts] ${provider} revoke failed:`, error);
  }
}

/** Refreshes connections idle long enough that their refresh token could expire. */
export async function refreshStaleComputeAccountConnections(
  options: { staleAfterMs?: number; limit?: number } = {},
): Promise<{ refreshed: number; failed: number }> {
  const cutoff = new Date(Date.now() - (options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS));
  const rows = await db
    .select({ id: sandboxProviderConnection.id })
    .from(sandboxProviderConnection)
    .where(
      and(
        eq(sandboxProviderConnection.status, "connected"),
        isNotNull(sandboxProviderConnection.encryptedAuth),
        or(
          lt(sandboxProviderConnection.lastRefreshedAt, cutoff),
          and(
            isNull(sandboxProviderConnection.lastRefreshedAt),
            lt(sandboxProviderConnection.connectedAt, cutoff),
          ),
        ),
      ),
    )
    .orderBy(sql`${sandboxProviderConnection.lastRefreshedAt} asc nulls first`)
    .limit(options.limit ?? 100);
  let refreshed = 0;
  let failed = 0;
  for (const { id } of rows) {
    try {
      await getComputeAccountAccessToken(id, { forceRefresh: true });
      refreshed++;
    } catch (error) {
      failed++;
      console.warn(`[compute-accounts] Background refresh failed for ${id}:`, error);
      // Retry in an hour, behind the rest, so failing connections never crowd out the others.
      await db
        .update(sandboxProviderConnection)
        .set({ lastRefreshedAt: new Date(cutoff.getTime() + 60 * 60_000) })
        .where(eq(sandboxProviderConnection.id, id))
        .catch(() => undefined);
    }
  }
  return { refreshed, failed };
}

// ---- Paying for a new sandbox ----

/**
 * Whether a create the user's own account refused could run on GitTerm credits instead. Only
 * creates ask: a resume, restart or exec stays on the account it started on.
 */
export async function canUseGittermCreditsFor(input: {
  userId: string;
  provider: OAuthSandboxProviderKey;
  kind: ComputeKind;
  entitlements: Entitlements;
  /** Whether the plan may use the chosen machine on the deployment's account. */
  machineAllowed: boolean;
  machineProfileId?: string | null;
}): Promise<boolean> {
  try {
    if (!input.machineAllowed || !canUseProvider(input.entitlements, input.provider)) return false;
    if (!(await getComputeAccountProviderAvailability(input.provider)).gittermHosted) return false;
    const allowance = await (
      await getBilling()
    ).checkRunAllowance(input.userId, {
      action: "create",
      machineProfileId: input.machineProfileId ?? undefined,
    });
    if (!allowance.allowed) return false;
    return await isUnderRunningLimit(input.userId, runningLimit(input.entitlements, input.kind));
  } catch (error) {
    console.warn("[compute-accounts] Could not check the GitTerm credits fallback:", error);
    return false;
  }
}

/**
 * The user's connected account a new Boat or InstaBox sandbox runs on, or null to run it on the
 * deployment's account with GitTerm credits. `useGittermCredits` asks for the latter even with
 * a connection. Throws when neither can run it.
 */
export async function resolveComputeAccountPayer(input: {
  userId: string;
  providerKey: string;
  useGittermCredits?: boolean;
  /** Asked only when the connection needs a new sign-in. */
  canUseGittermCredits: () => Promise<boolean>;
}): Promise<string | null> {
  const provider = input.providerKey;
  if (!isOAuthSandboxProvider(provider)) return null;
  const name = computeAccountProviderName(provider);
  const availability = await getComputeAccountProviderAvailability(provider);
  // A disabled provider keeps serving the sandboxes it has, but takes no new ones.
  if (!availability.enabled)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `${name} is turned off on this GitTerm.`,
    });
  if (input.useGittermCredits) {
    if (availability.oauthConfigured)
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: `GitTerm doesn't host ${name} here. Connect your ${name} account in Compute settings to launch on ${name}.`,
      });
    return null;
  }
  const connection = await getConnectedAccountForUser(input.userId, provider);
  if (connection?.status === "needs_reauth") {
    const reauth = computeAccountNeedsReauthError(provider);
    throw new ComputeAccountTRPCError(
      {
        ...reauth.computeAccountError,
        canUseGittermCredits: await input.canUseGittermCredits(),
      },
      reauth.message,
    );
  }
  if (connection?.status === "connected") return connection.id;
  if (availability.oauthConfigured)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Connect your ${name} account in Compute settings to launch on ${name}.`,
    });
  return null;
}

/**
 * A provider failure on the user's own account as an error they can act on; any other error
 * comes back as is. The transport already marked a revoked grant, guarded by the failed token.
 */
export async function translateComputeAccountError(
  error: unknown,
  context: {
    provider: OAuthSandboxProviderKey;
    /** Always false outside a create. */
    canUseGittermCredits: boolean | (() => Promise<boolean>);
  },
): Promise<unknown> {
  if (!computeAccountFailure(error, context.provider, false)) return error;
  const canUse =
    typeof context.canUseGittermCredits === "function"
      ? await context.canUseGittermCredits()
      : context.canUseGittermCredits;
  return computeAccountFailure(error, context.provider, canUse)!;
}

// ---- The user's accounts, for provider lists and create checks ----

/** No GitTerm credits fallback: for anything but a create the user's own account refused. */
export const noGittermCredits = async () => false;

export type ComputeAccountView = { status: "connected" | "needs_reauth"; label: string | null };

/**
 * For each Boat or InstaBox provider in `providers`: the user's own account there, and whether
 * to hide the provider because only users' own accounts run there and the user has none.
 */
export async function userComputeAccounts(
  userId: string,
  providers: Array<{ providerKey: string }>,
): Promise<Map<string, { account: ComputeAccountView | null; hidden: boolean }>> {
  const keys = [
    ...new Set(providers.map((provider) => provider.providerKey).filter(isOAuthSandboxProvider)),
  ];
  const result = new Map<string, { account: ComputeAccountView | null; hidden: boolean }>();
  if (!keys.length) return result;
  const rows = await db
    .select({
      providerKey: sandboxProviderConnection.providerKey,
      status: sandboxProviderConnection.status,
      label: sandboxProviderConnection.accountLabel,
    })
    .from(sandboxProviderConnection)
    .where(eq(sandboxProviderConnection.userId, userId));
  await Promise.all(
    keys.map(async (key) => {
      const row = rows.find((candidate) => candidate.providerKey === key);
      const account =
        row && row.status !== "pending"
          ? { status: row.status as ComputeAccountView["status"], label: row.label }
          : null;
      const hidden = !account && (await getComputeAccountProviderAvailability(key)).oauthConfigured;
      result.set(key, { account, hidden });
    }),
  );
  return result;
}
