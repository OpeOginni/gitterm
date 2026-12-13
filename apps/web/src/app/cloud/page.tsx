import type { Metadata } from "next";
import { pageMetadata } from "@/lib/site/metadata";
import { SiteShell } from "@/components/site/site-shell";
import { LandingRoot } from "@/components/landing/landing-root";
import { mockFonts } from "@/components/landing/fonts";
import { Agents, Anywhere, Cta, Features } from "@/components/landing/sections";

export const metadata: Metadata = pageMetadata({
  title: "Cloud agents · Gitterm",
  description:
    "Send OpenCode and Pi sessions to a cloud workspace and bring them back, start Codex or Claude Code there with T3 Code, and check in from your phone, Slack or your own code.",
  path: "/cloud",
});

export default function CloudPage() {
  return (
    <SiteShell>
      <LandingRoot engine="handoff" className={mockFonts}>
        <h1 className="sr-only">Cloud agents</h1>
        <Agents />
        <Anywhere />
        <Features />
        <Cta />
      </LandingRoot>
    </SiteShell>
  );
}
