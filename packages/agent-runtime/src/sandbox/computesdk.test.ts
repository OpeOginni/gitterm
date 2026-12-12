import { expect, spyOn, test } from "bun:test";
import { createBoatSandboxTransport } from "./boat";
import { createDaytonaSandboxTransport } from "./daytona";

test("Daytona native and ComputeSDK commands preserve shell output, exit, cwd, environment and deadline", async () => {
  const apiKey = crypto.randomUUID();
  const requests: { cwd: string; timeout: number; envs: Record<string, string> }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request): Promise<Response> {
      if (request.headers.get("authorization") !== `Bearer ${apiKey}`)
        return new Response(null, { status: 401 });
      const path = new URL(request.url).pathname;
      if (path === "/sandbox/trial")
        return Response.json({ id: "trial", state: "started", toolboxProxyUrl: server.url.origin });
      if (path !== "/trial/process/execute") return new Response(null, { status: 404 });
      const body = await request.json();
      requests.push(body);
      const result = Bun.spawnSync(["sh", "-c", body.command], { env: body.envs, cwd: body.cwd });
      return Response.json({ exitCode: result.exitCode, result: result.stdout.toString() });
    },
  });
  const keys = ["DAYTONA_API_URL", "DAYTONA_V0_API_URL", "DAYTONA_USE_DEPRECATED_POLLING"];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.DAYTONA_API_URL = server.url.origin;
    process.env.DAYTONA_USE_DEPRECATED_POLLING = "true";
    for (const direct of [false, true]) {
      if (direct) process.env.DAYTONA_V0_API_URL = server.url.origin;
      else delete process.env.DAYTONA_V0_API_URL;
      const transport = createDaytonaSandboxTransport({ apiKey });
      const options = { cwd: "/tmp", env: { MSG: "a 'quoted' value" }, timeoutMs: 1500 };
      expect(await transport.run("trial", `printf '%s\\n' "$MSG"; exit 7`, options)).toEqual({
        exitCode: 7,
        stdout: options.env.MSG + "\n",
        stderr: "",
      });
      expect(requests.at(-1)).toMatchObject({ cwd: options.cwd, envs: options.env, timeout: 2 });
    }
    expect(requests).toHaveLength(2);
    // The direct adapter also separates stderr, which the native SDK normally merges.
    const transport = createDaytonaSandboxTransport({ apiKey });
    expect(await transport.run("trial", "echo diagnostic >&2")).toMatchObject({
      stdout: "",
      stderr: "diagnostic\n",
    });
  } finally {
    server.stop(true);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("Boat keeps private preview credentials out of the URL and refuses a tokenless link", async () => {
  const transport = createBoatSandboxTransport({ apiKey: "test" });
  let url = "https://preview.example/?_token=secret";
  const requests: unknown[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    if (String(input).endsWith("/host")) {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ url });
    }
    return Response.json({ sandbox: { id: "trial", state: "ready", name: "test" } });
  }) as typeof fetch);
  try {
    expect(await transport.preview("trial", 3000)).toEqual({
      url: "https://preview.example/",
      headers: { cookie: "_port_auth=secret" },
    });
    expect(requests).toEqual([{ port: 3000, public: false }]);
    url = "https://preview.example/";
    await expect(transport.preview("trial", 3000)).rejects.toMatchObject({ code: "provider" });
  } finally {
    spy.mockRestore();
  }
});

test("Boat sends deletion confirmation, treats only missing boxes as gone and surfaces auth errors", async () => {
  const transport = createBoatSandboxTransport({ apiKey: "test" });
  const requests: Request[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (url, init) => {
    requests.push(new Request(url, init));
    return new Response(null, { status: requests.length === 1 ? 401 : 404 });
  }) as typeof fetch);
  try {
    await expect(transport.destroy("trial")).rejects.toMatchObject({ code: "auth" });
    await transport.destroy("trial");
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.method).toBe("DELETE");
      expect(request.url).toBe("https://boat.dev/api/v1/sandboxes/trial");
      expect(request.headers.get("authorization")).toBe("Bearer test");
      expect(request.headers.get("x-ascii-confirm-delete")).toBe("trial");
    }
  } finally {
    spy.mockRestore();
  }
});

test("Boat transfers binary artifacts above 5 MiB without sending the API key to signed URLs", async () => {
  const transport = createBoatSandboxTransport({ apiKey: "test" });
  const bytes = new Uint8Array(5 * 1024 * 1024 + 1);
  bytes[bytes.length - 1] = 255;
  const signed: Request[] = [];
  let stored: ArrayBuffer | undefined;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://transfer.example/file") {
      signed.push(request);
      if (request.method === "PUT") stored = await request.arrayBuffer();
      return new Response(stored);
    }
    if (request.url.endsWith("-url"))
      return Response.json({ url: "https://transfer.example/file", method: "PUT" });
    return Response.json({ sandbox: { id: "trial", state: "ready", name: "test" } });
  }) as typeof fetch);
  try {
    await transport.writeFile("trial", "/tmp/file", bytes);
    const result = await transport.readFile("trial", "/tmp/file");
    expect(Buffer.compare(bytes, result)).toBe(0);
    expect(signed.map((request) => request.method)).toEqual(["PUT", "GET"]);
    for (const request of signed) expect(request.headers.has("authorization")).toBe(false);
  } finally {
    spy.mockRestore();
  }
});
