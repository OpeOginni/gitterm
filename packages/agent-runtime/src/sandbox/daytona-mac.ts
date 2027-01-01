import type { Daytona as DaytonaV2 } from "@daytona/sdk";
import type { Sandbox } from "@daytona/sdk/v2";
import {
  SandboxProviderError,
  classifyFailure,
  discardFailedCreate,
  terminated,
  validatePort,
  type SandboxCreateInput,
  type SandboxProviderInfo,
  type SandboxTransport,
} from "./types";

// Keep the API generation in the stored handle: reconnects must never use the v0 client.
export const MAC_PREFIX = "mac-";
export const isMac = (id: string) => id.startsWith(MAC_PREFIX);

function info(box: Sandbox): SandboxProviderInfo {
  return {
    id: MAC_PREFIX + box.id,
    labels: { ...box.labels },
    state:
      box.state === "started"
        ? "running"
        : ["paused", "stopped", "pausing", "stopping"].includes(box.state)
          ? "paused"
          : ["destroyed", "destroying", "error"].includes(box.state)
            ? "terminated"
            : "pending",
    startedAt: box.createdAt ?? null,
    expiresAt: box.labels?.gitterm_expires_at ?? null,
  };
}

function failure(error: unknown, action: string) {
  if (error instanceof SandboxProviderError) return error;
  const code = (error as { code?: string })?.code;
  const reasons: Record<string, string> = {
    FEATURE_NOT_ENABLED: "Enable macOS for this Daytona organization.",
    NO_MAC_AVAILABLE: "No reserved Mac is available in this region.",
    MAC_DISK_FULL: "Free disk space on the reserved Mac or choose another model.",
    MAC_RESERVATION_NOT_FOUND: "The Mac reservation expired. Renew it before retrying.",
    MAC_RESERVATION_FULL: "The reserved Mac has no free VM slots.",
  };
  if (code && Object.hasOwn(reasons, code))
    return new SandboxProviderError("provider", `Daytona Mac: ${reasons[code]}`);
  return classifyFailure("Daytona Mac", error, action);
}

// macOS has neither util-linux setsid nor GNU sha256sum. Xcode provides Python 3.
const prepare = `set -e
mkdir -p "$HOME/.local/bin" /Users/Shared/gitterm
cat > "$HOME/.local/bin/setsid" <<'PY'
#!/usr/bin/python3
import os,sys
args=sys.argv[1:]
if args[0]=='-w': args=args[1:]
os.setsid()
os.execvp(args[0],args)
PY
printf '%s\\n' '#!/bin/sh' 'exec shasum -a 256 "$@"' > "$HOME/.local/bin/sha256sum"
chmod 755 "$HOME/.local/bin/setsid" "$HOME/.local/bin/sha256sum"
test "$(uname -s)" = Darwin && /usr/bin/python3 -V`;

export function daytonaMac(apiKey: string) {
  const legacy =
    process.env.DAYTONA_API_URL || process.env.DAYTONA_SERVER_URL || process.env.DAYTONA_V0_API_URL;
  if (legacy && legacy !== "https://app.daytona.io/api" && !process.env.DAYTONA_V2_API_URL)
    throw new SandboxProviderError(
      "provider",
      "Set DAYTONA_V2_API_URL for this custom Daytona deployment before using macOS.",
    );
  let apiPromise: Promise<DaytonaV2["v2"]> | undefined;
  const getApi = () =>
    (apiPromise ??= import("@daytona/sdk").then(
      ({ Daytona }) => new Daytona({ apiKey, events: { enabled: false } }).v2,
    ));
  async function use<T>(id: string, action: string, fn: (box: Sandbox) => Promise<T>) {
    try {
      const api = await getApi();
      return await fn(await api.get(id.slice(MAC_PREFIX.length)));
    } catch (error) {
      throw failure(error, action);
    }
  }
  const run: SandboxTransport["run"] = (id, command, options = {}) =>
    use(id, "run a command", async (box) => {
      const result = await box.exec(
        { argv: ["/bin/bash", "-c", `export PATH="$HOME/.local/bin:$PATH"\n${command}`] },
        {
          cwd: options.cwd,
          env: options.env,
          timeoutSeconds: Math.ceil((options.timeoutMs ?? 60000) / 1000),
        },
      );
      if (result.reason === "timed_out")
        throw new SandboxProviderError("timeout", "Daytona Mac command timed out.");
      return { exitCode: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr };
    });
  return {
    async create(input: SandboxCreateInput, model: string) {
      if (input.publicPreviews)
        throw new SandboxProviderError("provider", "Daytona Mac previews require private access.");
      const persistent = input.onTimeout === "pause";
      const seconds = Math.ceil(input.timeoutMs / 1000);
      let box: Sandbox;
      try {
        const api = await getApi();
        // Omitting reservation can buy a new Mac, even if autoRenew is false.
        const models = await api.macModels.list();
        const match = models.find((m) => m.id === model);
        if (!match)
          throw new SandboxProviderError(
            "provider",
            `Daytona does not offer Mac model ${model} for this account.`,
          );
        let reservation;
        for await (const candidate of api.reservations.iter()) {
          if (
            candidate.model === model &&
            candidate.status === "active" &&
            candidate.slotsUsed < match.maxSandboxes
          ) {
            reservation = candidate;
            break;
          }
        }
        if (!reservation)
          throw new SandboxProviderError(
            "provider",
            `Daytona needs an active ${model} reservation with a free slot. Reserve a Mac or free a slot in Daytona, then retry. Gitterm won't purchase one.`,
          );
        box = await api.createMacos("base-macos", {
          region: reservation.region,
          reservation: reservation.id,
          persistent,
          env: input.env,
          labels: {
            ...input.labels,
            gitterm_mac: model,
            ...(!persistent
              ? { gitterm_expires_at: new Date(Date.now() + input.timeoutMs).toISOString() }
              : {}),
          },
          lifecyclePolicy: persistent
            ? {
                timeoutSeconds: 86400,
                onTimeout: "stop",
                idleExpirySeconds: seconds,
                onIdleTimeout: "stop",
              }
            : { timeoutSeconds: seconds, onTimeout: "delete" },
          createTimeoutSeconds: 180,
          waitSeconds: 210,
        });
      } catch (error) {
        throw failure(error, "start macOS on your reservation");
      }
      const created = info(box);
      try {
        if ((await run(created.id, prepare)).exitCode !== 0)
          throw new SandboxProviderError(
            "provider",
            "Daytona Mac needs the base-macos image with Xcode and Python 3.",
          );
        return created;
      } catch (error) {
        return discardFailedCreate(() => box.delete(), created.id, error);
      }
    },
    async list(labels: Record<string, string>) {
      const api = await getApi();
      const items: SandboxProviderInfo[] = [];
      for await (const box of api.iter()) {
        if (
          box.labels?.gitterm_mac &&
          Object.entries(labels).every(([key, v]) => box.labels?.[key] === v)
        )
          items.push(info(box));
      }
      return items;
    },
    async info(id: string) {
      try {
        return await use(id, "read the sandbox", async (box) => info(box));
      } catch (error) {
        if (error instanceof SandboxProviderError && error.code === "not_found")
          return terminated(id);
        throw error;
      }
    },
    async destroy(id: string) {
      try {
        await use(id, "delete the sandbox", (box) => box.delete());
      } catch (error) {
        if (!(error instanceof SandboxProviderError && error.code === "not_found")) throw error;
      }
    },
    pause: (id: string) =>
      use(id, "stop the Mac", async (box) => {
        if (!box.persistent)
          throw new SandboxProviderError(
            "provider",
            "A temporary Daytona Mac cannot pause. Destroy it when finished.",
          );
        await box.stop();
      }),
    resume: (id: string) =>
      use(id, "restart the Mac", async (box) => {
        if (box.state === "paused") {
          await box.resume();
          return;
        }
        await box.start();
        return { fromDisk: true };
      }),
    keepAlive: (id: string) =>
      use(id, "refresh activity", async (box) => {
        await box.resetIdleTimer();
      }),
    run,
    writeFile: (id: string, path: string, data: Uint8Array) =>
      use(id, "upload a file", (box) => box.fs.writeBytes(path, data)),
    readFile: (id: string, path: string) =>
      use(id, "download a file", (box) => box.fs.readBytes(path)),
    preview: (id: string, port: number) =>
      use(id, "get a preview", async (box) => {
        validatePort(port);
        const link = await box.ports.previewLink(port);
        if (!link.token)
          throw new SandboxProviderError(
            "provider",
            "Daytona returned a public Mac preview instead of a private one.",
          );
        return {
          url: link.url,
          headers: {
            "x-daytona-preview-token": link.token,
            "X-Daytona-Skip-Preview-Warning": "true",
          },
        };
      }),
  };
}
