"use client";

import { SectionHeading } from "@/components/dashboard/kit";
import { CopyField } from "@/components/dashboard/copy-field";
import { cn } from "@/lib/utils";
import { formPanel } from "../../_components/admin";

/** Where Boat or InstaBox sends users back after they connect their own account. */
export function ProviderOAuthGuide({
  callbackUrl,
  connectedUserCount,
  providerName,
}: {
  callbackUrl: string;
  connectedUserCount: number;
  providerName: string;
}) {
  return (
    <section className="space-y-4">
      <SectionHeading
        title="User accounts (OAuth)"
        description={`Lets users run workspaces on their own ${providerName} account.`}
      />
      <div className={cn(formPanel, "space-y-3 text-[13px] text-fg-3")}>
        <CopyField label="Callback URL" value={callbackUrl} />
        <p>Register this as the redirect URI on your {providerName} OAuth app.</p>
        <p>
          <span className="text-fg-2 tabular-nums">{connectedUserCount}</span>{" "}
          {connectedUserCount === 1 ? "user has" : "users have"} connected an account.
        </p>
      </div>
    </section>
  );
}
