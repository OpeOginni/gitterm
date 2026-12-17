import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { protectedProcedure, publicProcedure, router } from "../index";
import { getBilling } from "../billing";
import { and, asc, db, eq } from "@gitterm/db";
import { cloudProvider, machineProfile } from "@gitterm/db/schema/cloud";
import { machineSpecs } from "../providers/machine-profile";
import { COMPUTE_PROVIDER_KEY } from "../service/compute-provider";

export const billingRouter = router({
  checkoutCredits: protectedProcedure
    .input(z.object({ cents: z.number().int().min(1000).max(100_000) }))
    .mutation(async ({ ctx, input }) => {
      const billing = await getBilling();
      if (!billing.enabled) throw new TRPCError({ code: "NOT_FOUND" });
      return billing.checkoutCredits(ctx.session.user.id, input.cents);
    }),
  /**
   * Public rate card: Gitterm Compute's enabled sizes and their hourly prices. Compute decides
   * which backend runs a size, so other providers' sizes never appear. Empty without billing.
   */
  rates: publicProcedure.query(async () => {
    const billing = await getBilling();
    if (!billing.enabled) return [];
    const sizes = await db
      .select({
        id: machineProfile.id,
        key: machineProfile.key,
        name: machineProfile.name,
        vcpus: machineProfile.vcpus,
        memoryGb: machineProfile.memoryGb,
        providerOptions: machineProfile.providerOptions,
      })
      .from(machineProfile)
      .innerJoin(cloudProvider, eq(machineProfile.cloudProviderId, cloudProvider.id))
      .where(
        and(
          eq(cloudProvider.providerKey, COMPUTE_PROVIDER_KEY),
          eq(machineProfile.isEnabled, true),
          eq(cloudProvider.isEnabled, true),
        ),
      )
      .orderBy(asc(machineProfile.vcpus), asc(machineProfile.memoryGb));
    const prices = await billing.getMachinePrices(sizes.map((size) => size.id));
    return sizes.flatMap(({ id, providerOptions, ...size }) => {
      const priceMicrosPerHour = prices.get(id);
      if (priceMicrosPerHour === undefined) return [];
      const { os, gpu } = machineSpecs({
        id,
        key: size.key,
        isDefault: false,
        vcpus: size.vcpus,
        memoryGb: size.memoryGb,
        providerOptions,
      });
      return [{ ...size, os, gpu, priceMicrosPerHour }];
    });
  }),

  /** The viewer's plan (null when billing is off) and what they may use. */
  account: protectedProcedure.query(async ({ ctx }) => {
    const billing = await getBilling();
    const [account, entitlements] = await Promise.all([
      billing.getAccount(ctx.session.user.id),
      billing.getEntitlements(ctx.session.user.id),
    ]);
    return { account, entitlements };
  }),

  /** Turn pay-as-you-go on or off, with the most overage the user accepts per period. */
  updateSettings: protectedProcedure
    .input(
      z.object({
        payAsYouGo: z.boolean(),
        spendCapCents: z.number().int().positive().nullable(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const billing = await getBilling();
      if (!billing.enabled) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Billing is not enabled" });
      }
      try {
        await billing.updateSettings(ctx.session.user.id, input);
      } catch (error) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: error instanceof Error ? error.message : "Invalid billing settings",
        });
      }
      return { success: true };
    }),
});
