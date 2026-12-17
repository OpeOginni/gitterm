import { afterAll, expect, test } from "bun:test";
import { createGittermComputeTransport } from "./gitterm";

/** Managed-provider failures are not user credential errors. */
let reply: (request: Request) => Response | Promise<Response> = () => new Response("{}");
const compute = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => reply(request) });
afterAll(() => compute.stop(true));
const transport = createGittermComputeTransport({
  url: `http://127.0.0.1:${compute.port}`,
  serviceToken: "token",
});

test("a rejected service token says which setting to fix", async () => {
  reply = () => Response.json({ error: { code: "unauthorized" } }, { status: 401 });
  await expect(transport.list({})).rejects.toMatchObject({
    code: "provider",
    message: expect.stringContaining("COMPUTE_SERVICE_TOKEN"),
  });
});

test("managed provider key failures pass through as Gitterm failures", async () => {
  reply = () =>
    Response.json(
      { error: { code: "auth", message: "No small machine could be started right now." } },
      { status: 502 },
    );
  await expect(transport.list({})).rejects.toMatchObject({
    code: "provider",
    message: "No small machine could be started right now.",
  });
});

test("an unreachable managed provider is reported as such", async () => {
  const offline = createGittermComputeTransport({ url: "http://127.0.0.1:9", serviceToken: "t" });
  await expect(offline.list({})).rejects.toMatchObject({
    code: "provider",
    message: expect.stringContaining("Gitterm could not be reached"),
  });
});

test("a failed memory resume only sends a disk recovery request after explicit selection", async () => {
  const paths: string[] = [];
  reply = async (request) => {
    const path = new URL(request.url).pathname;
    paths.push(path);
    if (path.endsWith("/resume")) {
      return Response.json({ error: { code: "disk_resume_required" } }, { status: 409 });
    }
    expect(await request.json()).toEqual({ env: { OPENCODE_PASSWORD: "test-password" } });
    return Response.json({ ok: true, fromDisk: true });
  };
  await expect(transport.resume("sbx1")).rejects.toMatchObject({ code: "disk_resume_required" });
  expect(paths).toEqual(["/v1/sandboxes/sbx1/resume"]);
  expect(await transport.resumeFromDisk!("sbx1", { OPENCODE_PASSWORD: "test-password" })).toEqual({
    fromDisk: true,
  });
  expect(paths).toEqual(["/v1/sandboxes/sbx1/resume", "/v1/sandboxes/sbx1/resume-from-disk"]);
});

test("ordinary Compute resume can refresh the startup environment without opting into disk recovery", async () => {
  const env = { OPENCODE_PASSWORD: "test-password" };
  reply = async (request) => {
    expect(new URL(request.url).pathname).toBe("/v1/sandboxes/sbx1/resume");
    expect(await request.json()).toEqual({ env });
    return Response.json({ ok: true });
  };
  await expect(transport.resume("sbx1", env)).resolves.toBeUndefined();
});

test("snapshots are saved, started from and deleted through Compute", async () => {
  const requests: Array<{ call: string; body: unknown }> = [];
  const service = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body = request.method === "POST" ? await request.json() : undefined;
      requests.push({ call: `${request.method} ${pathname}`, body });
      if (pathname === "/v1/sandboxes/sbx1/snapshots") return Response.json({ id: "snap1" });
      if (pathname === "/v1/snapshots/gone")
        return Response.json({ error: { code: "not_found" } }, { status: 404 });
      if (request.method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ id: "sbx2", state: "running", labels: {} });
    },
  });
  try {
    const compute = createGittermComputeTransport({
      url: `http://127.0.0.1:${service.port}`,
      serviceToken: "token",
    });
    expect(await compute.snapshots!.create("sbx1", "gitterm-abc")).toBe("snap1");
    await compute.create({
      labels: {},
      timeoutMs: 60_000,
      machine: { size: "medium" },
      snapshot: "snap1",
    });
    await compute.snapshots!.delete("snap1");
    // One that is already gone counts as deleted.
    await compute.snapshots!.delete("gone");
    expect(requests.map((request) => request.call)).toEqual([
      "POST /v1/sandboxes/sbx1/snapshots",
      "POST /v1/sandboxes",
      "DELETE /v1/snapshots/snap1",
      "DELETE /v1/snapshots/gone",
    ]);
    expect(requests[0]!.body).toEqual({ name: "gitterm-abc" });
    expect(requests[1]!.body).toMatchObject({ size: "medium", snapshot: "snap1" });
  } finally {
    service.stop(true);
  }
});

test("info passes through why Compute says a sandbox stopped", async () => {
  const sandbox = { id: "sbx1", labels: {}, startedAt: null, expiresAt: null };
  reply = () =>
    Response.json({ ...sandbox, state: "terminated", stopped: { reason: "oom", exitCode: 137 } });
  expect(await transport.info("sbx1")).toEqual({
    ...sandbox,
    state: "terminated",
    stopped: { reason: "oom", exitCode: 137 },
  });
  reply = () => Response.json({ ...sandbox, state: "running" });
  expect(await transport.info("sbx1")).toEqual({ ...sandbox, state: "running" });
});
