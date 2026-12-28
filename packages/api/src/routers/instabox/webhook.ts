import z from "zod";
import { TRPCError } from "@trpc/server";
import { instaboxWebhookProcedure, router } from "../../index";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import { getInternalClient } from "../../client";

// InstaBox delivers org-wide sandbox and snapshot lifecycle events signed per Standard Webhooks.
// The internal hop verifies and parses the raw body with SANDBOX_WEBHOOKS.instabox.
export const instaboxWebhookRouter = router({
  handleWebhook: instaboxWebhookProcedure.input(z.looseObject({})).mutation(async ({ ctx }) => {
    try {
      const result = await getInternalClient().internal.processInstaboxWebhook.mutate({
        rawBody: ctx.rawBody,
        webhookId: ctx.instaboxWebhookId ?? "",
        timestamp: ctx.instaboxWebhookTimestamp ?? "",
        signature: ctx.instaboxWebhookSignature ?? "",
      });

      WORKSPACE_EVENTS.emitUpdated(result.updated);
      return result;
    } catch (error) {
      console.error("[instabox-webhook] processing failed", {
        webhookId: ctx.instaboxWebhookId,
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
