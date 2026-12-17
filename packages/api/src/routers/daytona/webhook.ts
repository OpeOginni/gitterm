import z from "zod";
import { daytonaWebhookProcedure, router } from "../../index";
import { TRPCError } from "@trpc/server";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import { getInternalClient } from "../../client";

// Daytona delivers webhooks via Svix (https://www.daytona.io/docs/en/webhooks/). The internal
// hop verifies and parses the raw body with SANDBOX_WEBHOOKS.daytona.
export const daytonaWebhookRouter = router({
  handleWebhook: daytonaWebhookProcedure.input(z.looseObject({})).mutation(async ({ ctx }) => {
    try {
      // Forward the Svix signature material in the payload (not via HTTP
      // headers) so it survives the internal tRPC hop reliably.
      const result = await getInternalClient().internal.processDaytonaWebhook.mutate({
        rawBody: ctx.rawBody,
        webhookId: ctx.daytonaWebhookId ?? "",
        webhookTimestamp: ctx.daytonaWebhookTimestamp ?? "",
        webhookSignature: ctx.daytonaWebhookSignature ?? "",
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
      console.error("[daytona-webhook] processing failed", {
        webhookId: ctx.daytonaWebhookId,
        error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      });

      if (error instanceof TRPCError) throw error;

      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to process Daytona webhook",
        cause: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }),
});
