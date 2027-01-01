import { polar, portal, webhooks } from "@polar-sh/better-auth";
import type { BetterAuthPlugin } from "better-auth";
import type { models } from "@polar-sh/sdk/2026-10";
import env from "@gitterm/env/auth";
import { recordCancellation, setPlan, type SubscriptionEvent } from "./accounts";
import {
  ensureSignupCredits,
  getPurchaser,
  grantCredit,
  hasPurchasedCredits,
  reconcileRefunds,
} from "./credits";
import { recordOrder, recordRefund, type PolarOrder, type PolarRefund } from "./analytics/payments";
import { getPlanForProduct, isCreditsProduct, polarClient } from "./polar";

/** Polar subscription (API version 2026-10): snake_case fields, ISO date strings. */
type PolarSubscription = models.Subscription;

/** Idempotency key for a subscription change; replays of the same state share it. */
const subscriptionKey = (kind: string, subscription: PolarSubscription) =>
  `polar:subscription:${subscription.id}:${kind}:${subscription.status}:${subscription.product_id}:${new Date(subscription.current_period_start).toISOString()}:${subscription.modified_at ? new Date(subscription.modified_at).toISOString() : ""}`;

const changedAt = (subscription: PolarSubscription, fallback: Date) =>
  subscription.modified_at ? new Date(subscription.modified_at) : fallback;

/** Identity and order of a subscription event; a new subscription orders by creation. */
const subscriptionEvent = (
  subscription: PolarSubscription,
  revocation = false,
): SubscriptionEvent => ({
  id: subscription.id,
  modifiedAt: new Date(subscription.modified_at ?? subscription.created_at),
  revocation,
});

/** Mirror a subscription's plan and billing period onto the user's billing account. */
export async function syncSubscription(subscription: PolarSubscription): Promise<void> {
  const userId = subscription.customer.external_id;
  if (!userId) {
    console.warn("[polar] Subscription without external_id (userId)");
    return;
  }
  // Revocation downgrades; other statuses (e.g. past_due) keep the plan until then.
  if (subscription.status !== "active" && subscription.status !== "trialing") return;

  const periodStart = new Date(subscription.current_period_start);
  const plan = getPlanForProduct(subscription.product_id);
  console.log(`[polar] Subscription ${subscription.status}: user=${userId}, plan=${plan}`);
  await setPlan(
    userId,
    plan,
    {
      start: periodStart,
      end: subscription.current_period_end ? new Date(subscription.current_period_end) : null,
    },
    {
      source: "polar_webhook",
      actor: "payment_provider",
      category:
        subscription.status === "trialing" ? "trial" : plan === "starter" ? "legacy" : "paid",
      subscriptionId: subscription.id,
      // Replays and late deliveries are rejected inside the account lock.
      subscription: subscriptionEvent(subscription),
      occurredAt: changedAt(subscription, periodStart),
      idempotencyKey: subscriptionKey("sync", subscription),
    },
  );
}

async function syncCancellation(
  subscription: PolarSubscription,
  eventType: "cancellation_requested" | "cancellation_withdrawn",
): Promise<void> {
  const userId = subscription.customer.external_id;
  if (!userId) return;
  await recordCancellation(userId, eventType, {
    source: "polar_webhook",
    actor: "customer",
    occurredAt: changedAt(subscription, new Date()),
    idempotencyKey: subscriptionKey(eventType, subscription),
    // Polar's structured reason only; free-text comments are not collected.
    metadata:
      eventType === "cancellation_requested"
        ? { reason: subscription.customer_cancellation_reason ?? null }
        : undefined,
  });
}

export async function revokeSubscription(subscription: PolarSubscription): Promise<void> {
  const userId = subscription.customer.external_id;
  if (!userId) {
    console.warn("[polar] Subscription revoked but no external_id (userId)");
    return;
  }
  // Access has ended - downgrade to free, or to the credits bought meanwhile.
  console.log(`[polar] Subscription revoked: user=${userId} - downgrading to free`);
  await setPlan(userId, "free", null, {
    source: "polar_webhook",
    actor: "payment_provider",
    category: "free",
    eventType: "access_revoked",
    // Only the account's current subscription can take its plan away.
    subscription: subscriptionEvent(subscription, true),
    occurredAt: changedAt(subscription, new Date()),
    idempotencyKey: subscriptionKey("revoked", subscription),
  });
  if (await hasPurchasedCredits(userId))
    await unlockCredits(
      userId,
      changedAt(subscription, new Date()),
      subscriptionKey("credits", subscription),
    );
}

const saveOrder = (order: PolarOrder) =>
  recordOrder(order, "webhook", order.customer.external_id ?? null);

/** A paid credit purchase adds what was paid before tax, once, and unlocks the Credits plan. */
export async function creditOrder(order: PolarOrder): Promise<void> {
  const userId = order.customer.external_id;
  if (!order.paid || !isCreditsProduct(order.product_id) || !userId) return;
  if (order.currency.toLowerCase() !== "usd" || order.net_amount <= 0) return;
  await ensureSignupCredits([userId]);
  const granted = await grantCredit({
    userId,
    amountCents: order.net_amount,
    kind: "purchase",
    reference: `order:${order.id}`,
  });
  if (!granted && (await getPurchaser(order.id)) !== userId) return;
  await reconcileRefunds(order.id, userId);
  await unlockCredits(userId, new Date(order.created_at), `polar:order:${order.id}:credits`);
}

/**
 * Moves a Free account to the Credits plan. A legacy subscription keeps its plan until it ends.
 * A purchase and a revocation both call this after recording theirs, so whichever is handled
 * last sees the other.
 */
async function unlockCredits(userId: string, occurredAt: Date, idempotencyKey: string) {
  await setPlan(userId, "credits", null, {
    source: "polar_webhook",
    actor: "payment_provider",
    category: "paid",
    onlyFrom: "free",
    occurredAt,
    idempotencyKey,
  });
}

/** A refund takes back what it returned (before tax) from the purchase's credit. */
export async function debitRefund(refund: PolarRefund): Promise<void> {
  if (refund.status !== "succeeded" || !refund.order_id) return;
  const userId = await getPurchaser(refund.order_id);
  if (!userId) return;
  await grantCredit({
    userId,
    amountCents: -refund.amount,
    kind: "refund",
    reference: `refund:${refund.id}`,
  });
}

// Refunds carry no customer external id; reports link them through their order.
const saveRefund = (refund: PolarRefund) => recordRefund(refund, "webhook", null);

/** A Polar failure must not fail a sign-up: checkout creates a missing customer by external ID. */
function keepSignUpsWithoutPolar(plugin: ReturnType<typeof polar>): BetterAuthPlugin {
  return {
    ...plugin,
    init(ctx) {
      const result = plugin.init(ctx);
      const { create } = result.options.databaseHooks.user;
      const createCustomer = create.after;
      create.after = async (user, context) => {
        try {
          await createCustomer(user, context);
        } catch (error) {
          console.error(`[polar] No customer created at sign-up: user=${user.id}`, error);
        }
      };
      return result;
    },
  };
}

// Omit Polar's usage plugin: only the server may report usage.
export function createBillingAuthPlugins(): BetterAuthPlugin[] {
  if (!polarClient) return [];
  return [
    keepSignUpsWithoutPolar(
      polar({
        client: polarClient,
        createCustomerOnSignUp: true,
        use: [
          portal(),
          ...(env.POLAR_WEBHOOK_SECRET
            ? [
                webhooks({
                  secret: env.POLAR_WEBHOOK_SECRET,
                  onPayload: async (payload) => {
                    console.log("[polar] Webhook received:", payload.type);
                  },
                  // Active covers new subscriptions; updated covers renewals and plan changes.
                  onSubscriptionActive: (payload) => syncSubscription(payload.data),
                  onSubscriptionUpdated: (payload) => syncSubscription(payload.data),
                  onSubscriptionCanceled: (payload) =>
                    syncCancellation(payload.data, "cancellation_requested"),
                  onSubscriptionUncanceled: (payload) =>
                    syncCancellation(payload.data, "cancellation_withdrawn"),
                  onSubscriptionRevoked: (payload) => revokeSubscription(payload.data),
                  onOrderCreated: (payload) => saveOrder(payload.data),
                  onOrderUpdated: (payload) => saveOrder(payload.data),
                  onOrderPaid: async (payload) => {
                    await saveOrder(payload.data);
                    await creditOrder(payload.data);
                  },
                  onOrderRefunded: (payload) => saveOrder(payload.data),
                  onRefundCreated: async (payload) => {
                    await saveRefund(payload.data);
                    await debitRefund(payload.data);
                  },
                  onRefundUpdated: async (payload) => {
                    await saveRefund(payload.data);
                    await debitRefund(payload.data);
                  },
                }),
              ]
            : []),
        ],
      }),
    ),
  ];
}
