import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { SandboxProviderKey, SandboxStopped } from "./types";

/** A provider telling Gitterm that a sandbox paused, resumed, or ended by itself. */
export type SandboxLifecycleEvent = {
  sandboxId: string;
  /** Alternate provider handle ids to match (e.g. InstaBox mac-/win- prefixes). Defaults to [sandboxId]. */
  matchIds?: string[];
  kind: "paused" | "resumed" | "terminated";
  at: Date;
  stopped?: SandboxStopped;
  /** A pause that may be a termination: ask the provider before dropping the sandbox. */
  verifyTermination?: boolean;
};

export type SandboxWebhookAdapter = {
  verify(secret: string, rawBody: string, headers: Record<string, string | undefined>): boolean;
  /** Returns null for verified non-lifecycle events (e.g. webhook.test, created, snapshot.*). */
  parse(rawBody: string): SandboxLifecycleEvent | null;
};

/** Deliveries older (or newer) than this are rejected as replays. */
const MAX_SKEW_SECONDS = 300;

function header(headers: Record<string, string | undefined>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers))
    if (key.toLowerCase() === name && value) return value;
  return undefined;
}

function recent(timestamp: string): boolean {
  const issuedAt = Number(timestamp);
  return Number.isFinite(issuedAt) && Math.abs(Date.now() / 1000 - issuedAt) <= MAX_SKEW_SECONDS;
}

function sameBytes(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Standard Webhooks: `webhook-signature` holds one or more space-separated
 * `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`, so a rotated secret still verifies.
 */
function verifyStandardWebhook(
  key: Buffer,
  rawBody: string,
  id: string | undefined,
  timestamp: string | undefined,
  signature: string | undefined,
): boolean {
  if (key.length === 0 || !id || !timestamp || !signature || !recent(timestamp)) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest();
  return signature
    .trim()
    .split(/\s+/)
    .some(
      (part) => part.startsWith("v1,") && sameBytes(Buffer.from(part.slice(3), "base64"), expected),
    );
}

function json(rawBody: string): Record<string, any> | null {
  try {
    const value = JSON.parse(rawBody);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function date(value: unknown): Date | null {
  if (typeof value !== "string") return null;
  const at = new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function stop(reason: SandboxStopped["reason"], detail: string | undefined): SandboxStopped {
  return detail ? { reason, detail } : { reason };
}

/** A provider-reported failure; its message says whether memory ran out. */
const errorStop = (detail: string | undefined) =>
  stop(/oom|out of memory/i.test(detail ?? "") ? "oom" : "error", detail);

/** E2B: `e2b-signature` is base64 SHA-256 of `<secret><body>` without padding. */
const e2b: SandboxWebhookAdapter = {
  verify(secret, rawBody, headers) {
    const supplied = header(headers, "e2b-signature");
    if (!secret || !supplied) return false;
    const expected = createHash("sha256")
      .update(secret + rawBody)
      .digest("base64")
      .replace(/=+$/, "");
    return sameBytes(Buffer.from(supplied), Buffer.from(expected));
  },
  parse(rawBody) {
    const body = json(rawBody);
    const sandboxId = text(body?.sandbox_id) ?? text(body?.sandboxId);
    const at = date(body?.timestamp);
    if (!sandboxId || !at) return null;
    const kind = (
      {
        "sandbox.lifecycle.paused": "paused",
        "sandbox.lifecycle.resumed": "resumed",
        "sandbox.lifecycle.killed": "terminated",
      } as const
    )[body?.type as string];
    return kind ? { sandboxId, kind, at } : null;
  },
};

/**
 * Daytona delivers through Svix: Standard Webhooks with `svix-*` (or white-labeled
 * `webhook-*`) headers and a `whsec_<base64>` secret, base64 even without the prefix.
 * Payloads are flat: `{ event, timestamp, id, oldState, newState, updatedAt, ... }`.
 */
const daytona: SandboxWebhookAdapter = {
  verify(secret, rawBody, headers) {
    const pick = (name: string) =>
      header(headers, `webhook-${name}`) ?? header(headers, `svix-${name}`);
    const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
    return verifyStandardWebhook(key, rawBody, pick("id"), pick("timestamp"), pick("signature"));
  },
  parse(rawBody) {
    const body = json(rawBody);
    const sandboxId = text(body?.id);
    const at = date(body?.updatedAt) ?? date(body?.timestamp);
    if (body?.event !== "sandbox.state.updated" || !sandboxId || !at) return null;
    const state = String(body.newState ?? "").toLowerCase();
    if (state === "started") return { sandboxId, kind: "resumed", at };
    if (state === "stopped" || state === "archived") return { sandboxId, kind: "paused", at };
    if (state === "destroying" || state === "destroyed")
      return { sandboxId, kind: "terminated", at };
    if (state === "build_failed" || (state === "error" && body.recoverable === false))
      return { sandboxId, kind: "terminated", at, stopped: errorStop(text(body.errorReason)) };
    // A recoverable error keeps the sandbox, which `recover` restarts. Without the flag the
    // sandbox may still be there, so it's paused unless the provider says it's gone.
    if (state === "error")
      return {
        sandboxId,
        kind: "paused",
        at,
        stopped: errorStop(text(body.errorReason)),
        ...(body.recoverable === true ? {} : { verifyTermination: true }),
      };
    return null;
  },
};

/**
 * boat: `x-ascii-signature` is `v1=` + hex HMAC-SHA256 of `<delivery>.<timestamp>.<body>`.
 * Events are `sandbox.*` with `data.sandbox` (public API) or `box.*` with `data.box` (Box
 * API). Only boat stopping a box itself is a lifecycle change: ready, hydrated, degraded
 * and recovered don't change what the user can run.
 */
const boat: SandboxWebhookAdapter = {
  verify(secret, rawBody, headers) {
    const delivery = header(headers, "x-ascii-delivery");
    const timestamp = header(headers, "x-ascii-timestamp");
    const supplied = header(headers, "x-ascii-signature")?.replace(/^v1=/, "");
    if (!secret || !delivery || !timestamp || !supplied || !recent(timestamp)) return false;
    if (!/^[a-f0-9]{64}$/i.test(supplied)) return false;
    const expected = createHmac("sha256", secret)
      .update(`${delivery}.${timestamp}.`)
      .update(rawBody)
      .digest();
    return sameBytes(Buffer.from(supplied, "hex"), expected);
  },
  parse(rawBody) {
    const body = json(rawBody);
    const sandboxId = text(body?.data?.sandbox?.id) ?? text(body?.data?.box?.id);
    const at = date(body?.createdAt);
    const event = String(body?.type ?? "").replace(/^(sandbox|box)\./, "");
    if (!sandboxId || !at) return null;
    if (event === "archived") return { sandboxId, kind: "paused", at };
    if (event === "error")
      return {
        sandboxId,
        kind: "paused",
        at,
        stopped: errorStop(text(body?.data?.reason)),
      };
    return null;
  },
};

/**
 * InstaBox: Standard Webhooks with a `whsec_<base64>` secret (a secret without the prefix is
 * used as UTF-8). Its machines also go by `mac-`/`win-` prefixed handles in Gitterm.
 */
const instabox: SandboxWebhookAdapter = {
  verify(secret, rawBody, headers) {
    if (!secret) return false;
    const key = secret.startsWith("whsec_")
      ? Buffer.from(secret.slice("whsec_".length), "base64")
      : Buffer.from(secret, "utf8");
    return verifyStandardWebhook(
      key,
      rawBody,
      header(headers, "webhook-id"),
      header(headers, "webhook-timestamp"),
      header(headers, "webhook-signature"),
    );
  },
  parse(rawBody) {
    const body = json(rawBody);
    const sandboxId = text(body?.data?.sandbox?.id);
    const at = date(body?.createdAt);
    if (!sandboxId || !at) return null;
    const detail = text(body?.data?.reason);
    const matchIds = [sandboxId, `mac-${sandboxId}`, `win-${sandboxId}`];
    switch (body?.type) {
      case "sandbox.suspended":
      case "sandbox.stopped":
        return { sandboxId, matchIds, kind: "paused", at };
      // Matches `info`, which reports a machine in `error` as terminated.
      case "sandbox.error":
        return {
          sandboxId,
          matchIds,
          kind: "terminated",
          at,
          stopped: errorStop(detail),
        };
      case "sandbox.deleted":
        return {
          sandboxId,
          matchIds,
          kind: "terminated",
          at,
          stopped: stop("deleted", detail),
        };
      default:
        return null;
    }
  },
};

/** Webhook verification and parsing for providers that push lifecycle events. */
export const SANDBOX_WEBHOOKS: Partial<Record<SandboxProviderKey, SandboxWebhookAdapter>> = {
  e2b,
  daytona,
  boat,
  instabox,
};
