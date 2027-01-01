import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, eq, sql } from "@gitterm/db";
import { user } from "@gitterm/db/schema/auth";
import { billingCredit, billingMachineRate, billingOverage } from "@gitterm/db/schema/billing";
import { agentType, cloudProvider, image, machineProfile } from "@gitterm/db/schema/cloud";
import { usageSession, workspace } from "@gitterm/db/schema/workspace";
import { createBilling } from "./index";
import { PLANS, type PlanId } from "./plans";
import { setPlan } from "./accounts";
import { getMinutesUsedToday } from "./usage";
import { closeEndedPeriods } from "./overage";
import { creditOrder, debitRefund, revokeSubscription, syncSubscription } from "./auth";
import { recordRefund } from "./analytics/payments";
import { grantCredit, SIGNUP_CREDIT_CENTS } from "./credits";

// Opt-in: runs only against an explicit, disposable database.
const testUrl = process.env.BILLING_DATABASE_TEST_URL;
if (testUrl && testUrl !== process.env.DATABASE_URL)
  throw new Error("DATABASE_URL must equal the explicit disposable BILLING_DATABASE_TEST_URL");
const integration = testUrl ? test : test.skip;

const minutes = (count: number) => count * 60_000;
// Test sizes cost $6/hour: 10 cents a minute.
const CENTS_PER_MINUTE = 10;
const minutesFor = (cents: number) => cents / CENTS_PER_MINUTE;
const proIncluded = PLANS.pro.includedComputeCents!;
const growthIncluded = PLANS.growth.includedComputeCents!;
const userIds: string[] = [];
let profileId = "";
let providerId = "";
let imageId = "";

async function createUser(): Promise<string> {
  const id = `billing-test-${randomUUID()}`;
  const now = new Date();
  await db.insert(user).values({
    id,
    name: "Billing test",
    email: `${id}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  userIds.push(id);
  return id;
}

async function createWorkspace(userId: string): Promise<string> {
  const now = new Date();
  const [created] = await db
    .insert(workspace)
    .values({
      externalInstanceId: "billing-test",
      userId,
      imageId,
      cloudProviderId: providerId,
      machineProfileId: profileId,
      domain: `${randomUUID()}.example.com`,
      subdomain: randomUUID().slice(0, 12),
      status: "running",
      startedAt: now,
      updatedAt: now,
    } as typeof workspace.$inferInsert)
    .returning();
  return created!.id;
}

/** Subscribe with a period that started ten days ago, so long test sessions fit inside it. */
async function subscribe(userId: string, plan: PlanId) {
  const day = 24 * minutes(60);
  await setPlan(
    userId,
    plan,
    { start: new Date(Date.now() - 10 * day), end: new Date(Date.now() + 20 * day) },
    { source: "system", actor: "system", category: "paid" },
  );
}

/** A session that ran from `startedAgo` to `stoppedAgo` minutes ago (null = still running). */
async function addSession(
  userId: string,
  startedAgo: number,
  stoppedAgo: number | null,
): Promise<string> {
  const workspaceId = await createWorkspace(userId);
  const now = Date.now();
  await db.insert(usageSession).values({
    workspaceId,
    userId,
    startedAt: new Date(now - minutes(startedAgo)),
    stoppedAt: stoppedAgo === null ? null : new Date(now - minutes(stoppedAgo)),
  });
  return workspaceId;
}

/** Moves a user's credits back in time, so sessions started since then are paid from them. */
async function backdateCredits(userId: string, agoMinutes: number) {
  await db
    .update(billingCredit)
    .set({ createdAt: new Date(Date.now() - minutes(agoMinutes)) })
    .where(eq(billingCredit.userId, userId));
}

const creditsProduct =
  process.env.POLAR_CREDITS_PRODUCT_ID || process.env.POLAR_CREDITS_25_PRODUCT_ID;

describe("managed billing", () => {
  const billing = createBilling();

  beforeAll(async () => {
    if (!testUrl) return;
    const suffix = randomUUID();
    const [provider] = await db
      .insert(cloudProvider)
      .values({ name: `billing-${suffix}`, providerKey: "gitterm" })
      .returning();
    providerId = provider!.id;
    const [agent] = await db
      .insert(agentType)
      .values({ key: `billing-${suffix}`, name: `billing-${suffix}` })
      .returning();
    const [agentImage] = await db
      .insert(image)
      .values({ name: `billing-${suffix}`, imageId: "billing-test", agentTypeId: agent!.id })
      .returning();
    imageId = agentImage!.id;
    const [profile] = await db
      .insert(machineProfile)
      .values({
        cloudProviderId: providerId,
        key: "standard",
        name: "Standard",
        vcpus: 4,
        memoryGb: 8,
      })
      .returning();
    profileId = profile!.id;
    // $6/hour, priced from well before any test session.
    await db.insert(billingMachineRate).values({
      machineProfileId: profileId,
      microsPerHour: 6_000_000,
      effectiveFrom: new Date(Date.now() - 24 * 60 * minutes(60)),
    });
  });

  afterAll(async () => {
    if (!testUrl) return;
    for (const id of userIds) await db.delete(user).where(eq(user.id, id));
    await db.delete(cloudProvider).where(eq(cloudProvider.id, providerId));
  });

  integration("derives today's runtime from closed and running sessions", async () => {
    const userId = await createUser();
    const now = new Date();
    const midnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const workspaceId = await createWorkspace(userId);
    await db.insert(usageSession).values([
      // Crossed midnight: only the 10 minutes after midnight count today.
      {
        workspaceId,
        userId,
        startedAt: new Date(midnight.getTime() - minutes(30)),
        stoppedAt: new Date(midnight.getTime() + minutes(10)),
      },
      // Still running: counts up to now.
      { workspaceId, userId, startedAt: new Date(now.getTime() - minutes(20)) },
    ]);

    const used = (await getMinutesUsedToday([userId], now)).get(userId) ?? 0;
    const expected = Math.min(10, (now.getTime() - midnight.getTime()) / 60_000) + 20;
    expect(Math.abs(used - expected)).toBeLessThanOrEqual(1);
  });

  integration("a new account gets the signup credit once and stops when it runs out", async () => {
    const userId = await createUser();
    expect((await billing.getAccount(userId))?.credits).toMatchObject({
      creditedCents: SIGNUP_CREDIT_CENTS,
      balanceCents: SIGNUP_CREDIT_CENTS,
    });
    expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(SIGNUP_CREDIT_CENTS);
    expect((await billing.getEntitlements(userId)).machineAccess).toBe("smallest");

    await backdateCredits(userId, 120);
    await addSession(userId, minutesFor(SIGNUP_CREDIT_CENTS / 2), 0);
    expect((await billing.checkRunAllowance(userId)).allowed).toBe(true);
    // 50 cents left; 15 reserved minutes of the $6/hour size cost $1.50.
    await addSession(userId, minutesFor(SIGNUP_CREDIT_CENTS / 2 - 50), 0);
    const starting = await billing.checkRunAllowance(userId, {
      action: "create",
      machineProfileId: profileId,
    });
    expect(starting.allowed ? null : starting.code).toBe("credits_reserved");
    await addSession(userId, minutesFor(50), 0);
    expect((await billing.getUsersOverAllowance([userId])).has(userId)).toBe(true);
    const spent = await billing.checkRunAllowance(userId);
    expect(spent.allowed ? null : spent.code).toBe("credits_exhausted");
    expect((await billing.getAccount(userId))?.credits?.balanceCents).toBe(0);
  });

  (creditsProduct ? integration : test.skip)(
    "a paid credit purchase adds its pre-tax amount once and unlocks Credits; a refund takes it back",
    async () => {
      const userId = await createUser();
      const order = {
        id: `order-${randomUUID()}`,
        currency: "usd",
        paid: true,
        product_id: creditsProduct!,
        net_amount: 2500,
        created_at: new Date().toISOString(),
        customer: { external_id: userId },
      } as unknown as Parameters<typeof creditOrder>[0];
      await creditOrder(order);
      await creditOrder(order);
      expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(
        SIGNUP_CREDIT_CENTS + 2500,
      );
      expect((await billing.getEntitlements(userId)).plan).toBe("credits");
      expect((await billing.getEntitlements(userId)).machineAccess).toBe("any");

      // Another product, or an unpaid order, credits nothing.
      await creditOrder({ ...order, id: `order-${randomUUID()}`, product_id: "other" });
      await creditOrder({ ...order, id: `order-${randomUUID()}`, paid: false });
      expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(
        SIGNUP_CREDIT_CENTS + 2500,
      );

      const refund = {
        id: `refund-${randomUUID()}`,
        order_id: order.id,
        amount: 1000,
        status: "pending",
      } as unknown as Parameters<typeof debitRefund>[0];
      await debitRefund(refund);
      expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(
        SIGNUP_CREDIT_CENTS + 2500,
      );
      await debitRefund({ ...refund, status: "succeeded" });
      await debitRefund({ ...refund, status: "succeeded" });
      expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(
        SIGNUP_CREDIT_CENTS + 1500,
      );

      const late = { ...order, id: `order-${randomUUID()}` };
      const early = {
        ...refund,
        id: `refund-${randomUUID()}`,
        order_id: late.id,
        created_at: order.created_at,
        currency: "usd",
        status: "succeeded" as const,
      };
      await recordRefund(early, "webhook", null);
      await debitRefund(early);
      await creditOrder(late);
      await creditOrder(late);
      await debitRefund(early);
      expect((await billing.getAccount(userId))?.credits?.creditedCents).toBe(
        SIGNUP_CREDIT_CENTS + 3000,
      );
    },
  );

  (creditsProduct && process.env.POLAR_PRO_PRODUCT_ID ? integration : test.skip)(
    "credits bought during a legacy subscription unlock Credits once it ends, not before",
    async () => {
      const at = (day: number) => new Date(Date.UTC(2026, 0, day)).toISOString();
      const purchase = (userId: string) =>
        creditOrder({
          id: `order-${randomUUID()}`,
          currency: "usd",
          paid: true,
          product_id: creditsProduct!,
          net_amount: 2500,
          created_at: at(5),
          customer: { external_id: userId },
        } as unknown as Parameters<typeof creditOrder>[0]);
      const subscriptionOf = (userId: string, modifiedDay: number) =>
        ({
          id: `sub-${userId}`,
          status: "active",
          product_id: process.env.POLAR_PRO_PRODUCT_ID,
          current_period_start: at(1),
          current_period_end: at(31),
          created_at: at(1),
          modified_at: at(modifiedDay),
          customer: { external_id: userId },
        }) as unknown as Parameters<typeof syncSubscription>[0];
      const planOf = async (userId: string) => (await billing.getEntitlements(userId)).plan;

      const buyer = await createUser();
      await syncSubscription(subscriptionOf(buyer, 1));
      await purchase(buyer);
      expect(await planOf(buyer)).toBe("pro");
      await revokeSubscription(subscriptionOf(buyer, 10));
      expect(await planOf(buyer)).toBe("credits");

      // Without a purchase it ends on Free.
      const other = await createUser();
      await syncSubscription(subscriptionOf(other, 1));
      await revokeSubscription(subscriptionOf(other, 10));
      expect(await planOf(other)).toBe("free");

      // A purchase handled together with a new subscription doesn't replace it.
      for (let round = 0; round < 20; round++) {
        const both = await createUser();
        await Promise.all([purchase(both), syncSubscription(subscriptionOf(both, 1))]);
        expect(await planOf(both)).toBe("pro");
      }
    },
  );

  integration("credit doesn't pay for compute a subscription covered", async () => {
    const userId = await createUser();
    const balance = async () => (await billing.getAccount(userId))?.credits?.balanceCents;
    // Everything recorded so far happened this much longer ago.
    const pass = async (count: number) => {
      const interval = sql`make_interval(mins => ${count})`;
      await db
        .update(billingCredit)
        .set({ createdAt: sql`${billingCredit.createdAt} - ${interval}` })
        .where(eq(billingCredit.userId, userId));
      await db
        .update(usageSession)
        .set({
          startedAt: sql`${usageSession.startedAt} - ${interval}`,
          stoppedAt: sql`${usageSession.stoppedAt} - ${interval}`,
        })
        .where(eq(usageSession.userId, userId));
    };
    const use = async (cents: number) => {
      await pass(minutesFor(cents));
      await addSession(userId, minutesFor(cents), 0);
    };

    expect(await balance()).toBe(SIGNUP_CREDIT_CENTS);
    await use(100);
    expect(await balance()).toBe(SIGNUP_CREDIT_CENTS - 100);

    await subscribe(userId, "pro");
    await use(1000);
    await grantCredit({
      userId,
      amountCents: 2500,
      kind: "purchase",
      reference: `order:${randomUUID()}`,
    });
    await use(500);
    await setPlan(userId, "credits", null, { source: "system", actor: "system", category: "paid" });
    // Only what credit paid for before the subscription is gone.
    expect(await balance()).toBe(SIGNUP_CREDIT_CENTS - 100 + 2500);
    await use(200);
    expect(await balance()).toBe(SIGNUP_CREDIT_CENTS - 100 + 2500 - 200);
  });

  integration("an account that starts on a subscription still gets its signup credit", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    await setPlan(userId, "free", null, { source: "system", actor: "system", category: "free" });
    expect((await billing.getAccount(userId))?.credits?.balanceCents).toBe(SIGNUP_CREDIT_CENTS);
  });

  integration("spends paid plans' included compute at each size's price", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    // 90% of the included compute: allowed, no daily limit.
    const usedCents = proIncluded * 0.9;
    await addSession(userId, minutesFor(usedCents), 0);
    const account = await billing.getAccount(userId);
    expect(account?.credits).toBeNull();
    expect(account?.compute).toMatchObject({ includedCents: proIncluded, overageCents: 0 });
    expect(Math.abs(account!.compute!.usedCents - usedCents)).toBeLessThanOrEqual(2);
    expect((await billing.checkRunAllowance(userId)).allowed).toBe(true);

    // A running workspace past the rest of the balance blocks new starts.
    await addSession(userId, minutesFor(proIncluded * 0.2), null);
    const blocked = await billing.checkRunAllowance(userId);
    expect(blocked.allowed).toBe(false);
    expect((await billing.getAccount(userId))?.compute?.runningCentsPerHour).toBe(600);
  });

  integration("reserves the size being started, not only what's running", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    // 50 cents left; 15 reserved minutes of the $6/hour size cost $1.50.
    await addSession(userId, minutesFor(proIncluded - 50), 0);
    expect((await billing.checkRunAllowance(userId)).allowed).toBe(true);
    const starting = await billing.checkRunAllowance(userId, {
      action: "create",
      machineProfileId: profileId,
    });
    expect(starting.allowed).toBe(false);
    expect(starting.allowed ? null : starting.code).toBe("allowance_reserved");
  });

  integration("refuses Gitterm sizes without a price, and runs a size priced at zero", async () => {
    const [bare] = await db
      .insert(machineProfile)
      .values({ cloudProviderId: providerId, key: "bare", name: "Bare", vcpus: 1, memoryGb: 1 })
      .returning();
    const start = { action: "create" as const, machineProfileId: bare!.id };
    const paid = await createUser();
    await subscribe(paid, "pro");
    const free = await createUser();

    for (const userId of [paid, free]) {
      const refused = await billing.checkRunAllowance(userId, start);
      expect(refused.allowed ? null : refused.code).toBe("machine_unpriced");
      // A cloud start without a size can't be priced either.
      expect((await billing.checkRunAllowance(userId, { action: "create" })).allowed).toBe(false);
    }

    await billing.setMachinePrice(bare!.id, 0);
    expect((await billing.checkRunAllowance(paid, start)).allowed).toBe(true);
    expect((await billing.checkRunAllowance(free, start)).allowed).toBe(true);

    // Clearing the price takes the size away again.
    await billing.setMachinePrice(bare!.id, null);
    expect((await billing.checkRunAllowance(paid, start)).allowed).toBe(false);
  });

  integration("starts other providers' sizes without a price", async () => {
    const [other] = await db
      .insert(cloudProvider)
      .values({ name: `billing-e2b-${randomUUID()}`, providerKey: "e2b" })
      .returning();
    try {
      const [size] = await db
        .insert(machineProfile)
        .values({ cloudProviderId: other!.id, key: "bare", name: "Bare", vcpus: 1, memoryGb: 1 })
        .returning();
      const userId = await createUser();
      await subscribe(userId, "pro");
      expect(
        (await billing.checkRunAllowance(userId, { action: "create", machineProfileId: size!.id }))
          .allowed,
      ).toBe(true);
      // A rate saved on another provider's size is ignored.
      await billing.setMachinePrice(size!.id, 6_000_000);
      expect((await billing.getMachinePrices([size!.id])).size).toBe(0);
    } finally {
      await db.delete(cloudProvider).where(eq(cloudProvider.id, other!.id));
    }
  });

  integration("an unclosed session stops costing when its workspace stopped", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    // Ran 30 minutes, then the workspace was terminated an hour ago without closing it.
    const workspaceId = await addSession(userId, 90, null);
    await db
      .update(workspace)
      .set({ status: "terminated", terminatedAt: new Date(Date.now() - minutes(60)) })
      .where(eq(workspace.id, workspaceId));

    const compute = (await billing.getAccount(userId))?.compute;
    expect(Math.abs(compute!.usedCents - 30 * CENTS_PER_MINUTE)).toBeLessThanOrEqual(2);
    expect(compute!.runningCentsPerHour).toBe(0);
    const today = (await getMinutesUsedToday([userId])).get(userId) ?? 0;
    expect(today).toBeLessThanOrEqual(31);
  });

  integration("sandbox spend counts this month's sandboxes, not workspaces", async () => {
    const userId = await createUser();
    expect(await billing.getSandboxSpend(userId)).toBe(0);
    await addSession(userId, 20, 0);
    const sandbox = await addSession(userId, 30, 0);
    await db
      .update(workspace)
      .set({ externalInstanceId: "sandbox:gitterm:test" })
      .where(eq(workspace.id, sandbox));
    const now = new Date();
    const monthMinutes =
      (now.getTime() - Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)) / minutes(1);
    const expected = Math.min(30, monthMinutes) * CENTS_PER_MINUTE;
    expect(Math.abs((await billing.getSandboxSpend(userId))! - expected)).toBeLessThanOrEqual(1);
  });

  integration("pay-as-you-go continues up to the spend cap", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    await addSession(userId, minutesFor(proIncluded + 200), 0); // $2 over the included compute
    expect((await billing.checkRunAllowance(userId)).allowed).toBe(false);

    await billing.updateSettings(userId, { payAsYouGo: true, spendCapCents: 500 });
    expect((await billing.checkRunAllowance(userId)).allowed).toBe(true);
    expect((await billing.getAccount(userId))?.compute?.overageCents).toBe(200);

    await billing.updateSettings(userId, { payAsYouGo: true, spendCapCents: 150 });
    const capped = await billing.checkRunAllowance(userId);
    expect(capped.allowed).toBe(false);
    expect(capped.allowed ? "" : capped.reason).toContain("$1.50");

    await expect(
      billing.updateSettings(userId, { payAsYouGo: true, spendCapCents: null }),
    ).rejects.toThrow();
  });

  integration("keeps earned overage owed after pay-as-you-go is turned off", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    await billing.updateSettings(userId, { payAsYouGo: true, spendCapCents: 500 });
    await addSession(userId, minutesFor(proIncluded + 200), 0); // $2 over
    await billing.runPeriodicTasks();
    await billing.updateSettings(userId, { payAsYouGo: false, spendCapCents: null });
    await billing.runPeriodicTasks();

    const [row] = await db.select().from(billingOverage).where(eq(billingOverage.userId, userId));
    // Polar isn't configured in tests, so it stays unreported and is retried.
    expect(row).toMatchObject({ reportedCents: 0, payAsYouGo: false, closedAt: null });
    expect(Math.abs(row!.earnedCents - 200)).toBeLessThanOrEqual(2);
  });

  integration("counts an ended period's final usage once, within the period", async () => {
    const userId = await createUser();
    const end = new Date(Date.now() - minutes(30));
    await db.insert(billingOverage).values({
      userId,
      periodStart: new Date(end.getTime() - 24 * minutes(60)),
      periodEnd: end,
      earnedCents: 100,
      includedCents: proIncluded,
      overageDiscountPercent: 0,
      spendCapCents: 1000,
    });
    // $3 over by the period end; the session after it belongs to the next period.
    await addSession(userId, 30 + minutesFor(proIncluded + 300), 30);
    await addSession(userId, 20, 0);

    await closeEndedPeriods();
    const [row] = await db.select().from(billingOverage).where(eq(billingOverage.userId, userId));
    expect(row!.closedAt).not.toBeNull();
    expect(Math.abs(row!.earnedCents - 300)).toBeLessThanOrEqual(2);
  });

  integration("discounts Growth overage and keeps earlier usage at its old price", async () => {
    const userId = await createUser();
    await subscribe(userId, "growth");
    await billing.updateSettings(userId, { payAsYouGo: true, spendCapCents: 10_000 });
    // $20 over the included compute, with Growth's overage discount.
    await addSession(userId, minutesFor(growthIncluded + 2000), 0);
    const overage = 2000 * (1 - PLANS.growth.overageDiscountPercent / 100);
    expect((await billing.getAccount(userId))?.compute?.overageCents).toBe(overage);

    // A new price applies to sessions starting later, not to this one.
    await billing.setMachinePrice(profileId, 12_000_000);
    expect((await billing.getMachinePrices([profileId])).get(profileId)).toBe(12_000_000);
    expect((await billing.getAccount(userId))?.compute?.overageCents).toBe(overage);
    await billing.setMachinePrice(profileId, 6_000_000);
  });

  integration("sends each usage alert once per period", async () => {
    const userId = await createUser();
    await subscribe(userId, "pro");
    await addSession(userId, minutesFor(proIncluded * 0.95), 0); // past 90% of the balance

    const first = (await billing.runPeriodicTasks()).filter((notice) => notice.userId === userId);
    expect(first).toHaveLength(1);
    expect(first[0]!.subject).toContain("90%");
    const second = (await billing.runPeriodicTasks()).filter((notice) => notice.userId === userId);
    expect(second).toHaveLength(0);
  });
});
