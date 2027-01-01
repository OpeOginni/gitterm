import { Suspense } from "react";
import { redirect } from "next/navigation";
import { ComputeProvidersSection } from "@/components/dashboard/compute-providers-section";
import { IntegrationCallbackHandler } from "@/components/dashboard/integrations/integration-callback-handler";
import { SettingsPage } from "@/components/dashboard/settings/settings-page";
import { SettingsShell } from "@/components/dashboard/settings/settings-shell";
import { getServerSession } from "@/lib/server-session";

export default async function ComputePage() {
  const session = await getServerSession();
  if (!session.data?.user) redirect("/login");

  return (
    <SettingsShell>
      <SettingsPage
        title="Compute"
        description="Where new workspaces and bot sandboxes run by default."
      >
        <Suspense fallback={null}>
          <IntegrationCallbackHandler basePath="/dashboard/compute" />
        </Suspense>
        <ComputeProvidersSection />
      </SettingsPage>
    </SettingsShell>
  );
}
