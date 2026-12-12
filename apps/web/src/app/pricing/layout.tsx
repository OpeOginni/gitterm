import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "GitTerm · Pricing",
  description:
    "Simple plans for managed cloud sandboxes and workspaces, or bring your own provider keys for free.",
  alternates: { canonical: "/pricing" },
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
