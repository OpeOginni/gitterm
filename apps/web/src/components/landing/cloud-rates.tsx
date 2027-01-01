"use client";

import type { Route } from "next";
import Link from "next/link";
import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { isBillingEnabled } from "@gitterm/env/web";
import { authClient } from "@/lib/auth-client";
import { queryClient, trpc } from "@/utils/trpc";
import { Band, SectionHead, Wrap } from "@/components/site/section";
import { Mark } from "@/components/site/mark";
import { cn } from "@/lib/utils";
import type { Rate } from "@/lib/site/rates";

const FREE_CREDIT_MICROS = 3_000_000;

const SOON: Array<{ name: string; detail: string; kind: "windows" | "macos" | "gpu" }> = [
  { name: "Windows", detail: "Windows Server", kind: "windows" },
  { name: "macOS", detail: "Apple silicon", kind: "macos" },
  { name: "GPU", detail: "NVIDIA GPUs", kind: "gpu" },
];

const primaryButton =
  "flex h-10 items-center rounded-lg bg-primary px-4 text-[14.5px] font-medium text-primary-foreground transition-colors hover:bg-[#c09a45]";
const linkText =
  "text-[14.5px] font-medium text-fg-2 underline decoration-line-2 underline-offset-4 transition-colors hover:text-fg";

const noop = () => () => {};

/**
 * Gitterm Compute's sizes, smallest first; always empty without billing. `initial` is the list the
 * server rendered, so the prices are in the HTML. Until hydration finishes this returns exactly
 * what the server rendered, even if the browser's fetch already finished, so the text matches.
 */
function useRates(initial: Rate[] = []) {
  const hydrated = useSyncExternalStore(
    noop,
    () => true,
    () => false,
  );
  const { data } = useQuery(
    trpc.billing.rates.queryOptions(undefined, {
      enabled: isBillingEnabled(),
      ...(initial.length ? { initialData: initial } : {}),
    }),
    queryClient,
  );
  return hydrated ? (data ?? initial) : initial;
}

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;

/** "Start with $3 free, about 12 hours on Small." */
function freeCreditLine(smallest?: { name: string; priceMicrosPerHour: number }) {
  const hours = smallest?.priceMicrosPerHour
    ? Math.floor(FREE_CREDIT_MICROS / smallest.priceMicrosPerHour)
    : 0;
  return `Start with $3 free${hours > 1 ? `, about ${hours} hours on ${smallest!.name}` : ""}.`;
}

/** Primary signup-credit CTA for signed-out visitors (and on initial SSR); optional fallback once signed in. */
export function ClaimFreeCredit({
  label = "Claim $3 free",
  signedInLabel,
}: {
  label?: string;
  signedInLabel?: string;
} = {}) {
  const { data: session, isPending } = authClient.useSession();
  if (!isBillingEnabled()) return null;
  if (!isPending && session?.user) {
    if (!signedInLabel) return null;
    return (
      <Link href="/dashboard" className={primaryButton}>
        {signedInLabel}
      </Link>
    );
  }
  return (
    <Link href="/dashboard" className={primaryButton}>
      {label}
    </Link>
  );
}

/** Featured signup-credit callout at the top of the pricing page encouraging visitors to try Gitterm. */
export function FreeCreditCallout() {
  if (!isBillingEnabled()) return null;
  return (
    <div className="mb-5 border border-line border-t-2 border-t-primary bg-card px-6 py-5 max-[640px]:px-[18px]">
      <p className="mb-2 flex items-center gap-2 text-[13.5px] font-medium text-[#e2c47c]">
        <Mark className="size-[11px] shrink-0" />
        Free to try
      </p>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
        <h2 className="m-0 font-display text-[clamp(1.45rem,2.4vw,1.85rem)] leading-[1.12] font-medium tracking-[-0.025em] text-fg">
          Start with <span className="text-[#e2c47c] tabular-nums">$3</span> in free credits
        </h2>
        <div className="flex shrink-0 flex-wrap items-center gap-x-5 gap-y-3">
          <ClaimFreeCredit label="Claim Now" signedInLabel="Open dashboard" />
          <Link href={"/docs/cloud/plans-and-billing" as Route} className={linkText}>
            How credits work
          </Link>
        </div>
      </div>
    </div>
  );
}

/** One machine on the rate card: name and specs, then its hourly price. */
function Row({
  name,
  detail,
  prefix,
  price,
}: {
  name: string;
  detail: string;
  /** Optional qualifier before the price, such as "from". */
  prefix?: string;
  /** Hourly price; none means coming soon. */
  price?: string;
}) {
  return (
    <li className="flex items-center gap-6 px-6 py-5 max-[640px]:px-[18px] max-[640px]:py-4">
      <div className="min-w-0 flex-1">
        <h3 className={cn("m-0 text-[17px] font-medium", price ? "text-fg" : "text-fg-3")}>
          {name}
        </h3>
        <p className="mt-0.5 text-[14px] text-fg-3">{detail}</p>
      </div>
      {price ? (
        <p className="flex shrink-0 items-baseline gap-1">
          {prefix && <span className="text-[14px] text-fg-3">{prefix}</span>}
          <span className="font-display text-[28px] leading-none font-medium tracking-[-0.02em] text-fg tabular-nums">
            {price}
          </span>
          <span className="text-[14px] text-fg-3">/hr</span>
        </p>
      ) : (
        <span className="shrink-0 text-[15px] text-fg-4">Coming soon</span>
      )}
    </li>
  );
}

/** The rate card: one row per size with its hourly price, a grouped GPU row, then what is coming. */
export function RatesGrid({ initial }: { initial?: Rate[] }) {
  const rates = useRates(initial);
  if (!isBillingEnabled()) return null;
  const standardRates = rates.filter((r) => !r.gpu);
  const gpuRates = rates.filter((r) => Boolean(r.gpu));
  const lowestGpuPrice = gpuRates.length
    ? Math.min(...gpuRates.map((r) => r.priceMicrosPerHour))
    : null;
  const gpuDetail =
    gpuRates
      .map((r) => r.name.replace(/^GPU\s*[·:-]\s*/i, "").trim() || r.gpu!)
      .filter(Boolean)
      .join(", ") || "NVIDIA GPUs";
  const hasWindows = rates.some((r) => r.os === "windows");
  const hasMac = rates.some((r) => r.os === "macos");
  const comingSoon = SOON.filter(
    (m) =>
      !(
        (m.kind === "windows" && hasWindows) ||
        (m.kind === "macos" && hasMac) ||
        (m.kind === "gpu" && gpuRates.length > 0)
      ),
  );
  return (
    <ul className="m-0 grid list-none gap-px border border-line bg-line p-0 [&>*]:bg-background">
      {standardRates.map((rate) => (
        <Row
          key={rate.key}
          name={rate.name}
          detail={[
            rate.vcpus && `${rate.vcpus} vCPU`,
            rate.memoryGb && `${rate.memoryGb} GB`,
            rate.os === "windows" && "Windows",
            rate.os === "macos" && "macOS",
          ]
            .filter(Boolean)
            .join(", ")}
          price={dollars(rate.priceMicrosPerHour)}
        />
      ))}
      {lowestGpuPrice !== null && (
        <Row
          key="gpu"
          name="GPU"
          detail={gpuDetail}
          prefix="from"
          price={dollars(lowestGpuPrice)}
        />
      )}
      {comingSoon.map((machine) => (
        <Row key={machine.name} name={machine.name} detail={machine.detail} />
      ))}
    </ul>
  );
}

/** The lead under the pricing page's title. */
export function PricingLead() {
  return (
    <>
      Buy credits and spend them only while a workspace or sandbox runs. Billed by the second, no
      subscription.
    </>
  );
}

/** The landing page's short pricing band: the free credit, the lowest rate, and where to read more. */
export function RatesTeaser() {
  const rates = useRates();
  if (!isBillingEnabled()) return null;
  const smallest = rates[0];
  return (
    <Band id="credits">
      <Wrap>
        <SectionHead title="Pay only while it runs" className="mb-0">
          {freeCreditLine(smallest)}
          {smallest ? ` Then from ${dollars(smallest.priceMicrosPerHour)}/hr,` : " Then"} billed by
          the second. No subscription.
          <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-3">
            <ClaimFreeCredit />
            <Link href={"/pricing" as Route} className={linkText}>
              See pricing
            </Link>
            <Link href={"/self-host" as Route} className={linkText}>
              Or self-host it
            </Link>
          </div>
        </SectionHead>
      </Wrap>
    </Band>
  );
}
