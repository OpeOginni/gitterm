import { describe, expect, test } from "bun:test";
import {
  createInstaboxSandboxTransport,
  INSTABOX_MAC_PREFIX,
  INSTABOX_WINDOWS_PREFIX,
} from "./instabox";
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

function json(data: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

const apiError = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  json({ error: { code, message: code, ...extra } }, status);

const pathOf = (req: RecordedRequest) => {
  const url = new URL(req.url);
  return url.pathname + url.search;
};

async function failureOf(promise: Promise<unknown>): Promise<SandboxProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SandboxProviderError);
    return error as SandboxProviderError;
  }
  throw new Error("expected a failure");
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
      if (req.method === "DELETE" && path === `/v1/machines/${machineId}?now=true`) {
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
    expect(createReq.headers.authorization).toBe("Bearer ibk_test");
    expect(createReq.headers["x-api-key"]).toBeUndefined();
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
      (r) => r.method === "DELETE" && r.url.endsWith(`/v1/machines/${machineId}?now=true`),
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
        expect(new URL(req.url).search).toBe("?now=true");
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
    expect(requests.some((r) => r.url.endsWith(`/v1/machines/${rawId}/stop?now=true`))).toBe(true);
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

describe("InstaBox edge cases", () => {
  const id = "m_dddddddddddddddddddddddddd";

  test("refuses macOS combined with a size, GPU or other template at construction", () => {
    for (const extra of [{ vcpus: 4 }, { memMiB: 8192 }, { gpu: "l4" }, { template: "ubuntu" }])
      expect(() => createInstaboxSandboxTransport({ apiKey: "k", macOS: true, ...extra })).toThrow(
        /fixed size/,
      );
    expect(() =>
      createInstaboxSandboxTransport({ apiKey: "k", macOS: true, template: "macos" }),
    ).not.toThrow();
  });

  test("sends GPU, template, orgId and baseURL, and drops reserved env names", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "op", machineId: id, state: "succeeded", machine: { id, state: "running" } }),
    );
    const transport = createInstaboxSandboxTransport(
      { apiKey: "k", orgId: "org_1", baseURL: "https://ib.example/", gpu: "l4:2" },
      fetchMock,
    );
    await transport.create({
      labels: { "bad key!": "x", ok: "y" },
      timeoutMs: 60_000,
      template: "cuda",
      env: { PATH: "/x", SSH_AUTH_SOCK: "/s", INSTABOX_X: "1", TERM: "x", "1BAD": "z", KEEP: "1" },
    });
    expect(requests[0]!.url).toBe("https://ib.example/v1/machines");
    expect(requests[0]!.body).toMatchObject({
      orgId: "org_1",
      templateId: "cuda",
      gpu: "l4:2",
      env: { KEEP: "1" },
      metadata: { ok: "y" },
      deleteAfterSeconds: 60,
    });
    expect(Object.keys((requests[0]!.body as { env: object }).env)).toEqual(["KEEP"]);
    expect((requests[0]!.body as { metadata: object }).metadata).toEqual({ ok: "y" });
  });

  test("a snapshot create drops the size and keeps no deleteAt when sandboxes pause", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "op", machineId: id, state: "succeeded", machine: { id, state: "running" } }),
    );
    const transport = createInstaboxSandboxTransport(
      { apiKey: "k", vcpus: 8, memMiB: 16384 },
      fetchMock,
    );
    await transport.create({
      labels: {},
      timeoutMs: 600_000,
      snapshot: "sn_1",
      onTimeout: "pause",
    });
    const body = requests[0]!.body as Record<string, unknown>;
    expect(body.snapshotId).toBe("sn_1");
    expect(body.vcpus).toBeUndefined();
    expect(body.memMiB).toBeUndefined();
    expect(body.deleteAfterSeconds).toBeUndefined();
  });

  test("a create whose operation fails deletes the machine it placed", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = pathOf(req);
      if (req.method === "POST" && path === "/v1/machines")
        return json({ id: "op_c", machineId: id, state: "running" }, 202);
      if (path.startsWith("/v1/operations/op_c"))
        return json({
          id: "op_c",
          machineId: id,
          state: "failed",
          error: { code: "no_capacity", message: "no hosts" },
        });
      if (req.method === "DELETE") return json({ id: "op_d", machineId: id, state: "succeeded" });
      return json({}, 500);
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const error = await failureOf(transport.create({ labels: {}, timeoutMs: 600_000 }));
    expect(error.message).toMatch(/no capacity/);
    expect(error.leftoverId).toBeUndefined();
    const del = requests.find((r) => r.method === "DELETE");
    expect(del?.url).toEndWith(`/v1/machines/${id}?now=true`);
    expect(del?.headers["x-confirm-delete"]).toBe(id);
  });

  test("a create that cannot read its machine or delete it reports leftoverId", async () => {
    const { fetch: fetchMock } = mockFetch((req) => {
      const path = pathOf(req);
      if (req.method === "POST" && path === "/v1/machines")
        return json({ id: "op_c", machineId: id, state: "succeeded" }, 202);
      if (req.method === "GET" && path === `/v1/machines/${id}`)
        return apiError(503, "host_unavailable");
      if (req.method === "DELETE") return apiError(500, "internal");
      return json({}, 500);
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const error = await failureOf(transport.create({ labels: {}, timeoutMs: 600_000 }));
    expect(error.leftoverId).toBe(id);
  });

  test("a failed macOS prepare deletes the Mac under its mac- handle", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = pathOf(req);
      if (req.method === "POST" && path === "/v1/machines")
        return json({
          id: "op",
          machineId: id,
          state: "succeeded",
          machine: { id, state: "running", template: { id: "macos" }, suspendable: false },
        });
      if (path === `/v1/machines/${id}/exec`)
        return json({ exitCode: 127, stdout: "", stderr: "python3: not found", timedOut: false });
      if (req.method === "DELETE") return json({ id: "op_d", machineId: id, state: "succeeded" });
      return json({}, 500);
    });
    const transport = createInstaboxSandboxTransport(
      { apiKey: "k", macOS: true, acceptMinimumLease: true },
      fetchMock,
    );
    const error = await failureOf(transport.create({ labels: {}, timeoutMs: 600_000 }));
    expect(error.message).toMatch(/Xcode Command Line Tools/);
    expect(error.leftoverId).toBeUndefined();
    expect(requests.find((r) => r.method === "DELETE")?.url).toEndWith(
      `/v1/machines/${id}?now=true`,
    );
  });

  test("a macOS delete inside the lease runs now and is waited on", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "DELETE")
        return json({ id: "op_d", machineId: id, state: "running" }, 202);
      if (pathOf(req) === "/v1/operations/op_d?wait=10")
        return json({ id: "op_d", machineId: id, state: "succeeded" });
      return json({}, 500);
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.destroy(`${INSTABOX_MAC_PREFIX}${id}`);
    expect(requests.map((r) => `${r.method} ${pathOf(r)}`)).toEqual([
      `DELETE /v1/machines/${id}?now=true`,
      "GET /v1/operations/op_d?wait=10",
    ]);
    expect(requests[0]!.headers["x-confirm-delete"]).toBe(id);
  });

  test("a stop or delete InstaBox schedules for later is a failure, not a success", async () => {
    const { fetch: fetchMock } = mockFetch(() =>
      json(
        { id: "op_s", machineId: id, state: "queued", scheduledAt: "2026-12-18T00:00:00Z" },
        202,
      ),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const mac = `${INSTABOX_MAC_PREFIX}${id}`;
    expect((await failureOf(transport.destroy(mac))).message).toMatch(/scheduled/);
    expect((await failureOf(transport.pause(mac))).message).toMatch(/scheduled/);
  });

  test("a delete that meets a running operation waits for it and retries", async () => {
    let deletes = 0;
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = pathOf(req);
      if (req.method === "DELETE") {
        deletes++;
        if (deletes === 1) return apiError(409, "operation_conflict", { operationId: "op_setup" });
        if (deletes === 2)
          return json(
            { error: { code: "operation_conflict", message: "setup", retryable: true } },
            409,
            { "Retry-After": "0" },
          );
        return json({ id: "op_d", machineId: id, state: "running" }, 202);
      }
      if (path === "/v1/operations/op_setup?wait=10")
        return json({ id: "op_setup", machineId: id, state: "succeeded" });
      if (path === "/v1/operations/op_d?wait=10")
        return json({ id: "op_d", machineId: id, state: "succeeded" });
      return json({}, 500);
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.destroy(id);
    expect(deletes).toBe(3);
    expect(requests.map((r) => `${r.method} ${pathOf(r)}`)).toEqual([
      `DELETE /v1/machines/${id}?now=true`,
      "GET /v1/operations/op_setup?wait=10",
      `DELETE /v1/machines/${id}?now=true`,
      `DELETE /v1/machines/${id}?now=true`,
      "GET /v1/operations/op_d?wait=10",
    ]);
    // Each attempt is its own request, so each has its own idempotency key.
    const keys = requests
      .filter((r) => r.method === "DELETE")
      .map((r) => r.headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(3);
  });

  test("a conflict that is not retryable, and an already deleted machine", async () => {
    let status = 409;
    const { fetch: fetchMock } = mockFetch(() =>
      status === 409 ? apiError(409, "operation_conflict") : apiError(404, "not_found"),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect((await failureOf(transport.destroy(id))).code).toBe("provider");
    status = 404;
    await transport.destroy(id);
  });

  test("info maps a missing machine to terminated and machine states to Gitterm states", async () => {
    let state = "running";
    let missing = false;
    const { fetch: fetchMock } = mockFetch(() =>
      missing
        ? apiError(404, "not_found")
        : json({ id, state, metadata: { a: "1" }, deleteAt: "2026-12-18T00:00:00Z" }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const states: Record<string, string> = {
      running: "running",
      creating: "pending",
      starting: "pending",
      resuming: "pending",
      suspended: "paused",
      suspending: "paused",
      stopped: "paused",
      stopping: "paused",
      deleting: "terminated",
      deleted: "terminated",
      error: "terminated",
    };
    for (const [raw, mapped] of Object.entries(states)) {
      state = raw;
      expect((await transport.info(id)).state).toBe(mapped as never);
    }
    expect((await transport.info(id)).stopped).toEqual({ reason: "error" });
    state = "deleted";
    expect((await transport.info(id)).stopped).toBeUndefined();
    expect((await transport.info(id)).expiresAt).toBe("2026-12-18T00:00:00Z");
    missing = true;
    expect(await transport.info(id)).toMatchObject({ id, state: "terminated" });
  });

  test("classifies InstaBox errors", async () => {
    const cases: [Response, string, RegExp?][] = [
      [apiError(400, "minimum_lease_required"), "provider", /24 hours/],
      [apiError(503, "no_capacity", { retryable: true }), "provider", /no capacity/],
      [apiError(429, "quota_exceeded"), "rate_limited"],
      [apiError(429, "rate_limited"), "rate_limited"],
      [apiError(400, "spec_not_allowed"), "provider", /machine size/],
      [apiError(403, "template_not_allowed"), "provider", /template/],
      [apiError(401, "invalid_key"), "auth"],
      [apiError(401, "revoked_key"), "auth", /revoked_key/],
      [apiError(403, "forbidden"), "provider", /forbidden/],
      [
        apiError(403, "missing_scope", { requiredScopes: ["machines:write"] }),
        "scope",
        /machines:write/,
      ],
      [apiError(402, "credit_exhausted"), "billing", /credit_exhausted/],
      [
        apiError(402, "payment_method_required", { hint: "Add a card." }),
        "billing",
        /Add a card\./,
      ],
      [apiError(402, "something_new"), "billing"],
      [new Response("<html>bad gateway</html>", { status: 502 }), "provider", /HTTP 502/],
    ];
    for (const [response, code, message] of cases) {
      const { fetch: fetchMock } = mockFetch(() => response.clone());
      const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
      const error = await failureOf(transport.create({ labels: {}, timeoutMs: 600_000 }));
      expect(error.code).toBe(code as never);
      if (message) expect(error.message).toMatch(message);
    }
  });

  test("a timed-out command is a timeout; a non-zero exit is a result", async () => {
    let timedOut = true;
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ exitCode: timedOut ? 124 : 3, stdout: "", stderr: "boom", timedOut }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const error = await failureOf(transport.run(id, "sleep 999", { timeoutMs: 5_000_000 }));
    expect(error.code).toBe("timeout");
    // InstaBox caps exec at 600 seconds.
    expect((requests[0]!.body as { timeoutSeconds: number }).timeoutSeconds).toBe(600);
    timedOut = false;
    expect(await transport.run(id, "false", { env: { A: "1" } })).toEqual({
      exitCode: 3,
      stdout: "",
      stderr: "boom",
    });
    expect(requests[1]!.body).toMatchObject({
      envs: { A: "1" },
      noHistory: true,
      timeoutSeconds: 60,
    });
  });

  test("macOS commands find the setsid and sha256sum shims", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ exitCode: 0, stdout: "", stderr: "", timedOut: false }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.run(`${INSTABOX_MAC_PREFIX}${id}`, "setsid -w true");
    expect(requests[0]!.url).toEndWith(`/v1/machines/${id}/exec`);
    expect((requests[0]!.body as { cmd: string }).cmd).toStartWith(
      'export PATH="$HOME/.local/bin:$PATH"',
    );
  });

  test("file errors say what is wrong with the path", async () => {
    let response: () => Response = () => apiError(409, "machine_not_running");
    const { fetch: fetchMock, requests } = mockFetch(() => response());
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);

    let error = await failureOf(transport.readFile(id, "/data/home/a.txt"));
    expect(error.code).toBe("provider");
    expect(error.message).toMatch(/not running/);

    response = () => apiError(409, "not_a_file");
    error = await failureOf(transport.readFile(id, "/data/home"));
    expect(error.message).toMatch(/\/data\/home: the path is a directory/);

    response = () => apiError(404, "not_found");
    error = await failureOf(transport.readFile(id, "/data/home/missing"));
    expect(error.code).toBe("not_found");

    // A path the sandbox user cannot write is not a credential problem.
    response = () => apiError(403, "permission_denied");
    error = await failureOf(transport.writeFile(id, "/etc/x", new Uint8Array([1])));
    expect(error.code).toBe("provider");
    expect(error.message).toMatch(/cannot access/);

    response = () => apiError(507, "no_space");
    error = await failureOf(transport.writeFile(id, "/data/home/big", new Uint8Array([1])));
    expect(error.message).toMatch(/disk is full/);

    const write = requests.findLast((r) => r.method === "PUT")!;
    const url = new URL(write.url);
    expect(url.pathname).toBe(`/v1/machines/${id}/files`);
    expect(url.searchParams.get("path")).toBe("/data/home/big");
    expect(url.searchParams.get("parents")).toBe("true");
    expect(write.headers["content-type"]).toBe("application/octet-stream");
  });

  test("public previews publish a public port with no access header", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "GET")
        return json({ id, state: "running", metadata: { gitterm_public_previews: "true" } });
      return json({ port: 3000, access: "public", url: "https://3000-box.instabox.sh" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect(await transport.preview(id, 3000)).toEqual({
      url: "https://3000-box.instabox.sh",
      headers: {},
    });
    expect(requests[1]!.body).toEqual({ port: 3000, access: "public" });
  });

  test("an agent workspace publishes only its agent port; user ports stay private", async () => {
    let token = 0;
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "POST" && pathOf(req) === "/v1/machines")
        return json({
          id: "op",
          machineId: id,
          state: "succeeded",
          machine: { id, state: "running" },
        });
      const body = req.body as { port: number; access: string };
      if (body.access === "public")
        return json({ port: body.port, access: "public", url: `https://${body.port}-box` });
      token++;
      return json({
        port: body.port,
        access: "private",
        url: `https://${body.port}-box`,
        token: `ibp_${token}`,
      });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.create({
      labels: { gitterm_agent_port: "4096" },
      timeoutMs: 600_000,
      publicPreviews: true,
    });
    expect(await transport.preview(id, 4096)).toEqual({ url: "https://4096-box", headers: {} });
    expect(await transport.preview(id, 3000)).toEqual({
      url: "https://3000-box",
      headers: { Authorization: "Bearer ibp_1" },
    });
    expect(requests.slice(1).map((r) => r.body)).toEqual([
      { port: 4096, access: "public" },
      { port: 3000, access: "private" },
    ]);

    // A fresh transport reads the same policy from the machine's metadata.
    const { fetch: readFetch, requests: readRequests } = mockFetch((req) => {
      if (req.method === "GET")
        return json({
          id,
          state: "running",
          metadata: { gitterm_public_previews: "true", gitterm_agent_port: "4096" },
        });
      return json({ port: 3000, access: "private", url: "https://3000-box", token: "ibp_x" });
    });
    const fresh = createInstaboxSandboxTransport({ apiKey: "k" }, readFetch);
    expect((await fresh.preview(id, 3000)).headers).toEqual({ Authorization: "Bearer ibp_x" });
    expect(readRequests[1]!.body).toEqual({ port: 3000, access: "private" });
  });

  test("public previews label the sandbox at create", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "op", machineId: id, state: "succeeded", machine: { id, state: "running" } }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.create({ labels: {}, timeoutMs: 600_000, publicPreviews: true });
    expect(requests[0]!.body).toMatchObject({ metadata: { gitterm_public_previews: "true" } });
  });

  test("a deleted sandbox forgets its cached preview token", async () => {
    let token = 0;
    const { fetch: fetchMock } = mockFetch((req) => {
      if (req.method === "GET") return json({ id, state: "running", metadata: {} });
      if (req.method === "DELETE") return json({ id: "op", machineId: id, state: "succeeded" });
      token++;
      return json({ port: 3000, access: "private", url: "https://u", token: `ibp_${token}` });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect((await transport.preview(id, 3000)).headers).toEqual({ Authorization: "Bearer ibp_1" });
    await transport.destroy(id);
    expect((await transport.preview(id, 3000)).headers).toEqual({ Authorization: "Bearer ibp_2" });
  });

  test("a paused sandbox that lost its processes resumes from disk", async () => {
    const { fetch: fetchMock } = mockFetch(() =>
      json({
        id: "op",
        machineId: id,
        state: "succeeded",
        machine: { id, state: "running", runtime: { ready: true, processesPreserved: false } },
      }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect(await transport.resume(id)).toEqual({ fromDisk: true });
  });

  test("resumeFromDisk discards a paused sandbox's memory, then boots from disk", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "GET") return json({ id, state: "suspended" });
      return json({ id: "op", machineId: id, state: "succeeded" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect(await transport.resumeFromDisk!(id)).toEqual({ fromDisk: true });
    expect(requests.map((r) => [r.method, pathOf(r), r.body])).toEqual([
      ["GET", `/v1/machines/${id}`, undefined],
      ["POST", `/v1/machines/${id}/stop`, { discardMemory: true }],
      ["POST", `/v1/machines/${id}/start`, {}],
    ]);
  });

  test("resumeFromDisk of a stopped sandbox only starts it", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "GET") return json({ id, state: "stopped" });
      return json({ id: "op", machineId: id, state: "succeeded" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.resumeFromDisk!(id);
    expect(requests.map((r) => pathOf(r))).toEqual([
      `/v1/machines/${id}`,
      `/v1/machines/${id}/start`,
    ]);
  });

  test("a lease opt-in that is not the literal true never leases a Mac", async () => {
    const notTrue = "false" as unknown as boolean;
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "op", machineId: id, state: "succeeded" }),
    );
    const byConfig = createInstaboxSandboxTransport(
      { apiKey: "k", macOS: true, acceptMinimumLease: notTrue },
      fetchMock,
    );
    expect((await failureOf(byConfig.create({ labels: {}, timeoutMs: 600_000 }))).message).toMatch(
      /24 hours/,
    );
    const byMachine = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await failureOf(
      byMachine.create({
        labels: {},
        timeoutMs: 600_000,
        machine: { macOS: true, acceptMinimumLease: notTrue },
      }),
    );
    expect(requests).toHaveLength(0);
    // A string `macOS` does not pick a Mac either.
    await byMachine.create({
      labels: {},
      timeoutMs: 600_000,
      machine: { macOS: "true", acceptMinimumLease: "true" },
    });
    expect(requests[0]!.body).not.toHaveProperty("acceptMinimumLease");
    expect(requests[0]!.body).not.toHaveProperty("templateId");
    await byConfig.resume(`${INSTABOX_MAC_PREFIX}${id}`);
    expect(requests.at(-1)!.body).toEqual({});
  });

  test("starting a Mac sends the lease opt-in only when the account accepted it", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "op", machineId: id, state: "succeeded" }),
    );
    const mac = `${INSTABOX_MAC_PREFIX}${id}`;
    await createInstaboxSandboxTransport(
      { apiKey: "k", acceptMinimumLease: true },
      fetchMock,
    ).resume(mac);
    await createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock).resume(mac);
    await createInstaboxSandboxTransport(
      { apiKey: "k", acceptMinimumLease: true },
      fetchMock,
    ).resume(id);
    expect(requests.map((r) => r.body)).toEqual([{ acceptMinimumLease: true }, {}, {}]);
  });

  test("a macOS stop runs now and is waited on", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "POST") return json({ id: "op_s", machineId: id, state: "running" }, 202);
      return json({ id: "op_s", machineId: id, state: "succeeded" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.pause(`${INSTABOX_MAC_PREFIX}${id}`);
    expect(requests.map((r) => `${r.method} ${pathOf(r)}`)).toEqual([
      `POST /v1/machines/${id}/stop?now=true`,
      "GET /v1/operations/op_s?wait=10",
    ]);
  });

  test("a Linux machine that cannot suspend stops now instead", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = pathOf(req);
      if (path.endsWith("/suspend")) return apiError(400, "not_suspendable");
      if (req.method === "GET") return json({ id, state: "running", suspendable: false });
      return json({ id: "op_s", machineId: id, state: "succeeded" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.pause(id);
    expect(requests.map((r) => `${r.method} ${pathOf(r)}`)).toEqual([
      `POST /v1/machines/${id}/suspend`,
      `GET /v1/machines/${id}`,
      `POST /v1/machines/${id}/stop?now=true`,
    ]);
  });

  test("pausing a paused sandbox does nothing", async () => {
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "POST")
        return json({ error: { code: "operation_conflict", message: "already suspended" } }, 409);
      return json({ id, state: "suspended" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.pause(id);
    expect(requests.map((r) => `${r.method} ${pathOf(r)}`)).toEqual([
      `POST /v1/machines/${id}/suspend`,
      `GET /v1/machines/${id}`,
    ]);
  });

  test("a failed snapshot reports InstaBox's reason", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() =>
      json({ id: "sn_1", status: "failed", error: "disk busy" }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    const error = await failureOf(transport.snapshots!.create(id, "sn_bad name"));
    expect(error.message).toMatch(/disk busy/);
    const name = (requests[0]!.body as { name: string }).name;
    expect(name).toMatch(/^gt-sn_bad-name-[0-9a-f]{8}$/);
  });

  test("deleting a snapshot that is gone succeeds", async () => {
    const { fetch: fetchMock, requests } = mockFetch(() => apiError(404, "not_found"));
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    await transport.snapshots!.delete("sn_gone");
    expect(requests[0]!.headers["x-confirm-delete"]).toBe("sn_gone");
  });

  test("list recognises Macs by template and lease and Windows by template", async () => {
    const { fetch: fetchMock } = mockFetch(() =>
      json({
        machines: [
          { id: "m_mac", state: "stopped", template: { id: "macos" } },
          { id: "m_lease", state: "running", lease: { id: 1 } },
          { id: "m_win", state: "running", template: { id: "windows" } },
          { id: "m_linux", state: "running" },
        ],
        nextCursor: null,
      }),
    );
    const transport = createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock);
    expect((await transport.list({})).map((i) => i.id)).toEqual([
      `${INSTABOX_MAC_PREFIX}m_mac`,
      `${INSTABOX_MAC_PREFIX}m_lease`,
      `${INSTABOX_WINDOWS_PREFIX}m_win`,
      "m_linux",
    ]);
  });

  test("creates Windows sandbox with win- prefix, runs Cygwin setup, translates paths, and runs commands via Cygwin bash", async () => {
    const rawId = "m_eeeeeeeeeeeeeeeeeeeeeeeeee";
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = new URL(req.url).pathname + new URL(req.url).search;
      if (req.method === "POST" && path === "/v1/machines") {
        return json({
          id: "op_win",
          machineId: rawId,
          state: "succeeded",
          machine: {
            id: rawId,
            state: "running",
            suspendable: false,
            template: { id: "windows" },
            metadata: { gitterm_os: "windows" },
          },
        });
      }
      if (req.method === "POST" && path === `/v1/machines/${rawId}/exec`) {
        return json({ exitCode: 0, stdout: "ok\n", stderr: "" });
      }
      if (req.method === "PUT" && path.startsWith(`/v1/machines/${rawId}/files?`)) {
        return json({ created: true });
      }
      if (req.method === "GET" && path.startsWith(`/v1/machines/${rawId}/files/content?`)) {
        return new Response(new Uint8Array([65, 66]), { status: 200 });
      }
      return json({ error: { code: "not_found", message: path } }, 404);
    });

    const transport = createInstaboxSandboxTransport(
      { apiKey: "ibk_test", windows: true, vcpus: 4, memMiB: 8192 },
      fetchMock,
    );
    const created = await transport.create({ labels: {}, timeoutMs: 600_000 });
    expect(created.id).toBe(`${INSTABOX_WINDOWS_PREFIX}${rawId}`);
    expect(requests[0]?.body).toMatchObject({
      templateId: "windows",
      vcpus: 4,
      memMiB: 8192,
      metadata: { gitterm_os: "windows" },
    });
    const setupReq = requests[1];
    expect((setupReq?.body as { argv?: string[] } | undefined)?.argv?.[0]).toBe("powershell.exe");

    await transport.run(created.id, "echo hi", { cwd: "/data/home" });
    const runReq = requests[2];
    expect((runReq?.body as { argv?: string[] } | undefined)?.argv?.[0]).toBe(
      "C:\\cygwin64\\bin\\bash.exe",
    );

    await transport.writeFile(created.id, "/data/home/f.txt", new Uint8Array([65, 66]));
    expect(new URL(requests[3]!.url).searchParams.get("path")).toBe("C:/cygwin64/data/home/f.txt");

    const bytes = await transport.readFile(created.id, "/data/home/f.txt");
    expect(new URL(requests[4]!.url).searchParams.get("path")).toBe("C:/cygwin64/data/home/f.txt");
    expect(Array.from(bytes)).toEqual([65, 66]);
  });

  test("Windows keeps env out of create, writes it to a private file, and sources it per command", async () => {
    const rawId = "m_ffffffffffffffffffffffffff";
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      if (req.method === "POST" && pathOf(req) === "/v1/machines")
        return json({
          id: "op",
          machineId: rawId,
          state: "succeeded",
          machine: { id: rawId, state: "running", template: { id: "windows" } },
        });
      if (req.method === "PUT") return json({ created: true });
      return json({ exitCode: 0, stdout: "", stderr: "" });
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "k", windows: true }, fetchMock);
    const created = await transport.create({
      labels: {},
      timeoutMs: 600_000,
      env: { API_TOKEN: "s3cr'et", HOME: "/x" },
    });
    expect(requests[0]!.body).not.toHaveProperty("env");

    const put = requests.find((r) => r.method === "PUT")!;
    expect(new URL(put.url).searchParams.get("path")).toBe("C:/cygwin64/data/home/.gitterm-env");
    expect(new TextDecoder().decode(put.body as Uint8Array)).toBe(
      `export API_TOKEN='s3cr'"'"'et'\n`,
    );
    const chmod = requests.at(-1)!.body as { argv: string[] };
    expect(chmod.argv[2]).toContain("chmod 600 /data/home/.gitterm-env");

    await transport.run(created.id, "echo $API_TOKEN", { env: { API_TOKEN: "override" } });
    const run = requests.at(-1)!.body as { argv: string[]; envs: Record<string, string> };
    expect(run.envs).toEqual({ API_TOKEN: "override" });
    const script = run.argv[2]!;
    // The file's value never reaches the command; the per-command value is restored after sourcing.
    expect(script).not.toContain("s3cr");
    expect(script).toContain(
      '__gitterm0="$API_TOKEN"; [ -f /data/home/.gitterm-env ] && . /data/home/.gitterm-env; export API_TOKEN="$__gitterm0"',
    );
  });
});

describe("InstaBox credentials", () => {
  const machine = { id: "m_1", state: "running", metadata: {} };
  const created = (req: RecordedRequest) =>
    req.method === "POST" ? json({ machine, operation: null }, 201) : json(machine);

  test("sends API keys and OAuth tokens as a bearer header, and drops orgId for OAuth", async () => {
    const byKey = mockFetch(created);
    await createInstaboxSandboxTransport({ apiKey: "ibk_key", orgId: "org_1" }, byKey.fetch).create(
      { labels: {}, timeoutMs: 600_000 },
    );
    expect(byKey.requests[0]!.headers.authorization).toBe("Bearer ibk_key");
    expect(byKey.requests[0]!.headers["x-api-key"]).toBeUndefined();
    expect(byKey.requests[0]!.body).toMatchObject({ orgId: "org_1" });

    const byToken = mockFetch(created);
    let calls = 0;
    await createInstaboxSandboxTransport(
      {
        accessToken: async () => `iboa_${++calls}`,
        orgId: "org_1",
      },
      byToken.fetch,
    ).create({ labels: {}, timeoutMs: 600_000 });
    expect(byToken.requests[0]!.headers.authorization).toBe("Bearer iboa_1");
    expect(byToken.requests[0]!.body).not.toHaveProperty("orgId");
    // The token getter runs before every request.
    expect(byToken.requests.at(-1)!.headers.authorization).toBe(`Bearer iboa_${calls}`);
    expect(calls).toBe(byToken.requests.length);
  });

  test("requires an accessToken or apiKey", () => {
    expect(() => createInstaboxSandboxTransport({})).toThrow(SandboxProviderError);
  });

  test("refreshes an expired token once and resends the request", async () => {
    const failed: string[] = [];
    const { fetch: fetchMock, requests } = mockFetch((req) =>
      req.headers.authorization === "Bearer iboa_old"
        ? apiError(401, "expired_key")
        : json(machine),
    );
    const transport = createInstaboxSandboxTransport(
      {
        accessToken: "iboa_old",
        onAuthExpired: async (token) => {
          failed.push(token);
          return "iboa_new";
        },
      },
      fetchMock,
    );
    expect((await transport.info("m_1")).state).toBe("running");
    expect(failed).toEqual(["iboa_old"]);
    expect(requests.map((r) => r.headers.authorization)).toEqual([
      "Bearer iboa_old",
      "Bearer iboa_new",
    ]);
  });

  test("does not refresh other 401s, or when the refresh gives up", async () => {
    let refreshes = 0;
    const reported: string[] = [];
    const onAuthExpired = async () => {
      refreshes++;
      return null;
    };
    const onAuthRevoked = async (token: string) => void reported.push(token);
    const revoked = mockFetch(() => apiError(401, "revoked_key"));
    const error = await failureOf(
      createInstaboxSandboxTransport(
        { accessToken: "t", onAuthExpired, onAuthRevoked },
        revoked.fetch,
      ).destroy("m_1"),
    );
    expect(error).toMatchObject({ code: "auth", providerCode: "revoked_key" });
    expect(refreshes).toBe(0);
    expect(reported).toEqual(["t"]);

    const expired = mockFetch(() => apiError(401, "expired_key"));
    const again = await failureOf(
      createInstaboxSandboxTransport(
        { accessToken: "t", onAuthExpired, onAuthRevoked },
        expired.fetch,
      ).destroy("m_1"),
    );
    expect(again.code).toBe("auth");
    expect(refreshes).toBe(1);
    expect(expired.requests).toHaveLength(1);
    // An expired token is not a revoked grant.
    expect(reported).toEqual(["t"]);
  });

  test("a refreshed token that is refused too is reported as revoked", async () => {
    const reported: string[] = [];
    const expired = mockFetch(() => apiError(401, "expired_key"));
    const error = await failureOf(
      createInstaboxSandboxTransport(
        {
          accessToken: "t",
          onAuthExpired: async () => "t2",
          onAuthRevoked: async (token) => {
            reported.push(token);
            throw new Error("database down");
          },
        },
        expired.fetch,
      ).destroy("m_1"),
    );
    expect(error.code).toBe("auth");
    expect(expired.requests).toHaveLength(2);
    expect(reported).toEqual(["t2"]);
  });

  test("billing failures carry the dashboard link and InstaBox's code", async () => {
    const { fetch: fetchMock } = mockFetch(() => apiError(402, "credit_exhausted"));
    const error = await failureOf(
      createInstaboxSandboxTransport({ apiKey: "k" }, fetchMock).create({
        labels: {},
        timeoutMs: 600_000,
      }),
    );
    expect(error).toMatchObject({
      code: "billing",
      billingUrl: "https://dashboard.instabox.sh/billing",
      providerCode: "credit_exhausted",
    });
  });

  test("a missing scope names the scopes the request needs", async () => {
    const { fetch: fetchMock } = mockFetch(() =>
      apiError(403, "missing_scope", { requiredScopes: ["machines:write", "ports:write"] }),
    );
    const error = await failureOf(
      createInstaboxSandboxTransport({ accessToken: "iboa_t" }, fetchMock).create({
        labels: {},
        timeoutMs: 600_000,
      }),
    );
    expect(error).toMatchObject({ code: "scope", providerCode: "missing_scope" });
    expect(error.message).toContain("machines:write, ports:write");
  });

  test("a launch reads the machine only through its create operation", async () => {
    const machine = { id: "m_1", state: "running", metadata: { gitterm_agent_port: "4096" } };
    const { fetch: fetchMock, requests } = mockFetch((req) => {
      const path = pathOf(req);
      if (path === "/v1/machines")
        return json({ id: "op_1", machineId: "m_1", state: "running" }, 202);
      if (path.startsWith("/v1/operations/"))
        return json({ id: "op_1", state: "succeeded", machine });
      if (path.endsWith("/exec")) return json({ exitCode: 0 });
      if (path.endsWith("/ports"))
        return json({ port: 4096, url: "https://p.example", token: "t" });
      return json({});
    });
    const transport = createInstaboxSandboxTransport({ apiKey: "ibk_test" }, fetchMock);
    const { id } = await transport.create({
      labels: { gitterm_agent_port: "4096" },
      timeoutMs: 600_000,
    });
    await transport.run(id, "true");
    await transport.writeFile(id, "/a", new Uint8Array());
    await transport.preview(id, 4096);
    await transport.preview(id, 4096);
    expect(requests.map((req) => `${req.method} ${new URL(req.url).pathname}`)).toEqual([
      "POST /v1/machines",
      "GET /v1/operations/op_1",
      "POST /v1/machines/m_1/exec",
      "PUT /v1/machines/m_1/files",
      "POST /v1/machines/m_1/ports",
    ]);
  });
});
