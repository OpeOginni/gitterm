import z from "zod";
import { OAUTH_SANDBOX_PROVIDERS } from "@gitterm/schema/provider-registry";
import { accountProcedure, protectedProcedure, router } from "../index";
import {
  disconnectComputeAccount,
  listUserComputeAccounts,
  setComputeAccountPauseWhenIdle,
  startComputeAccountOAuth,
} from "../service/compute-accounts";

const providerInput = z.object({ provider: z.enum(OAUTH_SANDBOX_PROVIDERS) });

/** The user's own Boat and InstaBox accounts, which their sandboxes can run and bill on. */
export const computeAccountsRouter = router({
  list: accountProcedure("workspace:read").query(({ ctx }) =>
    listUserComputeAccounts(ctx.session.user.id),
  ),
  /** Starts sign-in; open the returned URL in the browser. */
  authorize: protectedProcedure
    .input(providerInput)
    .mutation(({ ctx, input }) => startComputeAccountOAuth(ctx.session.user.id, input.provider)),
  disconnect: protectedProcedure
    .input(providerInput)
    .mutation(({ ctx, input }) => disconnectComputeAccount(ctx.session.user.id, input.provider)),
  setPauseWhenIdle: protectedProcedure
    .input(providerInput.extend({ pauseWhenIdle: z.boolean() }))
    .mutation(({ ctx, input }) =>
      setComputeAccountPauseWhenIdle(ctx.session.user.id, input.provider, input.pauseWhenIdle),
    ),
});
