import { DashboardHeader, DashboardShell } from "@/components/dashboard/shell";
import { InstanceList, NewWorkspaceButton } from "@/components/dashboard/instance-list";
import { authClient } from "@/lib/auth-client";
import { redirect } from "next/navigation";
import { headers } from "next/headers";

export default async function DashboardPage() {
  const requestHeaders = await headers();
  const cookie = requestHeaders.get("cookie");

  const session = await authClient.getSession({
    fetchOptions: {
      headers: cookie ? { cookie } : {},
    },
  });

  if (!session.data?.user) {
    redirect("/login");
  }

  return (
    <DashboardShell>
      <DashboardHeader
        heading="Workspaces"
        text="Where agents work on your repositories in the cloud. Open one to work with it."
      >
        <NewWorkspaceButton />
      </DashboardHeader>
      <InstanceList kind="agents" />
    </DashboardShell>
  );
}
