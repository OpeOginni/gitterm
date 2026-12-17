import { describe, expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { SANDBOX_WEBHOOKS } from "./webhooks";

const now = () => Math.floor(Date.now() / 1000).toString();
const AT = "2026-12-01T10:00:00.000Z";

function standardSignature(key: Buffer, id: string, timestamp: string, body: string) {
  return `v1,${createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64")}`;
}

describe("e2b", () => {
  const adapter = SANDBOX_WEBHOOKS.e2b!;
  const secret = "e2b-secret";
  const body = JSON.stringify({
    type: "sandbox.lifecycle.paused",
    sandbox_id: "sbx1",
    timestamp: AT,
  });
  const sign = (secret: string, body: string) =>
    createHash("sha256")
      .update(secret + body)
      .digest("base64")
      .replace(/=+$/, "");

  test("verifies the unpadded base64 SHA-256 signature, headers in any case", () => {
    expect(adapter.verify(secret, body, { "e2b-signature": sign(secret, body) })).toBe(true);
    expect(adapter.verify(secret, body, { "E2B-Signature": sign(secret, body) })).toBe(true);
  });

  test("rejects tampered bodies, wrong secrets, and missing signatures", () => {
    const signature = sign(secret, body);
    expect(adapter.verify(secret, `${body} `, { "e2b-signature": signature })).toBe(false);
    expect(adapter.verify("other", body, { "e2b-signature": signature })).toBe(false);
    expect(adapter.verify(secret, body, { "e2b-signature": `${signature}=` })).toBe(false);
    expect(adapter.verify(secret, body, {})).toBe(false);
    expect(adapter.verify("", body, { "e2b-signature": sign("", body) })).toBe(false);
  });

  test("parses paused, resumed, and killed", () => {
    expect(adapter.parse(body)).toEqual({
      sandboxId: "sbx1",
      kind: "paused",
      at: new Date(AT),
    });
    expect(
      adapter.parse(
        JSON.stringify({
          type: "sandbox.lifecycle.resumed",
          sandboxId: "sbx2",
          timestamp: AT,
        }),
      ),
    ).toEqual({ sandboxId: "sbx2", kind: "resumed", at: new Date(AT) });
    expect(
      adapter.parse(
        JSON.stringify({
          type: "sandbox.lifecycle.killed",
          sandbox_id: "sbx3",
          timestamp: AT,
        }),
      ),
    ).toEqual({ sandboxId: "sbx3", kind: "terminated", at: new Date(AT) });
  });

  test("ignores created, updated, malformed, and id-less events", () => {
    for (const type of ["sandbox.lifecycle.created", "sandbox.lifecycle.updated"])
      expect(adapter.parse(JSON.stringify({ type, sandbox_id: "sbx", timestamp: AT }))).toBeNull();
    expect(
      adapter.parse(JSON.stringify({ type: "sandbox.lifecycle.killed", timestamp: AT })),
    ).toBeNull();
    expect(
      adapter.parse(
        JSON.stringify({
          type: "sandbox.lifecycle.killed",
          sandbox_id: "s",
          timestamp: "x",
        }),
      ),
    ).toBeNull();
    expect(adapter.parse("not json")).toBeNull();
  });
});

describe("instabox", () => {
  const adapter = SANDBOX_WEBHOOKS.instabox!;
  const keyBytes = Buffer.from("instabox-signing-key");
  const secret = `whsec_${keyBytes.toString("base64")}`;
  const event = (type: string, data: Record<string, unknown> = {}) =>
    JSON.stringify({
      id: "evt",
      type,
      createdAt: AT,
      data: { sandbox: { id: "m1" }, ...data },
    });
  const body = event("sandbox.suspended");
  const headers = (signature: string, timestamp = now(), id = "msg_1") => ({
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signature,
  });

  test("verifies Standard Webhooks signatures with a whsec_ secret", () => {
    const timestamp = now();
    const signature = standardSignature(keyBytes, "msg_1", timestamp, body);
    expect(adapter.verify(secret, body, headers(signature, timestamp))).toBe(true);
    expect(
      adapter.verify(secret, body, {
        "Webhook-Id": "msg_1",
        "WEBHOOK-TIMESTAMP": timestamp,
        "Webhook-Signature": signature,
      }),
    ).toBe(true);
  });

  test("uses a secret without the whsec_ prefix as UTF-8", () => {
    const timestamp = now();
    const signature = standardSignature(Buffer.from("plain"), "msg_1", timestamp, body);
    expect(adapter.verify("plain", body, headers(signature, timestamp))).toBe(true);
  });

  test("accepts any of several rotated signatures", () => {
    const timestamp = now();
    const old = standardSignature(Buffer.from("old-key"), "msg_1", timestamp, body);
    const current = standardSignature(keyBytes, "msg_1", timestamp, body);
    expect(adapter.verify(secret, body, headers(`v1,bm9wZQ== ${old} ${current}`, timestamp))).toBe(
      true,
    );
    expect(adapter.verify(secret, body, headers(`v2,${current.slice(3)}`, timestamp))).toBe(false);
  });

  test("rejects tampered bodies, wrong secrets, other ids, and stale or future timestamps", () => {
    const timestamp = now();
    const signature = standardSignature(keyBytes, "msg_1", timestamp, body);
    expect(adapter.verify(secret, `${body} `, headers(signature, timestamp))).toBe(false);
    expect(adapter.verify("whsec_b3RoZXI=", body, headers(signature, timestamp))).toBe(false);
    expect(adapter.verify(secret, body, headers(signature, timestamp, "msg_2"))).toBe(false);
    expect(adapter.verify("", body, headers(signature, timestamp))).toBe(false);
    expect(adapter.verify(secret, body, { "webhook-signature": signature })).toBe(false);

    for (const skew of [-301, 301]) {
      const stale = String(Number(timestamp) + skew);
      const replay = standardSignature(keyBytes, "msg_1", stale, body);
      expect(adapter.verify(secret, body, headers(replay, stale))).toBe(false);
    }
    const nearby = String(Number(timestamp) - 200);
    expect(
      adapter.verify(
        secret,
        body,
        headers(standardSignature(keyBytes, "msg_1", nearby, body), nearby),
      ),
    ).toBe(true);
  });

  test("parses suspended and stopped as paused with mac-/win- handles", () => {
    const matchIds = ["m1", "mac-m1", "win-m1"];
    for (const type of ["sandbox.suspended", "sandbox.stopped"])
      expect(adapter.parse(event(type))).toEqual({
        sandboxId: "m1",
        matchIds,
        kind: "paused",
        at: new Date(AT),
      });
  });

  test("parses error and deleted as terminated, keeping the reason", () => {
    expect(adapter.parse(event("sandbox.error", { reason: "host failure" }))).toEqual({
      sandboxId: "m1",
      matchIds: ["m1", "mac-m1", "win-m1"],
      kind: "terminated",
      at: new Date(AT),
      stopped: { reason: "error", detail: "host failure" },
    });
    expect(adapter.parse(event("sandbox.error", { reason: "Out of memory" }))?.stopped).toEqual({
      reason: "oom",
      detail: "Out of memory",
    });
    expect(adapter.parse(event("sandbox.error"))?.stopped).toEqual({
      reason: "error",
    });
    expect(adapter.parse(event("sandbox.deleted", { reason: "lease ended" }))).toMatchObject({
      kind: "terminated",
      stopped: { reason: "deleted", detail: "lease ended" },
    });
  });

  test("ignores test, created, snapshot, and subject-less events", () => {
    for (const type of ["webhook.test", "sandbox.created", "sandbox.running", "snapshot.ready"])
      expect(adapter.parse(event(type))).toBeNull();
    expect(
      adapter.parse(
        JSON.stringify({
          id: "e",
          type: "sandbox.deleted",
          createdAt: AT,
          data: {},
        }),
      ),
    ).toBeNull();
  });
});

describe("daytona", () => {
  const adapter = SANDBOX_WEBHOOKS.daytona!;
  const keyBytes = Buffer.from("daytona-svix-key");
  const secret = `whsec_${keyBytes.toString("base64")}`;
  const state = (newState: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      event: "sandbox.state.updated",
      timestamp: "2026-12-01T09:59:59.000Z",
      id: "dt1",
      oldState: "started",
      newState,
      updatedAt: AT,
      ...extra,
    });
  const body = state("stopped");

  test("verifies Svix signatures under svix-* or webhook-* headers", () => {
    const timestamp = now();
    const signature = standardSignature(keyBytes, "msg_1", timestamp, body);
    expect(
      adapter.verify(secret, body, {
        "svix-id": "msg_1",
        "svix-timestamp": timestamp,
        "svix-signature": signature,
      }),
    ).toBe(true);
    expect(
      adapter.verify(secret, body, {
        "Webhook-Id": "msg_1",
        "Webhook-Timestamp": timestamp,
        "Webhook-Signature": `v1,b2xk ${signature}`,
      }),
    ).toBe(true);
    // Svix decodes a secret without the prefix as base64 too.
    expect(
      adapter.verify(keyBytes.toString("base64"), body, {
        "svix-id": "msg_1",
        "svix-timestamp": timestamp,
        "svix-signature": signature,
      }),
    ).toBe(true);
  });

  test("rejects tampered bodies, wrong secrets, and replays", () => {
    const timestamp = now();
    const signature = standardSignature(keyBytes, "msg_1", timestamp, body);
    const svix = (signature: string, timestamp: string) => ({
      "svix-id": "msg_1",
      "svix-timestamp": timestamp,
      "svix-signature": signature,
    });
    expect(adapter.verify(secret, state("started"), svix(signature, timestamp))).toBe(false);
    expect(adapter.verify("whsec_b3RoZXI=", body, svix(signature, timestamp))).toBe(false);
    const stale = String(Number(timestamp) - 600);
    expect(
      adapter.verify(secret, body, svix(standardSignature(keyBytes, "msg_1", stale, body), stale)),
    ).toBe(false);
    expect(adapter.verify(secret, body, {})).toBe(false);
  });

  test("maps state changes to lifecycle events at updatedAt", () => {
    const at = new Date(AT);
    expect(adapter.parse(state("started"))).toEqual({
      sandboxId: "dt1",
      kind: "resumed",
      at,
    });
    expect(adapter.parse(state("stopped"))).toEqual({
      sandboxId: "dt1",
      kind: "paused",
      at,
    });
    expect(adapter.parse(state("archived"))).toEqual({
      sandboxId: "dt1",
      kind: "paused",
      at,
    });
    expect(adapter.parse(state("destroying"))).toEqual({
      sandboxId: "dt1",
      kind: "terminated",
      at,
    });
    expect(adapter.parse(state("destroyed"))).toEqual({
      sandboxId: "dt1",
      kind: "terminated",
      at,
    });
    expect(adapter.parse(state("started", { updatedAt: undefined }))?.at).toEqual(
      new Date("2026-12-01T09:59:59.000Z"),
    );
  });

  test("maps errors by recoverability, asking the provider when Daytona doesn't say", () => {
    expect(
      adapter.parse(state("error", { errorReason: "disk failure", recoverable: false })),
    ).toEqual({
      sandboxId: "dt1",
      kind: "terminated",
      at: new Date(AT),
      stopped: { reason: "error", detail: "disk failure" },
    });
    expect(
      adapter.parse(state("error", { errorReason: "Container OOMKilled", recoverable: true })),
    ).toEqual({
      sandboxId: "dt1",
      kind: "paused",
      at: new Date(AT),
      stopped: { reason: "oom", detail: "Container OOMKilled" },
    });
    expect(adapter.parse(state("error", { errorReason: "disk failure" }))).toEqual({
      sandboxId: "dt1",
      kind: "paused",
      at: new Date(AT),
      stopped: { reason: "error", detail: "disk failure" },
      verifyTermination: true,
    });
    expect(adapter.parse(state("build_failed"))).toMatchObject({
      kind: "terminated",
      stopped: { reason: "error" },
    });
  });

  test("ignores created and transitional states", () => {
    expect(
      adapter.parse(JSON.stringify({ event: "sandbox.created", timestamp: AT, id: "dt1" })),
    ).toBeNull();
    for (const transitional of ["starting", "stopping", "creating", "archiving", "snapshotting"])
      expect(adapter.parse(state(transitional))).toBeNull();
  });
});

describe("boat", () => {
  const adapter = SANDBOX_WEBHOOKS.boat!;
  const secret = "boat-secret";
  const event = (type: string, data: Record<string, unknown> = { sandbox: { id: "box1" } }) =>
    JSON.stringify({ id: "evt", type, createdAt: AT, data });
  const body = event("sandbox.archived");
  const sign = (secret: string, delivery: string, timestamp: string, body: string) =>
    `v1=${createHmac("sha256", secret).update(`${delivery}.${timestamp}.${body}`).digest("hex")}`;
  const headers = (signature: string, timestamp: string, delivery = "dlv_1") => ({
    "x-ascii-delivery": delivery,
    "x-ascii-timestamp": timestamp,
    "x-ascii-signature": signature,
  });

  test("verifies the hex HMAC over delivery, timestamp, and body", () => {
    const timestamp = now();
    const signature = sign(secret, "dlv_1", timestamp, body);
    expect(adapter.verify(secret, body, headers(signature, timestamp))).toBe(true);
    expect(
      adapter.verify(
        secret,
        body,
        headers(signature.toUpperCase().replace("V1=", "v1="), timestamp),
      ),
    ).toBe(true);
    expect(
      adapter.verify(secret, body, {
        "X-Ascii-Delivery": "dlv_1",
        "X-Ascii-Timestamp": timestamp,
        "X-Ascii-Signature": signature,
      }),
    ).toBe(true);
  });

  test("rejects tampered bodies, wrong secrets, other deliveries, malformed sigs, and replays", () => {
    const timestamp = now();
    const signature = sign(secret, "dlv_1", timestamp, body);
    expect(adapter.verify(secret, `${body} `, headers(signature, timestamp))).toBe(false);
    expect(adapter.verify("other", body, headers(signature, timestamp))).toBe(false);
    expect(adapter.verify(secret, body, headers(signature, timestamp, "dlv_2"))).toBe(false);
    expect(adapter.verify(secret, body, headers("v1=abc", timestamp))).toBe(false);
    expect(adapter.verify(secret, body, headers(signature, "not-a-number"))).toBe(false);
    const stale = String(Number(timestamp) - 301);
    expect(adapter.verify(secret, body, headers(sign(secret, "dlv_1", stale, body), stale))).toBe(
      false,
    );
  });

  test("parses archived as paused and error as paused with its reason, under either naming", () => {
    expect(adapter.parse(body)).toEqual({
      sandboxId: "box1",
      kind: "paused",
      at: new Date(AT),
    });
    expect(adapter.parse(event("box.archived", { box: { id: "box2" } }))).toEqual({
      sandboxId: "box2",
      kind: "paused",
      at: new Date(AT),
    });
    expect(
      adapter.parse(
        event("sandbox.error", {
          sandbox: { id: "box1" },
          reason: "kernel panic",
        }),
      ),
    ).toEqual({
      sandboxId: "box1",
      kind: "paused",
      at: new Date(AT),
      stopped: { reason: "error", detail: "kernel panic" },
    });
    expect(adapter.parse(event("box.error", { box: { id: "box3" } }))?.stopped).toEqual({
      reason: "error",
    });
  });

  test("ignores ready, hydrated, degraded, recovered, and subject-less events", () => {
    for (const type of [
      "sandbox.ready",
      "sandbox.hydrated",
      "sandbox.degraded",
      "sandbox.recovered",
      "box.ready",
    ])
      expect(adapter.parse(event(type))).toBeNull();
    expect(adapter.parse(event("sandbox.error", {}))).toBeNull();
  });
});
