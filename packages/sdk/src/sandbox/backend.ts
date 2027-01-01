import {
  accountHash,
  GITTERM_PREVIEW_PROVIDERS,
  SANDBOX_PROVIDER_PROFILES,
  SandboxProviderError,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "@gitterm/agent-runtime/sandbox/types";
import type { GittermClient } from "../client.js";
import { GittermError } from "../errors.js";
import { findMachine } from "@gitterm/schema/machines";
import { formatAgentActivity } from "@gitterm/schema/sandbox-name";
import type { ManagedSandbox } from "../types.js";
import { ACCOUNT_DEFAULT } from "../project.js";
import { mapLimit } from "./source.js";
import { SANDBOX_PROVIDER_NAMES } from "./types.js";
import type {
  SandboxCapabilities,
  SandboxCommandResult,
  SandboxPreviewAccess,
  SandboxProviderKey,
} from "./types.js";

/** `managed`: billed to a Gitterm account. `direct`: your own provider account and credentials. */
export type SandboxMode = "managed" | "direct";
export type SandboxProvider = SandboxProviderKey;

/** Who owns and pays for a sandbox. Part of every reference; never inferred. */
export type SandboxIdentity = { mode: SandboxMode; provider: SandboxProvider; account: string };
export type SandboxRef = SandboxIdentity & { id: string };
/** `deleting`: terminated in Gitterm, provider deletion not yet confirmed (managed only). */
export type SandboxState = "pending" | "running" | "paused" | "deleting" | "terminated";

export type SandboxInfo = SandboxRef & {
  macOS?: boolean;
  state: SandboxState;
  name: string | null;
  createdAt: string | null;
  /** When the sandbox is deleted regardless of activity, if anything enforces that. */
  expiresAt: string | null;
  labels: Record<string, string>;
};

export type SandboxCreateRequest = {
  machine?: string;
  /** A name given by the caller. Managed accounts lock it against agent renames. */
  name?: string;
  /** What it is created for; names it when `name` is absent, without locking. */
  activity?: string;
  lifetimeMs: number;
  labels: Record<string, string>;
  publicPreviews: boolean;
  /** Start from this snapshot instead of the account's image. */
  snapshot?: string;
};

export type SandboxRenameInput = { name?: string; activity?: string };

/** Provider snapshots of a sandbox's disk. Stored in, and billed to, the provider account. */
export type SandboxSnapshotSupport = {
  /** What saving does to the sandbox: `pauses` it briefly, or `stops` it for good (Vercel). */
  effect: "pauses" | "stops";
  /** Returns the id new sandboxes start from. */
  create(id: string, name: string): Promise<string>;
  delete(snapshotId: string): Promise<void>;
  /** The machine it starts on, where the account knows: a key, or `ACCOUNT_DEFAULT`. */
  machine?(snapshotId: string): Promise<string | undefined>;
};

/** The primitives a provider account offers. Jobs, sync, and artifacts are built on these. */
export interface SandboxBackend {
  readonly identity: SandboxIdentity;
  /** Home directory of the command user in the sandbox. */
  readonly home: string;
  readonly capabilities: SandboxCapabilities;
  create(input: SandboxCreateRequest): Promise<SandboxInfo>;
  /** Returns `terminated` for a sandbox that no longer exists in this account. */
  get(id: string): Promise<SandboxInfo>;
  list(): Promise<SandboxInfo[]>;
  /** Confirms the account's credential works, without changing anything in the account. */
  check(): Promise<void>;
  destroy(id: string): Promise<void>;
  /** Managed sandboxes also pause when idle; direct ones only on request. */
  pause?(id: string): Promise<void>;
  resume?(id: string): Promise<void>;
  /** Managed only. `activity` names it after the agent's activity; `name` is used as given. */
  rename?(id: string, input: SandboxRenameInput): Promise<SandboxInfo & { applied?: boolean }>;
  run(
    id: string,
    command: string,
    options?: {
      cwd?: string;
      timeoutMs?: number;
      env?: Record<string, string>;
      jobTimeoutSeconds?: number;
    },
  ): Promise<SandboxCommandResult>;
  writeFile(id: string, path: string, data: Uint8Array): Promise<void>;
  readFile(id: string, path: string): Promise<Uint8Array>;
  /**
   * `gittermUrl` is set when Gitterm serves the preview: open to anyone if `public`, else
   * only to the owner signed in to Gitterm. `url` and `headers` reach the provider directly.
   */
  preview(
    id: string,
    port: number,
    options?: { public?: boolean },
  ): Promise<SandboxPreviewAccess & { gittermUrl?: string }>;
  /**
   * Pushes job completions as they happen, where the backend can (Gitterm sandboxes on
   * gitterm.dev). Without it, callers learn a job finished by reading it. Returns a stop function.
   */
  onJobFinished?(listener: (event: { sandboxId: string; jobId: string }) => void): () => void;
  /** Present on direct accounts whose provider can snapshot a sandbox. */
  snapshots?: SandboxSnapshotSupport;
}

/** What a managed account offers: Gitterm serves previews of some providers itself. */
export function managedCapabilities(provider: SandboxProvider): SandboxCapabilities {
  const { capabilities } = SANDBOX_PROVIDER_PROFILES[provider];
  return GITTERM_PREVIEW_PROVIDERS.includes(provider)
    ? { ...capabilities, previews: "either" }
    : capabilities;
}

export class SandboxAccountError extends GittermError {
  constructor(message: string) {
    super("FORBIDDEN", message);
    this.name = "SandboxAccountError";
  }
}

const ACCOUNT_LABEL = "gitterm_account";
const WORKLOAD_LABEL = "gitterm_workload";
const NAME_LABEL = "gitterm_name";

export function validateAccountName(name: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/.test(name))
    throw new Error(`Invalid sandbox account name: ${JSON.stringify(name)}`);
  return name;
}

/** How long a direct sandbox stays verified as this account's and running. */
const VERIFIED_MS = 60_000;

const gone = (id: string) =>
  new SandboxProviderError("not_found", `Sandbox ${id} no longer exists.`);

/**
 * A provider account you own. Its credential stays in this process and goes only to the
 * provider. No Gitterm login, server, or credits are involved. Use `createSandboxBackend`.
 * @internal
 */
export function createDirectSandboxBackend(options: {
  account: string;
  transport: SandboxTransport;
  /** Required for providers that never delete an abandoned sandbox on their own. */
  allowUnboundedLifetime?: boolean;
  /** The provider's options for the machine to use, when the account's settings choose none. */
  machine?: Record<string, unknown>;
  /** A machine by its standard name, such as `large`, or undefined when the provider has none. */
  namedMachine?: (
    name: string,
  ) => { transport: SandboxTransport; machine: Record<string, unknown> } | undefined;
}): SandboxBackend {
  const account = validateAccountName(options.account);
  const { transport } = options;
  const identity: SandboxIdentity = { mode: "direct", provider: transport.provider, account };

  const toInfo = (info: SandboxProviderInfo): SandboxInfo => ({
    ...identity,
    id: info.id,
    macOS:
      (transport.provider === "daytona" || transport.provider === "instabox") &&
      info.id.startsWith("mac-"),
    state: info.state,
    name: info.labels[NAME_LABEL] ?? null,
    createdAt: info.startedAt,
    expiresAt: info.expiresAt,
    labels: info.labels,
  });

  // Providers without labels report a hash of the account encoded in the sandbox name.
  const ownedByAccount = (info: SandboxProviderInfo) =>
    info.labels[ACCOUNT_LABEL] === account ||
    info.labels.gitterm_account_hash === accountHash(account);

  // Sandboxes the provider last reported as this account's and running, so a burst of calls
  // doesn't ask again before each one. Never holds another account's sandbox.
  const verified = new Map<string, { expiresAt: number; checkedAt: number }>();
  const remember = (id: string, info: SandboxProviderInfo) => {
    if (info.state === "running" && ownedByAccount(info))
      verified.set(id, {
        expiresAt: info.expiresAt ? Date.parse(info.expiresAt) : Infinity,
        checkedAt: Date.now(),
      });
    else verified.delete(id);
  };
  const isVerified = (id: string) => {
    const known = verified.get(id);
    const now = Date.now();
    return !!known && now - known.checkedAt < VERIFIED_MS && known.expiresAt > now;
  };

  /** One provider credential may back several named accounts; labels keep their sandboxes apart. */
  const owned = async (id: string) => {
    const info = await transport.info(id);
    remember(id, info);
    if (info.state !== "terminated" && !ownedByAccount(info))
      throw new SandboxAccountError(
        `Sandbox ${id} was not created by direct account ${JSON.stringify(account)}. Select the account that created it.`,
      );
    return info;
  };
  /** Runs an operation on a sandbox that is this account's and has not ended. */
  const use = async <T>(id: string, operation: () => Promise<T>): Promise<T> => {
    const known = isVerified(id);
    if (!known && (await owned(id)).state === "terminated") throw gone(id);
    try {
      return await operation();
    } catch (error) {
      verified.delete(id);
      // It may have ended since it was verified; callers stop on `not_found`.
      if (known && (await transport.info(id).catch(() => null))?.state === "terminated")
        throw gone(id);
      throw error;
    }
  };
  const ended = (info: SandboxProviderInfo) =>
    !!info.expiresAt && Date.parse(info.expiresAt) <= Date.now();
  // E2B preserves paused sandboxes past expiry; enforce the approved lifetime here.
  const expire = async (info: SandboxProviderInfo): Promise<SandboxProviderInfo> => {
    if (info.state !== "paused" || transport.capabilities.expiry !== "hard" || !ended(info))
      return info;
    await transport.destroy(info.id);
    return { ...info, state: "terminated" };
  };

  return {
    identity,
    home: transport.home,
    capabilities: transport.capabilities,
    async create(input) {
      // A named machine replaces the size in the account's settings, so it has its own transport.
      const named = input.machine ? options.namedMachine?.(input.machine) : undefined;
      if (input.machine && !named)
        throw new SandboxAccountError(
          `${SANDBOX_PROVIDER_NAMES[transport.provider]} has no machine ${JSON.stringify(input.machine)}. Run \`gitterm sandbox machines\` to see them.`,
        );
      if (transport.capabilities.expiry === "none" && !options.allowUnboundedLifetime)
        throw new Error(
          `${transport.provider} never deletes an abandoned sandbox, so a crashed caller would leave it running and billing. Set "allowUnboundedLifetime": true on account ${account} to accept that and clean up with destroy, or use a managed account (the Gitterm worker enforces lifetimes).`,
        );
      const name = input.name ?? formatAgentActivity(input.activity);
      // A snapshot starts at the size it was saved at. Only Vercel's have none.
      const machine =
        input.snapshot && transport.provider !== "vercel"
          ? undefined
          : (named?.machine ?? options.machine);
      const info = await (named?.transport ?? transport).create({
        labels: {
          ...input.labels,
          [ACCOUNT_LABEL]: account,
          [WORKLOAD_LABEL]: "sandbox",
          ...(name ? { [NAME_LABEL]: name.slice(0, 120) } : {}),
        },
        timeoutMs: input.lifetimeMs,
        onTimeout: "kill",
        publicPreviews: input.publicPreviews,
        ...(machine ? { machine } : {}),
        ...(input.snapshot ? { snapshot: input.snapshot } : {}),
      });
      remember(info.id, info);
      return toInfo(info);
    },
    async get(id) {
      return toInfo(await expire(await owned(id)));
    },
    async list() {
      const items = await transport.list({ [ACCOUNT_LABEL]: account, [WORKLOAD_LABEL]: "sandbox" });
      return Promise.all(
        items.map(async (item) => {
          const info = await expire(item);
          remember(info.id, info);
          return toInfo(info);
        }),
      );
    },
    // list without expire: that destroys paused sandboxes past their lifetime.
    async check() {
      await transport.list({ [ACCOUNT_LABEL]: account, [WORKLOAD_LABEL]: "sandbox" });
    },
    async destroy(id) {
      if (!isVerified(id)) await owned(id);
      try {
        await transport.destroy(id);
      } finally {
        verified.delete(id);
      }
    },
    // Direct Vercel sandboxes are not persistent, so stopping one discards it.
    ...(transport.provider === "vercel" || transport.capabilities.pause === "none"
      ? {}
      : {
          async pause(id) {
            await use(id, () => transport.pause(id));
            verified.delete(id);
          },
          async resume(id) {
            const info = await owned(id);
            if (info.state === "terminated" || ended(info))
              throw new SandboxProviderError(
                "not_found",
                `Sandbox ${id} has reached its lifetime limit.`,
              );
            verified.delete(id);
            await transport.resume(id);
          },
        }),
    run: (id, command, runOptions) => use(id, () => transport.run(id, command, runOptions)),
    writeFile: (id, path, data) => use(id, () => transport.writeFile(id, path, data)),
    readFile: (id, path) => use(id, () => transport.readFile(id, path)),
    preview: (id, port) => use(id, () => transport.preview(id, port)),
    ...(transport.snapshots
      ? {
          snapshots: {
            effect: transport.capabilities.snapshots as "pauses" | "stops",
            async create(id, name) {
              const snapshotId = await use(id, () => transport.snapshots!.create(id, name));
              // Saving pauses or stops the sandbox.
              verified.delete(id);
              return snapshotId;
            },
            delete: (snapshotId) => transport.snapshots!.delete(snapshotId),
          } satisfies SandboxSnapshotSupport,
        }
      : {}),
  };
}

const MANAGED_CHUNK_BYTES = 6 * 1024 * 1024;
/** Chunks of one file uploaded at once; the server holds each in memory. */
const MANAGED_CHUNK_CONCURRENCY = 4;

/**
 * Sandboxes billed to your Gitterm account. The provider credential stays on the Gitterm
 * server; this process holds only your Gitterm API token.
 */
export function createManagedSandboxBackend(options: {
  account: string;
  provider: SandboxProvider;
  client: GittermClient;
  /** Machine profile key; the server checks it against the plan. */
  machine?: string;
}): SandboxBackend {
  const account = validateAccountName(options.account);
  const { client, provider } = options;
  const identity: SandboxIdentity = { mode: "managed", provider, account };
  const toInfo = (sandbox: ManagedSandbox): SandboxInfo => {
    if (sandbox.provider !== provider)
      throw new SandboxAccountError(
        `Sandbox ${sandbox.id} runs on ${sandbox.provider}, but managed account ${JSON.stringify(account)} is configured for ${provider}.`,
      );
    return {
      ...identity,
      id: sandbox.id,
      macOS: sandbox.macOS,
      state: sandbox.status === "terminated" && !sandbox.deleted ? "deleting" : sandbox.status,
      name: sandbox.name,
      createdAt: sandbox.createdAt,
      expiresAt: sandbox.expiresAt,
      labels: sandbox.metadata,
    };
  };

  return {
    identity,
    home: SANDBOX_PROVIDER_PROFILES[provider].home,
    capabilities: managedCapabilities(provider),
    async create(input) {
      if (options.machine && input.machine && options.machine !== input.machine) {
        // Either can be a short name, such as `windows` for `windows-medium`.
        const offers = await client.sandboxes.machines(provider);
        const pinned = findMachine(offers, options.machine);
        if (!pinned || findMachine(offers, input.machine) !== pinned)
          throw new SandboxAccountError(`This account is pinned to ${options.machine}.`);
      }
      if (input.snapshot && input.machine)
        throw new SandboxAccountError(
          "A snapshot sets its own machine. Select a machine or a snapshot.",
        );
      return toInfo(
        await client.sandboxes.create({
          provider,
          // Blank text would fail validation; leave it out.
          name: input.name?.trim().slice(0, 120) || undefined,
          activity: input.activity?.trim().slice(0, 200) || undefined,
          machine: input.machine ?? options.machine,
          lifetimeMinutes: Math.ceil(input.lifetimeMs / 60_000),
          publicPreviews: input.publicPreviews,
          metadata: input.labels,
          ...(input.snapshot ? { snapshotId: input.snapshot } : {}),
        }),
      );
    },
    async get(id) {
      try {
        return toInfo(await client.sandboxes.get(id));
      } catch (error) {
        if (error instanceof GittermError && error.code === "NOT_FOUND")
          return {
            ...identity,
            id,
            state: "terminated",
            name: null,
            createdAt: null,
            expiresAt: null,
            labels: {},
          };
        throw error;
      }
    },
    async list() {
      return (await client.sandboxes.list())
        .filter((sandbox) => sandbox.provider === provider)
        .map(toInfo);
    },
    async check() {
      await client.sandboxes.providers();
    },
    destroy: (id) => client.sandboxes.terminate(id),
    pause: (id) => client.sandboxes.pause(id),
    resume: (id) => client.sandboxes.resume(id),
    rename: async (id, input) => {
      // Refuse another provider's sandbox before changing it.
      toInfo(await client.sandboxes.get(id));
      const renamed = await client.sandboxes.rename(id, input);
      return { ...toInfo(renamed), applied: renamed.applied };
    },
    // Only Gitterm's own sandboxes report finished jobs.
    ...(provider === "gitterm"
      ? { onJobFinished: (listener) => client.sandboxes.onJobFinished(listener) }
      : {}),
    run: (id, command, runOptions) => client.sandboxes.run(id, command, runOptions),
    async writeFile(id, path, data) {
      if (data.byteLength <= MANAGED_CHUNK_BYTES) return client.sandboxes.writeFile(id, path, data);
      // Large uploads travel in chunks and are joined in the sandbox.
      const parts = Array.from(
        { length: Math.ceil(data.byteLength / MANAGED_CHUNK_BYTES) },
        (_, index) => ({
          path: `${path}.part${index}`,
          data: data.subarray(index * MANAGED_CHUNK_BYTES, (index + 1) * MANAGED_CHUNK_BYTES),
        }),
      );
      const quoted = parts.map((part) => `'${part.path.replaceAll("'", `'"'"'`)}'`).join(" ");
      const target = `'${path.replaceAll("'", `'"'"'`)}'`;
      try {
        await mapLimit(parts, MANAGED_CHUNK_CONCURRENCY, (part) =>
          client.sandboxes.writeFile(id, part.path, part.data),
        );
        const joined = await client.sandboxes.run(
          id,
          `cat ${quoted} > ${target} && rm -f ${quoted}`,
        );
        if (joined.exitCode !== 0)
          throw new Error("Could not assemble the uploaded file in the sandbox");
      } catch (error) {
        await client.sandboxes.run(id, `rm -f ${quoted}`).catch(() => {});
        throw error;
      }
    },
    readFile: (id, path) => client.sandboxes.readFile(id, path),
    preview: (id, port, previewOptions) => client.sandboxes.preview(id, port, previewOptions),
    // Saved in the deployment's provider account and counted against your plan's limit.
    ...(SANDBOX_PROVIDER_PROFILES[provider].capabilities.snapshots !== "none"
      ? {
          snapshots: {
            effect: SANDBOX_PROVIDER_PROFILES[provider].capabilities.snapshots as
              | "pauses"
              | "stops",
            create: async (id, name) => (await client.sandboxes.saveSnapshot(id, name)).id,
            delete: (snapshotId) => client.sandboxes.deleteSnapshot(snapshotId),
            async machine(snapshotId) {
              const [snapshots, offers] = await Promise.all([
                client.sandboxes.listSnapshots(),
                client.sandboxes.machines(provider),
              ]);
              const saved = snapshots.find((snapshot) => snapshot.id === snapshotId);
              const offer = offers.find(({ id }) => id === saved?.machineProfileId);
              return offer?.isDefault ? ACCOUNT_DEFAULT : offer?.key;
            },
          } satisfies SandboxSnapshotSupport,
        }
      : {}),
  };
}
