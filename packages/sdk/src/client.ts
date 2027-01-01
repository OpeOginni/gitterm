import {
  createTRPCClient,
  httpBatchLink,
  httpSubscriptionLink,
  splitLink,
  TRPCClientError,
} from "@trpc/client";
import type { AppRouter } from "@gitterm/api/routers/index";
import { EventSource } from "eventsource";
import { DEFAULT_GITTERM_SERVER_URL, loadConfigSync } from "./config.js";
import {
  COMPUTE_ACCOUNT_ERROR_CODES,
  ComputeAccountError,
  GittermError,
  WORKSPACE_LIFECYCLE_ERROR_CODES,
  WorkspaceLifecycleError,
  type CredentialErrorCode,
  type GittermErrorCode,
} from "./errors.js";
import type {
  AgentType,
  AgentRun,
  AgentRunCreateInput,
  AgentRunListOptions,
  AgentRunListResult,
  AgentRunMessage,
  AgentRunReply,
  AuthStatus,
  CloudProvider,
  RunRef,
  RunWaitOptions,
  RunWatchOptions,
  WaitOptions,
  Workspace,
  WorkspaceCreateInput,
  WorkspaceCreateResult,
  WorkspaceEnsureRunningResult,
  WorkspaceListOptions,
  WorkspaceListResult,
  WorkspaceRef,
  WorkspaceRestartResult,
  WorkspaceRestartOptions,
  WorkspaceRuntimeAccess,
  WorkspacePauseResult,
  ProjectSnapshotStatus,
  WorkspaceTerminateOptions,
  WorkspaceTerminateResult,
  WorkspaceCatalog,
  WorkspaceSetupStatus,
  ModelCredential,
  ModelProviderInfo,
  Integration,
  IntegrationKey,
  Connection,
  SavedBot,
  ConnectionKind,
  CreateConnectionInput,
  CreateConnectionResult,
  GitHubRepository,
  GitHubBranch,
  GoogleSetup,
  McpConnectionDetails,
  McpConnectionTestResult,
  UpdateMcpConnectionInput,
  ManagedSandbox,
  MachineOffer,
  ManagedSandboxCreateInput,
  ManagedSandboxSnapshot,
  SandboxJobFinished,
} from "./types.js";
import { createNoRedirectFetch, normalizeServerUrl, trpcEndpoint } from "./transport.js";
import { runHelpers } from "./runs.js";
import type {
  AgentRunEvent,
  AgentRunResult,
  RunResultOptions,
  WorkspaceModelAccess,
} from "./types.js";
import type { SandboxProviderKey } from "./sandbox/types.js";

export type GittermClientOptions = {
  serverUrl?: string;
  token?: string;
  configPath?: string;
  fetch?: typeof fetch;
};

type Credentials = {
  serverUrl: string;
  token: string;
};

type HttpBatchLinkOptions = Parameters<typeof httpBatchLink>[0];

type RawWorkspace = {
  id: string;
  name: string | null;
  status: Workspace["status"];
  repositoryUrl: string | null;
  repositoryBranch: string | null;
  repositoryBaseCommit?: string | null;
  repositoryCheckoutRef?: string | null;
  baseCommit?: string | null;
  checkoutRef?: string | null;
  domain: string;
  subdomain: string | null;
  persistent: boolean;
  hostingType: Workspace["hostingType"];
  serverOnly: boolean;
  workspaceProfile: string;
  cloudProviderId: string;
  image?: {
    id: string;
    name: string;
    imageId: string;
    agentType?: { id: string; name: string; description: string | null } | null;
  } | null;
  metadata?: Record<string, string> | null;
  autoTerminateAt?: Date | string | null;
  customImage?: string | null;
  startedAt: Date | string | null;
  pausedAt: Date | string | null;
  terminatedAt: Date | string | null;
  lastActiveAt: Date | string | null;
  updatedAt: Date | string | null;
};

type RawRuntimeAccess = {
  workspaceId: string;
  status: Workspace["status"];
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

export type GittermClient = {
  serverUrl: string;
  auth: { status(): Promise<AuthStatus> };
  workspaces: {
    list(input?: WorkspaceListOptions): Promise<WorkspaceListResult>;
    get(workspace: WorkspaceRef): Promise<Workspace>;
    getRuntimeAccess(workspace: WorkspaceRef): Promise<WorkspaceRuntimeAccess>;
    /** Resume a paused workspace if needed and wait until it is running. */
    ensureRunning(
      workspace: WorkspaceRef,
      options?: WaitOptions,
    ): Promise<WorkspaceEnsureRunningResult>;
    pause(workspace: WorkspaceRef): Promise<WorkspacePauseResult>;
    /** Sets a name you chose. Agent activity titles no longer replace it. */
    rename(
      workspace: WorkspaceRef,
      name: string,
    ): Promise<{ id: string; name: string | null; nameLocked: boolean }>;
    restart(
      workspace: WorkspaceRef,
      options?: WorkspaceRestartOptions,
    ): Promise<WorkspaceRestartResult>;
    terminate(
      workspace: WorkspaceRef,
      options?: WorkspaceTerminateOptions,
    ): Promise<WorkspaceTerminateResult>;
    /** Whether the workspace can be kept as its repository's snapshot when it is deleted. */
    projectSnapshot(workspace: WorkspaceRef): Promise<ProjectSnapshotStatus>;
    create(input: WorkspaceCreateInput): Promise<WorkspaceCreateResult>;
    setupStatus(workspace: WorkspaceRef): Promise<WorkspaceSetupStatus>;
    /** Credential-source metadata; never wakes the runtime. */
    models(workspace: WorkspaceRef): Promise<WorkspaceModelAccess>;
    waitForSetup(workspace: WorkspaceRef, options?: WaitOptions): Promise<WorkspaceSetupStatus>;
    /** Run a shell command in a running workspace as the agent's user. Needs `workspace:access`. */
    exec(workspace: WorkspaceRef, command: string): Promise<{ exitCode: number; stdout: string }>;
  };
  runs: {
    create(input: AgentRunCreateInput): Promise<AgentRun>;
    list(workspace: WorkspaceRef, options?: AgentRunListOptions): Promise<AgentRunListResult>;
    get(run: RunRef): Promise<AgentRun>;
    messages(run: RunRef): Promise<AgentRunMessage[]>;
    /**
     * A file from the run's workspace, by path relative to the checkout (e.g. a report the agent
     * wrote). The workspace must be running. At most 25 MB.
     */
    readFile(run: RunRef, path: string): Promise<Uint8Array>;
    cancel(run: RunRef): Promise<{ cancelled: boolean }>;
    /** Answer the permission prompt or question a run is `awaiting_input` on. */
    respond(run: RunRef, input: { requestId: string; reply: AgentRunReply }): Promise<AgentRun>;
    /**
     * Every lifecycle state of the run, starting with its current one, until a
     * terminal state is yielded. Push-based (server-sent events); no polling.
     * Answer `awaiting_input` states with `runs.respond()` while iterating.
     */
    watch(run: RunRef, options?: RunWatchOptions): AsyncIterable<AgentRun>;
    /**
     * Resolve with the first state that needs attention: terminal, or
     * `awaiting_input` unless `until: "terminal"`. A thin helper over `watch()`.
     */
    wait(run: RunRef, options?: RunWaitOptions): Promise<AgentRun>;
    events(run: RunRef, options?: RunWatchOptions): AsyncIterable<AgentRunEvent>;
    result(run: RunRef, options?: RunResultOptions): Promise<AgentRunResult>;
  };
  /** Plain command sandboxes billed to this account. Higher-level jobs live in `@gitterm/sdk/sandbox`. */
  sandboxes: {
    /** Providers you can use on this server, and the one `create` uses when you don't name one. */
    providers(): Promise<{ providers: SandboxProviderKey[]; default: SandboxProviderKey | null }>;
    machines(provider: SandboxProviderKey): Promise<MachineOffer[]>;
    /** What your sandboxes have cost this calendar month (UTC). Null where nothing is billed. */
    spend(): Promise<{ usedCents: number | null }>;
    create(input: ManagedSandboxCreateInput): Promise<ManagedSandbox>;
    list(input?: { includeTerminated?: boolean }): Promise<ManagedSandbox[]>;
    get(sandboxId: string): Promise<ManagedSandbox>;
    /**
     * A string or `name` sets the name as given. `activity` names it after the agent's activity.
     * `applied` is false when the user named the sandbox, so an `activity` rename kept that name.
     */
    rename(
      sandboxId: string,
      input: string | { name?: string; activity?: string },
    ): Promise<ManagedSandbox & { applied: boolean }>;
    /** A non-zero exit is returned, not thrown. At most two minutes; use jobs for longer work. */
    run(
      sandboxId: string,
      command: string,
      options?: {
        cwd?: string;
        timeoutMs?: number;
        env?: Record<string, string>;
        jobTimeoutSeconds?: number;
      },
    ): Promise<{ exitCode: number; stdout: string; stderr: string }>;
    writeFile(sandboxId: string, path: string, data: Uint8Array): Promise<void>;
    readFile(sandboxId: string, path: string): Promise<Uint8Array>;
    /**
     * `headers` holds a sandbox-scoped access value for private previews. `gittermUrl`, when
     * set, is served by Gitterm: open to anyone if `public`, else only to you signed in.
     */
    preview(
      sandboxId: string,
      port: number,
      options?: { public?: boolean },
    ): Promise<{ url: string; headers: Record<string, string>; gittermUrl?: string }>;
    /** Pause a running sandbox: billing stops and files are kept until it resumes. */
    pause(sandboxId: string): Promise<void>;
    /** Resume a sandbox paused for inactivity. Subject to the same quota checks as creation. */
    resume(sandboxId: string): Promise<void>;
    terminate(sandboxId: string): Promise<void>;
    /**
     * Save a running sandbox as a snapshot new sandboxes can start from (`snapshotId` on
     * create). Counts against your plan's snapshot limit until deleted, unless the sandbox runs
     * on your own Boat or InstaBox account. On Vercel, saving stops the sandbox.
     */
    saveSnapshot(sandboxId: string, label: string): Promise<ManagedSandboxSnapshot>;
    listSnapshots(): Promise<ManagedSandboxSnapshot[]>;
    deleteSnapshot(snapshotId: string): Promise<void>;
    /**
     * Calls `listener` as jobs in your sandboxes finish. Only Gitterm sandboxes on gitterm.dev
     * report jobs; elsewhere nothing arrives, so keep a slower check as well. Returns a stop
     * function. The connection reconnects by itself.
     */
    onJobFinished(listener: (event: SandboxJobFinished) => void): () => void;
  };
  catalog: {
    agentTypes(input?: { serverOnly?: boolean }): Promise<AgentType[]>;
    cloudProviders(input?: {
      localOnly?: boolean;
      cloudOnly?: boolean;
      sandboxOnly?: boolean;
      nonSandboxOnly?: boolean;
    }): Promise<CloudProvider[]>;
    workspaceOptions(): Promise<WorkspaceCatalog>;
  };
  credentials: {
    list(): Promise<ModelCredential[]>;
    listProviders(): Promise<ModelProviderInfo[]>;
  };
  bots: {
    /**
     * Claims (or renews) the right to run this saved bot; one process at a time. `updatedAt` is
     * when its saved settings last changed (absent from older servers).
     */
    acquireLease(leaseId: string): Promise<{ success: true; updatedAt?: string }>;
    releaseLease(leaseId: string): Promise<{ success: true }>;
    /** The settings saved for this client's token in the dashboard; null if it isn't a bot's. */
    self(): Promise<SavedBot | null>;
  };
  integrations: {
    /** Integrations the admin has enabled for this deployment. */
    catalog(): Promise<Integration[]>;
    connections: {
      /** Personal and shared connections you can attach to a workspace. */
      list(filter?: { integration?: IntegrationKey; kind?: ConnectionKind }): Promise<Connection[]>;
      get(id: string): Promise<Connection>;
      /**
       * The connections `workspaces.create({ connections })` would attach for these references
       * (ids, integration keys, or names), without creating anything. Rejects with the same
       * message creation would, e.g. for an ambiguous name. Pass `repo` to resolve `"github"`.
       */
      resolve(references: string[], options?: { repo?: string }): Promise<Connection[]>;
      /** Requires the `integrations:write` scope. */
      create(input: CreateConnectionInput): Promise<CreateConnectionResult>;
      /** Removes a personal connection. Shared connections are managed by the admin. */
      remove(id: string): Promise<void>;
      /**
       * Add a connection to every workspace you create (unless it passes
       * `defaultConnections: false`), or stop. GitHub needs no default: it follows the repository.
       */
      setDefault(id: string, enabled: boolean): Promise<void>;
      /**
       * Poll until a connection for `integration` connected after `since` appears; use after a
       * `pending` create result once the browser step is done.
       */
      waitFor(options: {
        integration: IntegrationKey;
        since?: Date | string;
        timeoutMs?: number;
        intervalMs?: number;
        connectionId?: string;
      }): Promise<Connection>;
    };
    github: {
      /** Repositories reachable through a GitHub App connection. */
      repositories(connectionId: string): Promise<GitHubRepository[]>;
      branches(connectionId: string, owner: string, repo: string): Promise<GitHubBranch[]>;
    };
    google: {
      /** Issuer and attribute mapping to configure the Google provider before connecting. */
      setup(): Promise<GoogleSetup>;
    };
    mcp: {
      test(id: string): Promise<McpConnectionTestResult>;
      update(input: UpdateMcpConnectionInput): Promise<Connection>;
      /** Starts the browser sign-in again for an OAuth connection; open `authorizeUrl`. */
      authorize(id: string): Promise<{ authorizeUrl: string }>;
    };
  };
};

function toConnection(connection: {
  id: string;
  integration: IntegrationKey;
  kind: ConnectionKind;
  name: string;
  status: Connection["status"];
  connectedAt: Date | string;
  details:
    | Connection["details"]
    | (Omit<McpConnectionDetails, "lastCheckedAt"> & { lastCheckedAt: Date | string | null });
}): Connection {
  const details = connection.details;
  return {
    ...connection,
    connectedAt: toIso(connection.connectedAt)!,
    details:
      "lastCheckedAt" in details
        ? { ...details, lastCheckedAt: toIso(details.lastCheckedAt) }
        : details,
  };
}

function envValue(name: string): string | undefined {
  const value = typeof process !== "undefined" ? process.env[name] : undefined;
  return value && value.trim() ? value : undefined;
}

function resolveCredentials(options: GittermClientOptions): Credentials {
  const config = !options.serverUrl || !options.token ? loadConfigSync(options.configPath) : null;
  const serverUrl =
    options.serverUrl ??
    envValue("GITTERM_SERVER_URL") ??
    config?.serverUrl ??
    DEFAULT_GITTERM_SERVER_URL;
  // A saved login only goes to the server it was made for.
  const saved =
    config && normalizeServerUrl(config.serverUrl) === normalizeServerUrl(serverUrl)
      ? config.token
      : undefined;
  const token = options.token ?? envValue("GITTERM_API_TOKEN") ?? saved;

  if (!serverUrl || !token) {
    throw new GittermError("NOT_LOGGED_IN", "Not logged in. Run: gitterm login");
  }

  return { serverUrl: normalizeServerUrl(serverUrl), token };
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function normalizeBaseCommit(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(trimmed) ? trimmed.toLowerCase() : trimmed;
}

function workspaceIdOf(ref: WorkspaceRef): string {
  return typeof ref === "string" ? ref : ref.id;
}

function runTargetOf(ref: RunRef) {
  return { workspaceId: ref.workspaceId, runId: ref.id };
}

function throwIfAborted(signal: AbortSignal | undefined, what: string): void {
  if (signal?.aborted) throw new GittermError("ABORTED", `Aborted while ${what}`);
}

/** Sleep that wakes early (and rejects with ABORTED) when the signal fires. */
function sleep(ms: number, signal: AbortSignal | undefined, what: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GittermError("ABORTED", `Aborted while ${what}`));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeWorkspace(workspace: RawWorkspace | null | undefined): Workspace | null {
  if (!workspace) return null;
  return {
    id: workspace.id,
    name: workspace.name,
    status: workspace.status,
    repositoryUrl: workspace.repositoryUrl,
    repositoryBranch: workspace.repositoryBranch,
    baseCommit: normalizeBaseCommit(workspace.baseCommit ?? workspace.repositoryBaseCommit ?? null),
    checkoutRef: workspace.checkoutRef ?? workspace.repositoryCheckoutRef ?? null,
    domain: workspace.domain,
    subdomain: workspace.subdomain,
    persistent: workspace.persistent,
    hostingType: workspace.hostingType,
    serverOnly: workspace.serverOnly,
    workspaceProfile: workspace.workspaceProfile,
    cloudProviderId: workspace.cloudProviderId,
    agentType: workspace.image?.agentType
      ? {
          id: workspace.image.agentType.id,
          name: workspace.image.agentType.name,
          description: workspace.image.agentType.description,
        }
      : null,
    image: workspace.image
      ? {
          id: workspace.image.id,
          name: workspace.image.name,
          imageId: workspace.image.imageId,
        }
      : null,
    metadata: workspace.metadata ?? {},
    autoTerminateAt: toIso(workspace.autoTerminateAt),
    customImage: workspace.customImage ?? null,
    startedAt: toIso(workspace.startedAt),
    pausedAt: toIso(workspace.pausedAt),
    terminatedAt: toIso(workspace.terminatedAt),
    lastActiveAt: toIso(workspace.lastActiveAt),
    updatedAt: toIso(workspace.updatedAt),
  };
}

function normalizeRuntime(runtime: RawRuntimeAccess): WorkspaceRuntimeAccess {
  return {
    workspaceId: runtime.workspaceId,
    status: runtime.status,
    url: runtime.url,
    headers: runtime.headers,
    password: runtime.password,
    directory: runtime.directory,
    repo: runtime.repo,
    branch: runtime.branch,
    baseCommit: normalizeBaseCommit(runtime.baseCommit),
    checkoutRef: runtime.checkoutRef,
    persistent: runtime.persistent,
    recoverable: runtime.recoverable,
    providerKey: runtime.providerKey,
  };
}

function mapTrpcCode(code: string | undefined): GittermErrorCode {
  switch (code) {
    case "UNAUTHORIZED":
      return "UNAUTHORIZED";
    case "NOT_FOUND":
      return "NOT_FOUND";
    case "FORBIDDEN":
      return "FORBIDDEN";
    case "BAD_REQUEST":
      return "BAD_REQUEST";
    case "CONFLICT":
      return "CONFLICT";
    case "TIMEOUT":
      return "TIMEOUT";
    default:
      return "SERVER_ERROR";
  }
}

function credentialErrorCode(message: string): CredentialErrorCode | undefined {
  const match = /^(MODEL_CREDENTIAL_(?:UNAVAILABLE|DUPLICATE_PROVIDER|INVALID|REQUIRED)):\s*/.exec(
    message,
  );
  return match?.[1] as CredentialErrorCode | undefined;
}

/** The structured data of a compute account failure, when the server sent it whole. */
function computeAccountErrorData(
  value: unknown,
): ConstructorParameters<typeof ComputeAccountError>[0] | null {
  if (!value || typeof value !== "object") return null;
  const data = value as Record<string, unknown>;
  const code = COMPUTE_ACCOUNT_ERROR_CODES.find((candidate) => candidate === data.code);
  if (!code || (data.provider !== "boat" && data.provider !== "instabox")) return null;
  return {
    code,
    provider: data.provider,
    providerName:
      typeof data.providerName === "string"
        ? data.providerName
        : data.provider === "boat"
          ? "Boat"
          : "InstaBox",
    billingUrl: typeof data.billingUrl === "string" ? data.billingUrl : null,
    canUseGittermCredits: data.canUseGittermCredits === true,
  };
}

function toGittermError(serverUrl: string, error: unknown): GittermError {
  if (error instanceof GittermError) return error;

  if (error instanceof TRPCClientError) {
    const data = error.data as
      | {
          code?: string;
          httpStatus?: number;
          workspaceLifecycleCode?: unknown;
          computeAccountError?: unknown;
        }
      | undefined;
    // No error envelope means the request never produced a tRPC response
    // (connection refused, DNS failure, non-tRPC proxy error, ...).
    if (!data) {
      return new GittermError("NETWORK", `Could not reach the GitTerm server at ${serverUrl}`, {
        cause: error.cause ?? error,
      });
    }
    // The server answered: its code, status and message are the whole story, so the
    // transport error is not attached (it would print the raw response).
    const status = { status: data.httpStatus };
    const structuredLifecycleCode = WORKSPACE_LIFECYCLE_ERROR_CODES.find(
      (candidate) => candidate === data.workspaceLifecycleCode,
    );
    if (structuredLifecycleCode) {
      return new WorkspaceLifecycleError(structuredLifecycleCode, error.message, status);
    }
    const account = computeAccountErrorData(data.computeAccountError);
    if (account) return new ComputeAccountError(account, error.message, status);
    if (error.message.startsWith("INPUT_NOT_PENDING:"))
      return new GittermError("INPUT_NOT_PENDING", error.message, status);
    const credentialCode = credentialErrorCode(error.message);
    if (credentialCode) return new GittermError(credentialCode, error.message, status);
    const lifecycleCode = WORKSPACE_LIFECYCLE_ERROR_CODES.find((candidate) =>
      error.message.startsWith(`${candidate}:`),
    );
    if (lifecycleCode) return new WorkspaceLifecycleError(lifecycleCode, error.message, status);
    const code = mapTrpcCode(data.code);
    return new GittermError(
      code,
      code === "UNAUTHORIZED"
        ? `${error.message}. Run: gitterm login, or replace your API token if you set one.`
        : error.message,
      status,
    );
  }

  return new GittermError(
    "NETWORK",
    error instanceof Error ? error.message : "Network request failed",
    { cause: error },
  );
}

async function runWithServer<T>(serverUrl: string, operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw toGittermError(serverUrl, error);
  }
}

type RunLifecycleEvent =
  | { type: "snapshot"; run: AgentRun }
  | { type: "run.updated"; run: AgentRun };

type RunTarget = { workspaceId: string; runId: string };
type Trpc = ReturnType<typeof createTRPCClient<AppRouter>>;

function isTerminalRun(status: AgentRun["status"]): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/** Yields each lifecycle state from the subscription until the run is terminal. */
async function* watchRun(
  trpc: Trpc,
  serverUrl: string,
  target: RunTarget,
  options?: RunWatchOptions,
): AsyncGenerator<AgentRun> {
  const what = `watching run ${target.runId}`;
  throwIfAborted(options?.signal, what);

  type Item = { run: AgentRun } | { error: unknown } | { done: true };
  const queue: Item[] = [];
  let wake: (() => void) | undefined;
  const push = (item: Item) => {
    queue.push(item);
    wake?.();
    wake = undefined;
  };
  const onAbort = () => push({ error: new GittermError("ABORTED", `Aborted while ${what}`) });
  options?.signal?.addEventListener("abort", onAbort, { once: true });

  let last: AgentRun | undefined;
  const subscription = trpc.run.lifecycle.subscribe(target, {
    onData: (event) => {
      last = (event as RunLifecycleEvent).run;
      push({ run: last });
    },
    onError: (error) => push({ error }),
    onComplete: () =>
      push(
        last && isTerminalRun(last.status)
          ? { done: true }
          : {
              error: new GittermError(
                "NETWORK",
                `Run ${target.runId} event stream ended unexpectedly`,
              ),
            },
      ),
  });

  try {
    while (true) {
      throwIfAborted(options?.signal, what);
      if (queue.length === 0) await new Promise<void>((resolve) => (wake = resolve));
      const item = queue.shift()!;
      if ("done" in item) return;
      if ("error" in item) throw toGittermError(serverUrl, item.error);
      yield item.run;
      if (isTerminalRun(item.run.status)) return;
    }
  } finally {
    options?.signal?.removeEventListener("abort", onAbort);
    subscription.unsubscribe();
  }
}

export function createGittermClient(options: GittermClientOptions = {}): GittermClient {
  const credentials = resolveCredentials(options);
  const fetchImpl = createNoRedirectFetch(options.fetch);
  const authorization = `Bearer ${credentials.token}`;
  const trpc = createTRPCClient<AppRouter>({
    links: [
      splitLink({
        condition: (operation) => operation.type === "subscription",
        // EventSource cannot set headers itself, so the ponyfill's fetch adds the token.
        true: httpSubscriptionLink({
          url: trpcEndpoint(credentials.serverUrl),
          EventSource,
          eventSourceOptions: {
            fetch: (url, init) =>
              fetchImpl(url, { ...init, headers: { ...init.headers, authorization } }),
          },
        }),
        false: httpBatchLink({
          url: trpcEndpoint(credentials.serverUrl),
          fetch: fetchImpl as HttpBatchLinkOptions["fetch"],
          headers: () => ({ authorization }),
        }),
      }),
    ],
  });

  const run = <T>(operation: () => Promise<T>) => runWithServer(credentials.serverUrl, operation);
  const watch = (ref: RunRef, watchOptions?: RunWatchOptions) =>
    watchRun(trpc, credentials.serverUrl, runTargetOf(ref), watchOptions);
  const respond = (ref: RunRef, input: { requestId: string; reply: AgentRunReply }) =>
    run(
      async (): Promise<AgentRun> =>
        trpc.run.respond.mutate({ ...runTargetOf(ref), ...input }) as Promise<AgentRun>,
    );

  const normalizeCreateResult = (result: {
    workspace: RawWorkspace;
    runtime?: RawRuntimeAccess | null;
  }): WorkspaceCreateResult => {
    const workspace = normalizeWorkspace(result.workspace);
    if (!workspace) throw new GittermError("SERVER_ERROR", "Workspace creation failed");
    const runtime = result.runtime
      ? normalizeRuntime(result.runtime)
      : {
          workspaceId: workspace.id,
          status: workspace.status,
          url: null,
          directory: "/workspace",
          repo: workspace.repositoryUrl,
          branch: workspace.repositoryBranch,
          baseCommit: workspace.baseCommit,
          checkoutRef: workspace.checkoutRef,
          persistent: workspace.persistent,
          recoverable: workspace.status !== "terminated",
          providerKey: null,
        };
    return { workspace, runtime };
  };

  const createWorkspace = (input: WorkspaceCreateInput) =>
    run(async (): Promise<WorkspaceCreateResult> => {
      const result = await trpc.workspace.createWorkspace.mutate(input);
      return normalizeCreateResult(
        result as { workspace: RawWorkspace; runtime?: RawRuntimeAccess },
      );
    });

  const waitForWorkspaceSetup = async (
    workspaceId: string,
    waitOptions?: WaitOptions,
  ): Promise<WorkspaceSetupStatus> => {
    const timeoutMs = waitOptions?.timeoutMs ?? 10 * 60_000;
    const pollIntervalMs = waitOptions?.pollIntervalMs ?? 2_000;
    const signal = waitOptions?.signal;
    const deadline = Date.now() + timeoutMs;
    while (true) {
      throwIfAborted(signal, "waiting for workspace setup");
      const result = await trpc.workspace.getSetupStatus.query({ workspaceId }, { signal });
      if (result.status === "not_requested" || result.status === "succeeded") return result;
      if (result.status === "failed") {
        const log = result.log?.trim();
        throw new GittermError(
          "BAD_REQUEST",
          `Workspace setup failed${result.exitCode === null ? "" : ` with exit code ${result.exitCode}`}${log ? `\n${log}` : ""}`,
        );
      }
      if (Date.now() >= deadline) {
        const log = result.log?.trim();
        throw new GittermError(
          "TIMEOUT",
          `Timed out waiting for workspace ${workspaceId} setup (last status: ${result.status})${log ? `\n${log}` : ""}`,
        );
      }
      await sleep(pollIntervalMs, signal, "waiting for workspace setup");
    }
  };

  return {
    serverUrl: credentials.serverUrl,
    auth: {
      status: () =>
        run(async (): Promise<AuthStatus> => {
          const me = await trpc.agent.me.query();
          return {
            loggedIn: true,
            userId: me.userId,
            email: me.email,
            name: me.name,
            plan: me.plan ?? "free",
            authMethod: me.authMethod as AuthStatus["authMethod"],
          };
        }),
    },
    workspaces: {
      list: (input?: WorkspaceListOptions) =>
        run(async (): Promise<WorkspaceListResult> => {
          const result = await trpc.workspace.listWorkspaces.query(input);
          return {
            workspaces: (result.workspaces as RawWorkspace[])
              .map(normalizeWorkspace)
              .filter((workspace): workspace is Workspace => workspace !== null),
            pagination: result.pagination,
          };
        }),
      get: (ref: WorkspaceRef) =>
        run(async (): Promise<Workspace> => {
          const result = await trpc.workspace.getWorkspace.query({
            workspaceId: workspaceIdOf(ref),
          });
          const workspace = normalizeWorkspace(result.workspace as RawWorkspace);
          if (!workspace) throw new GittermError("NOT_FOUND", "Workspace not found");
          return workspace;
        }),
      getRuntimeAccess: (ref: WorkspaceRef) =>
        run(async (): Promise<WorkspaceRuntimeAccess> => {
          const result = await trpc.workspace.getRuntimeAccess.query({
            workspaceId: workspaceIdOf(ref),
          });
          return normalizeRuntime(result);
        }),
      ensureRunning: (ref: WorkspaceRef, waitOptions?: WaitOptions) =>
        run(async (): Promise<WorkspaceEnsureRunningResult> => {
          throwIfAborted(waitOptions?.signal, "ensuring the workspace is running");
          const result = await trpc.workspace.ensureRunning.mutate(
            {
              workspaceId: workspaceIdOf(ref),
              timeoutMs: waitOptions?.timeoutMs,
              pollIntervalMs: waitOptions?.pollIntervalMs,
            },
            { signal: waitOptions?.signal },
          );
          const workspace = normalizeWorkspace(result.workspace as RawWorkspace);
          if (!workspace) throw new GittermError("SERVER_ERROR", "ensureRunning failed");
          return {
            workspace,
            runtime: normalizeRuntime(result.runtime),
            ...(result.fromDisk !== undefined ? { fromDisk: result.fromDisk } : {}),
          };
        }),
      pause: (ref: WorkspaceRef) =>
        run(async (): Promise<WorkspacePauseResult> => {
          const result = await trpc.workspace.pauseWorkspace.mutate({
            workspaceId: workspaceIdOf(ref),
          });
          return { durationMinutes: result.durationMinutes };
        }),
      rename: (ref: WorkspaceRef, name: string) =>
        run(async () => {
          const result = await trpc.workspace.rename.mutate({
            workspaceId: workspaceIdOf(ref),
            name,
          });
          return result.workspace;
        }),
      restart: (ref: WorkspaceRef, restartOptions?: WorkspaceRestartOptions) =>
        run(async (): Promise<WorkspaceRestartResult> => {
          const result = await trpc.workspace.restartWorkspace.mutate({
            workspaceId: workspaceIdOf(ref),
            mode: restartOptions?.mode,
          });
          return {
            status: result.status as Workspace["status"],
            ...(result.fromDisk !== undefined ? { fromDisk: result.fromDisk } : {}),
          };
        }),
      terminate: (ref: WorkspaceRef, options?: WorkspaceTerminateOptions) =>
        run(async (): Promise<WorkspaceTerminateResult> => {
          const result = await trpc.workspace.deleteWorkspace.mutate({
            workspaceId: workspaceIdOf(ref),
            saveSnapshot: options?.saveSnapshot,
          });
          return {
            workspace: normalizeWorkspace(result.workspace),
            cleanupInBackground: result.cleanupInBackground,
            snapshot: result.snapshot,
          };
        }),
      projectSnapshot: (ref: WorkspaceRef) =>
        run(() => trpc.workspace.projectSnapshot.query({ workspaceId: workspaceIdOf(ref) })),
      create: createWorkspace,
      models: (ref) =>
        run(() => trpc.workspace.getModelAccess.query({ workspaceId: workspaceIdOf(ref) })),
      setupStatus: (ref: WorkspaceRef) =>
        run(async () => trpc.workspace.getSetupStatus.query({ workspaceId: workspaceIdOf(ref) })),
      waitForSetup: (ref: WorkspaceRef, waitOptions?: WaitOptions) =>
        run(() => waitForWorkspaceSetup(workspaceIdOf(ref), waitOptions)),
      exec: (ref: WorkspaceRef, command: string) =>
        run(() => trpc.workspace.execCommand.mutate({ workspaceId: workspaceIdOf(ref), command })),
    },
    sandboxes: {
      providers: () => run(() => trpc.sandbox.providers.query()),
      machines: (provider) => run(() => trpc.sandbox.machines.query({ provider })),
      spend: () => run(() => trpc.sandbox.spend.query()),
      create: (input) => run(() => trpc.sandbox.create.mutate(input)),
      list: (input) => run(() => trpc.sandbox.list.query(input)),
      get: (sandboxId) => run(() => trpc.sandbox.get.query({ sandboxId })),
      rename: (sandboxId, input) =>
        run(() =>
          trpc.sandbox.rename.mutate({
            ...(typeof input === "string" ? { name: input } : input),
            // Last, so a sandboxId inside the input can't redirect the rename.
            sandboxId,
          }),
        ),
      run: (sandboxId, command, options) =>
        run(async () => {
          const result = await trpc.sandbox.run.mutate({ sandboxId, command, ...options });
          if (!result) throw new GittermError("SERVER_ERROR", "Sandbox command returned no result");
          return result;
        }),
      writeFile: (sandboxId, path, data) =>
        run(async () => {
          await trpc.sandbox.writeFile.mutate({
            sandboxId,
            path,
            contentBase64: Buffer.from(data).toString("base64"),
          });
        }),
      readFile: (sandboxId, path) =>
        run(async () => {
          const result = await trpc.sandbox.readFile.mutate({ sandboxId, path });
          return new Uint8Array(Buffer.from(result?.contentBase64 ?? "", "base64"));
        }),
      preview: (sandboxId, port, options) =>
        run(async () => {
          const result = await trpc.sandbox.preview.mutate({
            sandboxId,
            port,
            public: options?.public,
          });
          if (!result) throw new GittermError("SERVER_ERROR", "Sandbox preview returned no result");
          return result;
        }),
      pause: (sandboxId) =>
        run(async () => {
          await trpc.workspace.pauseWorkspace.mutate({ workspaceId: sandboxId });
        }),
      resume: (sandboxId) =>
        run(async () => {
          await trpc.workspace.restartWorkspace.mutate({ workspaceId: sandboxId });
        }),
      terminate: (sandboxId) =>
        run(async () => {
          await trpc.sandbox.terminate.mutate({ sandboxId });
        }),
      saveSnapshot: (sandboxId, label) =>
        run(() => trpc.sandbox.saveSnapshot.mutate({ sandboxId, label: label.slice(0, 120) })),
      listSnapshots: () => run(() => trpc.sandbox.snapshots.query()),
      deleteSnapshot: (snapshotId) =>
        run(async () => {
          await trpc.sandbox.deleteSnapshot.mutate({ snapshotId });
        }),
      onJobFinished: (listener) => {
        const subscription = trpc.sandbox.jobEvents.subscribe(undefined, {
          onData: (event) => listener(event as SandboxJobFinished),
          // A dropped stream is reconnected by the link; polling covers any gap.
          onError: () => {},
        });
        return () => subscription.unsubscribe();
      },
    },
    runs: {
      create: (input: AgentRunCreateInput) =>
        run(async (): Promise<AgentRun> => {
          const { signal, workspace, ...rest } = input;
          const request = {
            ...rest,
            workspaceId: workspaceIdOf(workspace),
            context:
              rest.context?.type === "continue"
                ? { type: "continue" as const, runId: rest.context.run.id }
                : rest.context,
          };
          // Setup can legitimately take longer than one HTTP request should be
          // held open, so poll it from here and let the server do a final check.
          if (request.waitForSetup) {
            await waitForWorkspaceSetup(request.workspaceId, {
              timeoutMs: request.setupTimeoutMs,
              signal,
            });
          }
          throwIfAborted(signal, "creating the run");
          return trpc.run.create.mutate(
            { ...request, idempotencyKey: request.idempotencyKey ?? crypto.randomUUID() },
            { signal },
          ) as Promise<AgentRun>;
        }),
      list: (ref: WorkspaceRef, listOptions?: AgentRunListOptions) =>
        run(
          async (): Promise<AgentRunListResult> =>
            trpc.run.list.query({
              workspaceId: workspaceIdOf(ref),
              ...listOptions,
            }) as Promise<AgentRunListResult>,
        ),
      get: (ref: RunRef) =>
        run(
          async (): Promise<AgentRun> => trpc.run.get.query(runTargetOf(ref)) as Promise<AgentRun>,
        ),
      messages: (ref: RunRef) =>
        run(async (): Promise<AgentRunMessage[]> => {
          const messages = (await trpc.run.messages.query(runTargetOf(ref))) as Array<
            Omit<AgentRunMessage, "parts"> & { parts?: AgentRunMessage["parts"] }
          >;
          return messages.map((message) => ({ ...message, parts: message.parts ?? [] }));
        }),
      readFile: (ref: RunRef, path: string) =>
        run(async () => {
          const result = await trpc.run.readFile.query({ ...runTargetOf(ref), path });
          return Buffer.from(result?.contentBase64 ?? "", "base64");
        }),
      cancel: (ref: RunRef) => run(async () => trpc.run.cancel.mutate(runTargetOf(ref))),
      respond,
      watch,
      ...runHelpers({ watch, respond }),
    },
    catalog: {
      agentTypes: (input?: { serverOnly?: boolean }): Promise<AgentType[]> =>
        run(async () => {
          const result = await trpc.workspace.listAgentTypes.query(input);
          return result.agentTypes;
        }),
      cloudProviders: (input?: {
        localOnly?: boolean;
        cloudOnly?: boolean;
        sandboxOnly?: boolean;
        nonSandboxOnly?: boolean;
      }): Promise<CloudProvider[]> =>
        run(async () => {
          const result = await trpc.workspace.listCloudProviders.query(input);
          return result.cloudProviders;
        }),
      workspaceOptions: (): Promise<WorkspaceCatalog> =>
        run(async () => trpc.workspace.getWorkspaceCatalog.query()),
    },
    integrations: {
      catalog: () => run(async (): Promise<Integration[]> => trpc.integrations.catalog.query()),
      connections: {
        list: (filter) =>
          run(async (): Promise<Connection[]> => {
            const result = await trpc.integrations.connections.list.query(filter);
            return result.map(toConnection);
          }),
        get: (id) =>
          run(
            async (): Promise<Connection> =>
              toConnection(await trpc.integrations.connections.get.query({ id })),
          ),
        resolve: (references, options) =>
          run(async (): Promise<Connection[]> => {
            const result = await trpc.integrations.connections.resolve.query({
              references,
              ...(options?.repo ? { repo: options.repo } : {}),
            });
            return result.map(toConnection);
          }),
        create: (input) =>
          run(async (): Promise<CreateConnectionResult> => {
            const result = await trpc.integrations.connections.create.mutate(input);
            return result.status !== "pending"
              ? { ...result, connection: toConnection(result.connection) }
              : result;
          }),
        remove: (id) =>
          run(async (): Promise<void> => {
            await trpc.integrations.connections.remove.mutate({ id });
          }),
        setDefault: (id, enabled) =>
          run(async (): Promise<void> => {
            await trpc.integrations.connections.setDefault.mutate({ id, enabled });
          }),
        waitFor: ({
          integration,
          since,
          connectionId,
          timeoutMs = 5 * 60_000,
          intervalMs = 3_000,
        }) =>
          run(async (): Promise<Connection> => {
            const sinceMs = since ? new Date(since).getTime() : 0;
            const deadline = Date.now() + timeoutMs;
            while (Date.now() < deadline) {
              const result = await trpc.integrations.connections.list.query({
                integration,
                kind: "personal",
              });
              const match = result
                .map(toConnection)
                .filter(
                  (c) =>
                    c.status === "connected" &&
                    (connectionId
                      ? c.id === connectionId
                      : new Date(c.connectedAt).getTime() >= sinceMs),
                )
                .sort((a, b) => b.connectedAt.localeCompare(a.connectedAt))[0];
              if (match) return match;
              await new Promise((resolve) => setTimeout(resolve, intervalMs));
            }
            throw new Error(`Timed out waiting for a ${integration} connection`);
          }),
      },
      github: {
        repositories: (connectionId) =>
          run(
            async (): Promise<GitHubRepository[]> =>
              trpc.integrations.github.repositories.query({ connectionId }),
          ),
        branches: (connectionId, owner, repo) =>
          run(
            async (): Promise<GitHubBranch[]> =>
              trpc.integrations.github.branches.query({ connectionId, owner, repo }),
          ),
      },
      google: {
        setup: () => run(async (): Promise<GoogleSetup> => trpc.integrations.google.setup.query()),
      },
      mcp: {
        test: (id) =>
          run(async () => {
            const result = await trpc.integrations.mcp.test.mutate({ id });
            return { ...result, connection: toConnection(result.connection) };
          }),
        update: (input) =>
          run(async () => toConnection(await trpc.integrations.mcp.update.mutate(input))),
        authorize: (id) => run(() => trpc.integrations.mcp.authorize.mutate({ id })),
      },
    },
    bots: {
      acquireLease: (leaseId) => run(() => trpc.bots.acquireLease.mutate({ leaseId })),
      releaseLease: (leaseId) => run(() => trpc.bots.releaseLease.mutate({ leaseId })),
      self: () => run(async (): Promise<SavedBot | null> => trpc.bots.self.query()),
    },
    credentials: {
      list: () =>
        run(async (): Promise<ModelCredential[]> => {
          const result = await trpc.modelCredentials.listMyCredentials.query();
          return result.credentials.map((credential) => ({
            ...credential,
            lastUsedAt: toIso(credential.lastUsedAt),
            oauthExpiresAt: toIso(credential.oauthExpiresAt),
            createdAt: toIso(credential.createdAt)!,
            updatedAt: toIso(credential.updatedAt)!,
          }));
        }),
      listProviders: () =>
        run(async (): Promise<ModelProviderInfo[]> => {
          const result = await trpc.modelCredentials.listProviders.query();
          return result.providers.map((provider) => ({
            id: provider.id,
            name: provider.name,
            logicalProviderKey: provider.logicalProviderKey,
            displayName: provider.displayName,
            authType: provider.authType,
            isRecommended: provider.isRecommended,
          }));
        }),
    },
  };
}
