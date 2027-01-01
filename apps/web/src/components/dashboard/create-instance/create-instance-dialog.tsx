"use client";

import { useState, useCallback, useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Plus } from "lucide-react";
import { useWorkspaceStatusWatcher } from "@/components/workspace-status-watcher";
import { CliCommandDisplay } from "./cli-command-display";
import { CreateCloudInstance } from "./create-cloud-instance";
import { usePrefetchCreateInstanceData } from "./use-prefetch-create-instance-data";
import type { CreateInstanceResult } from "./types";

const DIALOG_DESCRIPTION =
  "An agent works on your repo in the cloud, even with your laptop closed.";

export function CreateInstanceDialog() {
  const [open, setOpen] = useState(false);
  const [cliCommand, setCliCommand] = useState<string | null>(null);

  const { watchWorkspaceStatus } = useWorkspaceStatusWatcher();

  // Warm the cache so the dialog opens fully populated (no flicker / resize).
  usePrefetchCreateInstanceData();

  // Handle success from any form
  const handleSuccess = useCallback(
    (result: CreateInstanceResult) => {
      switch (result.type) {
        case "workspace":
          watchWorkspaceStatus({
            workspaceId: result.workspaceId,
            provider: result.provider,
            agent: result.agent,
          });
          setOpen(false);
          break;
      }
    },
    [watchWorkspaceStatus],
  );

  const handleCancel = useCallback(() => {
    setOpen(false);
  }, []);

  const handleDialogClose = useCallback(() => {
    setOpen(false);
    setCliCommand(null);
  }, []);

  // Reset CLI command when dialog closes
  useEffect(() => {
    if (!open) {
      setCliCommand(null);
    }
  }, [open]);

  const handleOpenChange = useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
  }, []);

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button className="gap-2">
          <Plus className="size-4" /> New workspace
        </Button>
      </DialogTrigger>
      {/* On phones a full-screen sheet: a centred dialog jumps when the keyboard opens. */}
      <DialogContent className="max-h-[90dvh] overflow-y-auto max-md:inset-0 max-sm:has-text-field:top-0 max-md:h-dvh max-md:content-start max-md:max-h-none max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-none max-md:border-0 max-md:data-[state=open]:zoom-in-100 max-md:data-[state=closed]:zoom-out-100 sm:max-w-[620px]">
        <DialogHeader>
          <DialogTitle>New workspace</DialogTitle>
          <DialogDescription>{DIALOG_DESCRIPTION}</DialogDescription>
        </DialogHeader>

        {cliCommand ? (
          <CliCommandDisplay command={cliCommand} onDone={handleDialogClose} />
        ) : (
          <CreateCloudInstance onSuccess={handleSuccess} onCancel={handleCancel} />
        )}
      </DialogContent>
    </Dialog>
  );
}
