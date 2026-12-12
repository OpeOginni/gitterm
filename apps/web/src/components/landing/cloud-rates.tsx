"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { isBillingEnabled } from "@gitterm/env/web";
import { authClient } from "@/lib/auth-client";
import { trpc } from "@/utils/trpc";

function useRates() {
  return useQuery(trpc.billing.rates.queryOptions(undefined, { enabled: isBillingEnabled() }));
}

export function FreeTrial() {
  const { data: session, isPending } = authClient.useSession();
  const { data } = useRates();
  if (!isBillingEnabled() || isPending || session?.user) return null;
  const small = data?.find((rate) => rate.name.toLowerCase() === "small");
  const hours = small?.priceMicrosPerHour ? Math.floor(3_000_000 / small.priceMicrosPerHour) : 0;
  return (
    <div className="mt-7 flex flex-wrap items-center justify-center gap-x-4 gap-y-2">
      <Link
        href="/dashboard"
        className="inline-flex h-11 items-center rounded-lg bg-primary px-5 text-[14.5px] font-medium text-primary-foreground hover:bg-primary/90"
      >
        Start free
      </Link>
      <p className="text-sm text-fg-3">
        {hours > 1 ? `Up to ${hours} hours on Small.` : "$3 in free credits."} No card required.
      </p>
    </div>
  );
}

export function CloudRates() {
  const { data: rates, isPending } = useRates();
  if (!isBillingEnabled()) return null;
  return (
    <section id="credits" className="mt-10 grid scroll-mt-24 items-center gap-6 md:grid-cols-2">
      <div>
        <h3 className="text-xl font-medium text-fg">Cloud rates</h3>
        <p className="mt-2 max-w-md text-[15px] leading-relaxed text-fg-3">
          Get $3 in free credits for Small. After that, add credit when you need it. You pay by the
          second and only while a machine runs.
        </p>
        <Link
          href="/docs/cloud/plans-and-billing"
          className="mt-3 inline-block text-sm text-fg-2 underline underline-offset-4"
        >
          How credits work
        </Link>
      </div>
      <div className="divide-y divide-line">
        {rates?.length ? (
          rates.map((rate) => (
            <div
              key={`${rate.provider}-${rate.name}`}
              className="flex flex-wrap items-baseline justify-between gap-2 py-3 text-[15px]"
            >
              <span className="font-medium text-fg">{rate.name}</span>
              <span className="text-sm text-fg-3">
                {[rate.vcpus && `${rate.vcpus} vCPU`, rate.memoryGb && `${rate.memoryGb} GB`]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
              <span className="text-fg tabular-nums">
                ${(rate.priceMicrosPerHour / 1_000_000).toFixed(2)}/hr
              </span>
            </div>
          ))
        ) : (
          <p className="text-sm text-fg-3">
            {isPending ? "Loading rates…" : "Rates are temporarily unavailable."}
          </p>
        )}
      </div>
    </section>
  );
}
