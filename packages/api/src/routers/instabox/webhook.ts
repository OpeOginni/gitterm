import z from "zod";
import { createHmac, timingSafeEqual } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { instaboxWebhookProcedure, router } from "../../index";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import { getInternalClient } from "../../client";

// InstaBox delivers org-wide sandbox and snapshot lifecycle events signed per Standard Webhooks:
// `webhook-id`, `webhook-timestamp` (Unix seconds), and `webhook-signature` (`v1,<base64>`).
const instaboxSubject = z.looseObject({ id: z.string() });

export const instaboxWebhookSchema = z.looseObject({
  id: z.string(),
  type: z.string(),
  createdAt: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "Invalid date"),
  orgId: z.string().optional(),
  data: z.looseObject({
    sandbox: instaboxSubject.optional(),
    previousState: z.string().optional(),
    state: z.string().optional(),
    reason: z.string().optional(),
    operationId: z.string().optional(),
  }),
});

export type InstaboxWebhookPayload = z.infer<typeof instaboxWebhookSchema>;

/** The sandbox ID an InstaBox event refers to, when present. */
export const instaboxWebhookSandboxId = (payload: InstaboxWebhookPayload) =>
  payload.data.sandbox?.id;

/** Deliveries older (or newer) than this are rejected as replays. */
const MAX_SKEW_SECONDS = 300;

/**
 * Verifies InstaBox's Standard Webhooks signature (`webhook-signature`: one or more
 * space-separated `v1,<base64 HMAC-SHA256 of "<id>.<timestamp>.<body>">`) using the
 * endpoint's `whsec_<base64>` signing secret.
 */
export function verifyInstaboxWebhookSignature(
  secret: string,
  rawBody: string,
  headers: { id: string; timestamp: string; signature: string },
  now = Date.now(),
): boolean {
  if (!secret || !headers.id || !headers.timestamp || !headers.signature) return false;
  const issuedAt = Number(headers.timestamp);
  if (!Number.isFinite(issuedAt) || Math.abs(now / 1000 - issuedAt) > MAX_SKEW_SECONDS) {
    return false;
  }

  const keyBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  if (keyBytes.length === 0) return false;

  const expected = createHmac("sha256", keyBytes)
    .update(`${headers.id}.${headers.timestamp}.`)
    .update(rawBody)
    .digest();

  for (const part of headers.signature.trim().split(/\s+/)) {
    if (!part.startsWith("v1,")) continue;
    const supplied = Buffer.from(part.slice(3), "base64");
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
      return true;
    }
  }
  return false;
}

export const instaboxWebhookRouter = router({
  handleWebhook: instaboxWebhookProcedure
    .input(instaboxWebhookSchema)
    .mutation(async ({ input, ctx }) => {
      try {
        const result = await getInternalClient().internal.processInstaboxWebhook.mutate({
          ...input,
          rawBody: ctx.rawBody,
          webhookId: ctx.instaboxWebhookId ?? "",
          timestamp: ctx.instaboxWebhookTimestamp ?? "",
          signature: ctx.instaboxWebhookSignature ?? "",
        });

        for (const record of result.updated) {
          WORKSPACE_EVENTS.emitStatus({
            workspaceId: record.id,
            status: record.status,
            updatedAt: new Date(record.updatedAt),
            userId: record.userId,
            workspaceDomain: record.workspaceDomain,
          });
        }
        return result;
      } catch (error) {
        console.error("[instabox-webhook] processing failed", {
          event: input.type,
          id: input.id,
          sandboxId: instaboxWebhookSandboxId(input),
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        });
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message: "Failed to process webhook",
          cause: error instanceof Error ? error.message : "Unknown error",
        });
      }
    }),
});
