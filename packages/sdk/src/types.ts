import type { SandboxProviderKey } from "./sandbox/types.js";
export type AuthStatus = {
  loggedIn: true;
  userId: string;
  email: string;
  name: string;
  plan: string;
  authMethod: "session" | "apiToken";
};

/**
 * `pending` — compute is being provisioned or resumed; `runtime.url` is null.
 * `running` — the provider reports the sandbox/container up. The agent may
 * still be booting; `runs.create()` waits for it to answer.
 * `paused` — stopped but resumable with `workspaces.ensureRunning()`.
 * `terminated` — gone for good.
 */
export type WorkspaceStatus = "pending" | "running" | "paused" | "terminated";
export type WorkspaceHostingType = "cloud" | "local";

export type Workspace = {
  id: string;
  name: string | null;
  status: WorkspaceStatus;
  repositoryUrl: string | null;
  repositoryBranch: string | null;
  baseCommit: string | null;
  checkoutRef: string | null;
  domain: string;
  subdomain: string | null;
  persistent: boolean;
  hostingType: WorkspaceHostingType;
  serverOnly: boolean;
  workspaceProfile: string;
  cloudProviderId: string;
  agentType: { id: string; name: string; description: string | null } | null;
  image: { id: string; name: string; imageId: string } | null;
  /** Caller-owned tags supplied at create time. */
  metadata: Record<string, string>;
  /** When set, the workspace is terminated at this time regardless of activity. */
  autoTerminateAt: string | null;
  /** The caller-supplied image or E2B template this workspace runs, if any. */
  customImage: string | null;
  startedAt: string | null;
  pausedAt: string | null;
  terminatedAt: string | null;
  lastActiveAt: string | null;
  updatedAt: string | null;
};

/** A workspace id, or any object carrying one (e.g. a `Workspace`). */
export type WorkspaceRef = string | { id: string };

/** An `AgentRun`, or any object carrying its `workspaceId` and `id`. */
export type RunRef = { workspaceId: string; id: string };

export type WaitOptions = {
  /** For `ensureRunning` the server maximum is 240000 (4 minutes). */
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** Abort the wait early; the promise rejects with code `ABORTED`. */
  signal?: AbortSignal;
};

export type WorkspaceRuntimeAccess = {
  workspaceId: string;
  status: WorkspaceStatus;
  url: string | null;
  headers?: Record<string, string>;
  password?: string;
  directory: string;
  repo: string | null;
  branch: string | null;
  baseCommit: string | null;
  checkoutRef: string | null;
  persistent: boolean;
  recoverable: boolean;
  providerKey: string | null;
};

export type WorkspaceCreateResult = {
  workspace: Workspace;
  runtime: WorkspaceRuntimeAccess;
};

export type WorkspaceListOptions = {
  limit?: number;
  offset?: number;
  status?: "all" | "active" | "terminated";
  /** Only workspaces whose metadata contains every given key/value. */
  metadata?: Record<string, string>;
};
export type WorkspaceListResult = {
  workspaces: Workspace[];
  pagination: { total: number; limit: number; offset: number; hasMore: boolean };
};

export type ProviderKey =
  | "railway"
  | "aws"
  | "e2b"
  | "daytona"
  | "vercel"
  | "boat"
  | "exedev"
  | "blaxel"
  | "boxd"
  | "instabox"
  /** Sandboxes only: they can't pause, so no workspace runs there. */
  | "modal"
  | "namespace"
  | "computesdk"
  | "gcp"
  /** gitterm.dev's own sandboxes: pick one of its machines (such as `small` or `medium`). */
  | "gitterm";

type ProviderSelectionBase = {
  /** Select a specific provider installation. Usually omitted. */
  providerId?: string;
  /** An admin-defined machine size, by key. */
  machine?: { type: "profile"; key: string };
};

export type WorkspaceProviderSelection =
  | { type: "railway"; providerId?: string; region?: string }
  | ({ type: "aws"; region?: string; accessProfile?: string } & ProviderSelectionBase)
  | ({
      type:
        | "daytona"
        | "vercel"
        | "exedev"
        | "blaxel"
        | "boxd"
        | "instabox"
        | "e2b"
        | "boat"
        | "gcp"
        | "gitterm";
    } & ProviderSelectionBase);

export type BuiltInAgentKey = "opencode-ttyd" | "opencode" | "t3code" | "pi";
export type AgentKey = BuiltInAgentKey | (string & {});

export type WorkspaceCreateInput = {
  provisioningProfile?: "personal" | "bot";
  idempotencyKey?: string;
  /** Locks the name: agents working in the workspace no longer rename it. */
  name?: string;
  /** What an agent works on, e.g. "Fix login redirect"; names the workspace without locking it. */
  activity?: string;
  /**
   * Run Boat or InstaBox on GitTerm credits even when you connected your own account there,
   * for example after a `ComputeAccountError` with `canUseGittermCredits`.
   */
  useGittermCredits?: true;
  /**
   * Caller-owned tags (e.g. tenant or channel ids). Up to 20 keys of letters,
   * digits, `_ . : -`; values up to 500 chars. Returned on the workspace and
   * filterable with `workspaces.list({ metadata })`.
   */
  metadata?: Record<string, string>;
  /**
   * Terminate automatically this long after creation, whatever its activity.
   * Between 1 minute and 30 days. Use it as a cost guardrail for ephemeral
   * workspaces in case the caller crashes before `terminate()`.
   */
  autoTerminateAfterMs?: number;
  /**
   * Run your own image instead of the catalog image. Registry-backed providers
   * (railway, aws, daytona, exedev) take an OCI reference such as
   * `ghcr.io/acme/agent-runner:1.4.0`; E2B takes a public template id or
   * alias. The managed service only runs images that can be pulled without
   * credentials, and pins floating tags to a digest at create time. Build on
   * `opeoginni/gitterm-opencode-server` and keep its entrypoint.
   */
  image?: string;
  /** Repository to clone. Leave it out for an empty project directory. */
  repo?: string;
  branch?: string;
  /** Commit SHA to pin the checkout to after cloning `branch`/`checkoutRef`. */
  baseCommit?: string;
  /** Branch or tag to clone when distinct from the display `branch`. Not a commit SHA — use `baseCommit` to pin a revision. */
  checkoutRef?: string;
  subdomain?: string;
  /** Stable agent key. Defaults to `opencode`. */
  agent?: AgentKey;
  /** Provider intent. Defaults to the user's or deployment's preferred provider. */
  provider?: WorkspaceProviderSelection;
  /** Inline Git/gh credentials for validation, cloning, and runtime operations. Not auto-renewed. */
  repositoryCredentials?: { username?: string; token: string };
  /**
   * Connections to attach. Each is a connection id from `client.integrations.connections.list()`,
   * an integration key, or a connection name (case-insensitive; ambiguous names are rejected).
   * `"github"` attaches the connection that covers the repository's owner, or the deployment's
   * shared one. At most one GitHub and one Google connection; any number of MCP/Executor ones.
   * A GitHub connection renews Git/gh credentials automatically; a Google connection injects
   * keyless ADC/gcloud auth. Cannot be combined with `repositoryCredentials` for GitHub.
   *
   * With a `repo` and no GitHub connection named, the one covering the repository is attached
   * automatically. Your default connections (`connections.setDefault`) are attached too.
   */
  connections?: string[];
  /** Attach your default connections as well as `connections`. Defaults to true. */
  defaultConnections?: boolean;
  /** Defaults from the selected provider. */
  persistent?: boolean;
  /**
   * Keep the workspace running while idle instead of pausing it. On managed
   * GitTerm this needs a paid plan, and spending limits still pause it.
   */
  alwaysOn?: boolean;
  /**
   * Start from the snapshot you kept of an earlier workspace for this repository
   * (`workspaces.terminate(id, { saveSnapshot: true })`), when one fits: same provider,
   * image and machine size. Its agent is already installed and its repository cloned, with
   * the files Git ignores (installed dependencies) still there. Defaults to `true` for
   * personal workspaces (falling back to a fresh machine if the snapshot cannot start) and
   * `false` for bots; pass `false` to always start clean, or `true` to fail explicitly with
   * `PROJECT_SNAPSHOT_FAILED` if the snapshot cannot start.
   */
  useProjectSnapshot?: boolean;
  workspaceProfile?: "standard" | "ssh-enabled";
  /** Omit to use dashboard defaults. An explicit block inherits nothing unless requested. */
  models?: WorkspaceModelsInput;
  /** Ephemeral environment variables injected into this workspace only. */
  environmentVariables?: Record<string, string>;
  /**
   * Setup phases run in order. `beforeAgent` blocks agent startup and fails
   * create() when it exits non-zero; `afterAgent` starts after the agent is
   * reachable and is observable with setupStatus()/waitForSetup().
   */
  setup?: { beforeAgent?: string[]; afterAgent?: string[] };
  /** Secret files written relative to the repository and excluded from git. Rotate by recreating the workspace. */
  secretFiles?: Array<{ path: string; content: string; mode?: "0400" | "0600" }>;
  /** Trusted integration context appended to the workspace's global AGENTS.md. */
  additionalAgentInstructions?: string;
  /** OpenCode capabilities materialized only in this workspace. */
  opencode?: {
    skills?: Array<{ name: string; content: string }>;
    /** NPM package specs or plugin paths accepted by OpenCode. Pin versions for repeatable runs. */
    plugins?: string[];
    /**
     * OpenCode config (opencode.json keys) merged over your saved config for
     * this workspace only. For example, to block Code Mode calls to OpenCode:
     * { permissions: [{ action: "opencode_api", resource: "*", effect: "deny" }] }.
     */
    config?: Record<string, unknown>;
  };
};

export type IntegrationKey = "github" | "google" | "gitlab" | "bitbucket" | "executor" | "mcp";
export type IntegrationCategory = "git" | "cloud" | "mcp";

/** An integration the admin has enabled for this deployment. */
export type Integration = {
  key: IntegrationKey;
  name: string;
  category: IntegrationCategory;
  /** Users may create their own connections (e.g. install the GitHub App). */
  allowPersonal: boolean;
  /** The admin provides a deployment-wide connection with id `<key>:shared`. */
  allowShared: boolean;
};

export type ConnectionKind = "personal" | "shared";
export type ConnectionStatus = "connected" | "suspended" | "untested" | "needs_auth" | "error";

export type GitHubConnectionDetails = {
  integration: "github";
  mode: "app" | "pat";
  accountLogin: string;
  accountType?: string;
  repositorySelection?: "all" | "selected";
  installationId?: string;
  patSuffix?: string;
};

export type GoogleConnectionDetails = {
  integration: "google";
  projectId: string;
  serviceAccountEmail: string;
  workloadIdentityProvider: string;
  setup: {
    issuer: string;
    audience: string;
    principalSet: string;
    attributeMapping: Record<string, string>;
  };
};

export type McpConnectionDetails = {
  revision?: number;
  integration: "mcp" | "executor";
  url: string;
  authType: "none" | "bearer" | "headers" | "oauth";
  codemode: boolean;
  toolCount: number | null;
  serverInfo: { name: string; version: string } | null;
  lastCheckedAt: string | null;
};
export type McpAuthentication =
  | { type: "none" }
  /** Browser sign-in: creating returns `status: "pending"` with the URL to open. */
  | { type: "oauth" }
  | { type: "headers"; headers: Record<string, string> };
export type CreateMcpConnectionInput = {
  integration: "mcp" | "executor";
  name: string;
  url: string;
  authentication: McpAuthentication;
  codemode?: boolean;
};
export type UpdateMcpConnectionInput = Omit<
  CreateMcpConnectionInput,
  "integration" | "authentication"
> & { id: string; authentication?: McpAuthentication };
export type McpConnectionTestResult = {
  status: "connected" | "needs_auth" | "error";
  message: string;
  connection: Connection;
};

export type ConnectionDetails =
  | GitHubConnectionDetails
  | GoogleConnectionDetails
  | McpConnectionDetails;

/**
 * Something you can attach to a workspace via `connections: [id]`. Personal connections are
 * owned by you; shared ones are provided by the admin and have stable ids like `github:shared`.
 */
export type Connection = {
  id: string;
  integration: IntegrationKey;
  kind: ConnectionKind;
  name: string;
  status: ConnectionStatus;
  connectedAt: string;
  details: ConnectionDetails;
  /** Added to every new workspace you create (`connections.list` only). */
  isDefault?: boolean;
};

export type CreateConnectionInput =
  | {
      integration: "google";
      name: string;
      projectId: string;
      /** projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider> */
      workloadIdentityProvider: string;
      serviceAccountEmail: string;
    }
  | { integration: "github" }
  | CreateMcpConnectionInput;

export type CreateConnectionResult =
  | {
      status: "connected" | "saved";
      connection: Connection;
      /** Commands you still need to run outside GitTerm, e.g. the Google IAM binding. */
      nextSteps: Array<{ label: string; command: string }>;
      message?: string;
    }
  | {
      /** Finish in a browser at `authorizeUrl`, then `connections.waitFor()` the new connection. */
      status: "pending";
      integration: IntegrationKey;
      authorizeUrl: string;
    };

export type GitHubRepository = {
  id: number;
  name: string;
  fullName: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  htmlUrl: string;
  pushedAt: string | null;
};

export type GitHubBranch = { name: string; protected: boolean };

export type GoogleSetup = {
  available: boolean;
  /** OIDC issuer to configure on the Google workload identity provider. */
  issuer: string | null;
  attributeMapping: Record<string, string>;
};

export type WorkspaceRestartOptions = { mode?: "disk" };
export type WorkspaceRestartResult = { status: WorkspaceStatus; fromDisk?: boolean };
export type WorkspacePauseResult = { durationMinutes: number };
export type WorkspaceTerminateResult = {
  workspace: Workspace | null;
  cleanupInBackground: boolean;
  /** The project snapshot saved first, when `saveSnapshot` was asked for. */
  snapshot: { id: string } | null;
};
export type WorkspaceTerminateOptions = {
  /**
   * Keep the workspace's disk as the snapshot for its repository before deleting it,
   * replacing the one kept before. If saving fails the workspace is not deleted.
   */
  saveSnapshot?: boolean;
};
/** Whether a workspace can be kept as its repository's snapshot, and what that replaces. */
export type ProjectSnapshotStatus = {
  available: boolean;
  /**
   * Why not: the provider has no snapshots, the agent is not OpenCode (the only one whose
   * credentials and conversations are removed first), the plan allows none, no repository,
   * or not running.
   */
  reason?: "provider" | "agent" | "plan" | "repository" | "not_running";
  /** The snapshot already kept for this repository on this provider. */
  existing: { id: string; createdAt: string } | null;
};
export type WorkspaceEnsureRunningResult = {
  workspace: Workspace;
  runtime: WorkspaceRuntimeAccess;
  fromDisk?: boolean;
};

export type AgentRunStatus =
  | "pending"
  | "running"
  | "retrying"
  /** Blocked on a permission prompt or agent question; answer with `runs.respond()`. */
  | "awaiting_input"
  | "completed"
  | "failed"
  | "cancelled";

/** OpenCode asked to run a tool your `permission` config does not pre-approve. */
export type AgentPermissionRequest = {
  id: string;
  kind: "permission";
  createdAt: string | null;
  toolCallId: string | null;
  /** Permission action, e.g. "bash" or "edit". */
  permission: string;
  /** What the action applies to, e.g. the shell command or file paths. */
  patterns: string[];
  /** Patterns OpenCode remembers when answered with "always". */
  always: string[];
  title: string;
};

/** One choice to show the user. Answer with the `label`. */
export type AgentQuestionOption = { label: string; description: string };

/** Options are normalised: OpenCode's own type-your-own entry, duplicates and blank labels never appear. */
export type AgentQuestion = {
  /** Identifies this question in `AgentRunReply.answers`. Unique within a request. */
  key: string;
  header: string;
  question: string;
  options: AgentQuestionOption[];
  /** More than one option may be selected. */
  multiple: boolean;
  /**
   * A free-text answer outside `options` is accepted.
   * Defaults to true, matching OpenCode; false only when the agent sets it.
   */
  custom: boolean;
};

/** The agent called OpenCode's `question` tool. Answer every question in one reply. */
export type AgentQuestionRequest = {
  id: string;
  kind: "question";
  createdAt: string | null;
  toolCallId: string | null;
  questions: AgentQuestion[];
};

/** A prompt the agent is blocked on. */
export type AgentRunInputRequest = AgentPermissionRequest | AgentQuestionRequest;

export type AgentRunReply =
  | { type: "permission"; response: "once" | "always" | "reject" }
  /**
   * Keyed by `AgentQuestion.key`, each the selected option labels (or a single
   * custom answer when the question allows one). Every question needs a key.
   */
  | { type: "question"; answers: Record<string, string[]> }
  | { type: "question"; reject: true };

export type AgentRunSubagent = { id: string; description: string };

export type AgentRun = {
  /** A runtime snapshot was read successfully, even if it contained no final text. */
  outputAvailable?: boolean;
  id: string;
  workspaceId: string;
  title: string;
  status: AgentRunStatus;
  error: string | null;
  finalText: string | null;
  /**
   * Non-empty exactly while `status` is `awaiting_input`. Usually one request;
   * several when the agent issued parallel tool calls that each need approval.
   * Answer each with `runs.respond()`; the run resumes once none remain.
   */
  pendingInputs: AgentRunInputRequest[];
  /**
   * Subagents the run started that are still working. OpenCode runs them in the background
   * and the run finishes only after they report back, so the agent can look idle meanwhile.
   * Empty once the run ends. `id` is the subagent's session.
   */
  subagents: AgentRunSubagent[];
  context: { type: "isolated" } | { type: "continued"; runId: string };
  createdAt: string;
  /** When the prompt reached the agent; null while `pending`. */
  submittedAt: string | null;
  completedAt: string | null;
};

export type AgentRunListOptions = {
  /** `active` = pending/running/retrying/awaiting_input; `terminal` = completed/failed/cancelled. */
  status?: "all" | "active" | "terminal";
  /** 1–50, default 20. */
  limit?: number;
  offset?: number;
};

export type AgentRunListResult = {
  runs: AgentRun[];
  pagination: { total: number; limit: number; offset: number; hasMore: boolean };
};

export type AgentRunAttachment = {
  /** Shown to the agent so the prompt can refer to the file by name. */
  name?: string;
  /** e.g. `image/png`. */
  mime: string;
  /** Base64-encoded content. */
  data: string;
};

export type AgentRunCreateInput = {
  /** Absolute execution deadline enforced by the server, even if the client disconnects. */
  deadlineAt?: string;
  workspace: WorkspaceRef;
  /**
   * Stable key used to return the same run when a request is retried.
   * Defaults to a random UUID, which gives no retry protection; pass your own
   * for anything a retry could duplicate.
   */
  idempotencyKey?: string;
  prompt: string;
  /**
   * Files the agent receives together with the prompt, e.g. screenshots for a vision model.
   * At most 10 per run and 20 MB of base64 in total.
   */
  attachments?: AgentRunAttachment[];
  title?: string;
  agent?: string;
  /** OpenCode model in provider/model format. */
  model?: string;
  /** Start with fresh context (default), or continue a terminal run's context. */
  context?: { type: "isolated" } | { type: "continue"; run: RunRef };
  /**
   * Wait for the `afterAgent` setup phase to succeed before submitting the
   * prompt. Fails the call with the setup log if that phase failed.
   */
  waitForSetup?: boolean;
  /** How long to wait for setup, in ms. Server maximum is 600000 (10 minutes). */
  setupTimeoutMs?: number;
  /**
   * How long to wait for a `pending` workspace to become `running`, in ms.
   * Defaults to 120000; server maximum is 240000. Paused workspaces are not
   * resumed — call `workspaces.ensureRunning()` first.
   */
  startTimeoutMs?: number;
  /** Abort while waiting for setup or start; rejects with code `ABORTED`. */
  signal?: AbortSignal;
};

export type AgentRunMessagePart =
  | { type: "text"; text: string }
  | {
      type: "tool";
      callId: string;
      tool: string;
      status: "pending" | "running" | "completed" | "error";
      title: string | null;
      input: Record<string, unknown>;
      /** Tool output when completed, truncated to 4000 characters. */
      output: string | null;
      error: string | null;
      startedAt: string | null;
      completedAt: string | null;
    };

export type RunWatchOptions = {
  /** Stop the stream early; the iterator throws with code `ABORTED`. */
  signal?: AbortSignal;
};

export type RunWaitOptions = RunWatchOptions & {
  /** Default 30 minutes. When it elapses the promise rejects with code `TIMEOUT`. */
  timeoutMs?: number;
  /**
   * `input-or-terminal` (default) also returns when the run is `awaiting_input`
   * so the caller can answer with `runs.respond()`; `terminal` keeps waiting.
   */
  until?: "input-or-terminal" | "terminal";
};

export type AgentRunResult<T extends AgentRun = AgentRun> = T & { status: "completed" };

export type RunResultOptions = RunWatchOptions & {
  /** Total deadline, including time spent in human-input handlers. Default 30 minutes. */
  timeoutMs?: number;
  onPermission?: (
    request: AgentPermissionRequest,
    options: { signal: AbortSignal },
  ) => AgentRunReplyPermission | Promise<AgentRunReplyPermission>;
  onQuestion?: (
    request: AgentQuestionRequest,
    options: { signal: AbortSignal },
  ) => AgentRunReplyQuestion | Promise<AgentRunReplyQuestion>;
};
export type AgentRunReplyPermission = "once" | "always" | "reject";
export type AgentRunReplyQuestion = { answers: Record<string, string[]> } | { reject: true };

export type AgentRunEvent<T extends AgentRun = AgentRun> =
  | { type: "run.status"; run: T }
  | { type: "input.required"; run: T; request: AgentRunInputRequest }
  | { type: "input.resolved"; run: T; requestId: string }
  /** The run's working subagents changed; read them from `run.subagents`. */
  | { type: "run.subagents"; run: T }
  | { type: "run.completed" | "run.failed" | "run.cancelled"; run: T };

export type AgentRunMessage = {
  id: string;
  role: "user" | "assistant";
  createdAt: string;
  completedAt: string | null;
  /** Concatenated text parts. */
  text: string;
  error: string | null;
  /** Ordered text and tool-call parts, for seeing what the agent actually did. */
  parts: AgentRunMessagePart[];
};

export type WorkspaceSetupStatus = {
  /**
   * `not_requested` — no `afterAgent` commands. `waiting` — the agent isn't
   * reachable yet, so setup hasn't started. `running`, `succeeded`, `failed`
   * describe the `afterAgent` phase itself. A setup stuck in `waiting` for
   * 15 minutes is marked `failed` with the reason in `log`.
   */
  status: "not_requested" | "waiting" | "running" | "succeeded" | "failed";
  exitCode: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  log: string | null;
};

/**
 * A model provider from the Gitterm registry. `name` is what credential
 * inputs reference; `authType` tells you whether it accepts inline API keys
 * ("api_key") or requires the dashboard OAuth flow ("oauth").
 */
export type ModelProviderInfo = {
  id: string;
  name: string;
  /** Use this key in models.providers and provider/model references. */
  logicalProviderKey: string;
  displayName: string;
  authType: string;
  isRecommended: boolean;
};

/** Control-plane configuration, not a live authentication check. */
export type WorkspaceModelAccess = {
  providers: Array<{
    provider: string;
    source: "saved" | "apiKey";
    label: string | null;
    active: boolean;
  }>;
};

/** Explicit credential intent. Saved sources use dashboard labels, never credential IDs. */
export type ModelCredentialSource =
  | { source: "saved"; label: string }
  | { source: "default" }
  | { source: "apiKey"; apiKey: string };

export type WorkspaceModelsInput = {
  /** Workspace default, overridden by runs.create({ model }). */
  default?: string;
  /** Default for an explicit block is none. */
  inherit?: "defaults" | "none";
  /** Keys are model provider names (e.g. openai for API keys AND ChatGPT subscriptions). */
  providers?: Record<string, ModelCredentialSource>;
};

/** Safe dashboard credential metadata. Secret material is never returned by the SDK. */
export type ModelCredential = {
  id: string;
  providerId: string;
  providerName: string;
  providerDisplayName: string;
  logicalProviderKey: string;
  authType: string;
  /** Select with models.providers[logicalProviderKey] = { source: "saved", label }. */
  label: string;
  keyHash: string;
  /** Last four characters of the API key; null for OAuth credentials. */
  keySuffix: string | null;
  isActive: boolean;
  isDefault: boolean;
  lastUsedAt: string | null;
  oauthExpiresAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type AgentType = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  serverOnly: boolean;
  isEnabled: boolean;
  createdAt: Date | string;
  updatedAt: Date | string;
};

export type CloudProvider = {
  id: string;
  name: string;
  awsAccessProfiles?: Array<{ id: string; name: string; description: string; roleArn: string }>;
  providerKey: ProviderKey | string;
  regions?: Array<{
    id: string;
    name: string;
    location: string;
    externalRegionIdentifier: string;
  }>;
};

export type WorkspaceCatalog = {
  agents: Array<{
    id: string;
    key: string;
    name: string;
    description: string | null;
    serverOnly: boolean;
  }>;
  providers: Array<{
    id: string;
    type: ProviderKey;
    name: string;
    isDefault: boolean;
    persistence: "required" | "optional" | "unsupported";
    regionSelection: "none" | "user" | "admin";
    regions: Array<{ id: string; key: string; name: string; location: string }>;
    accessProfiles?: Array<{ id: string; name: string; description: string; roleArn: string }>;
    /** Where the provider runs workspaces (e.g. "EU", "US"); null when not set. */
    location: string | null;
    /** Sizes you may pick on this provider; `isDefault` is used when none is requested. */
    machines: MachineOffer[];
    agentKeys: string[];
    ssh: boolean;
    /**
     * Whether workspaces on this provider can call the gitterm API from
     * inside the sandbox (scoped CLI, setup push reports, credential
     * refresh). False for e.g. Daytona Tier 1/2 organizations, where setup
     * status is reconciled by server-side polling instead.
     */
    workspaceApiAccess: boolean;
  }>;
};

/** A chat bot's settings, saved in the dashboard (Bots). Secrets stay in the bot's .env. */
export type SavedBot = {
  id: string;
  name: string;
  platform: "slack" | "discord";
  /** Repository URL, with `#branch` when one is picked. */
  repo: string;
  /** OpenCode `provider/model`. */
  model: string;
  /** Saved credential label; null uses the provider's default credential. */
  credential: string | null;
  /** Tool connection references besides GitHub. */
  connections: string[];
  /** Compute provider key; null uses your default. */
  provider: string | null;
  /** "token": the bot brings its own GITTERM_BOT_GITHUB_TOKEN. */
  githubAccess: "connection" | "token";
  /** Channel ids it answers in; empty answers in every channel it's in. */
  channels: string[];
  /** User ids allowed to use it; empty allows everyone in the channel. */
  allowedUsers: string[];
  allowGuests: boolean;
  instructions: string | null;
  /** A command run in the checkout before the agent starts in a new sandbox. */
  setup: string | null;
  /** When the settings last changed (ISO 8601); absent from older servers. */
  updatedAt?: string;
};

/** A machine profile you may pick for a workspace or sandbox. */
export type MachineOffer = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  os?: string;
  arch?: string | null;
  gpu?: string | null;
  vcpus: number | null;
  memoryGb: number | null;
  /** Hourly price in millionths of a dollar on managed GitTerm; null when unpriced. */
  priceMicrosPerHour: number | null;
  isDefault: boolean;
};

/** A plain command sandbox billed to the signed-in Gitterm account. No agent runs inside it. */
export type ManagedSandbox = {
  macOS?: boolean;
  id: string;
  provider: SandboxProviderKey;
  name: string | null;
  status: WorkspaceStatus;
  metadata: Record<string, string>;
  createdAt: string;
  pausedAt: string | null;
  terminatedAt: string | null;
  lastActiveAt: string | null;
  /** When Gitterm terminates the sandbox regardless of activity. */
  expiresAt: string | null;
  /** Terminated and confirmed deleted at the provider. A terminated sandbox without this is still being cleaned up. */
  deleted: boolean;
  machineProfileId: string | null;
};

/** A job finished in one of your sandboxes (Gitterm sandboxes on gitterm.dev only). */
export type SandboxJobFinished = {
  sandboxId: string;
  jobId: string;
  status: string;
  exitCode: number | null;
  oomKilled?: boolean;
};

export type ManagedSandboxCreateInput = {
  /** Defaults to the server's default (see `sandboxes.providers()`). */
  provider?: SandboxProviderKey;
  /** Locks the name: an `activity` rename no longer replaces it. */
  name?: string;
  /** What an agent creates it for; names it when `name` is absent, without locking. */
  activity?: string;
  lifetimeMinutes: number;
  /** Machine profile key, e.g. `small` or `large`. Defaults to the account's default size. */
  machine?: string;
  /** Serve preview URLs without the access header. Cannot be changed later. */
  publicPreviews?: boolean;
  metadata?: Record<string, string>;
  idempotencyKey?: string;
  /** Start from one of your snapshots (same provider). It keeps the size it was saved at. */
  snapshotId?: string;
  /**
   * Run Boat or InstaBox on GitTerm credits even when you connected your own account there,
   * for example after a `ComputeAccountError` with `canUseGittermCredits`.
   */
  useGittermCredits?: true;
};

/**
 * A managed sandbox saved as a snapshot, counted against your plan's snapshot limit unless it is
 * stored in your own Boat or InstaBox account.
 */
export type ManagedSandboxSnapshot = {
  id: string;
  provider: SandboxProviderKey;
  label: string;
  /** Set on a project snapshot: the repository whose cloud workspaces start from it. */
  repositoryUrl: string | null;
  machineProfileId: string | null;
  createdAt: string;
};
