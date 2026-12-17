import { EventEmitter } from "node:events";
import { db, eq } from "@gitterm/db";
import { workspace } from "@gitterm/db/schema/workspace";
import env, { isComputeEnabled } from "@gitterm/env/server";
import type { SandboxStopped } from "@gitterm/agent-runtime/sandbox/types";
import { WORKSPACE_EVENTS } from "../events/workspace";
import { sandboxHandle } from "./sandbox-transport";
import { settleProviderLifecycleEvent } from "./workspace-lifecycle";

/** A job in one of the user's sandboxes finished. `sandboxId` is the Gitterm sandbox id. */
export type SandboxJobFinished = {
  sandboxId: string;
  jobId: string;
  status: string;
  exitCode: number | null;
  oomKilled?: boolean;
};

/** Keyed by user id. */
const jobs = new EventEmitter();
jobs.setMaxListeners(0);
let controller: AbortController | null = null;

/**
 * gitterm.dev only. Each server process keeps one connection to the sandbox service's event
 * stream, so any number of server replicas work without a shared bus. The server starts it at
 * boot to settle `sandbox.paused` and `sandbox.terminated`; job events are only looked up and
 * handed on while this process has subscribers. It follows new events only: job events missed
 * while no process listened are covered by the plugin's slower polling.
 */
export function startComputeEvents(): boolean {
  if (!isComputeEnabled()) return false;
  if (!controller) {
    controller = new AbortController();
    void followComputeEvents({
      url: env.COMPUTE_URL!,
      serviceToken: env.COMPUTE_SERVICE_TOKEN!,
      onJobFinished: deliver,
      onSandboxLifecycle: handleLifecycle,
      signal: controller.signal,
    });
  }
  return true;
}

/** Stops the active Compute event stream, if running. */
export function stopComputeEvents(): void {
  controller?.abort();
  controller = null;
}

/** Finished-job events keyed by user id, or undefined where Compute is off. */
export function computeJobEvents(): EventEmitter | undefined {
  if (!startComputeEvents()) return undefined;
  return jobs;
}

/**
 * Reads the sandbox service's event stream forever, from new events on, reconnecting with
 * backoff and resuming after the last event seen. Stops when `signal` aborts.
 */
export async function followComputeEvents(options: {
  url: string;
  serviceToken: string;
  onJobFinished: (event: ComputeEvent) => Promise<void> | void;
  onSandboxLifecycle?: (
    type: "sandbox.paused" | "sandbox.terminated",
    event: ComputeEvent,
  ) => Promise<void> | void;
  signal?: AbortSignal;
}) {
  let after = "latest";
  let delay = 1_000;
  while (!options.signal?.aborted) {
    // Aborting the request closes the connection; cancelling its body reader does not on Bun 1.3.
    const connection = new AbortController();
    try {
      const response = await fetch(`${options.url.replace(/\/$/, "")}/v1/events?after=${after}`, {
        headers: { authorization: `Bearer ${options.serviceToken}` },
        signal: options.signal
          ? AbortSignal.any([options.signal, connection.signal])
          : connection.signal,
      });
      if (!response.ok || !response.body) throw new Error(`event stream: ${response.status}`);
      delay = 1_000;
      let buffer = "";
      const decoder = new TextDecoder();
      const reader = response.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) !== -1) {
          const message = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const fields = Object.fromEntries(
            message.split("\n").map((line) => {
              const colon = line.indexOf(":");
              return [line.slice(0, colon), line.slice(colon + 1).trimStart()];
            }),
          );
          // Events are numbered in order, so the first one fixes a position to replay from:
          // after=latest would skip it if handling it fails.
          if (fields.id && after === "latest") after = String(Number(fields.id) - 1);
          if (fields.event === "job.finished")
            await options.onJobFinished(JSON.parse(fields.data ?? "{}") as ComputeEvent);
          else if (
            (fields.event === "sandbox.paused" || fields.event === "sandbox.terminated") &&
            options.onSandboxLifecycle
          )
            await options.onSandboxLifecycle(
              fields.event,
              JSON.parse(fields.data ?? "{}") as ComputeEvent,
            );
          // Only once handled: a failed delivery ends the stream and is read again on reconnect.
          if (fields.id) after = fields.id;
        }
      }
    } catch (error) {
      if (options.signal?.aborted) return;
      console.error("[compute] event stream interrupted:", error);
    } finally {
      // Close this connection before opening the next one.
      connection.abort();
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 30_000);
  }
}

type ComputeEvent = {
  sandboxId?: string;
  at?: string;
  data?: {
    jobId?: string;
    status?: string;
    exitCode?: number | null;
    oomKilled?: boolean;
    reason?: string;
    stopped?: SandboxStopped;
    at?: string;
  };
};

async function handleLifecycle(type: "sandbox.paused" | "sandbox.terminated", event: ComputeEvent) {
  if (!event.sandboxId) return;
  const eventAt = event.data?.at ?? event.at;
  const parsed = eventAt ? Date.parse(eventAt) : Number.NaN;
  const eventDate = Number.isNaN(parsed) ? new Date() : new Date(parsed);
  const updated = await settleProviderLifecycleEvent({
    where: eq(workspace.externalInstanceId, sandboxHandle("gitterm", event.sandboxId)),
    kind: type === "sandbox.terminated" ? "terminated" : "paused",
    eventDate,
    stopped:
      event.data?.stopped ?? (event.data?.reason === "error" ? { reason: "error" } : undefined),
  });

  for (const record of updated) {
    WORKSPACE_EVENTS.emitStatus({
      workspaceId: record.id,
      status: record.status,
      updatedAt: new Date(record.updatedAt),
      userId: record.userId,
      workspaceDomain: record.workspaceDomain,
    });
  }
}

async function deliver(event: ComputeEvent) {
  if (!event.sandboxId || !event.data?.jobId || jobs.eventNames().length === 0) return;
  const row = await db.query.workspace.findFirst({
    where: eq(workspace.externalInstanceId, sandboxHandle("gitterm", event.sandboxId)),
    columns: { id: true, userId: true },
  });
  if (!row || jobs.listenerCount(row.userId) === 0) return;
  jobs.emit(row.userId, {
    sandboxId: row.id,
    jobId: event.data.jobId,
    status: event.data.status ?? "unknown",
    exitCode: event.data.exitCode ?? null,
    ...(event.data.oomKilled === true ? { oomKilled: true } : {}),
  } satisfies SandboxJobFinished);
}
