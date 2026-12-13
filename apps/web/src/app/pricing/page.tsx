import type { Metadata, Route } from "next";
import { pageMetadata } from "@/lib/site/metadata";
import Link from "next/link";
import { connection } from "next/server";
import { getRates } from "@/lib/site/rates";
import { SiteShell } from "@/components/site/site-shell";
import { PricingJsonLd } from "@/components/site/json-ld";
import { Band, PageHead, SectionHead, Wrap } from "@/components/site/section";
import { ClaimFreeCredit, PricingLead, RatesGrid } from "@/components/landing/cloud-rates";
import { Keys, RunIt } from "@/components/landing/sections";
import { TextCells } from "@/components/site/text-cells";

export const metadata: Metadata = pageMetadata({
  title: "Pricing · Gitterm",
  description:
    "Prepaid credits for Gitterm Cloud: $3 free to start, billed by the second while a workspace or sandbox runs. No subscription.",
  path: "/pricing",
});

const linkText =
  "text-[14.5px] font-medium text-fg-2 underline decoration-line-2 underline-offset-4 transition-colors hover:text-fg";

/** The rules from /docs/cloud/plans-and-billing, short. */
const HOW = [
  {
    title: "Billed by the second",
    body: "A running workspace or managed sandbox uses credit at its machine's hourly rate. Bigger machines use it faster.",
  },
  {
    title: "Paused costs nothing",
    body: "Idle workspaces pause on their own and keep their files. Resume when you need them.",
  },
  {
    title: "Credits never expire",
    body: "Add any amount from $10 to $1,000 in Settings → Account. Tax is added at checkout where it applies.",
  },
  {
    title: "No surprise bills",
    body: "When credit runs out, workspaces pause and keep their files. You get an email at 75% and 90%, and when it runs out.",
  },
  {
    title: "Your model keys",
    body: "Agents use your own model provider keys, billed by that provider. Gitterm adds no markup.",
  },
  {
    title: "Your own sandbox key",
    body: "Sandboxes on your own provider key are billed by that provider, not from your credits.",
  },
];

/** Free vs after buying credits; matches PLANS in packages/billing/src/plans.ts. */
const UNLOCKS: Array<[string, string, string]> = [
  ["Machine sizes", "Smallest", "Any"],
  ["Workspaces running at once", "5", "10"],
  ["Sandboxes running at once", "10", "20"],
  ["Idle time before pausing", "10 minutes", "30 minutes"],
  ["Keep running when idle", "No", "Yes"],
  ["Persistent storage", "No", "Yes"],
  ["Custom subdomain", "No", "Yes"],
  ["Paused workspaces kept for", "2 days", "15 days"],
  ["Snapshots", "None", "20"],
];

export default async function PricingPage() {
  // Per request, so the API address comes from the running container, not the build.
  await connection();
  const rates = await getRates();
  return (
    <>
      <PricingJsonLd rates={rates} />
      <SiteShell>
        <Wrap className="pb-[clamp(64px,9vw,112px)]">
          <PageHead
            center
            title="Pay only while it runs"
            actions={
              <>
                <ClaimFreeCredit />
                <Link href={"/docs/cloud/plans-and-billing" as Route} className={linkText}>
                  How credits work
                </Link>
              </>
            }
          >
            <PricingLead initial={rates} />
          </PageHead>
          <div className="mx-auto max-w-[46rem]">
            <RatesGrid initial={rates} />
          </div>
        </Wrap>

        <Band>
          <Wrap>
            <SectionHead title="How credits work">
              One balance for workspaces and managed sandboxes. Nothing to cancel.
            </SectionHead>
            <TextCells items={HOW} />
          </Wrap>
        </Band>

        <Band>
          <Wrap>
            <SectionHead title="What buying credits unlocks">
              Every account starts on the $3 signup credit. Your first purchase lifts these limits.
            </SectionHead>
            <div className="overflow-x-auto border border-line">
              <table className="w-full border-collapse text-left text-[15px] max-[640px]:text-[14px]">
                <thead>
                  <tr className="border-b border-line text-fg-3">
                    <th className="px-6 py-4 font-normal max-[640px]:px-3" />
                    <th className="px-6 py-4 font-medium max-[640px]:px-3">Signup credit</th>
                    <th className="px-6 py-4 font-medium text-fg max-[640px]:px-3">
                      After buying credits
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {UNLOCKS.map(([label, free, paid]) => (
                    <tr key={label} className="border-b border-line last:border-0">
                      <th className="px-6 py-3.5 font-normal text-fg-2 max-[640px]:px-3">
                        {label}
                      </th>
                      <td className="px-6 py-3.5 text-fg-3 max-[640px]:px-3">{free}</td>
                      <td className="px-6 py-3.5 text-fg max-[640px]:px-3">{paid}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Wrap>
        </Band>

        <Keys />
        <RunIt />
      </SiteShell>
    </>
  );
}
