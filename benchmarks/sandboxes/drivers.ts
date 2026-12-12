import { randomBytes } from "node:crypto";
import type { Tracker } from "./suite.ts";
import { createExeDevSandboxTransport } from "../../packages/agent-runtime/src/sandbox/exedev.ts";
import {
  BoatApi,
  BoatConfiguration,
  boatWaitUntilReady,
  CommandExitError,
  Daytona,
  DaytonaImage,
  E2BSandbox,
  E2BTemplate,
  VercelSandbox,
  VercelSnapshot,
} from "./sdks.ts";

/**
 * One driver per provider, written against the provider's own SDK or HTTP API. A box keeps
 * its SDK handle for its whole life, the way a program using the provider directly would,
 * so no call pays for a lookup the provider does not require. Nothing here goes through a
 * GitTerm server.
 *
 * Equal start: every provider boots the same public Docker image where it accepts one, at
 * the same size, with nothing of ours baked in. Providers that only offer their own image
 * boot that, and the result records it.
 */

export const PROVIDERS = ["e2b", "daytona", "vercel", "boat", "exedev"] as const;
export type Provider = (typeof PROVIDERS)[number];

/** Docker Hub image every image-capable provider boots. Has Node 22, git, curl and Python. */
export const BASE_IMAGE = "node:22-bookworm";
export const SIZE = { vcpus: 2, memoryGb: 4 };
/** E2B boots templates, not images, so `prepare` builds this one from `BASE_IMAGE`. */
export const E2B_TEMPLATE = "gitterm-bench-node22";
/** Provider-side lifetime, so a crashed run does not leave a sandbox running for long. */
const LIFETIME_MS = 45 * 60_000;
const TAG = { gitterm_bench: "1" };

export type Exec = { exitCode: number; stdout: string; stderr: string };
export type RunOptions = { cwd?: string; timeoutMs?: number; env?: Record<string, string> };

export interface Box {
  readonly id: string;
  run(command: string, options?: RunOptions): Promise<Exec>;
  writeFile(path: string, data: Uint8Array): Promise<void>;
  readFile(path: string): Promise<Uint8Array>;
  preview(port: number): Promise<{ url: string; headers: Record<string, string> }>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  /** Returns the id to create from. See `Driver.snapshots` for what it does to this box. */
  snapshot(name: string): Promise<string>;
  destroy(): Promise<void>;
}

export interface Driver {
  readonly provider: Provider;
  readonly label: string;
  /** What a cold sandbox boots from. */
  readonly base: string;
  /** Whether `base` is `BASE_IMAGE` rather than the provider's own image. */
  readonly sameImage: boolean;
  /** `stops`: saving a snapshot ends the box (Vercel). */
  readonly snapshots: "keeps-running" | "stops" | "none";
  /** One-time work excluded from cold starts, such as building the image. Returns its duration. */
  prepare?(tracker: Tracker): Promise<number>;
  create(options: { snapshot?: string; onAllocated: (box: Box) => void }): Promise<Box>;
  /** Reattaches to a sandbox by id, for cleanup after a crash. */
  destroyById(id: string): Promise<void>;
  deleteSnapshot?(id: string): Promise<void>;
}

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
const env = (name: string) => {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
};

function e2b(): Driver {
  const apiKey = env("E2B_API_KEY");
  const box = (initial: InstanceType<typeof E2BSandbox>): Box => {
    let sandbox = initial;
    return {
      id: sandbox.sandboxId,
      async run(command, options = {}) {
        try {
          const result = await sandbox.commands.run(command, {
            cwd: options.cwd,
            envs: options.env,
            timeoutMs: options.timeoutMs ?? 60_000,
          });
          return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
        } catch (error) {
          if (error instanceof CommandExitError)
            return { exitCode: error.exitCode, stdout: error.stdout, stderr: error.stderr };
          throw error;
        }
      },
      async writeFile(path, data) {
        await sandbox.files.write(path, new Blob([data as Uint8Array<ArrayBuffer>]));
      },
      readFile: (path) => sandbox.files.read(path, { format: "bytes" }),
      async preview(port) {
        const token = sandbox.trafficAccessToken;
        const headers: Record<string, string> = token ? { "e2b-traffic-access-token": token } : {};
        return { url: `https://${sandbox.getHost(port)}`, headers };
      },
      async pause() {
        await sandbox.pause();
      },
      async resume() {
        sandbox = await E2BSandbox.connect(sandbox.sandboxId, { apiKey, timeoutMs: LIFETIME_MS });
      },
      snapshot: async (name) =>
        (await E2BSandbox.createSnapshot(sandbox.sandboxId, { apiKey, name })).snapshotId,
      async destroy() {
        await E2BSandbox.kill(sandbox.sandboxId, { apiKey });
      },
    };
  };
  return {
    provider: "e2b",
    label: "E2B",
    base: `${BASE_IMAGE} (as E2B template ${E2B_TEMPLATE})`,
    sameImage: true,
    snapshots: "keeps-running",
    async prepare() {
      const started = performance.now();
      await E2BTemplate.build(E2BTemplate().fromImage(BASE_IMAGE), E2B_TEMPLATE, {
        cpuCount: SIZE.vcpus,
        memoryMB: SIZE.memoryGb * 1024,
        apiKey,
      });
      return performance.now() - started;
    },
    create: async (options) =>
      box(
        await E2BSandbox.create(options.snapshot ?? E2B_TEMPLATE, {
          apiKey,
          timeoutMs: LIFETIME_MS,
          metadata: TAG,
        }),
      ),
    async destroyById(id) {
      await E2BSandbox.kill(id, { apiKey });
    },
    async deleteSnapshot(id) {
      await E2BSandbox.deleteSnapshot(id, { apiKey });
    },
  };
}

function daytona(): Driver {
  const target = process.env.DAYTONA_TARGET?.trim();
  const client = new Daytona({ apiKey: env("DAYTONA_API_KEY"), ...(target ? { target } : {}) });
  type Sandbox = Awaited<ReturnType<typeof client.get>>;
  const box = (sandbox: Sandbox): Box => ({
    id: sandbox.id,
    async run(command, options = {}) {
      // Daytona runs the command without a shell, and returns stdout and stderr combined.
      const result = await sandbox.process.executeCommand(
        `bash -c ${quote(command)}`,
        options.cwd,
        options.env,
        Math.ceil((options.timeoutMs ?? 60_000) / 1000),
      );
      return { exitCode: result.exitCode, stdout: result.result, stderr: "" };
    },
    async writeFile(path, data) {
      await sandbox.fs.uploadFile(Buffer.from(data), path);
    },
    readFile: async (path) => new Uint8Array(await sandbox.fs.downloadFile(path)),
    async preview(port) {
      const link = await sandbox.getPreviewLink(port);
      const headers: Record<string, string> = link.token
        ? { "x-daytona-preview-token": link.token, "X-Daytona-Skip-Preview-Warning": "true" }
        : {};
      return { url: link.url, headers };
    },
    async pause() {
      await sandbox.stop();
    },
    async resume() {
      await sandbox.start();
    },
    async snapshot(name) {
      await sandbox.createSnapshot(name, 1800);
      return name;
    },
    async destroy() {
      await sandbox.delete(180);
    },
  });
  // Stopped when idle for the lifetime, then deleted an hour after that.
  const lifetime = { autoStopInterval: LIFETIME_MS / 60_000, autoDeleteInterval: 60 };
  const image = () => DaytonaImage.base(BASE_IMAGE).entrypoint(["sleep", "infinity"]);
  const resources = { cpu: SIZE.vcpus, memory: SIZE.memoryGb };
  return {
    provider: "daytona",
    label: "Daytona",
    base: BASE_IMAGE,
    sameImage: true,
    snapshots: "keeps-running",
    // Daytona builds a plain image into a snapshot the first time it is used.
    async prepare(tracker) {
      const started = performance.now();
      const sandbox = await client.create(
        { image: image(), resources, labels: TAG, ...lifetime },
        { timeout: 600 },
      );
      const elapsed = performance.now() - started;
      tracker.add("sandbox", sandbox.id);
      await sandbox.delete(180);
      tracker.remove("sandbox", sandbox.id);
      return elapsed;
    },
    create: async (options) =>
      box(
        options.snapshot
          ? await client.create(
              { snapshot: options.snapshot, labels: TAG, ...lifetime },
              { timeout: 210 },
            )
          : await client.create(
              { image: image(), resources, labels: TAG, ...lifetime },
              { timeout: 210 },
            ),
      ),
    async destroyById(id) {
      await (await client.get(id)).delete(180);
    },
    async deleteSnapshot(id) {
      await client.snapshot.delete(await client.snapshot.get(id));
    },
  };
}

function vercel(): Driver {
  const credentials = {
    token: env("VERCEL_API_TOKEN"),
    teamId: env("VERCEL_TEAM_ID"),
    projectId: env("VERCEL_PROJECT_ID"),
  };
  type Sandbox = Awaited<ReturnType<typeof VercelSandbox.get>>;
  const box = (initial: Sandbox): Box => {
    let sandbox = initial;
    let saved = false;
    return {
      id: sandbox.name,
      async run(command, options = {}) {
        const result = await sandbox.runCommand({
          cmd: "bash",
          args: ["-c", command],
          cwd: options.cwd,
          env: options.env,
          signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
        });
        return {
          exitCode: result.exitCode,
          stdout: await result.stdout(),
          stderr: await result.stderr(),
        };
      },
      async writeFile(path, data) {
        await sandbox.writeFiles([{ path, content: Buffer.from(data) }]);
      },
      async readFile(path) {
        const data = await sandbox.readFileToBuffer({ path });
        if (!data) throw new Error(`No file at ${path}`);
        return new Uint8Array(data);
      },
      async preview(port) {
        const exposed = sandbox.routes.map((route) => route.port);
        if (!exposed.includes(port)) await sandbox.update({ ports: [...exposed, port] });
        return { url: sandbox.domain(port), headers: {} };
      },
      async pause() {
        await sandbox.stop();
      },
      async resume() {
        sandbox = await VercelSandbox.get({ ...credentials, name: sandbox.name, resume: true });
      },
      async snapshot() {
        const snapshot = await sandbox.snapshot({ expiration: 0 });
        saved = true;
        return snapshot.snapshotId;
      },
      async destroy() {
        await sandbox.delete({ deleteOrphanSnapshots: !saved });
      },
    };
  };
  return {
    provider: "vercel",
    label: "Vercel Sandbox",
    // Vercel boots its own images only.
    base: "Vercel node22 runtime (Amazon Linux 2023)",
    sameImage: false,
    snapshots: "stops",
    create: async (options) =>
      box(
        await VercelSandbox.create({
          ...credentials,
          name: `gitterm-bench-${randomBytes(6).toString("hex")}`,
          ...(options.snapshot
            ? { source: { type: "snapshot" as const, snapshotId: options.snapshot } }
            : { runtime: "node22" }),
          timeout: LIFETIME_MS,
          // Only a persistent sandbox keeps its disk when stopped, which is Vercel's pause.
          persistent: true,
          keepLastSnapshots: { count: 1 },
          tags: TAG,
          resources: { vcpus: SIZE.vcpus },
        }),
      ),
    async destroyById(id) {
      await (
        await VercelSandbox.get({ ...credentials, name: id })
      ).delete({ deleteOrphanSnapshots: true });
    },
    async deleteSnapshot(id) {
      await (await VercelSnapshot.get({ ...credentials, snapshotId: id })).delete();
    },
  };
}

function boat(): Driver {
  const apiKey = env("BOAT_API_KEY");
  const base = "https://boat.dev/api/v1";
  const client = new BoatApi(new BoatConfiguration({ basePath: base, accessToken: apiKey }));
  async function command(id: string, script: string, options: RunOptions = {}): Promise<Exec> {
    const cd = options.cwd ? `cd ${quote(options.cwd)} && ` : "";
    const commandRequest = {
      command: `${cd}bash -c ${quote(script)}`,
      timeoutSeconds: Math.min(600, Math.max(1, Math.ceil((options.timeoutMs ?? 60_000) / 1000))),
    };
    // The SDK omits Boat's per-command env.
    const result = (await client.command(
      { sandboxId: id, commandRequest },
      options.env
        ? { body: { ...commandRequest, env: options.env } as unknown as BodyInit }
        : undefined,
    )) as { exitCode?: number | null; stdout?: string; stderr?: string; timedOut?: boolean };
    return {
      exitCode: result.timedOut ? 124 : (result.exitCode ?? 1),
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  }
  async function destroyById(id: string) {
    const response = await fetch(`${base}/sandboxes/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${apiKey}`, "X-Ascii-Confirm-Delete": id },
    });
    if (!response.ok && response.status !== 404)
      throw new Error(`Boat failed to delete the box (${response.status})`);
  }
  const box = (id: string): Box => ({
    id,
    run: (script, options) => command(id, script, options),
    async writeFile(path, data) {
      await client.writeFile({
        sandboxId: id,
        fileWriteRequest: {
          path,
          content: Buffer.from(data).toString("base64"),
          encoding: "base64",
        },
      });
    },
    async readFile(path) {
      const result = await client.readFile({ sandboxId: id, path, encoding: "base64" });
      return new Uint8Array(Buffer.from(result.content, "base64"));
    },
    async preview(port) {
      const hosted = await command(id, `host ${port} --private >/dev/null && host url ${port}`);
      const url = hosted.stdout.match(/https:\/\/\S+/)?.[0];
      if (hosted.exitCode !== 0 || !url) throw new Error(`Boat returned no URL for port ${port}`);
      const parsed = new URL(url);
      const token = parsed.searchParams.get("_token");
      parsed.searchParams.delete("_token");
      const headers: Record<string, string> = token ? { cookie: `_port_auth=${token}` } : {};
      return { url: parsed.toString(), headers };
    },
    async pause() {
      await client.stop({ sandboxId: id });
      // Boat replies before the box is archived, and it cannot resume until then.
      const deadline = Date.now() + 180_000;
      while ((await client.get({ sandboxId: id })).sandbox.state !== "archived") {
        if (Date.now() > deadline) throw new Error("Boat did not finish pausing the box");
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    },
    async resume() {
      await client.resume({ sandboxId: id, resumeRequest: { noEnv: true } });
      await boatWaitUntilReady(client, id);
    },
    async snapshot(name) {
      await client.saveNamedSnapshot({ namedSnapshotSaveRequest: { sandboxId: id, name } });
      const deadline = Date.now() + 30 * 60_000;
      while (Date.now() < deadline) {
        const { snapshot } = await client.getNamedSnapshot({ name });
        if (snapshot.status === "ready") return name;
        if (snapshot.status === "failed") throw new Error("Boat could not save the snapshot");
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
      throw new Error("Boat did not finish saving the snapshot");
    },
    destroy: () => destroyById(id),
  });
  return {
    provider: "boat",
    label: "Boat",
    // Boat boots its own image only. It ships coding agent CLIs; the benchmark does not use them.
    base: "Boat stock box image",
    sameImage: false,
    snapshots: "keeps-running",
    async create(options) {
      const { sandbox } = await client.create({
        createSandboxRequest: {
          type: "small",
          ttlSeconds: LIFETIME_MS / 1000,
          noEnv: true,
          ...(options.snapshot ? { from: options.snapshot } : {}),
        },
      });
      const allocated = box(sandbox.id);
      options.onAllocated(allocated);
      await boatWaitUntilReady(client, sandbox.id);
      return allocated;
    },
    destroyById,
    async deleteSnapshot(id) {
      await client.deleteNamedSnapshot({ name: id });
    },
  };
}

function exedev(): Driver {
  // exe.dev has no SDK: its API is one HTTP endpoint that runs CLI and SSH commands. GitTerm's
  // transport is that client, with no lookup before a command, so it is used as is.
  const transport = createExeDevSandboxTransport({
    apiKey: env("EXEDEV_API_TOKEN"),
    image: BASE_IMAGE,
    cpu: SIZE.vcpus,
    memory: `${SIZE.memoryGb}GB`,
    disk: "20GB",
  });
  return {
    provider: "exedev",
    label: "exe.dev",
    base: BASE_IMAGE,
    sameImage: true,
    snapshots: "none",
    async create() {
      const { id } = await transport.create({
        labels: { gitterm_account: "gitterm-bench" },
        timeoutMs: LIFETIME_MS,
      });
      return {
        id,
        run: (command, options) => transport.run(id, command, options),
        writeFile: (path, data) => transport.writeFile(id, path, data),
        readFile: (path) => transport.readFile(id, path),
        preview: (port) => transport.preview(id, port),
        pause: () => transport.pause(id),
        async resume() {
          await transport.resume(id);
        },
        snapshot: () => Promise.reject(new Error("exe.dev has no snapshots")),
        destroy: () => transport.destroy(id),
      };
    },
    destroyById: (id) => transport.destroy(id),
  };
}

const factories: Record<Provider, () => Driver> = { e2b, daytona, vercel, boat, exedev };
export const createDriver = (provider: Provider) => factories[provider]();
