import type { Entitlements } from "@gitterm/schema/billing";

/**
 * Managed plans. Compute is prepaid: users buy credits, spent at each machine size's hourly
 * price. Free is an account that hasn't bought any yet (it starts with a signup credit);
 * buying credits moves it to Credits. Pro, Growth and Starter are legacy subscriptions with a
 * monthly compute balance and optional pay-as-you-go; they are no longer sold.
 */
export const PLAN_IDS = ["free", "credits", "pro", "growth", "starter"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

export interface Plan {
  name: string;
  priceCents: number;
  /** Spends a prepaid credit balance instead of a monthly allowance. */
  prepaid: boolean;
  /** Free only: daily runtime minutes (the admin-tunable system setting overrides it). */
  dailyMinutes: number | null;
  /** Paid only: compute included each billing period, at list prices. */
  includedComputeCents: number | null;
  /** Discount on overage beyond the included compute. */
  overageDiscountPercent: number;
  entitlements: Omit<Entitlements, "plan">;
}

const paidEntitlements: Omit<Entitlements, "plan"> = {
  providerKeys: null,
  machineAccess: "any",
  maxWorkspaces: 15,
  maxSnapshots: 20,
  persistence: true,
  customSubdomain: true,
  alwaysOn: true,
  idleTimeoutMinutes: 30,
  retentionDays: 15,
};

export const PLANS: Record<PlanId, Plan> = {
  free: {
    name: "Free",
    priceCents: 0,
    prepaid: true,
    dailyMinutes: null,
    includedComputeCents: null,
    overageDiscountPercent: 0,
    entitlements: {
      providerKeys: ["e2b", "boat", "gitterm"],
      machineAccess: "smallest",
      maxWorkspaces: 2,
      maxSnapshots: 0,
      persistence: false,
      customSubdomain: false,
      alwaysOn: false,
      idleTimeoutMinutes: 10,
      retentionDays: 2,
    },
  },
  credits: {
    name: "Credits",
    priceCents: 0,
    prepaid: true,
    dailyMinutes: null,
    includedComputeCents: null,
    overageDiscountPercent: 0,
    entitlements: paidEntitlements,
  },
  /** Legacy subscription; not offered at checkout. */
  pro: {
    name: "Pro",
    priceCents: 2500,
    prepaid: false,
    dailyMinutes: null,
    includedComputeCents: 2500,
    overageDiscountPercent: 0,
    entitlements: paidEntitlements,
  },
  /** Legacy subscription; not offered at checkout. */
  growth: {
    name: "Growth",
    priceCents: 20000,
    prepaid: false,
    dailyMinutes: null,
    includedComputeCents: 25000,
    overageDiscountPercent: 10,
    entitlements: { ...paidEntitlements, maxWorkspaces: 50, maxSnapshots: 100, retentionDays: 30 },
  },
  /** Legacy plan; not offered at checkout. */
  starter: {
    name: "Starter",
    priceCents: 1000,
    prepaid: false,
    dailyMinutes: null,
    includedComputeCents: 1000,
    overageDiscountPercent: 0,
    entitlements: { ...paidEntitlements, maxWorkspaces: 5, maxSnapshots: 5, retentionDays: 7 },
  },
};

export const isPlanId = (value: string): value is PlanId =>
  (PLAN_IDS as readonly string[]).includes(value);

export const toPlanId = (value: string | null | undefined): PlanId =>
  value && isPlanId(value) ? value : "free";

export const getPlanEntitlements = (plan: PlanId): Entitlements => ({
  plan,
  ...PLANS[plan].entitlements,
});
