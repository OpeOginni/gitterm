import z from "zod";
import { TRPCError } from "@trpc/server";
import { boatWebhookProcedure, router } from "../../index";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import { getInternalClient } from "../../client";

// boat sends account-wide lifecycle events, signed with the endpoint's secret
// (https://docs.boat.dev/webhooks). The internal hop verifies and parses the raw body with
// SANDBOX_WEBHOOKS.boat.
export const boatWebhookRouter = router({
  handleWebhook: boatWebhookProcedure.input(z.looseObject({})).mutation(async ({ ctx }) => {
    try {
      // Signature material travels in the payload so it survives the internal hop.
      const result = await getInternalClient().internal.processBoatWebhook.mutate({
        rawBody: ctx.rawBody,
        delivery: ctx.boatWebhookDelivery ?? "",
        timestamp: ctx.boatWebhookTimestamp ?? "",
        signature: ctx.boatWebhookSignature ?? "",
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
      console.error("[boat-webhook] processing failed", {
        delivery: ctx.boatWebhookDelivery,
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
