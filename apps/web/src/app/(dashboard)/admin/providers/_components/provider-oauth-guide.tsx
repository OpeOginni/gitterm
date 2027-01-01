"use client";

import { CopyField } from "@/components/dashboard/copy-field";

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
    <div className="space-y-3 self-start rounded-lg bg-fill p-4 text-[13px] text-fg-3">
      <CopyField label="Callback URL" value={callbackUrl} />
      <p>Register this as the redirect URI on your {providerName} OAuth app.</p>
      <p>
        <span className="text-fg-2 tabular-nums">{connectedUserCount}</span>{" "}
        {connectedUserCount === 1 ? "user has" : "users have"} connected an account.
      </p>
    </div>
  );
}
