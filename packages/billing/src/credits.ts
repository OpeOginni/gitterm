import { and, db, eq, inArray, sql } from "@gitterm/db";
import { billingAccount, billingCredit } from "@gitterm/db/schema/billing";
import { billingPaymentEvent as payment } from "@gitterm/db/schema/billing-analytics";

/** Every account gets this much free credit once, to try Gitterm. */
export const SIGNUP_CREDIT_CENTS = 300;

export type CreditKind = (typeof billingCredit.$inferInsert)["kind"];

export interface CreditTotals {
  /** Everything granted minus refunds, in cents. */
  totalCents: number;
  /** Usage counts from the first credit; alerts restart at the latest one. */
  firstAt: Date;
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
  await db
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
      firstAt: sql<Date>`min(${billingCredit.createdAt})`,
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
        firstAt: new Date(row.firstAt),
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
