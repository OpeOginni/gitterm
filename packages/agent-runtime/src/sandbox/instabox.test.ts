import { describe, expect, test } from "bun:test";
import { createInstaboxSandboxTransport, INSTABOX_MAC_PREFIX } from "./instabox";
import { SandboxProviderError } from "./types";

type RecordedRequest = {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: unknown;
};

function mockFetch(handler: (req: RecordedRequest) => Response | Promise<Response>): {
  fetch: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
        headers[k.toLowerCase()] = v;
      }
    }
    let body: unknown = undefined;
    if (typeof init?.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    } else if (init?.body instanceof Uint8Array) {
      body = init.body;
    }
    const rec: RecordedRequest = { method, url, headers, body };
    requests.push(rec);
    return handler(rec);
  }) as typeof fetch;
  return { fetch: fn, requests };
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("createInstaboxSandboxTransport", () => {
  test("rejects empty apiKey", () => {
    expect(() => createInstaboxSandboxTransport({ apiKey: "  " })).toThrow(SandboxProviderError);
  });

  test("creates a Linux sandbox, polls operation, runs commands, reads/writes files, previews, snapshots, pauses/resumes, and destroys", async () => {
    const machineId = "m_aaaaaaaaaaaaaaaaaaaaaaaaaa";
    let opPolls = 0;
    let portPublishCalls = 0;
    let snapPolls = 0;

    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = new URL(req.url).pathname + new URL(req.url).search;
      if (req.method === "POST" && path === "/v1/machines") {
        return json({ id: "op_1", machineId, state: "running" }, 202);
      }
      if (req.method === "GET" && path === "/v1/operations/op_1?wait=10") {
        opPolls++;
        return json({
          id: "op_1",
          machineId,
          state: "succeeded",
          machine: {
            id: machineId,
            state: "running",
            metadata: { gitterm: "true" },
            createdAt: "2026-12-17T00:00:00Z",
            deleteAt: "2026-12-17T00:10:00Z",
          },
        });
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/exec`) {
        return json({ exitCode: 0, stdout: "hello\n", stderr: "" });
      }
      if (req.method === "PUT" && path.startsWith(`/v1/machines/${machineId}/files?`)) {
        return json({ created: true, size: 5 });
      }
      if (req.method === "GET" && path.startsWith(`/v1/machines/${machineId}/files/content?`)) {
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }
      if (req.method === "GET" && path === `/v1/machines/${machineId}`) {
        return json({
          id: machineId,
          state: "running",
          metadata: { gitterm: "true" },
          suspendable: true,
        });
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/ports`) {
        portPublishCalls++;
        return json({
          port: 3000,
          access: "private",
          url: "https://3000-box.instabox.sh",
          token: "ibp_secret_token",
        });
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/snapshots`) {
        return json({ id: "sn_123", status: "pending" }, 202);
      }
      if (req.method === "GET" && path === "/v1/snapshots/sn_123") {
        snapPolls++;
        return json({ id: "sn_123", status: "ready" });
      }
      if (req.method === "DELETE" && path === "/v1/snapshots/sn_123") {
        return new Response(null, { status: 204 });
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/suspend`) {
        return json({ id: "op_susp", machineId, state: "succeeded" }, 202);
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/start`) {
        return json({
          id: "op_start",
          machineId,
          state: "succeeded",
          machine: { id: machineId, state: "running", runtime: { processesPreserved: true } },
        });
      }
      if (req.method === "DELETE" && path === `/v1/machines/${machineId}`) {
        return json({ id: "op_del", machineId, state: "succeeded" }, 202);
      }
      return json(
        { error: { code: "not_found", message: `unexpected ${req.method} ${path}` } },
        404,
      );
    });

    const transport = createInstaboxSandboxTransport(
      { apiKey: "ibk_test", vcpus: 4, memMiB: 8192 },
      fetchMock,
    );

    const created = await transport.create({
      labels: { gitterm: "true" },
      timeoutMs: 600_000,
      env: { FOO: "bar", HOME: "/should-be-filtered" },
    });
    expect(created.id).toBe(machineId);
    expect(created.state).toBe("running");
    expect(opPolls).toBe(1);

    const createReq = requests[0]!;
    expect(createReq.headers["x-api-key"]).toBe("ibk_test");
    expect(createReq.headers["idempotency-key"]).toBeTruthy();
    expect(createReq.body).toMatchObject({
      vcpus: 4,
      memMiB: 8192,
      deleteAfterSeconds: 600,
      env: { FOO: "bar" },
      metadata: { gitterm: "true" },
    });
    expect((createReq.body as { env: Record<string, string> }).env.HOME).toBeUndefined();

    const exec = await transport.run(machineId, "echo hello", { cwd: "/data/home" });
    expect(exec).toEqual({ exitCode: 0, stdout: "hello\n", stderr: "" });

    await transport.writeFile(machineId, "/data/home/a.txt", new Uint8Array([104, 105]));
    const read = await transport.readFile(machineId, "/data/home/a.txt");
    expect(Array.from(read)).toEqual([1, 2, 3]);

    const p1 = await transport.preview(machineId, 3000);
    expect(p1).toEqual({
      url: "https://3000-box.instabox.sh",
      headers: { Authorization: "Bearer ibp_secret_token" },
    });
    // Cached on second call
    const p2 = await transport.preview(machineId, 3000);
    expect(p2).toEqual(p1);
    expect(portPublishCalls).toBe(1);

    const snapId = await transport.snapshots!.create(machineId, "my-snap");
    expect(snapId).toBe("sn_123");
    expect(snapPolls).toBe(1);
    await transport.snapshots!.delete(snapId);

    await transport.pause(machineId);
    expect(requests.some((r) => r.url.endsWith(`/v1/machines/${machineId}/suspend`))).toBe(true);
    const resumed = await transport.resume(machineId);
    expect(resumed).toBeUndefined();

    await transport.destroy(machineId);
    const delReq = requests.find(
      (r) => r.method === "DELETE" && r.url.endsWith(`/v1/machines/${machineId}`),
    );
    expect(delReq?.headers["x-confirm-delete"]).toBe(machineId);
  });

  test("refuses macOS creation without explicit acceptMinimumLease opt-in", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() => json({}));
    const transport = createInstaboxSandboxTransport(
      { apiKey: "ibk_test", macOS: true },
      fetchMock,
    );
    await expect(transport.create({ labels: {}, timeoutMs: 600_000 })).rejects.toThrow(/24 hours/);
    expect(requests).toHaveLength(0);
  });

  test("creates macOS sandbox with mac- prefix, runs prepare shim, and pauses with stop instead of suspend", async () => {
    const rawId = "m_bbbbbbbbbbbbbbbbbbbbbbbbbb";
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "POST" && path === "/v1/machines") {
        return json({
          id: "op_mac",
          machineId: rawId,
          state: "succeeded",
          machine: {
            id: rawId,
            state: "running",
            suspendable: false,
            template: { id: "macos" },
            lease: {
              id: 1,
              startedAt: "2026-12-17T00:00:00Z",
              chargeUntil: "2026-12-18T00:00:00Z",
              hourUSD: 0.5,
            },
            metadata: { gitterm_os: "macos" },
          },
        });
      }
      if (req.method === "POST" && path === `/v1/machines/${rawId}/exec`) {
        return json({ exitCode: 0, stdout: "Python 3.9.6\n", stderr: "" });
      }
      if (req.method === "GET" && path === `/v1/machines/${rawId}`) {
        return json({ id: rawId, state: "running", suspendable: false, template: { id: "macos" } });
      }
      if (req.method === "POST" && path === `/v1/machines/${rawId}/stop`) {
        return json({ id: "op_stop", machineId: rawId, state: "succeeded" });
      }
      if (req.method === "POST" && path === `/v1/machines/${rawId}/start`) {
        return json({ id: "op_start", machineId: rawId, state: "succeeded" });
      }
      return json({ error: { code: "not_found", message: path } }, 404);
    });

    const transport = createInstaboxSandboxTransport(
      { apiKey: "ibk_test", macOS: true, acceptMinimumLease: true },
      fetchMock,
    );
    const created = await transport.create({ labels: {}, timeoutMs: 600_000 });
    expect(created.id).toBe(`${INSTABOX_MAC_PREFIX}${rawId}`);
    expect(requests[0]?.body).toMatchObject({
      templateId: "macos",
      acceptMinimumLease: true,
    });
    // Prepare script ran via exec
    const execReq = requests.find((r) => r.url.endsWith(`/v1/machines/${rawId}/exec`));
    expect((execReq?.body as { cmd: string } | undefined)?.cmd).toContain("/Users/Shared/gitterm");

    await transport.pause(created.id);
    expect(requests.some((r) => r.url.endsWith(`/v1/machines/${rawId}/stop`))).toBe(true);
    expect(requests.some((r) => r.url.endsWith(`/v1/machines/${rawId}/suspend`))).toBe(false);

    const resumed = await transport.resume(created.id);
    expect(resumed).toEqual({ fromDisk: true });
  });

  test("rotates private preview token when port was already published without returning token", async () => {
    const machineId = "m_cccccccccccccccccccccccccc";
    let calls = 0;
    const { fetch: fetchMock } = mockFetch((req) => {
      const path = new URL(req.url).pathname;
      if (req.method === "GET" && path === `/v1/machines/${machineId}`) {
        return json({ id: machineId, state: "running", metadata: {} });
      }
      if (req.method === "POST" && path === `/v1/machines/${machineId}/ports`) {
        calls++;
        if (calls === 1) {
          return json({ port: 8080, access: "private", url: "https://8080-c.instabox.sh" });
        }
        return json({
          port: 8080,
          access: "private",
          url: "https://8080-c.instabox.sh",
          token: "ibp_rotated",
        });
      }
      return json({}, 404);
    });

    const transport = createInstaboxSandboxTransport({ apiKey: "ibk_test" }, fetchMock);
    const preview = await transport.preview(machineId, 8080);
    expect(calls).toBe(2);
    expect(preview).toEqual({
      url: "https://8080-c.instabox.sh",
      headers: { Authorization: "Bearer ibp_rotated" },
    });
  });

  test("lists sandboxes with metadata query parameters and pagination", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const url = new URL(req.url);
      if (url.searchParams.get("cursor") === "next_1") {
        return json({
          machines: [
            { id: "m_2", state: "suspended", metadata: { a: "1" } },
            { id: "m_3", state: "deleted", metadata: { a: "1" } },
          ],
        });
      }
      return json({
        machines: [{ id: "m_1", state: "running", metadata: { a: "1" } }],
        nextCursor: "next_1",
      });
    });

    const transport = createInstaboxSandboxTransport({ apiKey: "ibk_test" }, fetchMock);
    const items = await transport.list({ a: "1" });
    expect(items.map((i) => [i.id, i.state])).toEqual([
      ["m_1", "running"],
      ["m_2", "paused"],
    ]);
    expect(requests[0]?.url).toContain("metadata=a%3A1");
  });
});
