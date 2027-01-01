import { randomUUID } from "node:crypto";
import { directError, directRunOperations, directRuntime } from "./runs.js";
import { aborted, terminal } from "../runs.js";
import { GittermError } from "../errors.js";
import {
  call,
  createOpencodeClient,
  requestTimeout,
  RuntimeHttpError,
} from "@gitterm/agent-runtime/http";
import type { IntegrationAttemptStatus } from "@opencode/client";
import { createBlaxelDirectProvider } from "./blaxel.js";
import { createBoatDirectProvider } from "./boat.js";
import { createBoxdDirectProvider } from "./boxd.js";
import { createInstaboxDirectProvider } from "./instabox.js";
import { createDaytonaDirectProvider } from "./daytona.js";
import { createE2BDirectProvider } from "./e2b.js";
import { createExeDevDirectProvider } from "./exedev.js";
import { createModalDirectProvider } from "./modal.js";
import { createNamespaceDirectProvider } from "./namespace.js";
import {
  buildDirectProvisioningPlan,
  directModelAuth,
  setupCommandScript,
  shellQuote,
} from "./provisioning.js";
import { createRailwayDirectProvider } from "./railway.js";
import { createVercelDirectProvider } from "./vercel.js";
import type {
  DirectProviderAdapter,
  DirectProviderConfig,
  DirectAuthAttempt,
  DirectAuthAttemptStatus,
  DirectAuthIntegration,
  DirectAuthWaitOptions,
  DirectModelCredential,
  DirectRun,
  DirectRunCreateInput,
  DirectWorkspace,
  DirectWorkspaceCreateInput,
  DirectWorkspaceSetupStatus,
  DirectWorkspaceSetupWaitOptions,
} from "./types.js";

const SETUP_DIR = ".gitterm/setup";

export type DirectGittermClientOptions = {
  provider: DirectProviderAdapter | DirectProviderConfig;
  /** Used for OpenCode runtime requests (provider adapters own their own transports). */
  fetch?: typeof fetch;
};

function resolveProvider(provider: DirectGittermClientOptions["provider"]): DirectProviderAdapter {
  if ("create" in provider) return provider;
  switch (provider.type) {
    case "boat":
      return createBoatDirectProvider(provider);
    case "daytona":
      return createDaytonaDirectProvider(provider);
    case "e2b":
      return createE2BDirectProvider(provider);
    case "exedev":
      return createExeDevDirectProvider(provider);
    case "modal":
      return createModalDirectProvider(provider);
    case "blaxel":
      return createBlaxelDirectProvider(provider);
    case "namespace":
      return createNamespaceDirectProvider(provider);
    case "boxd":
      return createBoxdDirectProvider(provider);
    case "instabox":
      return createInstaboxDirectProvider(provider);
    case "railway":
      return createRailwayDirectProvider(provider);
    case "vercel":
      return createVercelDirectProvider(provider);
  }
}

function authStatus(status: IntegrationAttemptStatus): DirectAuthAttemptStatus {
  const common = {
    createdAt: Number(status.time.created),
    expiresAt: Number(status.time.expires),
  };
  if (status.status === "failed") return { status: "failed", message: status.message, ...common };
  return { status: status.status, ...common };
}

function pollTiming(
  wait: { timeoutMs?: number; pollIntervalMs?: number },
  fallbackTimeoutMs: number,
) {
  const timeoutMs = wait.timeoutMs ?? fallbackTimeoutMs;
  const pollIntervalMs = wait.pollIntervalMs ?? 1_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error("timeoutMs must be a finite, non-negative number");
  }
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs < 0) {
    throw new Error("pollIntervalMs must be a finite, non-negative number");
  }
  return { timeoutMs, pollIntervalMs };
}

function validateEnvironmentVariables(values: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(values)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error(`Invalid environment variable name: ${key}`);
    }
    if (
      key === "OPENCODE_PASSWORD" ||
      key === "OPENCODE_SERVER_PASSWORD" ||
      key === "OPENCODE_SERVER_USERNAME" ||
      key === "GITTERM_DIRECT_PROVIDER"
    ) {
      throw new Error(`Environment variable ${key} is managed by Gitterm`);
    }
  }
  return values;
}

function setupRunner(commands: string[]): string {
  const body = Buffer.from(setupCommandScript(commands)).toString("base64");
  return [
    "set -u",
    `SETUP_DIR=${shellQuote(SETUP_DIR)}`,
    'mkdir -p "$SETUP_DIR"',
    'if [ -d .git/info ]; then grep -qxF "/.gitterm/" .git/info/exclude 2>/dev/null || printf "/.gitterm/\\n" >> .git/info/exclude; fi',
    'printf "waiting\\n" > "$SETUP_DIR/state"',
    `printf %s ${shellQuote(body)} | base64 -d > "$SETUP_DIR/script.sh"`,
    'chmod 700 "$SETUP_DIR/script.sh"',
    'date -u +%Y-%m-%dT%H:%M:%SZ > "$SETUP_DIR/started-at"',
    'printf "running\\n" > "$SETUP_DIR/state"',
    'bash -e "$SETUP_DIR/script.sh" > "$SETUP_DIR/setup.log" 2>&1',
    "code=$?",
    'printf "%s\\n" "$code" > "$SETUP_DIR/exit-code"',
    'date -u +%Y-%m-%dT%H:%M:%SZ > "$SETUP_DIR/finished-at"',
    'if [ "$code" -eq 0 ]; then printf "succeeded\\n" > "$SETUP_DIR/state"; else printf "failed\\n" > "$SETUP_DIR/state"; fi',
    "exit $code",
  ].join("\n");
}

export function createDirectGittermClient(options: DirectGittermClientOptions) {
  const provider = resolveProvider(options.provider);
  const opencode = (workspace: DirectWorkspace) =>
    createOpencodeClient({
      url: workspace.runtime.url,
      password: workspace.runtime.password ?? null,
      headers: workspace.runtime.headers,
      fetch: options.fetch,
    });
  const location = (workspace: DirectWorkspace) => ({ directory: workspace.runtime.directory });
  /** Runs one OpenCode request with the default timeout, mapping failures onto GittermError codes. */
  async function request<T>(operation: (requestOptions: { signal: AbortSignal }) => Promise<T>) {
    try {
      return await call(operation(requestTimeout()));
    } catch (error) {
      throw directError(error);
    }
  }

  function assertWorkspace(workspace: DirectWorkspace) {
    if (workspace.provider !== provider.name) {
      throw new GittermError(
        "BAD_REQUEST",
        `Workspace belongs to ${workspace.provider}, not ${provider.name}`,
      );
    }
  }

  function assertAuthAttempt(attempt: DirectAuthAttempt, workspace: DirectWorkspace) {
    assertWorkspace(workspace);
    if (attempt.workspaceId !== workspace.id) {
      throw new Error(
        `OAuth attempt belongs to workspace ${attempt.workspaceId}, not ${workspace.id}`,
      );
    }
  }

  async function getAuthStatus(
    attempt: DirectAuthAttempt,
    workspace: DirectWorkspace,
  ): Promise<DirectAuthAttemptStatus> {
    assertAuthAttempt(attempt, workspace);
    const result = await request((requestOptions) =>
      opencode(workspace).integration.oauth.status(
        {
          integrationID: attempt.integrationId,
          attemptID: attempt.id,
          location: location(workspace),
        },
        requestOptions,
      ),
    );
    return authStatus(result.data);
  }

  async function startPty(workspace: DirectWorkspace, command: string, title: string) {
    return request((requestOptions) =>
      opencode(workspace).pty.create(
        {
          location: location(workspace),
          command: "bash",
          args: ["-lc", command],
          cwd: workspace.runtime.directory,
          title,
        },
        requestOptions,
      ),
    );
  }

  async function setupFile(workspace: DirectWorkspace, name: string): Promise<string | null> {
    try {
      const bytes = await call(
        opencode(workspace).file.read(
          { path: `${SETUP_DIR}/${name}`, location: location(workspace) },
          requestTimeout(),
        ),
      );
      return new TextDecoder().decode(bytes).trim();
    } catch (error) {
      if (error instanceof RuntimeHttpError && error.status === 404) return null;
      throw directError(error);
    }
  }

  async function getSetupStatus(workspace: DirectWorkspace): Promise<DirectWorkspaceSetupStatus> {
    assertWorkspace(workspace);
    if (workspace.setup === "not_requested") {
      return {
        status: "not_requested",
        exitCode: null,
        startedAt: null,
        finishedAt: null,
        log: null,
      };
    }
    if (workspace.setup === "before_agent_complete") {
      return {
        status: "succeeded",
        exitCode: 0,
        startedAt: null,
        finishedAt: null,
        log: null,
      };
    }
    const [state, exitCode, startedAt, finishedAt, log] = await Promise.all([
      setupFile(workspace, "state"),
      setupFile(workspace, "exit-code"),
      setupFile(workspace, "started-at"),
      setupFile(workspace, "finished-at"),
      setupFile(workspace, "setup.log"),
    ]);
    const status = ["waiting", "running", "succeeded", "failed"].includes(state ?? "")
      ? (state as DirectWorkspaceSetupStatus["status"])
      : "waiting";
    return {
      status,
      exitCode: exitCode != null && Number.isInteger(Number(exitCode)) ? Number(exitCode) : null,
      startedAt,
      finishedAt,
      log: log?.slice(-50_000) ?? null,
    };
  }

  return {
    provider: { name: provider.name, capabilities: provider.capabilities },
    auth: {
      async setCredential(
        workspace: DirectWorkspace,
        credential: DirectModelCredential,
      ): Promise<void> {
        assertWorkspace(workspace);
        const providerName = credential.providerName.trim();
        if (!providerName) {
          throw new Error("Model credential providerName is required");
        }
        if (credential.source !== "apiKey")
          throw new GittermError(
            "BAD_REQUEST",
            "Use connectOAuth() for OAuth credential rotation, or inject an OAuth bundle when creating the workspace",
          );
        directModelAuth(credential);
        await request((requestOptions) =>
          opencode(workspace).integration.connect.key(
            { integrationID: providerName, key: credential.apiKey, location: location(workspace) },
            requestOptions,
          ),
        );
      },
      async list(workspace: DirectWorkspace): Promise<DirectAuthIntegration[]> {
        assertWorkspace(workspace);
        const result = await request((requestOptions) =>
          opencode(workspace).integration.list({ location: location(workspace) }, requestOptions),
        );
        return result.data;
      },
      async get(workspace: DirectWorkspace, integrationId: string): Promise<DirectAuthIntegration> {
        assertWorkspace(workspace);
        const result = await request((requestOptions) =>
          opencode(workspace).integration.get(
            { integrationID: integrationId, location: location(workspace) },
            requestOptions,
          ),
        );
        return result.data;
      },
      async connectKey(input: {
        workspace: DirectWorkspace;
        integrationId: string;
        key: string;
        label?: string;
      }): Promise<void> {
        assertWorkspace(input.workspace);
        await request((requestOptions) =>
          opencode(input.workspace).integration.connect.key(
            {
              integrationID: input.integrationId,
              key: input.key,
              label: input.label,
              location: location(input.workspace),
            },
            requestOptions,
          ),
        );
      },
      async connectOAuth(input: {
        workspace: DirectWorkspace;
        integrationId: string;
        methodId: string;
        inputs?: Record<string, string>;
        label?: string;
      }): Promise<DirectAuthAttempt> {
        assertWorkspace(input.workspace);
        const result = await request((requestOptions) =>
          opencode(input.workspace).integration.oauth.connect(
            {
              integrationID: input.integrationId,
              methodID: input.methodId,
              answer: input.inputs,
              label: input.label,
              location: location(input.workspace),
            },
            requestOptions,
          ),
        );
        const attempt = result.data;
        return {
          id: attempt.attemptID,
          workspaceId: input.workspace.id,
          integrationId: input.integrationId,
          url: attempt.url,
          instructions: attempt.instructions,
          mode: attempt.mode,
          createdAt: Number(attempt.time.created),
          expiresAt: Number(attempt.time.expires),
        };
      },
      async status(
        attempt: DirectAuthAttempt,
        workspace: DirectWorkspace,
      ): Promise<DirectAuthAttemptStatus> {
        return getAuthStatus(attempt, workspace);
      },
      async complete(
        attempt: DirectAuthAttempt,
        workspace: DirectWorkspace,
        code: string,
      ): Promise<void> {
        assertAuthAttempt(attempt, workspace);
        if (attempt.mode !== "code")
          throw new Error("Only code-based OAuth attempts are completed manually");
        if (!code.trim()) throw new Error("OAuth authorization code is required");
        await request((requestOptions) =>
          opencode(workspace).integration.oauth.complete(
            {
              integrationID: attempt.integrationId,
              attemptID: attempt.id,
              code,
              location: location(workspace),
            },
            requestOptions,
          ),
        );
      },
      async wait(
        attempt: DirectAuthAttempt,
        workspace: DirectWorkspace,
        wait: DirectAuthWaitOptions = {},
      ): Promise<DirectAuthAttemptStatus> {
        assertAuthAttempt(attempt, workspace);
        const { timeoutMs, pollIntervalMs } = pollTiming(
          wait,
          Math.max(0, attempt.expiresAt - Date.now()),
        );
        const deadline = Date.now() + timeoutMs;
        while (Date.now() <= deadline) {
          const status = await getAuthStatus(attempt, workspace);
          if (status.status === "complete") return status;
          if (status.status === "failed") throw new Error(status.message);
          if (status.status === "expired") throw new Error("OAuth attempt expired");
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await new Promise((resolve) => setTimeout(resolve, Math.min(pollIntervalMs, remaining)));
        }
        throw new Error(`OAuth attempt timed out after ${timeoutMs}ms`);
      },
      async cancel(attempt: DirectAuthAttempt, workspace: DirectWorkspace): Promise<void> {
        assertAuthAttempt(attempt, workspace);
        await request((requestOptions) =>
          opencode(workspace).integration.oauth.cancel(
            {
              integrationID: attempt.integrationId,
              attemptID: attempt.id,
              location: location(workspace),
            },
            requestOptions,
          ),
        );
      },
    },
    workspaces: {
      async create(input: DirectWorkspaceCreateInput = {}): Promise<DirectWorkspace> {
        const lifecycle = input.lifecycle ?? provider.capabilities.recommendedLifecycle;
        if (lifecycle === "persistent" && provider.capabilities.persistence === "unsupported") {
          throw new Error(`${provider.name} does not support persistent direct workspaces`);
        }
        const id = input.id ?? randomUUID();
        const password = randomUUID();
        validateEnvironmentVariables(input.environmentVariables ?? {});
        const provisioning = buildDirectProvisioningPlan({ ...input, id, lifecycle, password });
        const created = await provider.create({ ...input, id, lifecycle, password, provisioning });
        const workspace: DirectWorkspace = {
          id,
          provider: provider.name,
          externalId: created.externalId,
          status: "running",
          lifecycle,
          runtime: created.runtime,
          setup: provisioning.setup.afterAgent.length
            ? "after_agent"
            : provisioning.setup.beforeAgent.length
              ? "before_agent_complete"
              : "not_requested",
          createdAt: new Date().toISOString(),
        };
        if (provisioning.setup.afterAgent.length) {
          try {
            await startPty(workspace, setupRunner(provisioning.setup.afterAgent), "Gitterm setup");
          } catch (error) {
            await provider.terminate(workspace).catch(() => undefined);
            throw error;
          }
        }
        return workspace;
      },
      async status(workspace: DirectWorkspace): Promise<DirectWorkspace> {
        assertWorkspace(workspace);
        return { ...workspace, status: await provider.status(workspace) };
      },
      async pause(workspace: DirectWorkspace): Promise<DirectWorkspace> {
        assertWorkspace(workspace);
        if (!provider.pause) throw new Error(`${provider.name} does not support pause`);
        if (
          workspace.lifecycle === "ephemeral" &&
          provider.capabilities.ephemeralPause !== "stateful"
        ) {
          throw new Error(
            `${provider.name} cannot pause an ephemeral workspace without losing state`,
          );
        }
        await provider.pause(workspace);
        return { ...workspace, status: "paused" };
      },
      async resume(workspace: DirectWorkspace): Promise<DirectWorkspace> {
        assertWorkspace(workspace);
        if (!provider.resume) throw new Error(`${provider.name} does not support resume`);
        const runtime = await provider.resume(workspace);
        return {
          ...workspace,
          status: "running",
          runtime: { ...workspace.runtime, ...runtime },
        };
      },
      async terminate(workspace: DirectWorkspace): Promise<DirectWorkspace> {
        assertWorkspace(workspace);
        await provider.terminate(workspace);
        return { ...workspace, status: "terminated" };
      },
      async keepAlive(workspace: DirectWorkspace, timeoutMs: number): Promise<void> {
        assertWorkspace(workspace);
        if (!provider.keepAlive) throw new Error(`${provider.name} does not support keep-alive`);
        await provider.keepAlive(workspace, timeoutMs);
      },
      setupStatus: getSetupStatus,
      async waitForSetup(
        workspace: DirectWorkspace,
        wait: DirectWorkspaceSetupWaitOptions = {},
      ): Promise<DirectWorkspaceSetupStatus> {
        const { timeoutMs, pollIntervalMs } = pollTiming(wait, 10 * 60_000);
        const deadline = Date.now() + timeoutMs;
        while (true) {
          const status = await getSetupStatus(workspace);
          if (status.status === "not_requested" || status.status === "succeeded") return status;
          if (status.status === "failed") {
            throw new Error(
              `Workspace setup failed${status.exitCode == null ? "" : ` with exit code ${status.exitCode}`}${status.log ? `\n${status.log}` : ""}`,
            );
          }
          if (Date.now() >= deadline) {
            throw new Error(`Workspace setup timed out after ${timeoutMs}ms`);
          }
          await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
        }
      },
    },
    runs: {
      ...directRunOperations(assertWorkspace, options.fetch),
      async create(input: DirectRunCreateInput): Promise<DirectRun> {
        assertWorkspace(input.workspace);
        aborted(input.signal);
        if (input.workspace.status !== "running")
          throw new GittermError(
            "WORKSPACE_NOT_RUNNING",
            "Resume the workspace before creating a run",
          );
        if (!input.prompt.trim()) throw new GittermError("BAD_REQUEST", "Prompt is required");
        if (input.model && !/^[^/]+\/.+$/.test(input.model))
          throw new GittermError("BAD_REQUEST", "Model must use provider/model format");
        if (input.waitForSetup) {
          const deadline = Date.now() + (input.setupTimeoutMs ?? 10 * 60_000);
          while (true) {
            aborted(input.signal);
            const status = await getSetupStatus(input.workspace);
            if (status.status === "succeeded" || status.status === "not_requested") break;
            if (status.status === "failed")
              throw new GittermError("BAD_REQUEST", `Workspace setup failed: ${status.log ?? ""}`);
            if (Date.now() >= deadline)
              throw new GittermError("TIMEOUT", "Workspace setup timed out");
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }
        const runtime = directRuntime(input.workspace, options.fetch);
        const previous = input.context?.type === "continue" ? input.context.run : undefined;
        if (
          previous &&
          (previous.workspaceId !== input.workspace.id || !terminal(previous.status))
        ) {
          throw new GittermError("CONFLICT", "Continue a terminal run from the same workspace");
        }
        let sessionId = previous?.sessionId;
        let title = input.title ?? "Agent run";
        const now = new Date().toISOString();
        const messageId = `msg_${randomUUID().replaceAll("-", "")}`;
        try {
          aborted(input.signal);
          if (!sessionId) {
            const session = await runtime.createSession(input);
            sessionId = session.id;
            title = session.title;
          }
          aborted(input.signal);
          await runtime.prompt({
            sessionId,
            messageId,
            prompt: input.prompt,
            agent: input.agent,
            model: input.model,
          });
          return {
            id: randomUUID(),
            workspaceId: input.workspace.id,
            workspace: input.workspace,
            sessionId,
            messageId,
            title,
            status: "running",
            error: null,
            finalText: null,
            pendingInputs: [],
            subagents: [],
            context: previous ? { type: "continued", runId: previous.id } : { type: "isolated" },
            createdAt: now,
            submittedAt: now,
            completedAt: null,
          };
        } catch (error) {
          if (sessionId && !previous) await runtime.deleteSession(sessionId).catch(() => {});
          throw directError(error);
        }
      },
    },
  };
}

export type DirectGittermClient = ReturnType<typeof createDirectGittermClient>;
