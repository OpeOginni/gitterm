import { randomUUID } from "node:crypto";
import { and, db, eq, inArray, sql } from "@gitterm/db";
import { billingAccount, billingCredit } from "@gitterm/db/schema/billing";
import { billingPaymentEvent as payment } from "@gitterm/db/schema/billing-analytics";
import { MICROS_PER_CENT } from "./money";
import { getRetailUsage } from "./usage";

/** Every account gets this much free credit once, to try Gitterm. */
export const SIGNUP_CREDIT_CENTS = 300;

export type CreditKind = (typeof billingCredit.$inferInsert)["kind"];

export interface CreditTotals {
  /** Everything granted, minus refunds and what was spent before a subscription, in cents. */
  totalCents: number;
  /** Credit pays for usage from here: the first credit, or the end of the last subscription. */
  since: Date;
  /** Alerts restart at the latest entry. */
  lastAt: Date;
}

/** Adds (or, when negative, removes) credit once per reference. True when it was new. */
export async function grantCredit(entry: {
  userId: string;
  amountCents: number;
  kind: CreditKind;
  reference: string;
}): Promise<boolean> {
  const rows = await db
    .insert(billingCredit)
    .values(entry)
    .onConflictDoNothing({ target: billingCredit.reference })
    .returning({ id: billingCredit.id });
  return rows.length > 0;
}

export async function ensureSignupCredits(userIds: string[]): Promise<void> {
  if (userIds.length === 0) return;
  await db
    .insert(billingAccount)
    .values(
      userIds.map((userId) => ({
        userId,
        plan: "free",
        commercialCategory: "free",
      })),
    )
    .onConflictDoNothing();
  await insertSignupCredits(db, userIds);
}

async function insertSignupCredits(executor: Pick<typeof db, "insert">, userIds: string[]) {
  await executor
    .insert(billingCredit)
    .values(
      userIds.map((userId) => ({
        userId,
        amountCents: SIGNUP_CREDIT_CENTS,
        kind: "signup" as const,
        reference: `signup:${userId}`,
      })),
    )
    .onConflictDoNothing({ target: billingCredit.reference });
}

/** A subscription starts and pays from here on: settle what credit paid for until now. */
export async function settleCreditUsage(tx: Pick<typeof db, "insert">, userId: string, now: Date) {
  const credit = (await getCreditTotals([userId])).get(userId);
  if (!credit) return;
  const usage = await getRetailUsage([{ userId, start: credit.since }], now);
  const spentCents = Math.round((usage.get(userId)?.micros ?? 0) / MICROS_PER_CENT);
  if (spentCents > 0)
    await tx.insert(billingCredit).values({
      userId,
      amountCents: -spentCents,
      kind: "usage",
      reference: `usage:${randomUUID()}`,
      createdAt: now,
    });
}

/** A subscription ended: credit pays from here on, not for what the subscription covered. */
export async function resumeCredit(tx: Pick<typeof db, "insert">, userId: string, now: Date) {
  // The marker alone would look like an account that already had its signup credit.
  await insertSignupCredits(tx, [userId]);
  await tx.insert(billingCredit).values({
    userId,
    amountCents: 0,
    kind: "plan_ended",
    reference: `plan_ended:${randomUUID()}`,
    createdAt: now,
  });
}

/** Successful refunds can reach the webhook before order.paid. */
export async function reconcileRefunds(orderId: string, userId: string) {
  const refunds = await db
    .select({ id: payment.providerObjectId, amount: payment.refundedCents })
    .from(payment)
    .where(
      and(
        eq(payment.provider, "polar"),
        eq(payment.orderId, orderId),
        eq(payment.kind, "refund"),
        eq(payment.status, "succeeded"),
      ),
    );
  for (const refund of refunds) {
    if (refund.amount)
      await grantCredit({
        userId,
        amountCents: -refund.amount,
        kind: "refund",
        reference: `refund:${refund.id}`,
      });
  }
}

export async function getCreditTotals(userIds: string[]): Promise<Map<string, CreditTotals>> {
  if (userIds.length === 0) return new Map();
  const rows = await db
    .select({
      userId: billingCredit.userId,
      totalCents: sql<string>`sum(${billingCredit.amountCents})`,
      since: sql<Date>`coalesce(max(${billingCredit.createdAt}) filter (where ${billingCredit.kind} = 'plan_ended'), min(${billingCredit.createdAt}))`,
      lastAt: sql<Date>`max(${billingCredit.createdAt})`,
    })
    .from(billingCredit)
    .where(inArray(billingCredit.userId, userIds))
    .groupBy(billingCredit.userId);
  return new Map(
    rows.map((row) => [
      row.userId,
      {
        totalCents: Number(row.totalCents),
        since: new Date(row.since),
        lastAt: new Date(row.lastAt),
      },
    ]),
  );
}

/** The user a purchase credited, to take a refund back from. */
export async function getPurchaser(orderId: string): Promise<string | null> {
  const [row] = await db
    .select({ userId: billingCredit.userId })
    .from(billingCredit)
    .where(eq(billingCredit.reference, `order:${orderId}`));
  return row?.userId ?? null;
}

/** Whether the user ever bought credits. */
export async function hasPurchasedCredits(userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: billingCredit.id })
    .from(billingCredit)
    .where(and(eq(billingCredit.userId, userId), eq(billingCredit.kind, "purchase")))
    .limit(1);
  return Boolean(row);
}
