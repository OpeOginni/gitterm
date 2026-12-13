import { SiteShell } from "@/components/site/site-shell";
import { SelfHostContent } from "@/components/landing/self-host/content";
import type { Metadata } from "next";
import { pageMetadata } from "@/lib/site/metadata";

export const metadata: Metadata = pageMetadata({
  title: "Self-host · Gitterm",
  description:
    "Run GitTerm on your own infrastructure. Open source and self-hostable: your cloud, your keys, your data.",
  path: "/self-host",
});

export default function SelfHostPage() {
  return (
    <SiteShell>
      <SelfHostContent />
    </SiteShell>
  );
}
