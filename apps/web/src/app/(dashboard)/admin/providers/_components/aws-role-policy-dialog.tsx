"use client";

import { useState, type ReactNode } from "react";
import {
  buildRolePolicy,
  ROLE_ADDONS,
  type RoleAddon,
} from "@gitterm/api/providers/aws/role-policy";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ConsoleLink, iamRoleConsoleUrl } from "./aws-console-link";
import { PolicyJsonViewer } from "./policy-json-viewer";

const ACCOUNT_PLACEHOLDER = "<ACCOUNT_ID>";

function PermissionRow({
  id,
  title,
  detail,
  control,
}: {
  id: string;
  title: string;
  detail: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-3 rounded-xl bg-fill p-3.5">
      <div className="space-y-1">
        <Label htmlFor={id} className="text-[14px] font-medium text-fg">
          {title}
        </Label>
        <p className="text-[13px] leading-relaxed text-fg-3">{detail}</p>
      </div>
      <div className="shrink-0 pt-0.5">{control}</div>
    </div>
  );
}

/** The policy for an access profile's role, with add-ons to toggle before copying it into IAM. */
export function AwsRolePolicyDialog({ roleArn, trigger }: { roleArn: string; trigger: ReactNode }) {
  const [addons, setAddons] = useState<RoleAddon[]>([]);
  const policy = JSON.stringify(buildRolePolicy(roleArn, addons), null, 2);
  const roleName = roleArn.split("/").at(-1) || "gitterm-access-role";
  const isPlaceholder = roleArn.includes(ACCOUNT_PLACEHOLDER);

  return (
    <Dialog>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Role permissions</DialogTitle>
          <DialogDescription>
            Attach this to the role in IAM. GitTerm never changes your roles.
          </DialogDescription>
        </DialogHeader>

        <p className="break-all font-mono text-[13px] text-fg-3">{roleArn}</p>

        <div className="grid gap-3 md:grid-cols-2">
          <PermissionRow
            id="aws-role-baseline"
            title="Baseline"
            detail="Lets the agent read what this role may do before it tries."
            control={<Switch id="aws-role-baseline" checked disabled />}
          />
          {(Object.keys(ROLE_ADDONS) as RoleAddon[]).map((key) => (
            <PermissionRow
              key={key}
              id={`aws-role-addon-${key}`}
              title={ROLE_ADDONS[key].label}
              detail={ROLE_ADDONS[key].description}
              control={
                <Switch
                  id={`aws-role-addon-${key}`}
                  checked={addons.includes(key)}
                  onCheckedChange={(checked) =>
                    setAddons(checked ? [...addons, key] : addons.filter((addon) => addon !== key))
                  }
                />
              }
            />
          ))}
        </div>

        <PolicyJsonViewer value={policy} fileName={`${roleName}-policy.json`} height="280px" />

        <div className="flex flex-wrap items-center justify-between gap-3 text-[13px] leading-relaxed text-fg-3">
          <p className="md:max-w-md">
            Need S3, Lambda or a database? Add those statements in IAM after attaching this one.
            {isPlaceholder && ` Replace ${ACCOUNT_PLACEHOLDER} with your account ID.`}
          </p>
          <ConsoleLink href={iamRoleConsoleUrl(roleArn)}>Open role in IAM</ConsoleLink>
        </div>
      </DialogContent>
    </Dialog>
  );
}
