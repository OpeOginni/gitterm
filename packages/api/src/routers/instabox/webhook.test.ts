import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import {
  instaboxWebhookSandboxId,
  instaboxWebhookSchema,
  verifyInstaboxWebhookSignature,
} from "./webhook";

const rawKey = Buffer.from("instabox-test-webhook-secret-32b!");
const secret = `whsec_${rawKey.toString("base64")}`;

function sign(body: string, id: string, timestamp: string, key: Buffer = rawKey): string {
  const sig = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(body).digest("base64");
  return `v1,${sig}`;
}

describe("verifyInstaboxWebhookSignature", () => {
  const now = 1_797_500_000_000;
  const timestamp = String(Math.floor(now / 1000));
  const id = "evt_0123456789abcdef";
  const body = JSON.stringify({
    id,
    type: "sandbox.suspended",
    createdAt: "2026-12-17T08:00:00Z",
    orgId: "org_1",
    data: {
      sandbox: { id: "m_aaaaaaaaaaaaaaaaaaaaaaaaaa", name: "gitterm-sbx-1" },
      previousState: "running",
      state: "suspended",
      reason: "idle",
    },
  });

  test("accepts a valid Standard Webhooks signature", () => {
    const signature = sign(body, id, timestamp);
    expect(verifyInstaboxWebhookSignature(secret, body, { id, timestamp, signature }, now)).toBe(
      true,
    );
  });

  test("accepts a space-separated multi-signature header during secret rotation", () => {
    const oldKey = Buffer.from("old-rotated-secret-bytes-1234567");
    const signature = `${sign(body, id, timestamp, oldKey)} ${sign(body, id, timestamp, rawKey)}`;
    expect(verifyInstaboxWebhookSignature(secret, body, { id, timestamp, signature }, now)).toBe(
      true,
    );
  });

  test("rejects tampered body, wrong secret, expired timestamp, and malformed signatures", () => {
    const signature = sign(body, id, timestamp);
    expect(
      verifyInstaboxWebhookSignature(secret, `${body} `, { id, timestamp, signature }, now),
    ).toBe(false);
    expect(
      verifyInstaboxWebhookSignature(
        `whsec_${Buffer.from("wrong-secret").toString("base64")}`,
        body,
        { id, timestamp, signature },
        now,
      ),
    ).toBe(false);
    expect(
      verifyInstaboxWebhookSignature(
        secret,
        body,
        { id, timestamp: String(Math.floor(now / 1000) - 301), signature },
        now,
      ),
    ).toBe(false);
    expect(
      verifyInstaboxWebhookSignature(
        secret,
        body,
        { id, timestamp, signature: "v2,notvalid" },
        now,
      ),
    ).toBe(false);
  });
});

describe("instaboxWebhookSchema", () => {
  test("parses sandbox events and webhook.test and extracts sandbox id", () => {
    const parsed = instaboxWebhookSchema.parse({
      id: "evt_1",
      type: "sandbox.deleted",
      createdAt: "2026-12-17T08:00:00Z",
      orgId: "org_1",
      data: { sandbox: { id: "m_bbbbbbbbbbbbbbbbbbbbbbbbbb" } },
    });
    expect(instaboxWebhookSandboxId(parsed)).toBe("m_bbbbbbbbbbbbbbbbbbbbbbbbbb");

    const testEvent = instaboxWebhookSchema.parse({
      id: "evt_test",
      type: "webhook.test",
      createdAt: "2026-12-17T08:00:00Z",
      data: {},
    });
    expect(instaboxWebhookSandboxId(testEvent)).toBeUndefined();

    expect(
      instaboxWebhookSchema.safeParse({
        id: "evt_bad",
        type: "sandbox.stopped",
        createdAt: "not-a-date",
        data: {},
      }).success,
    ).toBe(false);
  });
});
