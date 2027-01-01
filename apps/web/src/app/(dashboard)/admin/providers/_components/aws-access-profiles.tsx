"use client";

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Plus, Trash2 } from "lucide-react";
import { awsRoleArnSchema, type AwsAccessProfile } from "@gitterm/schema";
import { trpcClient } from "@/utils/trpc";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { LineCell, LineGrid, SectionHeading } from "@/components/dashboard/kit";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AwsRolePolicyDialog } from "./aws-role-policy-dialog";

const EMPTY = { name: "", description: "", roleArn: "" };

/** IAM roles users can pick for a workspace. Without one, a workspace has no AWS access. */
export function AwsAccessProfiles({
  configId,
  profiles,
  disabled,
  onSaved,
}: {
  configId: string;
  profiles: AwsAccessProfile[];
  disabled: boolean;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [draft, setDraft] = useState(EMPTY);
  const save = useMutation({
    mutationFn: (accessProfiles: AwsAccessProfile[]) =>
      trpcClient.admin.infrastructure.updateProviderConfig.mutate({
        id: configId,
        config: { accessProfiles },
      }),
    onSuccess: () => {
      onSaved();
      // The workspace form reads the profiles from the developer catalog.
      queryClient.invalidateQueries({
        predicate: (query) => JSON.stringify(query.queryKey).includes("listCloudProviders"),
      });
      setDraft(EMPTY);
      setIsAddOpen(false);
    },
    onError: (error) => toast.error(error.message),
  });
  const pending = disabled || save.isPending;
  const roleArn = draft.roleArn.trim();
  const validRole = awsRoleArnSchema.safeParse(roleArn).success;

  return (
    <section className="space-y-4">
      <SectionHeading
        title="Access profiles"
        count={profiles.length || undefined}
        description={
          disabled
            ? "Save the subnet and security group first."
            : "IAM roles any user can give a workspace. Without one it has no AWS access."
        }
        action={
          <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
            <DialogTrigger asChild>
              <Button type="button" variant="secondary" disabled={pending}>
                <Plus />
                Add profile
              </Button>
            </DialogTrigger>
            <DialogContent className="sm:max-w-lg">
              <DialogHeader>
                <DialogTitle>Add an access profile</DialogTitle>
                <DialogDescription>
                  Everyone who can use this provider can pick it.
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="aws-profile-name">Name</Label>
                  <Input
                    id="aws-profile-name"
                    value={draft.name}
                    onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                    maxLength={80}
                    placeholder="Read build artifacts"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="aws-profile-description">What it can do</Label>
                  <Input
                    id="aws-profile-description"
                    value={draft.description}
                    onChange={(event) => setDraft({ ...draft, description: event.target.value })}
                    maxLength={500}
                    placeholder="Shown to users when they pick it"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="aws-profile-role">Role ARN</Label>
                  <Input
                    id="aws-profile-role"
                    className="font-mono text-[13px] md:text-[13px]"
                    value={draft.roleArn}
                    onChange={(event) => setDraft({ ...draft, roleArn: event.target.value })}
                    placeholder="arn:aws:iam::123456789012:role/gitterm-access-builds"
                    aria-invalid={!!roleArn && !validRole}
                    aria-describedby="aws-profile-role-hint"
                  />
                  <p id="aws-profile-role-hint" className="text-[13px] leading-relaxed text-fg-3">
                    Start its name with gitterm-access-. It must trust ec2.amazonaws.com and have an
                    instance profile of the same name.
                  </p>
                  <AwsRolePolicyDialog
                    roleArn={
                      validRole ? roleArn : "arn:aws:iam::<ACCOUNT_ID>:role/gitterm-access-<name>"
                    }
                    trigger={
                      <Button
                        type="button"
                        variant="link"
                        size="sm"
                        className="h-auto px-0 text-[13px]"
                      >
                        View role permissions
                      </Button>
                    }
                  />
                </div>
              </div>
              <DialogFooter>
                <Button type="button" variant="secondary" onClick={() => setIsAddOpen(false)}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={pending || !draft.name.trim() || !validRole}
                  onClick={() => save.mutate([...profiles, { id: crypto.randomUUID(), ...draft }])}
                >
                  {save.isPending ? "Adding…" : "Add profile"}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        }
      />

      {profiles.length > 0 && (
        <LineGrid className="md:grid-cols-2">
          {profiles.map((profile) => (
            <LineCell key={profile.id} className="gap-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 space-y-1">
                  <p className="text-[14px] font-medium text-fg">{profile.name}</p>
                  <p className="text-[13px] leading-relaxed text-fg-3">{profile.description}</p>
                </div>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="size-8 shrink-0 px-0 text-fg-3 hover:text-destructive"
                  disabled={pending}
                  aria-label={`Remove ${profile.name}`}
                  onClick={() => {
                    if (
                      window.confirm(
                        `Remove ${profile.name}? Existing workspaces keep the role until they are deleted.`,
                      )
                    )
                      save.mutate(profiles.filter(({ id }) => id !== profile.id));
                  }}
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
              <p className="break-all font-mono text-[12.5px] text-fg-3">{profile.roleArn}</p>
              <div className="mt-auto">
                <AwsRolePolicyDialog
                  roleArn={profile.roleArn}
                  trigger={
                    <Button type="button" size="sm" variant="secondary">
                      View policy
                    </Button>
                  }
                />
              </div>
            </LineCell>
          ))}
        </LineGrid>
      )}
    </section>
  );
}
