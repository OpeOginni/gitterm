"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { isBillingEnabled } from "@gitterm/env/web";
import { authClient } from "@/lib/auth-client";
import { trpc } from "@/utils/trpc";
import { Band, SectionHead, Wrap } from "@/components/site/section";
import { cn } from "@/lib/utils";

const SOON = [
  { name: "Windows", detail: "Windows Server" },
  { name: "macOS", detail: "Apple silicon" },
  { name: "GPU", detail: "NVIDIA GPUs" },
];

function Cell({
  name,
  detail,
  price,
  soon,
}: {
  name: string;
  detail: string;
  price?: string;
  soon?: boolean;
}) {
  return (
    <div className="flex min-w-0 flex-col px-6 py-[26px] max-[640px]:px-[18px] max-[640px]:py-5">
      <h3 className={cn("m-0 text-[17px] font-medium", soon ? "text-fg-3" : "text-fg")}>{name}</h3>
      <p className="mt-1 text-[14px] text-fg-3">{detail}</p>
      <p className="mt-8 flex items-baseline gap-1">
        {price ? (
          <>
            <span className="font-display text-[34px] leading-none font-medium tracking-[-0.02em] text-fg tabular-nums">
              {price}
            </span>
            <span className="text-[14px] text-fg-3">/hr</span>
          </>
        ) : (
          <span className="text-[15px] text-fg-4">Coming soon</span>
        )}
      </p>
    </div>
  );
}

export function CloudRates() {
  const { data: rates } = useQuery(
    trpc.billing.rates.queryOptions(undefined, { enabled: isBillingEnabled() }),
  );
  const { data: session, isPending } = authClient.useSession();
  if (!isBillingEnabled()) return null;
  const small = rates?.find((rate) => rate.name.toLowerCase() === "small");
  const hours = small?.priceMicrosPerHour ? Math.floor(3_000_000 / small.priceMicrosPerHour) : 0;
  return (
    <Band id="credits">
      <Wrap>
        <SectionHead title="Pay only while it runs">
          Start with $3 free{hours > 1 ? `, about ${hours} hours on Small` : ""}. Billed by the
          second.
          <div className="mt-5 flex flex-wrap items-center gap-x-5 gap-y-3">
            {!isPending && !session?.user ? (
              <Link
                href="/dashboard"
                className="flex h-10 items-center rounded-lg bg-primary px-4 text-[14.5px] font-medium text-primary-foreground transition-colors hover:bg-[#c09a45]"
              >
                Claim $3 free
              </Link>
            ) : null}
            <Link
              href="/docs/cloud/plans-and-billing"
              className="text-[14.5px] font-medium text-fg-2 underline decoration-line-2 underline-offset-4 transition-colors hover:text-fg"
            >
              How credits work
            </Link>
          </div>
        </SectionHead>
        <div className="grid grid-cols-5 gap-px border border-line bg-line max-[1100px]:grid-cols-2 max-[1100px]:[&>*:last-child:nth-child(odd)]:col-span-2 [&>*]:bg-background">
          {rates?.map((rate) => (
            <Cell
              key={`${rate.provider}-${rate.name}`}
              name={rate.name}
              detail={[rate.vcpus && `${rate.vcpus} vCPU`, rate.memoryGb && `${rate.memoryGb} GB`]
                .filter(Boolean)
                .join(", ")}
              price={`$${(rate.priceMicrosPerHour / 1_000_000).toFixed(2)}`}
            />
          ))}
          {SOON.map((machine) => (
            <Cell key={machine.name} {...machine} soon />
          ))}
        </div>
      </Wrap>
    </Band>
  );
}
