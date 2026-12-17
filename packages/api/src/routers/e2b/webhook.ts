import z from "zod";
import { e2bWebhookProcedure, router } from "../../index";
import { TRPCError } from "@trpc/server";
import { WORKSPACE_EVENTS } from "../../events/workspace";
import { getInternalClient } from "../../client";

// The internal hop verifies and parses the raw body with SANDBOX_WEBHOOKS.e2b.
export const e2bWebhookRouter = router({
  handleWebhook: e2bWebhookProcedure.input(z.looseObject({})).mutation(async ({ ctx }) => {
    try {
      const client = getInternalClient({ "e2b-signature": ctx.e2bSignature ?? undefined });
      const result = await client.internal.processE2bWebhook.mutate({ rawBody: ctx.rawBody });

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
      if (error instanceof TRPCError) throw error;

      throw new TRPCError({
        code: "INTERNAL_SERVER_ERROR",
        message: "Failed to process webhook",
        cause: error instanceof Error ? error.message : "Unknown error",
      });
    }
  }),
});
