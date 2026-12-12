"use client";

import {
  authClient,
  CREDIT_PACKS,
  initiateCheckout,
  isBillingEnabled,
  isCheckoutSlug,
  type CheckoutSlug,
} from "@/lib/auth-client";
import { useQuery } from "@tanstack/react-query";
import { trpc } from "@/utils/trpc";
import { Check, Minus, ArrowRight, Loader2 } from "lucide-react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useEffect, Suspense } from "react";
import { cn } from "@/lib/utils";
import { track } from "@/lib/analytics";
import { SiteShell } from "@/components/site/site-shell";
import { Band, SectionHead, Wrap } from "@/components/site/section";

type Pack = (typeof CREDIT_PACKS)[number];

const FEATURED_PACK: CheckoutSlug = "credits-25";

const COMPARISON_ROWS: Array<{ label: string; free: string | boolean; credits: string | boolean }> =
  [
    { label: "Compute", free: "**$3** signup credit", credits: "What you buy" },
    { label: "Machine sizes", free: "Small", credits: "All" },
    { label: "Always-on workspaces", free: false, credits: true },
    { label: "Workspaces", free: "**2**", credits: "**15**" },
    { label: "Idle retention", free: "2 days", credits: "15 days" },
    { label: "Sandbox snapshots", free: false, credits: "**20**" },
    { label: "Persistent workspaces", free: false, credits: true },
    { label: "Custom subdomains", free: false, credits: true },
  ];

const HOW_BILLING_WORKS = [
  {
    title: "Billed by the second",
    body: "Running workspaces and sandboxes draw from your credit at each machine's hourly rate.",
  },
  {
    title: "Stopped costs nothing",
    body: "Paused workspaces keep your files and use no credit.",
  },
  {
    title: "No surprise bills",
    body: "When your credit runs out, workspaces pause. Credits never expire.",
  },
];

const primaryButton =
  "bg-primary text-primary-foreground hover:bg-[#c09a45] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary";
const secondaryButton =
  "bg-white/[0.04] text-fg-2 shadow-[inset_0_0_0_1px_rgba(255,255,255,0.08)] hover:bg-white/[0.07] hover:text-fg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary";

/** Renders `**bold**` segments as emphasised text. */
function Rich({ text }: { text: string }) {
  return (
    <>
      {text.split(/(\*\*[^*]+\*\*)/).map((part, index) =>
        part.startsWith("**") ? (
          <strong key={index} className="font-medium text-fg">
            {part.slice(2, -2)}
          </strong>
        ) : (
          part
        ),
      )}
    </>
  );
}

function ComparisonValue({ value }: { value: string | boolean }) {
  if (typeof value === "boolean") {
    return value ? (
      <Check className="mx-auto size-4 text-[#e2c47c]" aria-label="Included" />
    ) : (
      <Minus className="mx-auto size-4 text-fg-4" aria-label="Not included" />
    );
  }
  return (
    <span className="text-fg-3">
      <Rich text={value} />
    </span>
  );
}

function PackCard({
  pack,
  onBuy,
  loadingPack,
}: {
  pack: Pack;
  onBuy: (slug: CheckoutSlug) => void;
  loadingPack: CheckoutSlug | null;
}) {
  const featured = pack.slug === FEATURED_PACK;
  const dollarsOf = pack.priceCents / 100;
  return (
    <div
      className={cn(
        "flex flex-col rounded-2xl px-6 py-8 sm:px-8",
        featured
          ? "bg-card shadow-[inset_0_0_0_1px_rgba(255,255,255,0.09),0_30px_80px_-40px_rgba(0,0,0,0.8)] md:-my-5 md:py-[52px]"
          : "",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <h2 className="text-[19px] font-medium tracking-[-0.02em] text-fg">Credit pack</h2>
        {featured ? (
          <span className="text-[13px] font-medium text-[#e2c47c]">Most popular</span>
        ) : null}
      </div>
      <p className="mt-1.5 text-[15px] text-fg-3">${dollarsOf} of compute, never expires.</p>
      <div className="mt-7 flex items-baseline gap-1.5">
        <span className="text-[3rem] leading-none font-normal tracking-[-0.04em] text-fg tabular-nums">
          ${dollarsOf}
        </span>
        <span className="text-[15px] text-fg-4">once</span>
      </div>
      <button
        type="button"
        onClick={() => onBuy(pack.slug)}
        disabled={loadingPack !== null}
        className={cn(
          "mt-7 inline-flex h-11 w-full cursor-pointer items-center justify-center gap-2 rounded-lg text-[14.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-70",
          featured ? primaryButton : secondaryButton,
        )}
      >
        {loadingPack === pack.slug ? (
          <>
            <Loader2 className="size-4 animate-spin" />
            Processing…
          </>
        ) : (
          <>
            Buy ${dollarsOf}
            <ArrowRight className="size-4" />
          </>
        )}
      </button>
    </div>
  );
}

/** Each machine's hourly rate, from the deployment's price list. */
function RateTable() {
  const { data: rates } = useQuery(trpc.billing.rates.queryOptions());
  if (!rates?.length) return null;
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-[13.5px] sm:text-[15px]">
        <thead>
          <tr className="border-b border-line-2 text-fg-2">
            <th className="py-3.5 pr-4 text-left font-medium">Machine</th>
            <th className="px-3 py-3.5 text-left font-medium">Size</th>
            <th className="py-3.5 pl-3 text-right font-medium">Per hour</th>
          </tr>
        </thead>
        <tbody>
          {rates.map((rate) => (
            <tr
              key={`${rate.provider}-${rate.name}`}
              className="border-b border-line last:border-b-0"
            >
              <td className="py-4 pr-4 text-fg-2">{rate.name}</td>
              <td className="px-3 py-4 text-fg-3">
                {[rate.vcpus && `${rate.vcpus} vCPU`, rate.memoryGb && `${rate.memoryGb} GB`]
                  .filter(Boolean)
                  .join(" · ")}
              </td>
              <td className="py-4 pl-3 text-right text-fg tabular-nums">
                ${(rate.priceMicrosPerHour / 1_000_000).toFixed(2)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PricingPageContent() {
  const [loadingPack, setLoadingPack] = useState<CheckoutSlug | null>(null);
  const { data: session } = authClient.useSession();
  const router = useRouter();
  const searchParams = useSearchParams();
  const pricingEnabled = isBillingEnabled;

  useEffect(() => {
    if (!pricingEnabled) {
      router.replace("/");
    }
  }, [pricingEnabled, router]);

  const buy = async (slug: CheckoutSlug, source: "pricing" | "pricing_after_login") => {
    track("checkout_started", { plan: slug, source });
    setLoadingPack(slug);
    try {
      await initiateCheckout(slug);
    } catch (error) {
      console.error("Checkout failed:", error);
    } finally {
      setLoadingPack(null);
    }
  };

  // Back from signing in with a pack chosen: continue to checkout.
  useEffect(() => {
    const pack = searchParams.get("pack");
    if (!isCheckoutSlug(pack) || !session?.user || loadingPack) return;
    router.replace("/pricing");
    void buy(pack, "pricing_after_login");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams, session?.user]);

  if (!pricingEnabled) {
    return null;
  }

  const handleBuy = (slug: CheckoutSlug) => {
    if (!session?.user) {
      router.push(`/login?redirect=${encodeURIComponent(`/pricing?pack=${slug}`)}`);
      return;
    }
    void buy(slug, "pricing");
  };

  return (
    <SiteShell>
      <Wrap className="pt-[clamp(56px,8vw,104px)] pb-[clamp(64px,9vw,112px)]">
        <div className="mx-auto max-w-[44rem] text-center">
          <h1 className="m-0 text-[clamp(2.4rem,5.6vw,4.4rem)] leading-[1] font-display font-semibold tracking-[-0.035em] text-balance text-fg">
            Pay for the compute. Nothing else.
          </h1>
          <p className="mx-auto mt-6 max-w-[36rem] text-[clamp(16px,1.5vw,18px)] leading-[1.65] text-pretty text-fg-3">
            Buy credits once and spend them by the second. Every account starts with $3 free. Bring
            your own model keys: we never mark up AI.
          </p>
        </div>

        <div className="mx-auto mt-[clamp(48px,6vw,80px)] grid max-w-[440px] grid-cols-1 gap-4 md:max-w-none md:grid-cols-3 md:items-stretch md:gap-2">
          {CREDIT_PACKS.map((pack) => (
            <PackCard key={pack.slug} pack={pack} onBuy={handleBuy} loadingPack={loadingPack} />
          ))}
        </div>

        <div className="mt-[clamp(48px,6vw,80px)] grid gap-px border border-line bg-line sm:grid-cols-3">
          {HOW_BILLING_WORKS.map(({ title, body }) => (
            <div key={title} className="bg-background px-6 pt-6 pb-7">
              <h3 className="m-0 text-[16.5px] font-medium text-fg">{title}</h3>
              <p className="mt-2 text-[15px] leading-[1.6] text-fg-3">{body}</p>
            </div>
          ))}
        </div>
      </Wrap>

      <Band>
        <Wrap>
          <SectionHead title="What each machine costs.">
            Billed by the second while it runs. A paused machine costs nothing.
          </SectionHead>
          <RateTable />
        </Wrap>
      </Band>

      <Band>
        <Wrap>
          <SectionHead title="Buying credits unlocks the rest.">
            Workspaces count every cloud workspace you keep, running or paused.
          </SectionHead>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-[13.5px] sm:text-[15px]">
              <thead>
                <tr className="border-b border-line-2 text-fg-2">
                  <th className="py-3.5 pr-2 text-left sm:pr-4 font-medium">
                    <span className="sr-only">Feature</span>
                  </th>
                  <th className="w-[28%] px-1 py-3.5 sm:px-3 text-center font-medium">Free</th>
                  <th className="w-[28%] rounded-t-xl bg-card px-1 py-3.5 sm:px-3 text-center font-medium text-[#e2c47c]">
                    With credits
                  </th>
                </tr>
              </thead>
              <tbody>
                {COMPARISON_ROWS.map((row) => (
                  <tr key={row.label} className="border-b border-line last:border-b-0">
                    <td className="py-4 pr-2 text-fg-2 sm:pr-4">{row.label}</td>
                    <td className="px-1 py-4 text-center sm:px-3">
                      <ComparisonValue value={row.free} />
                    </td>
                    <td className="bg-card px-1 py-4 text-center sm:px-3">
                      <ComparisonValue value={row.credits} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Wrap>
      </Band>

      <Band>
        <Wrap>
          <div className="grid gap-8 md:grid-cols-[minmax(0,1fr)_auto] md:items-end">
            <div>
              <h2 className="m-0 text-[clamp(2rem,4.2vw,3.2rem)] leading-[1.04] font-display font-medium tracking-[-0.025em] text-balance text-fg">
                No AI markup. No middleman.
              </h2>
              <p className="mt-4 max-w-[34rem] text-[16px] leading-[1.6] text-fg-3">
                Your model keys and subscriptions stay yours. Credits only pay for the workspace:
                compute, storage, and orchestration.
              </p>
            </div>
            <div className="flex flex-wrap gap-3">
              <Link
                href="mailto:help@gitterm.dev"
                className={cn(
                  "inline-flex h-11 items-center justify-center rounded-lg px-4 text-[14.5px] font-medium transition-colors",
                  secondaryButton,
                )}
              >
                Questions? Email us
              </Link>
              <Link
                href="/dashboard"
                className={cn(
                  "inline-flex h-11 items-center justify-center gap-2 rounded-lg px-4 text-[14.5px] font-medium transition-colors",
                  primaryButton,
                )}
              >
                Start free
                <ArrowRight className="size-4" />
              </Link>
            </div>
          </div>
          <p className="mt-12 text-[15px] text-fg-3">
            Want to run GitTerm on your own infra?{" "}
            <Link
              href="/self-host"
              className="font-medium whitespace-nowrap text-[#e2c47c] underline decoration-[#e2c47c]/40 underline-offset-4 transition-colors hover:decoration-[#e2c47c]"
            >
              Self-host it
            </Link>
          </p>
        </Wrap>
      </Band>
    </SiteShell>
  );
}

export default function PricingPage() {
  return (
    <Suspense fallback={<div className="dark min-h-screen bg-background" />}>
      <PricingPageContent />
    </Suspense>
  );
}
