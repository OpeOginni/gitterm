import { expect, test } from "bun:test";
import { accountHash } from "@gitterm/agent-runtime/sandbox/types";
import { createGcpSandboxTransport } from "./sandbox";

const config = {
  projectId: "test-project",
  zone: "us-central1-a",
  subnet: "private",
  deploymentId: "installation",
  secret: "test-secret",
  accessToken: async () => "mock-oauth",
};
const owner = accountHash(config.deploymentId);

function mock(failReadiness = false) {
  let name = "";
  let status = "RUNNING";
  let missing = false;
  const calls: string[] = [];
  let payload: any;
  const fetcher = (async (input: RequestInfo | URL, init: RequestInit) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://compute.googleapis.com");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer mock-oauth");
    calls.push(`${init.method} ${url.pathname}`);
    if (url.pathname.endsWith("/instances") && init.method === "POST") {
      payload = JSON.parse(String(init.body));
      name = payload.name;
    } else if (url.pathname.endsWith("/suspend")) status = "SUSPENDED";
    else if (url.pathname.endsWith("/resume")) status = "RUNNING";
    else if (init.method === "DELETE") missing = true;
    else if (init.method === "GET") {
      if (missing) return Response.json({}, { status: 404 });
      const instance = {
        name,
        status,
        labels: { gitterm_deployment: owner },
        metadata: { items: [{ key: "gitterm-labels", value: '{"user":"one"}' }] },
        networkInterfaces: failReadiness ? [] : [{ networkIP: "127.0.0.1" }],
      };
      if (url.pathname.endsWith("/instances"))
        return Response.json({ items: [instance, { ...instance, labels: {} }] });
      return Response.json(instance);
    }
    return Response.json({ name: "operation", status: "DONE" });
  }) as typeof fetch;
  return { fetcher, calls, payload: () => payload };
}

test("creates a private VM, waits for the guest, suspends, resumes, filters and deletes", async () => {
  const cloud = mock();
  const writes: Array<{ auth: string | null; value: unknown }> = [];
  const guest = Bun.serve({
    hostname: "127.0.0.1",
    port: 39087,
    async fetch(request) {
      if (request.method === "PUT")
        writes.push({ auth: request.headers.get("x-gitterm-token"), value: await request.json() });
      return new Response("ok");
    },
  });
  try {
    const transport = createGcpSandboxTransport(config, cloud.fetcher);
    const sandbox = await transport.create({
      timeoutMs: 60_000,
      labels: { user: "one" },
      env: { EXAMPLE: "only-sent-to-guest" },
      machine: { machineType: "e2-standard-4", diskGb: 40 },
    });
    expect(sandbox.state).toBe("running");
    expect(cloud.payload()).toMatchObject({
      name: sandbox.id,
      machineType: "zones/us-central1-a/machineTypes/e2-standard-4",
      serviceAccounts: [],
      networkInterfaces: [{ subnetwork: "regions/us-central1/subnetworks/private" }],
      disks: [{ autoDelete: true, initializeParams: { diskSizeGb: "40" } }],
    });
    expect(cloud.payload().networkInterfaces[0].accessConfigs).toBeUndefined();
    expect(JSON.stringify(cloud.payload())).not.toContain("only-sent-to-guest");
    expect(writes[0]?.value).toEqual({ EXAMPLE: "only-sent-to-guest" });
    const preview = await transport.preview(sandbox.id, 8080);
    expect(preview.url).toBe("http://127.0.0.1:39087/");
    expect(preview.headers["x-gitterm-token"]).not.toBe(writes[0]?.auth);
    expect(await transport.list({ user: "one" })).toHaveLength(1);
    expect(await transport.list({ user: "other" })).toHaveLength(0);
    await transport.pause(sandbox.id);
    expect((await transport.info(sandbox.id)).state).toBe("paused");
    await transport.resume(sandbox.id);
    expect(await transport.preview(sandbox.id, 8080)).toEqual(preview);
    await transport.destroy(sandbox.id);
    await transport.destroy(sandbox.id);
    expect((await transport.info(sandbox.id)).state).toBe("terminated");
  } finally {
    guest.stop(true);
  }
});

test("rejects Hyperdisk-only machine types before calling Compute Engine", async () => {
  const cloud = mock();
  const transport = createGcpSandboxTransport(config, cloud.fetcher);
  await expect(
    transport.create({ timeoutMs: 60_000, labels: {}, machine: { machineType: "n4-standard-2" } }),
  ).rejects.toThrow("machine options");
  expect(cloud.calls).toEqual([]);
});

test("cleans up a VM when guest connection details are missing", async () => {
  const cloud = mock(true);
  const transport = createGcpSandboxTransport(config, cloud.fetcher);
  await expect(transport.create({ timeoutMs: 60_000, labels: {} })).rejects.toThrow(
    "no internal IPv4 address",
  );
  expect(cloud.calls.some((call) => call.startsWith("DELETE "))).toBe(true);
});
