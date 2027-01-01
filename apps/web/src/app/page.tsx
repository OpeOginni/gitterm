import type { Metadata } from "next";
import { SiteShell } from "@/components/site/site-shell";
import { HomeJsonLd } from "@/components/site/json-ld";
import { HOME_DESCRIPTION, HOME_TITLE, pageMetadata } from "@/lib/site/metadata";
import { LandingRoot } from "@/components/landing/landing-root";
import { Demo } from "@/components/landing/demo";
import { RatesTeaser } from "@/components/landing/cloud-rates";
import { mockFonts } from "@/components/landing/fonts";
import {
  Agents,
  Cta,
  Desktop,
  Hero,
  HowItWorks,
  ProvidersStrip,
} from "@/components/landing/sections";

export const metadata: Metadata = pageMetadata({
  title: HOME_TITLE,
  description: HOME_DESCRIPTION,
  path: "/",
});

/** The pitch and the demos. Pricing, cloud agents and self-hosting have their own pages. */
export default function Home() {
  return (
    <>
      <HomeJsonLd />
      <SiteShell>
        <LandingRoot className={mockFonts}>
          <Hero />
          <ProvidersStrip />
          <Demo />
          <HowItWorks />
          <Desktop />
          <Agents more />
          <RatesTeaser />
          <Cta />
        </LandingRoot>
      </SiteShell>
    </>
  );
}
