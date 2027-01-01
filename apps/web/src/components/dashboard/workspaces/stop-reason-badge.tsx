import { MemoryStick } from "lucide-react";
import { cn } from "@/lib/utils";
import type { Workspace } from "./workspace-meta";

const STOP_REASON_BADGE: Partial<
  Record<NonNullable<Workspace["stopReason"]>, { label: string; title: string; className: string }>
> = {
  oom: {
    label: "Out of memory",
    title: "Stopped after running out of memory",
    className: "bg-destructive/10 text-destructive",
  },
  error: {
    label: "Crashed",
    title: "Stopped after a crash",
    className: "bg-destructive/10 text-destructive",
  },
  expired: {
    label: "Expired",
    title: "Stopped when its lifetime ran out",
    className: "bg-fill-2 text-fg-3",
  },
};

/** Why the provider stopped a workspace, with the provider's own words on hover. */
export function StopReasonBadge({
  reason,
  detail,
}: {
  reason: Workspace["stopReason"];
  detail?: string | null;
}) {
  const badge = reason ? STOP_REASON_BADGE[reason] : undefined;
  if (!badge) return null;
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium",
        badge.className,
      )}
      title={detail ? `${badge.title}: ${detail}` : badge.title}
    >
      {reason === "oom" && <MemoryStick className="size-3" />}
      {badge.label}
    </span>
  );
}
