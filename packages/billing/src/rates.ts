import { and, db, desc, eq, inArray, lte } from "@gitterm/db";
import { billingMachineRate } from "@gitterm/db/schema/billing";
import { cloudProvider, machineProfile } from "@gitterm/db/schema/cloud";

/** Whether a size is Gitterm's own, the only provider whose sizes have prices. */
export async function isGittermMachine(machineProfileId: string): Promise<boolean> {
  const [row] = await db
    .select({ providerKey: cloudProvider.providerKey })
    .from(machineProfile)
    .innerJoin(cloudProvider, eq(machineProfile.cloudProviderId, cloudProvider.id))
    .where(eq(machineProfile.id, machineProfileId));
  return row?.providerKey === "gitterm";
}

/**
 * Current hourly price of each priced machine profile, in millionths of a dollar. Only Gitterm's
 * own sizes have prices; a rate saved on another provider's size is ignored.
 */
export async function getMachinePrices(
  machineProfileIds: string[],
  now = new Date(),
): Promise<Map<string, number>> {
  if (machineProfileIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([billingMachineRate.machineProfileId], {
      machineProfileId: billingMachineRate.machineProfileId,
      microsPerHour: billingMachineRate.microsPerHour,
    })
    .from(billingMachineRate)
    .innerJoin(machineProfile, eq(billingMachineRate.machineProfileId, machineProfile.id))
    .innerJoin(cloudProvider, eq(machineProfile.cloudProviderId, cloudProvider.id))
    .where(
      and(
        inArray(billingMachineRate.machineProfileId, machineProfileIds),
        lte(billingMachineRate.effectiveFrom, now),
        eq(cloudProvider.providerKey, "gitterm"),
      ),
    )
    .orderBy(billingMachineRate.machineProfileId, desc(billingMachineRate.effectiveFrom));
  return new Map(
    rows.flatMap((row) =>
      row.microsPerHour === null ? [] : [[row.machineProfileId, row.microsPerHour] as const],
    ),
  );
}

/** Price sessions that start from now on; earlier usage keeps its price. */
export async function setMachinePrice(
  machineProfileId: string,
  microsPerHour: number | null,
): Promise<void> {
  // Stamp with the app clock, which getMachinePrices and billing compare against.
  await db
    .insert(billingMachineRate)
    .values({ machineProfileId, microsPerHour, effectiveFrom: new Date() });
}
