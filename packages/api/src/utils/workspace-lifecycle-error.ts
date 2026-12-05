import { TRPCError } from "@trpc/server";

/** Machine-readable lifecycle failures, separate from tRPC's transport code. */
export class WorkspaceLifecycleTRPCError extends TRPCError {
  constructor(
    readonly workspaceLifecycleCode:
      | "WORKSPACE_NOT_RUNNING"
      | "WORKSPACE_TERMINATED"
      | "WORKSPACE_NON_RECOVERABLE"
      | "WORKSPACE_START_TIMEOUT"
      | "WORKSPACE_DISK_RESUME_REQUIRED",
    message: string,
    code: "BAD_REQUEST" | "TIMEOUT" | "CONFLICT" = "BAD_REQUEST",
  ) {
    // Keep the prefix for SDK versions that predate structured error data.
    super({ code, message: `${workspaceLifecycleCode}: ${message}` });
  }
}
