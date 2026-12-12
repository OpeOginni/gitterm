import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Sign in · GitTerm",
  alternates: { canonical: "/login" },
};

export default function LoginLayout({ children }: { children: React.ReactNode }) {
  return children;
}
