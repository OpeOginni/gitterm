import type { AgentRun } from "./types.js";

export type GittermErrorCode =
  | "NOT_LOGGED_IN"
  | "UNAUTHORIZED"
  | "NOT_FOUND"
  | "FORBIDDEN"
  | "BAD_REQUEST"
  | "CONFLICT"
  | "SERVER_ERROR"
  | "NETWORK"
  | "ABORTED"
  | "TIMEOUT"
  | "INPUT_NOT_PENDING"
  | "INPUT_REQUIRED"
  | "RUN_FAILED"
  | "RUN_CANCELLED"
  | CredentialErrorCode
  | WorkspaceLifecycleErrorCode
  | ComputeAccountErrorCode;

/** The user's own Boat or InstaBox account refused the request. */
export type ComputeAccountErrorCode =
  | "COMPUTE_ACCOUNT_BILLING"
  | "COMPUTE_ACCOUNT_NEEDS_REAUTH"
  | "COMPUTE_ACCOUNT_SCOPE";

export const COMPUTE_ACCOUNT_ERROR_CODES: readonly ComputeAccountErrorCode[] = [
  "COMPUTE_ACCOUNT_BILLING",
  "COMPUTE_ACCOUNT_NEEDS_REAUTH",
  "COMPUTE_ACCOUNT_SCOPE",
];

export type CredentialErrorCode =
  | "MODEL_CREDENTIAL_UNAVAILABLE"
  | "MODEL_CREDENTIAL_DUPLICATE_PROVIDER"
  | "MODEL_CREDENTIAL_INVALID"
  | "MODEL_CREDENTIAL_REQUIRED";

export type WorkspaceLifecycleErrorCode =
  | "WORKSPACE_NOT_RUNNING"
  | "WORKSPACE_TERMINATED"
  | "WORKSPACE_NON_RECOVERABLE"
  | "WORKSPACE_START_TIMEOUT"
  | "WORKSPACE_DISK_RESUME_REQUIRED"
  | "WORKSPACE_RESTART_FAILED";

export const WORKSPACE_LIFECYCLE_ERROR_CODES: readonly WorkspaceLifecycleErrorCode[] = [
  "WORKSPACE_NOT_RUNNING",
  "WORKSPACE_TERMINATED",
  "WORKSPACE_NON_RECOVERABLE",
  "WORKSPACE_START_TIMEOUT",
  "WORKSPACE_DISK_RESUME_REQUIRED",
  "WORKSPACE_RESTART_FAILED",
];

export class GittermError extends Error {
  readonly code: GittermErrorCode;
  /** HTTP status of the API response; undefined when the server never answered. */
  readonly status: number | undefined;

  constructor(
    code: GittermErrorCode,
    message: string,
    options: { cause?: unknown; status?: number } = {},
  ) {
    super(message, "cause" in options ? { cause: options.cause } : undefined);
    this.name = "GittermError";
    this.code = code;
    this.status = options.status;
  }
}

export class WorkspaceLifecycleError extends GittermError {
  declare readonly code: WorkspaceLifecycleErrorCode;

  constructor(
    code: WorkspaceLifecycleErrorCode,
    message: string,
    options: { cause?: unknown; status?: number } = {},
  ) {
    super(code, message, options);
    this.name = "WorkspaceLifecycleError";
  }
}

/**
 * The user's own Boat or InstaBox compute account refused the request: it needs billing
 * (`billingUrl`), a new sign-in, or a permission. When `canUseGittermCredits` is true, the same
 * create can run on GitTerm credits instead: retry it with `useGittermCredits: true`.
 */
export class ComputeAccountError extends GittermError {
  declare readonly code: ComputeAccountErrorCode;
  readonly computeAccountCode: ComputeAccountErrorCode;
  readonly provider: "boat" | "instabox";
  readonly providerName: string;
  readonly billingUrl: string | null;
  readonly canUseGittermCredits: boolean;

  constructor(
    data: {
      code: ComputeAccountErrorCode;
      provider: "boat" | "instabox";
      providerName: string;
      billingUrl: string | null;
      canUseGittermCredits: boolean;
    },
    message: string,
    options: { cause?: unknown; status?: number } = {},
  ) {
    super(data.code, message, options);
    this.name = "ComputeAccountError";
    this.computeAccountCode = data.code;
    this.provider = data.provider;
    this.providerName = data.providerName;
    this.billingUrl = data.billingUrl;
    this.canUseGittermCredits = data.canUseGittermCredits;
  }
}

/** result() could not produce a successful result. The run remains inspectable. */
export class AgentRunError<T extends AgentRun = AgentRun> extends GittermError {
  constructor(
    readonly run: T,
    code: "INPUT_REQUIRED" | "RUN_FAILED" | "RUN_CANCELLED",
  ) {
    super(
      code,
      run.error ??
        (code === "INPUT_REQUIRED"
          ? "The agent needs input; supply a handler or use runs.respond()"
          : `Agent run ${run.status}`),
    );
    this.name = "AgentRunError";
  }
}
