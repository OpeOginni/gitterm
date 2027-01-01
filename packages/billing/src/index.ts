import { getFreeDailyMinuteLimit } from "./free-limit";
import type {
  Billing,
  BillingNotice,
  ComputeUsage,
  CreditUsage,
  Entitlements,
  RunAllowance,
  RunDenialCode,
} from "@gitterm/schema/billing";
import {
  countUsersByPlan,
  deleteAccount,
  getAccount,
  getAccounts,
  listBillingAccounts,
  recordAlerts,
  resolvePeriod,
  setPlan,
  updateSettings,
  type Account,
} from "./accounts";
import { getPlanEntitlements, isPlanId, PLAN_IDS, PLANS, type PlanId } from "./plans";
import { currentPlanTerms, ensurePlanVersion } from "./analytics/plan-versions";
import { recordProductEvent } from "./analytics/product-events";
import { syncUsageIntervals } from "./analytics/usage-intervals";
import { deleteSubject } from "./analytics/subjects";
import { runAnalyticsTasks } from "./analytics/jobs";
import { getReport } from "./analytics/reports";
import { simulatePricing } from "./analytics/simulate";
import { checkoutCredits, deletePolarCustomer } from "./polar";
import { closeEndedPeriods, recordPeriodOverage, reportUnsettledOverage } from "./overage";
import { getMachinePrices, isGittermMachine, setMachinePrice } from "./rates";
import { getRetailUsage, type RetailUsage } from "./usage";
import { ensureSignupCredits, getCreditTotals, type CreditTotals } from "./credits";
import { billableOverageCents, MICROS_PER_CENT } from "./money";

/**
 * Running compute reserved when checking balances, so the worker (every ~10
 * minutes) stops workspaces before the balance or spend cap is overshot.
 */
const RESERVE_MINUTES = 15;
const MIN_SPEND_CAP_CENTS = 100;
const MAX_SPEND_CAP_CENTS = 1_000_000;

const formatDollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;

interface Standing {
  account: Account;
  period: { start: Date; end: Date };
  /** Legacy subscriptions: the period's included compute. */
  compute: ComputeUsage | null;
  /** Prepaid accounts: the credit balance. */
  credits: CreditUsage | null;
  /** Why the user may not run compute now; null when they may. */
  blocked: { code: RunDenialCode; reason: string } | null;
  /** Running compute reserved by the balance check, in cents. */
  reserveCents: number | null;
}

function getComputeUsage(
  account: Account,
  cost: RetailUsage,
  period: { start: Date; end: Date },
  now: Date,
): { usage: ComputeUsage; blocked: Standing["blocked"]; reserveCents: number } {
  const plan = PLANS[account.plan];
  const includedCents = plan.includedComputeCents ?? 0;
  const usedCents = cost.micros / MICROS_PER_CENT;
  const reserveCents = (cost.runningMicrosPerHour * RESERVE_MINUTES) / 60 / MICROS_PER_CENT;
  const overageFor = (cents: number) =>
    Math.max(0, cents - includedCents) * (1 - plan.overageDiscountPercent / 100);
  const payAsYouGo = account.payAsYouGo && account.spendCapCents !== null;

  // Extrapolate from at least a day so the first hours of a period don't spike.
  const elapsedMs = Math.max(now.getTime() - period.start.getTime(), 24 * 60 * 60 * 1000);
  const periodMs = period.end.getTime() - period.start.getTime();

  // `*_reserved`: not used up yet, but would be within the reserved running minutes.
  let blocked: Standing["blocked"] = null;
  if (!payAsYouGo && usedCents + reserveCents >= includedCents) {
    blocked = {
      code: usedCents >= includedCents ? "allowance_exhausted" : "allowance_reserved",
      reason:
        "You've used this period's included compute. Turn on pay-as-you-go in billing settings, or upgrade, to keep running workspaces.",
    };
  } else if (payAsYouGo && overageFor(usedCents + reserveCents) >= account.spendCapCents!) {
    blocked = {
      code:
        overageFor(usedCents) >= account.spendCapCents!
          ? "spend_cap_reached"
          : "spend_cap_reserved",
      reason: `You've reached your ${formatDollars(account.spendCapCents!)} pay-as-you-go limit for this billing period. Raise it in billing settings to keep running workspaces.`,
    };
  }

  return {
    usage: {
      includedCents,
      usedCents: Math.round(usedCents),
      overageCents: billableOverageCents(cost.micros, includedCents, plan.overageDiscountPercent),
      overageDiscountPercent: plan.overageDiscountPercent,
      payAsYouGo,
      spendCapCents: payAsYouGo ? account.spendCapCents : null,
      projectedCents: Math.round((usedCents * periodMs) / Math.min(elapsedMs, periodMs)),
      runningCentsPerHour: Math.round(cost.runningMicrosPerHour / MICROS_PER_CENT),
    },
    blocked,
    reserveCents,
  };
}

function getCreditUsage(
  credit: CreditTotals,
  cost: RetailUsage,
): { usage: CreditUsage; blocked: Standing["blocked"]; reserveCents: number } {
  const usedCents = cost.micros / MICROS_PER_CENT;
  const reserveCents = (cost.runningMicrosPerHour * RESERVE_MINUTES) / 60 / MICROS_PER_CENT;
  const blocked: Standing["blocked"] =
    usedCents >= credit.totalCents
      ? {
          code: "credits_exhausted",
          reason:
            "Your GitTerm credits have run out. Buy credits in Billing to keep running workspaces.",
        }
      : usedCents + reserveCents >= credit.totalCents
        ? {
            code: "credits_reserved",
            reason:
              "Your GitTerm credit balance is too low to keep this running. Buy credits in Billing to keep going.",
          }
        : null;
  return {
    usage: {
      creditedCents: credit.totalCents,
      usedCents: Math.round(usedCents),
      balanceCents: Math.max(0, Math.round(credit.totalCents - usedCents)),
      runningCentsPerHour: Math.round(cost.runningMicrosPerHour / MICROS_PER_CENT),
    },
    blocked,
    reserveCents,
  };
}

/** Each prepaid account's credit, granting the signup credit to accounts seen for the first time. */
async function getCredits(userIds: string[]): Promise<Map<string, CreditTotals>> {
  const credits = await getCreditTotals(userIds);
  const fresh = userIds.filter((userId) => !credits.has(userId));
  if (fresh.length === 0) return credits;
  await ensureSignupCredits(fresh);
  for (const [userId, totals] of await getCreditTotals(fresh)) credits.set(userId, totals);
  return credits;
}

async function getStandings(
  userIds: string[],
  now = new Date(),
  /** Hourly price of compute about to start, reserved like running compute. */
  startingMicrosPerHour = new Map<string, number>(),
): Promise<Map<string, Standing>> {
  const accounts = [...(await getAccounts(userIds)).values()];
  const prepaid = accounts.filter((account) => PLANS[account.plan].prepaid);
  const subscribed = accounts.filter((account) => !PLANS[account.plan].prepaid);
  const periods = new Map(accounts.map((account) => [account.userId, resolvePeriod(account, now)]));
  const credits = await getCredits(prepaid.map((account) => account.userId));
  const costs = await getRetailUsage(
    [
      ...subscribed.map((account) => ({
        userId: account.userId,
        start: periods.get(account.userId)!.start,
      })),
      ...prepaid.map((account) => ({
        userId: account.userId,
        start: credits.get(account.userId)!.since,
      })),
    ],
    now,
  );
  const costOf = (userId: string): RetailUsage => {
    const cost = costs.get(userId) ?? { micros: 0, runningMicrosPerHour: 0 };
    return {
      ...cost,
      runningMicrosPerHour: cost.runningMicrosPerHour + (startingMicrosPerHour.get(userId) ?? 0),
    };
  };

  const standings = new Map<string, Standing>();
  for (const account of prepaid) {
    const credit = credits.get(account.userId)!;
    const { usage, blocked, reserveCents } = getCreditUsage(credit, costOf(account.userId));
    standings.set(account.userId, {
      account,
      // Alerts restart with each grant, so a top-up can warn again later.
      period: { start: credit.lastAt, end: now },
      compute: null,
      credits: usage,
      blocked,
      reserveCents,
    });
  }
  for (const account of subscribed) {
    const period = periods.get(account.userId)!;
    const { usage, blocked, reserveCents } = getComputeUsage(
      account,
      costOf(account.userId),
      period,
      now,
    );
    standings.set(account.userId, {
      account,
      period,
      compute: usage,
      credits: null,
      blocked,
      reserveCents,
    });
  }
  return standings;
}

/** Policy state recorded with friction events, so a block can be interpreted later. */
function policyOf(standing: Standing) {
  const compute = standing.compute;
  return {
    includedCents: compute?.includedCents ?? null,
    usedCents: compute?.usedCents ?? null,
    reserveCents: standing.reserveCents == null ? null : Math.round(standing.reserveCents),
    overageCents: compute?.overageCents ?? null,
    spendCapCents: compute?.spendCapCents ?? null,
    payAsYouGo: compute?.payAsYouGo ?? null,
    creditedCents: standing.credits?.creditedCents ?? null,
    balanceCents: standing.credits?.balanceCents ?? null,
  };
}

/** Version id of the terms a plan gives today. */
async function currentPlanVersionId(plan: PlanId): Promise<string> {
  return ensurePlanVersion(
    currentPlanTerms(plan, plan === "free" ? await getFreeDailyMinuteLimit() : null),
  );
}

const INCLUDED_ALERTS = [75, 90, 100] as const;
const CAP_ALERTS = [90, 100] as const;

/** The newest usage alert a user should get, recording every threshold they crossed. */
const CREDIT_ALERTS = [75, 90, 100] as const;

/** A low-balance or out-of-credit alert, once per threshold since the latest grant. */
async function collectCreditNotice(
  standing: Standing & { credits: CreditUsage },
): Promise<BillingNotice | null> {
  const { account, credits, period } = standing;
  const alreadySent =
    account.alertsPeriodStart?.getTime() === period.start.getTime() ? account.alertsSent : [];
  const reached = CREDIT_ALERTS.filter(
    (percent) =>
      credits.creditedCents > 0 && credits.usedCents >= (credits.creditedCents * percent) / 100,
  ).map((percent) => `credits-${percent}`);
  const fresh = reached.filter((key) => !alreadySent.includes(key));
  if (fresh.length === 0) return null;
  await recordAlerts(account.userId, period.start, [...new Set([...alreadySent, ...reached])]);
  const latest = fresh.at(-1)!;
  const key = `${account.userId}:${period.start.toISOString()}:${latest}`;
  if (latest === "credits-100")
    return {
      key,
      userId: account.userId,
      subject: "Your GitTerm credits have run out",
      message:
        "Your GitTerm credits are used up, so running workspaces and sandboxes are paused and new ones won't start. Buy credits in Billing to keep working; paused workspaces keep their files.",
    };
  return {
    key,
    userId: account.userId,
    subject: "Your GitTerm credit balance is low",
    message: `You have ${formatDollars(credits.balanceCents)} of GitTerm credit left. Workspaces and sandboxes pause when it runs out. Buy credits in Billing to keep going.`,
  };
}

async function collectNotice(standing: Standing): Promise<BillingNotice | null> {
  if (standing.credits) return collectCreditNotice({ ...standing, credits: standing.credits });
  const { account, compute, period } = standing;
  if (!compute) return null;
  const alreadySent =
    account.alertsPeriodStart?.getTime() === period.start.getTime() ? account.alertsSent : [];

  const reached = [
    ...INCLUDED_ALERTS.filter(
      (percent) =>
        compute.includedCents > 0 && compute.usedCents >= (compute.includedCents * percent) / 100,
    ).map((percent) => `included-${percent}`),
    ...(compute.spendCapCents
      ? CAP_ALERTS.filter(
          (percent) => compute.overageCents >= (compute.spendCapCents! * percent) / 100,
        ).map((percent) => `cap-${percent}`)
      : []),
  ];
  const fresh = reached.filter((key) => !alreadySent.includes(key));
  if (fresh.length === 0) return null;
  await recordAlerts(account.userId, period.start, [...new Set([...alreadySent, ...reached])]);

  // Crossing a threshold is recorded separately from delivering the email.
  const periodKey = `${account.userId}:${period.start.toISOString()}`;
  const planVersionId = await currentPlanVersionId(account.plan);
  for (const key of fresh) {
    await recordProductEvent({
      userId: account.userId,
      eventType: "alert_threshold_reached",
      reasonCode: key,
      planVersionId,
      policy: policyOf(standing),
      dedupeKey: `alert:${periodKey}:${key}`,
    });
  }

  // Cap alerts outrank balance alerts; within a kind, the highest threshold wins.
  const capAlert = fresh.filter((key) => key.startsWith("cap-")).at(-1);
  const includedAlert = fresh.filter((key) => key.startsWith("included-")).at(-1);
  const key = `${periodKey}:${capAlert ?? includedAlert}`;
  const included = formatDollars(compute.includedCents);
  if (capAlert === "cap-100") {
    return {
      key,
      userId: account.userId,
      subject: "Your GitTerm pay-as-you-go limit is reached",
      message: `Your workspaces have used your ${formatDollars(compute.spendCapCents!)} pay-as-you-go limit for this billing period, so running workspaces are paused and new ones won't start. Raise the limit in billing settings to keep working.`,
    };
  }
  if (capAlert) {
    return {
      key,
      userId: account.userId,
      subject: "You're close to your GitTerm pay-as-you-go limit",
      message: `You've used ${formatDollars(compute.overageCents)} of your ${formatDollars(compute.spendCapCents!)} pay-as-you-go limit this billing period. Workspaces pause when the limit is reached.`,
    };
  }
  if (includedAlert === "included-100") {
    return {
      key,
      userId: account.userId,
      subject: "Your included GitTerm compute is used up",
      message: compute.payAsYouGo
        ? `You've used the ${included} of compute included in your plan. Additional compute is billed at your plan's rates, up to your ${formatDollars(compute.spendCapCents!)} pay-as-you-go limit.`
        : `You've used the ${included} of compute included in your plan, so running workspaces are paused. Turn on pay-as-you-go or upgrade to keep working.`,
    };
  }
  const percent = includedAlert?.replace("included-", "");
  return {
    key,
    userId: account.userId,
    subject: `You've used ${percent}% of your included GitTerm compute`,
    message: `You've used ${formatDollars(compute.usedCents)} of the ${included} of compute included in your plan this billing period.${compute.payAsYouGo ? "" : " Workspaces pause when it runs out unless pay-as-you-go is on."}`,
  };
}

export function createBilling(): Billing {
  return {
    enabled: true,
    checkoutCredits,
    plans: PLAN_IDS,

    async getEntitlements(userId) {
      return getPlanEntitlements((await getAccount(userId)).plan);
    },

    async getEntitlementsForUsers(userIds) {
      const accounts = await getAccounts(userIds);
      return new Map<string, Entitlements>(
        [...accounts].map(([userId, account]) => [userId, getPlanEntitlements(account.plan)]),
      );
    },

    async checkRunAllowance(userId, attempt): Promise<RunAllowance> {
      // Reserve the size being started too, so a near-empty balance can't start
      // compute that overshoots before the next worker pass.
      let starting = 0;
      if (attempt) {
        const price = attempt.machineProfileId
          ? (await getMachinePrices([attempt.machineProfileId])).get(attempt.machineProfileId)
          : undefined;
        // Only Gitterm's sizes have prices. There, fail closed: a size without a price is
        // unavailable, not free (a price of 0 is free). Other providers' sizes need none.
        if (
          price === undefined &&
          (!attempt.machineProfileId || (await isGittermMachine(attempt.machineProfileId)))
        )
          return {
            allowed: false,
            code: "machine_unpriced",
            reason: "This machine size isn't available yet. Choose another size.",
          };
        starting = price ?? 0;
      }
      const standing = (
        await getStandings([userId], new Date(), new Map([[userId, starting]]))
      ).get(userId)!;
      if (!standing.blocked) return { allowed: true };
      // One event per denied attempt; background quota checks don't record.
      if (attempt) {
        await recordProductEvent({
          userId,
          eventType: "run_denied",
          workspaceId: attempt.workspaceId ?? null,
          reasonCode: standing.blocked.code,
          planVersionId: await currentPlanVersionId(standing.account.plan),
          policy: policyOf(standing),
          metadata: { action: attempt.action },
        });
      }
      return { allowed: false, ...standing.blocked };
    },

    async getUsersOverAllowance(userIds) {
      const standings = await getStandings(userIds);
      return new Set(
        [...standings].flatMap(([userId, standing]) => (standing.blocked ? [userId] : [])),
      );
    },

    async getSandboxSpend(userId) {
      const now = new Date();
      const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const usage = await getRetailUsage([{ userId, start }], now, "sandboxes");
      return Math.ceil(usage.get(userId)!.micros / 10_000);
    },

    async getAccount(userId) {
      const standing = (await getStandings([userId])).get(userId)!;
      const plan = PLANS[standing.account.plan];
      return {
        plan: standing.account.plan,
        planName: plan.name,
        priceCents: plan.priceCents,
        period: {
          start: standing.period.start.toISOString(),
          end: standing.period.end.toISOString(),
        },
        compute: standing.compute,
        credits: standing.credits,
      };
    },

    async updateSettings(userId, settings) {
      const account = await getAccount(userId);
      if (PLANS[account.plan].prepaid) {
        throw new Error("Pay-as-you-go is only available on legacy subscription plans");
      }
      if (settings.payAsYouGo) {
        const cap = settings.spendCapCents;
        if (cap === null || cap < MIN_SPEND_CAP_CENTS || cap > MAX_SPEND_CAP_CENTS) {
          throw new Error(
            `Set a pay-as-you-go limit between ${formatDollars(MIN_SPEND_CAP_CENTS)} and ${formatDollars(MAX_SPEND_CAP_CENTS)}`,
          );
        }
      }
      await updateSettings(
        userId,
        {
          payAsYouGo: settings.payAsYouGo,
          spendCapCents: settings.payAsYouGo ? settings.spendCapCents : null,
        },
        { source: "customer", actor: "customer" },
      );
    },

    getMachinePrices: (machineProfileIds) => getMachinePrices(machineProfileIds),

    async setMachinePrice(machineProfileId, microsPerHour) {
      if (microsPerHour !== null && (!Number.isInteger(microsPerHour) || microsPerHour < 0)) {
        throw new Error("Price must be a whole, non-negative number of millionths of a dollar");
      }
      await setMachinePrice(machineProfileId, microsPerHour);
    },

    async setPlan(userId, plan, options) {
      if (!isPlanId(plan)) throw new Error(`Unknown plan "${plan}"`);
      await setPlan(userId, plan, null, {
        source: "admin",
        actor: "admin",
        // Admin-assigned plans are never evidence of payment.
        category: plan === "free" ? "free" : (options?.category ?? "admin_assigned"),
      });
    },

    countUsersByPlan,

    async onUserDeleted(userId) {
      await deletePolarCustomer(userId);
      // Keep the user's usage as pseudonymous facts before their sessions
      // cascade away; deleting the subject below removes the link to them.
      await syncUsageIntervals({ userId, provenance: "observed" });
      await deleteAccount(userId);
      await deleteSubject(userId);
    },

    async recordObservation(observation) {
      try {
        if (observation.type === "workspace_paused_for_spending") {
          const standing = (await getStandings([observation.userId])).get(observation.userId)!;
          await recordProductEvent({
            userId: observation.userId,
            eventType: "workspace_paused_for_spending",
            workspaceId: observation.workspaceId,
            reasonCode: standing.blocked?.code ?? "allowance_cleared_before_pause",
            planVersionId: await currentPlanVersionId(standing.account.plan),
            policy: policyOf(standing),
          });
        } else if (observation.type === "alert_delivery") {
          await recordProductEvent({
            userId: observation.userId,
            eventType: "alert_delivery",
            outcome: observation.outcome,
            reasonCode: observation.reasonCode ?? null,
            dedupeKey: `delivery:${observation.noticeKey}`,
            metadata: { notice: observation.noticeKey },
          });
        } else {
          await recordProductEvent({
            userId: observation.userId,
            eventType: observation.type,
            workspaceId: observation.workspaceId,
            outcome: observation.outcome,
            reasonCode: observation.reasonCode ?? null,
            latencyMs: observation.latencyMs,
            providerKey: observation.providerKey,
          });
        }
      } catch (error) {
        console.error(`[billing] Failed to record ${observation.type}`, error);
      }
    },

    getReport: (request) => getReport(request),
    simulatePricing: (scenario) => simulatePricing(scenario),

    async runPeriodicTasks() {
      const accounts = await listBillingAccounts();
      const standings = [
        ...(await getStandings(accounts.map((account) => account.userId))).values(),
      ];

      // Overage is earned per period and settled even after pay-as-you-go is
      // turned off or the period ends; unaccepted totals retry next pass.
      await recordPeriodOverage(
        standings.flatMap(({ account, compute, period }) =>
          compute
            ? [
                {
                  userId: account.userId,
                  period,
                  payAsYouGo: compute.payAsYouGo,
                  overageCents: compute.overageCents,
                  includedCents: compute.includedCents,
                  overageDiscountPercent: compute.overageDiscountPercent,
                  spendCapCents: compute.spendCapCents,
                },
              ]
            : [],
        ),
      );
      await closeEndedPeriods();
      try {
        await reportUnsettledOverage();
      } catch (error) {
        console.error("[billing] Failed to report overage to Polar:", error);
      }

      const notices: BillingNotice[] = [];
      for (const standing of standings) {
        const notice = await collectNotice(standing);
        if (notice) notices.push(notice);
      }

      try {
        const analytics = await runAnalyticsTasks();
        console.log(
          `[billing] Analytics: ${analytics.intervals} intervals synced, ${analytics.periods} periods rebuilt, ${analytics.purged} events purged`,
        );
      } catch (error) {
        // Analytics never blocks billing; the next pass catches up from the watermark.
        console.error("[billing] Analytics tasks failed:", error);
      }
      return notices;
    },
  };
}
