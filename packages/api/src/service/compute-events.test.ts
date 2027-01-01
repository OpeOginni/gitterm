import { expect, spyOn, test } from "bun:test";
import { db } from "@gitterm/db";
import env from "@gitterm/env/server";
import * as lifecycle from "./workspace-lifecycle";
import {
  computeJobEvents,
  followComputeEvents,
  startComputeEvents,
  stopComputeEvents,
} from "./compute-events";

test("the sandbox event stream is parsed across chunks and resumed after a drop", async () => {
  const requests: string[] = [];
  let connection = 0;
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      requests.push(`${new URL(request.url).search} ${request.headers.get("authorization")}`);
      const first = connection++ === 0;
      const stream = new ReadableStream({
        async start(controller) {
          if (first) {
            const message =
              'id: 7\nevent: job.finished\ndata: {"seq":7,"sandboxId":"sbx_a","type":"job.finished","data":{"jobId":"job_1","status":"failed","exitCode":2}}\n\n';
            // Split mid-message, as the network may.
            controller.enqueue(encoder.encode(message.slice(0, 40)));
            await Bun.sleep(20);
            controller.enqueue(encoder.encode(message.slice(40)));
            controller.enqueue(encoder.encode("event: ping\ndata: \n\n"));
            controller.enqueue(
              encoder.encode('id: 8\nevent: sandbox.terminated\ndata: {"seq":8}\n\n'),
            );
            controller.close(); // the connection drops
          } else {
            controller.enqueue(
              encoder.encode(
                'id: 9\nevent: job.finished\ndata: {"sandboxId":"sbx_b","data":{"jobId":"job_2","status":"succeeded","exitCode":0}}\n\n',
              ),
            );
          }
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const seen: unknown[] = [];
  const controller = new AbortController();
  const following = followComputeEvents({
    url: `http://127.0.0.1:${server.port}/`,
    serviceToken: "secret",
    onJobFinished: (event) => void seen.push(event),
    signal: controller.signal,
  });
  for (let i = 0; i < 100 && seen.length < 2; i++) await Bun.sleep(30);
  controller.abort();
  await following;
  server.stop(true);
  expect(seen).toEqual([
    {
      seq: 7,
      sandboxId: "sbx_a",
      type: "job.finished",
      data: { jobId: "job_1", status: "failed", exitCode: 2 },
    },
    { sandboxId: "sbx_b", data: { jobId: "job_2", status: "succeeded", exitCode: 0 } },
  ]);
  // Starts from new events, then resumes after the last one it saw.
  expect(requests).toEqual(["?after=latest Bearer secret", "?after=8 Bearer secret"]);
}, 15_000);

test("a first event whose delivery fails is delivered again, and the old stream is closed", async () => {
  const requests: string[] = [];
  let firstClosed = false;
  const encoder = new TextEncoder();
  const event =
    'id: 7\nevent: job.finished\ndata: {"sandboxId":"sbx_a","data":{"jobId":"job_1","status":"failed","exitCode":2}}\n\n';
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const after = new URL(request.url).searchParams.get("after")!;
      requests.push(after);
      const stream = new ReadableStream({
        start(controller) {
          // Only events after `after`, like Compute; then stay open, as a live stream does.
          if (after === "latest" || Number(after) < 7) controller.enqueue(encoder.encode(event));
        },
        cancel() {
          if (requests.length === 1) firstClosed = true;
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const seen: string[] = [];
  let failures = 1;
  const controller = new AbortController();
  const following = followComputeEvents({
    url: `http://127.0.0.1:${server.port}`,
    serviceToken: "secret",
    onJobFinished: (received) => {
      if (failures-- > 0) throw new Error("database unavailable");
      seen.push(received.data!.jobId!);
    },
    signal: controller.signal,
  });
  for (let i = 0; i < 100 && seen.length < 1; i++) await Bun.sleep(30);
  controller.abort();
  await following;
  server.stop(true);
  expect(seen).toEqual(["job_1"]);
  expect(requests.slice(0, 2)).toEqual(["latest", "6"]);
  expect(firstClosed).toBe(true);
}, 15_000);

test("sandbox lifecycle events reach onSandboxLifecycle and advance the resume position", async () => {
  const requests: string[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      requests.push(new URL(request.url).searchParams.get("after")!);
      const first = requests.length === 1;
      const stream = new ReadableStream({
        start(controller) {
          if (first) {
            controller.enqueue(
              encoder.encode(
                'id: 3\nevent: sandbox.paused\ndata: {"sandboxId":"sbx_a","data":{"reason":"idle"}}\n\n' +
                  'id: 4\nevent: sandbox.terminated\ndata: {"sandboxId":"sbx_b","data":{"reason":"error"}}\n\n',
              ),
            );
            controller.close();
          }
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const seen: Array<[string, string | undefined]> = [];
  const controller = new AbortController();
  const following = followComputeEvents({
    url: `http://127.0.0.1:${server.port}`,
    serviceToken: "secret",
    onJobFinished: () => {},
    onSandboxLifecycle: (type, event) => void seen.push([type, event.sandboxId]),
    signal: controller.signal,
  });
  for (let i = 0; i < 100 && requests.length < 2; i++) await Bun.sleep(30);
  controller.abort();
  await following;
  server.stop(true);
  expect(seen).toEqual([
    ["sandbox.paused", "sbx_a"],
    ["sandbox.terminated", "sbx_b"],
  ]);
  expect(requests.slice(0, 2)).toEqual(["latest", "4"]);
}, 15_000);

test("startComputeEvents connects once without subscribers and skips job lookups until one listens", async () => {
  const encoder = new TextEncoder();
  let connections = 0;
  let push: (message: string) => void = () => {};
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch() {
      connections++;
      const stream = new ReadableStream({
        start(controller) {
          push = (message) => controller.enqueue(encoder.encode(message));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const saved = {
    DEPLOYMENT_MODE: env.DEPLOYMENT_MODE,
    COMPUTE_URL: env.COMPUTE_URL,
    COMPUTE_SERVICE_TOKEN: env.COMPUTE_SERVICE_TOKEN,
  };
  Object.assign(env, {
    DEPLOYMENT_MODE: "managed",
    COMPUTE_URL: `http://127.0.0.1:${server.port}`,
    COMPUTE_SERVICE_TOKEN: "secret",
  });
  const findFirst = spyOn(db.query.workspace, "findFirst").mockResolvedValue({
    id: "ws_1",
    userId: "user_1",
  } as never);
  try {
    expect(startComputeEvents()).toBe(true);
    expect(startComputeEvents()).toBe(true);
    for (let i = 0; i < 100 && connections < 1; i++) await Bun.sleep(30);

    // Nobody subscribed: the job event is dropped without a database query.
    push(
      'id: 1\nevent: job.finished\ndata: {"sandboxId":"sbx_a","data":{"jobId":"job_1","status":"succeeded","exitCode":0}}\n\n',
    );
    await Bun.sleep(100);
    expect(findFirst).not.toHaveBeenCalled();

    const received: unknown[] = [];
    computeJobEvents()!.on("user_1", (event) => received.push(event));
    push(
      'id: 2\nevent: job.finished\ndata: {"sandboxId":"sbx_a","data":{"jobId":"job_2","status":"failed","exitCode":137,"oomKilled":true}}\n\n',
    );
    for (let i = 0; i < 100 && received.length < 1; i++) await Bun.sleep(30);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(received).toEqual([
      { sandboxId: "ws_1", jobId: "job_2", status: "failed", exitCode: 137, oomKilled: true },
    ]);
    // Neither start nor the subscriber opened a second connection.
    expect(connections).toBe(1);
  } finally {
    computeJobEvents()?.removeAllListeners();
    stopComputeEvents();
    findFirst.mockRestore();
    Object.assign(env, saved);
    server.stop(true);
  }
}, 15_000);

test("sandbox lifecycle events settle with the provider's stop reason", async () => {
  const encoder = new TextEncoder();
  let push: (message: string) => void = () => {};
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch() {
      const stream = new ReadableStream({
        start(controller) {
          push = (message) => controller.enqueue(encoder.encode(message));
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const saved = {
    DEPLOYMENT_MODE: env.DEPLOYMENT_MODE,
    COMPUTE_URL: env.COMPUTE_URL,
    COMPUTE_SERVICE_TOKEN: env.COMPUTE_SERVICE_TOKEN,
  };
  Object.assign(env, {
    DEPLOYMENT_MODE: "managed",
    COMPUTE_URL: `http://127.0.0.1:${server.port}`,
    COMPUTE_SERVICE_TOKEN: "secret",
  });
  const settle = spyOn(lifecycle, "settleProviderLifecycleEvent").mockResolvedValue([]);
  try {
    expect(startComputeEvents()).toBe(true);
    for (let i = 0; i < 100 && settle.mock.calls.length < 2; i++) {
      if (i === 3)
        push(
          'id: 1\nevent: sandbox.terminated\ndata: {"sandboxId":"sbx_a","data":{"at":"2026-12-17T08:00:00.000Z","stopped":{"reason":"oom","detail":"Killed"}}}\n\n' +
            'id: 2\nevent: sandbox.paused\ndata: {"sandboxId":"sbx_b","data":{"reason":"error"}}\n\n',
        );
      await Bun.sleep(30);
    }
    const calls = settle.mock.calls.map(([input]) => ({
      kind: input.kind,
      stopped: input.stopped,
    }));
    expect(calls).toEqual([
      { kind: "terminated", stopped: { reason: "oom", detail: "Killed" } },
      { kind: "paused", stopped: { reason: "error" } },
    ]);
    expect(settle.mock.calls[0]![0].eventDate.toISOString()).toBe("2026-12-17T08:00:00.000Z");
  } finally {
    stopComputeEvents();
    settle.mockRestore();
    Object.assign(env, saved);
    server.stop(true);
  }
}, 15_000);
