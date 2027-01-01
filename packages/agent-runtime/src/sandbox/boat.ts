import { randomBytes } from "node:crypto";
import type { BoatApi, Middleware, Sandbox } from "@boatdev/sdk";
import {
  accountHash,
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  sandboxHandles,
  SandboxProviderError,
  shellQuote,
  terminated,
  tokenReader,
  validateLifetime,
  validatePort,
  type RefreshableSandboxAuth,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

const profile = SANDBOX_PROVIDER_PROFILES.boat;
const BASE_URL = "https://boat.dev/api/v1";
const NAME_PREFIX = "gitterm-sbx-";
/** The SDK polls every two seconds; a box is often ready sooner. */
const READY_POLL = { intervalMs: 500 };
const STOP_TIMEOUT_MS = 5 * 60_000;
const SNAPSHOT_TIMEOUT_MS = 30 * 60_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type BoatErrorBody = {
  code?: string;
  message?: string;
  billingUrl?: unknown;
  error?: string | { code?: string; message?: string; details?: { billingUrl?: unknown } } | null;
};

let sdkPromise: Promise<typeof import("@boatdev/sdk")> | undefined;
const loadSdk = () => (sdkPromise ??= import("@boatdev/sdk"));
let computeBoatPromise: Promise<typeof import("@computesdk/boat")> | undefined;
const loadComputeBoat = () => (computeBoatPromise ??= import("@computesdk/boat"));

/** Boat's JSON error body, read from a copy so the response stays readable. */
async function errorBody(error: unknown): Promise<BoatErrorBody | null> {
  const { ResponseError } = await loadSdk();
  if (!(error instanceof ResponseError)) return null;
  try {
    const body = await error.response.clone().json();
    return body && typeof body === "object" ? (body as BoatErrorBody) : null;
  } catch {
    return null;
  }
}

/** 403 codes that a plan or payment change fixes, not a different credential. */
const BILLING_FORBIDDEN = new Set([
  "plan_required",
  "machine_class_plan_required",
  "trial_machine_class_not_allowed",
  "org_suspended",
]);

async function failure(error: unknown, action: string): Promise<SandboxProviderError> {
  const { ResponseError } = await loadSdk();
  if (!(error instanceof ResponseError)) return classifyFailure("Boat", error, action);
  const status = error.response.status;
  const body = await errorBody(error);
  const nested = body?.error && typeof body.error === "object" ? body.error : undefined;
  const providerCode =
    body?.code ?? nested?.code ?? (typeof body?.error === "string" ? body.error : undefined);
  const url = body?.billingUrl ?? nested?.details?.billingUrl;
  const billingUrl = typeof url === "string" ? url : undefined;
  const detail = providerCode ? ` (${providerCode})` : "";
  if (status === 402 || (status === 403 && providerCode && BILLING_FORBIDDEN.has(providerCode)))
    return new SandboxProviderError(
      "billing",
      `Boat needs a plan or billing change on the account to ${action}${detail}.`,
      { billingUrl, providerCode },
    );
  if (status === 403 && providerCode === "api_key_action_forbidden")
    return new SandboxProviderError(
      "scope",
      `The Boat credential is not allowed to ${action}${detail}.`,
      { providerCode },
    );
  if (status === 429)
    return new SandboxProviderError(
      "rate_limited",
      `Boat refused the request to ${action}: a rate or usage limit was reached${detail}.`,
      { providerCode },
    );
  if (status === 401)
    return new SandboxProviderError(
      "auth",
      `Boat rejected the credential while trying to ${action}.`,
      { providerCode },
    );
  if (status === 400 && providerCode === "org_required")
    return new SandboxProviderError(
      "provider",
      `Boat needs an organization to ${action}: set org to the Boat organization id.`,
      { providerCode },
    );
  if (status === 400 && providerCode === "environment_required")
    return new SandboxProviderError(
      "provider",
      `Boat needs an environment to ${action}: set a default environment for the organization in Boat.`,
      { providerCode },
    );
  const classified = classifyFailure("Boat", error, action);
  return new SandboxProviderError(classified.code, classified.message, { providerCode });
}

function infoFrom(box: Sandbox): SandboxProviderInfo {
  const match = new RegExp(`^${NAME_PREFIX}([a-f0-9]{10})-`).exec(box.name ?? "");
  return {
    id: box.id,
    state: ["ready", "idle", "running"].includes(box.state)
      ? "running"
      : box.state === "archived"
        ? "paused"
        : box.state === "error"
          ? box.snapshotAvailable && !box.dataExpiredAt
            ? "paused"
            : "terminated"
          : "pending",
    labels: match ? { gitterm_account_hash: match[1]!, gitterm_workload: "sandbox" } : {},
    startedAt: box.createdAt ? new Date(box.createdAt).toISOString() : null,
    expiresAt: box.archiveAfter ? new Date(box.archiveAfter).toISOString() : null,
  };
}

/**
 * A Boat box. Boat's base image includes coding agent CLIs (claude, codex, opencode); they
 * are not started and receive no credentials. At its `ttlSeconds` Boat stops and archives
 * the box rather than deleting it, so storage remains until `destroy`.
 */
export function createBoatSandboxTransport(
  config: RefreshableSandboxAuth & {
    /** Boat organization id, sent as `X-Boat-Org` on every request. */
    org?: string;
    size?: "small" | "default" | "large" | "xlarge";
    /** A named snapshot every box starts from, unless the create call names another. */
    snapshot?: string;
  },
): SandboxTransport {
  const tokens = tokenReader("Boat", config);
  const org = config.org?.trim();
  // Boat revokes an access token as soon as it is refreshed, so a 401 retries once with the
  // replacement. The retry is marked so a second 401 is returned instead of refreshing again.
  const retried = new WeakSet<RequestInit>();
  const refreshOn401: Middleware = {
    async post({ fetch, url, init, response }) {
      if (response.status !== 401) return;
      const headers = new Headers(init.headers);
      const auth = headers.get("authorization");
      const used = auth?.replace(/^Bearer\s+/i, "").trim();
      if (retried.has(init)) {
        // The replacement was refused too: the grant is gone.
        if (used) await config.onAuthRevoked?.(used).catch(() => undefined);
        return;
      }
      const next = used ? await tokens.refresh(used) : undefined;
      if (!next) return;
      headers.set("Authorization", `Bearer ${next}`);
      const retry = { ...init, headers };
      retried.add(retry);
      return fetch(url, retry);
    },
  };
  let clientPromise: Promise<BoatApi> | undefined;
  const getClient = () =>
    (clientPromise ??= loadSdk().then(
      ({ BoatApi, Configuration }) =>
        new BoatApi(
          new Configuration({
            basePath: BASE_URL,
            accessToken: () => tokens.current(),
            headers: org ? { "X-Boat-Org": org } : undefined,
            middleware: config.onAuthExpired ? [refreshOn401] : [],
          }),
        ),
    ));

  const get = async (id: string) => {
    try {
      return (await (await getClient()).get({ sandboxId: id })).sandbox;
    } catch (error) {
      throw await failure(error, "read the sandbox");
    }
  };
  const running = async (id: string) => {
    const client = await getClient();
    const box = await get(id);
    if (infoFrom(box).state !== "running")
      throw new SandboxProviderError("not_found", `The Boat box is ${box.state}.`);
    return { api: client, id, name: box.name };
  };
  // Holds no token: `client` reads the current one for every request.
  const boxes = sandboxHandles(running);

  async function destroy(id: string) {
    try {
      const client = await getClient();
      await boxes.changing(id, () =>
        client.deleteSandbox({ sandboxId: id, xAsciiConfirmDelete: id }),
      );
    } catch (error) {
      const { ResponseError } = await loadSdk();
      if (error instanceof ResponseError && error.response.status === 404) return;
      throw await failure(error, "delete the sandbox");
    }
  }

  return {
    provider: "boat",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const account = input.labels.gitterm_account ?? input.labels.gitterm_workspace ?? "managed";
      const name = `${NAME_PREFIX}${accountHash(account)}-${randomBytes(4).toString("hex")}`;
      const [client, { waitUntilReady }] = await Promise.all([getClient(), loadSdk()]);
      let created: Sandbox;
      try {
        created = (
          await client.create({
            createSandboxRequest: {
              name,
              type: (input.machine?.size as typeof config.size) ?? config.size,
              ttlSeconds: Math.ceil(input.timeoutMs / 1000),
              noEnv: true,
              ...((input.snapshot ?? config.snapshot)
                ? { from: input.snapshot ?? config.snapshot }
                : {}),
              ...(input.env ? { env: input.env } : {}),
            },
          })
        ).sandbox;
      } catch (error) {
        throw await failure(error, "create a sandbox");
      }
      const { id } = created;
      try {
        let box =
          infoFrom(created).state === "running"
            ? created
            : await waitUntilReady(client, id, READY_POLL);
        // The name says which account owns the box, so it must be there before anyone uses it.
        if (box.name !== name) {
          await client.update({ sandboxId: id, updateSandboxRequest: { name } });
          box = await get(id);
        }
        boxes.hold(id, { api: client, id, name });
        return infoFrom(box);
      } catch (error) {
        return discardFailedCreate(destroy, id, await failure(error, "prepare the sandbox"));
      }
    },

    async info(id) {
      try {
        const client = await getClient();
        const current = infoFrom((await client.get({ sandboxId: id })).sandbox);
        if (current.state !== "running") boxes.drop(id);
        return current;
      } catch (error) {
        const classified = await failure(error, "read the sandbox");
        if (classified.code === "not_found") {
          boxes.drop(id);
          return terminated(id);
        }
        throw classified;
      }
    },

    async list(labels) {
      const items: SandboxProviderInfo[] = [];
      let cursor: string | null | undefined;
      try {
        const client = await getClient();
        do {
          const page = await client.sandboxes({ limit: 100, cursor });
          for (const box of page.sandboxes) {
            const info = infoFrom(box);
            if (info.labels.gitterm_workload !== "sandbox" || info.state === "terminated") continue;
            const wanted = labels.gitterm_account ? accountHash(labels.gitterm_account) : undefined;
            if (wanted && info.labels.gitterm_account_hash !== wanted) continue;
            items.push(info);
          }
          cursor = page.pageInfo?.nextCursor;
        } while (cursor && items.length < 500);
      } catch (error) {
        throw await failure(error, "list sandboxes");
      }
      return items;
    },

    destroy,

    // Boat's stop saves the whole disk and releases the machine; resume wakes the same id.
    async pause(id) {
      try {
        const client = await getClient();
        await boxes.changing(id, async () => {
          await client.stop({ sandboxId: id });
          const deadline = Date.now() + STOP_TIMEOUT_MS;
          for (;;) {
            const { state, stop } = (await client.get({ sandboxId: id })).sandbox;
            if (state === "archived") return;
            if (stop?.status === "failing" || stop?.status === "failed")
              throw new Error(`Boat could not stop the sandbox: ${stop.error ?? "unknown error"}`);
            if (state === "error" || state === "cancelled")
              throw new Error(`The Boat sandbox entered state ${state}.`);
            if (Date.now() >= deadline)
              throw new Error("Timed out waiting for Boat to stop the sandbox.");
            await sleep(500);
          }
        });
      } catch (error) {
        throw await failure(error, "stop the sandbox");
      }
    },

    async resume(id) {
      try {
        const [client, { waitUntilReady }] = await Promise.all([getClient(), loadSdk()]);
        await boxes.changing(id, async () => {
          await client.resume({ sandboxId: id, resumeRequest: { noEnv: true } });
          await waitUntilReady(client, id, READY_POLL);
        });
      } catch (error) {
        const { ResponseError } = await loadSdk();
        if (
          error instanceof ResponseError &&
          error.response.status === 409 &&
          (await errorBody(error))?.code === "snapshot_data_expired"
        )
          throw new SandboxProviderError(
            "disk_unavailable",
            "Boat's saved workspace disk has expired.",
          );
        throw await failure(error, "resume the sandbox");
      }
    },

    async keepAlive(id, timeoutMs) {
      try {
        const client = await getClient();
        await client.update({
          sandboxId: id,
          updateSandboxRequest: { ttlSeconds: Math.ceil(timeoutMs / 1000) },
        });
      } catch (error) {
        throw await failure(error, "extend the sandbox lifetime");
      }
    },

    async run(id, script, options = {}) {
      const cd = options.cwd ? `cd ${shellQuote(options.cwd)} && ` : "";
      const timeoutSeconds = Math.ceil((options.timeoutMs ?? 60_000) / 1000);
      try {
        const client = await getClient();
        // Keep secrets in the native env field, out of shell history.
        const result = await boxes.use(id, () =>
          client.command({
            sandboxId: id,
            commandRequest: {
              command: `${cd}sh -c ${shellQuote(script)}`,
              env: options.env,
              timeoutSeconds: Math.min(600, Math.max(1, timeoutSeconds)),
            },
          }),
        );
        if (!("exitCode" in result)) throw new Error("Boat returned no command result");
        return {
          exitCode: result.timedOut ? 124 : (result.exitCode ?? 1),
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      } catch (error) {
        throw await failure(error, "run a command");
      }
    },

    async writeFile(id, path, data) {
      try {
        const { writeBoatFile } = await loadComputeBoat();
        await boxes.use(id, (sandbox) => writeBoatFile(sandbox, path, data));
      } catch (error) {
        throw await failure(error, "upload a file");
      }
    },

    async readFile(id, path) {
      try {
        const { readBoatFile } = await loadComputeBoat();
        return await boxes.use(id, (sandbox) => readBoatFile(sandbox, path));
      } catch (error) {
        throw await failure(error, "download a file");
      }
    },

    async preview(id, port) {
      validatePort(port);
      try {
        const { getBoatUrl } = await loadComputeBoat();
        const url = new URL(
          await boxes.use(id, (sandbox) => getBoatUrl(sandbox, { port, public: false })),
        );
        const token = url.searchParams.get("_token");
        if (!token) throw new Error("Missing private preview token");
        url.searchParams.delete("_token");
        return { url: url.toString(), headers: { cookie: `_port_auth=${token}` } };
      } catch (error) {
        throw await failure(error, "get a private preview");
      }
    },

    snapshots: {
      async create(id, name) {
        try {
          const client = await getClient();
          const key = name.length > 63 ? `${name.slice(0, 52)}-${accountHash(name)}` : name;
          let snapshot = (
            await client.saveNamedSnapshot({
              namedSnapshotSaveRequest: { sandboxId: id, name: key },
            })
          ).snapshot;
          const deadline = Date.now() + SNAPSHOT_TIMEOUT_MS;
          while (snapshot.status !== "ready") {
            if (snapshot.status === "failed")
              throw new Error(`Boat snapshot failed: ${snapshot.error ?? "unknown error"}`);
            if (Date.now() >= deadline) throw new Error("Timed out waiting for the Boat snapshot.");
            await sleep(2_000);
            snapshot = (await client.getNamedSnapshot({ name: key })).snapshot;
          }
          return snapshot.name;
        } catch (error) {
          throw await failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          const client = await getClient();
          await client.deleteNamedSnapshot({ name: snapshotId });
        } catch (error) {
          const classified = await failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
