import { randomBytes } from "node:crypto";
import type { Sandbox } from "@vercel/sandbox";
import {
  classifyFailure,
  discardFailedCreate,
  SANDBOX_PROVIDER_PROFILES,
  sandboxHandles,
  SandboxProviderError,
  terminated,
  validateLifetime,
  validatePort,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";
import { AGENT_PORT_LABEL } from "./workspace";

let sdk: typeof import("@vercel/sandbox") | undefined;
let sdkPromise: Promise<typeof import("@vercel/sandbox")> | undefined;
const loadSdk = () => (sdkPromise ??= import("@vercel/sandbox").then((m) => (sdk = m)));

const profile = SANDBOX_PROVIDER_PROFILES.vercel;
const failure = (error: unknown, action: string) => classifyFailure("Vercel", error, action);
type VercelSandbox = Awaited<ReturnType<typeof Sandbox.get>>;

const exposed = (sandbox: VercelSandbox) => sandbox.routes.map((route) => route.port);

/** The session refused the request: it has ended, or is stopping or being saved. */
const sessionEnded = (error: unknown) =>
  Boolean(
    sdk &&
    error instanceof sdk.APIError &&
    (error.response.status === 404 ||
      error.response.status === 410 ||
      ["sandbox_stopping", "sandbox_snapshotting"].includes(
        (error.json as { error?: { code?: string } } | undefined)?.error?.code ?? "",
      )),
  );

/** Vercel accepts at most five tags; ownership tags are kept first. */
const TAG_PRIORITY = [
  "gitterm_account",
  "gitterm_workload",
  "gitterm_workspace",
  "gitterm_user",
  "gitterm_name",
  "gitterm_purpose",
  "gitterm_session",
];
function limitTags(labels: Record<string, string>): Record<string, string> {
  const rank = (key: string) => TAG_PRIORITY.indexOf(key) + 1 || 99;
  const keys = Object.keys(labels).toSorted((a, b) => rank(a) - rank(b));
  return Object.fromEntries(keys.slice(0, 5).map((key) => [key, labels[key]!]));
}

type Summary = {
  name: string;
  status: string;
  persistent: boolean;
  tags?: Record<string, string>;
  createdAt: number;
  timeout?: number;
};

function summaryInfo(summary: Summary): SandboxProviderInfo {
  return {
    id: summary.name,
    state: state(summary.status, summary.persistent),
    labels: summary.tags ?? {},
    startedAt: new Date(summary.createdAt).toISOString(),
    // Without persistence the provider ends the sandbox at its timeout.
    expiresAt:
      !summary.persistent && summary.timeout
        ? new Date(summary.createdAt + summary.timeout).toISOString()
        : null,
    ...(summary.status === "failed" ? { stopped: { reason: "error" as const } } : {}),
  };
}

/** A stopped sandbox without persistence has discarded its files: for us it is gone. */
function state(status: string, persistent: boolean): SandboxProviderInfo["state"] {
  if (status === "running") return "running";
  if (status === "pending" || status === "snapshotting") return "pending";
  if ((status === "stopping" || status === "stopped") && persistent) return "paused";
  return "terminated";
}

/**
 * Vercel Sandbox on its Node runtime (no coding agent). The provider stops the sandbox at
 * `timeout`; without persistence a stopped sandbox is gone. Port URLs are public.
 */
export function createVercelSandboxTransport(config: {
  apiKey: string;
  teamId: string;
  projectId: string;
  runtime?: "node26" | "node24" | "node22" | "python3.13";
  /** Used when no machine profile is given. */
  vcpus?: number;
  /** A snapshot every sandbox starts from, unless the create call names another. */
  snapshot?: string;
}): SandboxTransport {
  if (!config.apiKey?.trim()) throw new SandboxProviderError("auth", "Vercel token is empty.");
  if (!config.teamId?.trim() || !config.projectId?.trim())
    throw new Error("Vercel sandboxes need teamId and projectId");
  const credentials = { token: config.apiKey, teamId: config.teamId, projectId: config.projectId };

  const infoFrom = (sandbox: VercelSandbox): SandboxProviderInfo =>
    summaryInfo({
      name: sandbox.name,
      status: sandbox.status,
      persistent: sandbox.persistent,
      tags: sandbox.tags,
      createdAt: sandbox.createdAt.getTime(),
      timeout: sandbox.timeout,
    });
  const get = async (id: string) => {
    try {
      const { Sandbox } = await loadSdk();
      return await Sandbox.get({ ...credentials, name: id });
    } catch (error) {
      throw failure(error, "read the sandbox");
    }
  };
  const running = async (id: string) => {
    const sandbox = await get(id);
    if (sandbox.status !== "running")
      throw new SandboxProviderError("not_found", `The Vercel sandbox is ${sandbox.status}.`);
    return sandbox;
  };
  // Work goes through `currentSession()`. The same methods on the sandbox itself start a stopped
  // one again, so a remembered handle would undo a pause made elsewhere.
  const sandboxes = sandboxHandles(running);

  async function writeFiles(
    id: string,
    files: Array<{ path: string; data: Uint8Array }>,
    action: string,
  ) {
    if (!files.length) return;
    const contents = files.map(({ path, data }) => ({ path, content: Buffer.from(data) }));
    try {
      await sandboxes.use(
        id,
        (sandbox) => sandbox.currentSession().writeFiles(contents),
        sessionEnded,
      );
    } catch (error) {
      throw failure(error, action);
    }
  }

  return {
    provider: "vercel",
    ...profile,

    async create(input) {
      validateLifetime(input.timeoutMs, profile.capabilities.maxLifetimeMs);
      const kill = (input.onTimeout ?? "kill") === "kill";
      const name = `gitterm-sbx-${randomBytes(6).toString("hex")}`;
      const snapshot = input.snapshot ?? config.snapshot;
      const vcpus = input.machine?.vcpus ? Number(input.machine.vcpus) : config.vcpus;
      const runtime =
        (input.machine?.runtime as typeof config.runtime) ?? config.runtime ?? "node24";
      const agentPort = Number(input.labels[AGENT_PORT_LABEL]);
      let sandbox: VercelSandbox;
      try {
        const { Sandbox } = await loadSdk();
        sandbox = await Sandbox.create({
          ...credentials,
          name,
          // Exposed from the start, so opening the agent's preview needs no request.
          ...(agentPort > 0 && agentPort < 65_536 ? { ports: [agentPort] } : {}),
          ...(snapshot
            ? { source: { type: "snapshot" as const, snapshotId: snapshot } }
            : input.template
              ? { image: input.template }
              : { runtime }),
          timeout: input.timeoutMs,
          // Managed sandboxes pause (stop with a snapshot) when idle; direct ones are discarded.
          // Only the latest of those snapshots is kept.
          persistent: !kill,
          ...(kill ? {} : { keepLastSnapshots: { count: 1 } }),
          ...(input.env ? { env: input.env } : {}),
          tags: limitTags(input.labels),
          ...(vcpus ? { resources: { vcpus } } : {}),
        });
      } catch (error) {
        throw failure(error, "create a sandbox");
      }
      try {
        const check = await sandbox.runCommand("true");
        if (check.exitCode !== 0) throw new Error("sandbox did not run a command");
        if (sandbox.status === "running") sandboxes.hold(sandbox.name, sandbox);
        return infoFrom(sandbox);
      } catch (error) {
        return discardFailedCreate(
          () => sandbox.delete(),
          sandbox.name,
          failure(error, "prepare the sandbox"),
        );
      }
    },

    async info(id) {
      try {
        const { Sandbox } = await loadSdk();
        const current = infoFrom(await Sandbox.get({ ...credentials, name: id }));
        if (current.state !== "running") sandboxes.drop(id);
        return current;
      } catch (error) {
        const classified = failure(error, "read the sandbox");
        if (classified.code === "not_found") {
          sandboxes.drop(id);
          return terminated(id);
        }
        throw classified;
      }
    },

    async list(labels) {
      // The API filters on a single tag; the rest are checked here.
      const [first] = Object.entries(labels);
      try {
        const { Sandbox } = await loadSdk();
        const pages = await Sandbox.list({
          ...credentials,
          ...(first ? { tags: { [first[0]]: first[1] } as { gitterm_account: string } } : {}),
        });
        const items: SandboxProviderInfo[] = [];
        for await (const summary of pages as unknown as AsyncIterable<Summary>) {
          const info = summaryInfo(summary);
          if (
            Object.entries(labels).every(([key, value]) => info.labels[key] === value) &&
            info.state !== "terminated"
          )
            items.push(info);
          if (items.length >= 500) break;
        }
        return items;
      } catch (error) {
        throw failure(error, "list sandboxes");
      }
    },

    async destroy(id) {
      try {
        const { Sandbox } = await loadSdk();
        await sandboxes.changing(id, async () =>
          (await Sandbox.get({ ...credentials, name: id })).delete(),
        );
      } catch (error) {
        const classified = failure(error, "delete the sandbox");
        if (classified.code !== "not_found") throw classified;
      }
    },

    async pause(id) {
      try {
        await sandboxes.changing(id, async () => (await get(id)).stop());
      } catch (error) {
        throw failure(error, "stop the sandbox");
      }
    },

    async resume(id) {
      try {
        const { Sandbox } = await loadSdk();
        let fromDisk = false;
        await sandboxes.changing(id, () =>
          Sandbox.get({
            ...credentials,
            name: id,
            resume: true,
            onResume: async (sandbox) => {
              fromDisk = Boolean(sandbox.sourceSnapshotId);
            },
          }),
        );
        if (fromDisk) return { fromDisk };
      } catch (error) {
        if (
          sdk &&
          error instanceof sdk.APIError &&
          error.response.status === 410 &&
          error.json?.error?.code === "snapshot_not_found"
        ) {
          throw new SandboxProviderError(
            "disk_unavailable",
            "Vercel's saved workspace snapshot is no longer available.",
          );
        }
        throw failure(error, "resume the sandbox");
      }
    },

    async keepAlive(id, timeoutMs) {
      try {
        await (await get(id)).update({ timeout: timeoutMs });
      } catch (error) {
        throw failure(error, "extend the sandbox timeout");
      }
    },

    async run(id, command, options = {}) {
      try {
        // Never repeated in a new session: the SDK resends a request whose connection broke, so
        // even a "session ended" answer doesn't prove the command didn't start.
        const result = await sandboxes.use(id, (sandbox) =>
          sandbox.currentSession().runCommand({
            cmd: "bash",
            args: ["-c", command],
            cwd: options.cwd,
            env: options.env,
            signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
          }),
        );
        return {
          exitCode: result.exitCode,
          stdout: await result.stdout(),
          stderr: await result.stderr(),
        };
      } catch (error) {
        // `use` already reported a sandbox that is gone or paused: this one runs in a new session.
        if (sessionEnded(error))
          throw new SandboxProviderError(
            "provider",
            "The Vercel sandbox's session ended before the command finished. Run it again.",
          );
        throw failure(error, "run a command");
      }
    },

    writeFile: (id, path, data) => writeFiles(id, [{ path, data }], "upload a file"),
    writeFiles: (id, files) => writeFiles(id, files, "upload files"),

    async readFile(id, path) {
      let data: Buffer | null;
      try {
        data = await sandboxes.use(
          id,
          (sandbox) => sandbox.currentSession().readFileToBuffer({ path }),
          sessionEnded,
        );
      } catch (error) {
        throw failure(error, "download a file");
      }
      if (!data) throw new SandboxProviderError("not_found", `No file at ${path} in the sandbox.`);
      return new Uint8Array(data);
    },

    async preview(id, port) {
      validatePort(port);
      try {
        let sandbox = await sandboxes.remembered(id);
        if (!sandbox || !exposed(sandbox).includes(port)) {
          // Ports are exposed on demand (up to 15 per sandbox). The update replaces the whole
          // list, so start from the current one: another process may have exposed a port.
          sandbox = await sandboxes.fresh(id);
          const ports = exposed(sandbox);
          if (!ports.includes(port)) await sandbox.update({ ports: [...ports, port] });
        }
        return { url: sandbox.domain(port), headers: {} };
      } catch (error) {
        sandboxes.drop(id);
        throw failure(error, "expose the port");
      }
    },

    snapshots: {
      // Vercel stops the sandbox to snapshot it (capabilities.snapshots is `stops`).
      async create(id) {
        try {
          // Kept until deleted, like the other providers' snapshots.
          return (
            await sandboxes.changing(id, async () =>
              (await running(id)).snapshot({ expiration: 0 }),
            )
          ).snapshotId;
        } catch (error) {
          throw failure(error, "snapshot the sandbox");
        }
      },
      async delete(snapshotId) {
        try {
          const { Snapshot } = await loadSdk();
          await (await Snapshot.get({ ...credentials, snapshotId })).delete();
        } catch (error) {
          const classified = failure(error, "delete the snapshot");
          if (classified.code !== "not_found") throw classified;
        }
      },
    },
  };
}
