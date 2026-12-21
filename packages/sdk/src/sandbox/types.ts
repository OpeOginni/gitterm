import type * as Runtime from "@gitterm/agent-runtime/sandbox/types";

/**
 * Public sandbox types. The provider implementations live in a private package that the
 * SDK bundles, so published declarations must not reference it; these mirror its shapes
 * and the assertions below keep the two in step.
 */
export type SandboxProviderKey =
  | "e2b"
  | "daytona"
  | "vercel"
  | "boat"
  | "exedev"
  | "modal"
  | "blaxel"
  | "namespace"
  | "boxd"
  | "instabox"
  | "computesdk"
  | "railway"
  | "aws"
  | "gcp"
  | "gitterm";

/** Each provider as people write it. */
export const SANDBOX_PROVIDER_NAMES: Record<SandboxProviderKey, string> = {
  e2b: "E2B",
  daytona: "Daytona",
  vercel: "Vercel",
  boat: "Boat",
  exedev: "exe.dev",
  modal: "Modal",
  blaxel: "Blaxel",
  namespace: "Namespace",
  boxd: "boxd",
  instabox: "InstaBox",
  computesdk: "ComputeSDK",
  gcp: "Google Cloud",
  railway: "Railway",
  aws: "AWS",
  gitterm: "Gitterm",
};

export type SandboxCapabilities = {
  /**
   * How an abandoned sandbox ends without the caller: `hard` deleted at the lifetime even
   * while busy; `idle` deleted after a period without API activity; `archive` stopped and
   * archived at the lifetime with storage kept until deleted; `none` never.
   */
  expiry: "hard" | "idle" | "archive" | "none";
  /**
   * `private` needs the access header, `public` is open to anyone with the URL, `either` is
   * private unless created with public previews.
   */
  previews: "private" | "public" | "either" | "none";
  /** `none`: the provider cannot pause; a sandbox runs until destroyed or its lifetime ends. */
  pause: "stateful" | "state-losing" | "none";
  maxLifetimeMs: number;
  /** Whether sandboxes can be snapshotted, and whether saving `pauses` or `stops` (Vercel) them. */
  snapshots: "pauses" | "stops" | "none";
};

export type SandboxCommandResult = { exitCode: number; stdout: string; stderr: string };

export type SandboxPreviewAccess = { url: string; headers: Record<string, string> };

export type SandboxFailureCode =
  | "auth"
  | "not_found"
  | "rate_limited"
  | "timeout"
  | "disk_resume_required"
  | "disk_unavailable"
  /** The provider account needs a plan, payment method, or credit. */
  | "billing"
  /** The credential works but lacks the permission (scope) for this action. */
  | "scope"
  | "provider";

/** A provider or API failure, as opposed to a command that exited non-zero. */
export type SandboxProviderFailure = Error & {
  name: "SandboxProviderError";
  code: SandboxFailureCode;
  /** Where the account owner fixes a `billing` failure, when the provider says. */
  billingUrl?: string;
  /** The provider's own error code, such as Boat's `plan_required`. */
  providerCode?: string;
};

export function isSandboxProviderError(error: unknown): error is SandboxProviderFailure {
  return error instanceof Error && error.name === "SandboxProviderError" && "code" in error;
}

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _keys: Same<SandboxProviderKey, Runtime.SandboxProviderKey> = true;
const _capabilities: Same<SandboxCapabilities, Runtime.SandboxCapabilities> = true;
const _result: Same<SandboxCommandResult, Runtime.SandboxCommandResult> = true;
const _preview: Same<SandboxPreviewAccess, Runtime.SandboxPreviewAccess> = true;
const _code: Same<SandboxFailureCode, Runtime.SandboxFailureCode> = true;
void [_keys, _capabilities, _result, _preview, _code];
