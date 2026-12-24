import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createVercelSandboxTransport } from "./vercel";

/**
 * The real Vercel SDK over a fake API. In its own process, because machine.test.ts replaces
 * `@vercel/sandbox` for good and Bun shares modules between test files.
 */
const ISOLATED = "GITTERM_VERCEL_TEST_ISOLATED";
if (process.env[ISOLATED]) isolated();
else
  test("the Vercel transport, in its own process", async () => {
    const child = Bun.spawn([process.execPath, "test", import.meta.path], {
      env: { ...process.env, [ISOLATED]: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [out, err, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (exitCode !== 0) throw new Error(`${out}${err}`);
    expect(err).toContain(" 0 fail");
  }, 30_000);

function isolated() {
  const calls: string[] = [];
  let api: { status: string; session: string; ports: number[]; refuse?: number };
  let spy: { mockRestore(): void };
  let transport = makeTransport();
  function makeTransport() {
    return createVercelSandboxTransport({ apiKey: "k", teamId: "t", projectId: "p" });
  }

  const now = Date.now();
  const answer = () => ({
    sandbox: {
      name: "sbx",
      persistent: true,
      createdAt: now,
      updatedAt: now,
      currentSessionId: api.session,
      status: api.status,
      timeout: 600_000,
    },
    session: {
      id: api.session,
      memory: 2048,
      vcpus: 1,
      region: "iad1",
      timeout: 600_000,
      status: api.status,
      requestedAt: now,
      createdAt: now,
      updatedAt: now,
      cwd: "/vercel/sandbox",
    },
    routes: api.ports.map((port) => ({ url: "", subdomain: `sub-${port}`, port })),
  });

  beforeEach(() => {
    calls.length = 0;
    api = { status: "running", session: "s1", ports: [] };
    transport = makeTransport();
    spy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string,
      init: RequestInit,
    ) => {
      const url = new URL(input);
      const path = url.pathname.replace("/api/v2/sandboxes", "");
      const resume = url.searchParams.get("resume");
      calls.push(`${init.method} ${path}${resume ? ` resume=${resume}` : ""}`);
      const session = /^\/sessions\/([^/]+)\//.exec(path)?.[1];
      if (session) {
        if (session !== api.session || api.status !== "running")
          return Response.json({ error: { message: "stopped" } }, { status: 410 });
        if (api.refuse) return Response.json({ error: { message: "no" } }, { status: api.refuse });
      }
      if (path.endsWith("/cmd")) {
        const { args, command } = JSON.parse(String(init.body));
        const started = { id: "c", name: command, args, cwd: "/", sessionId: session };
        const lines = [
          { command: { ...started, exitCode: null, startedAt: now } },
          { stream: "stdout", data: "out" },
          { command: { ...started, exitCode: 0, startedAt: now } },
        ];
        return new Response(lines.map((line) => `${JSON.stringify(line)}\n`).join(""), {
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      if (init.method === "POST" && path === "")
        api.ports = JSON.parse(String(init.body)).ports ?? [];
      if (path.endsWith("/stop")) api.status = "stopped";
      if (resume === "true" && api.status === "stopped")
        api = { ...api, status: "running", session: "s2" };
      if (init.method === "PATCH") api.ports = JSON.parse(String(init.body)).ports ?? api.ports;
      return Response.json(answer());
    }) as never);
  });
  afterEach(() => {
    setSystemTime();
    spy.mockRestore();
  });

  const take = () => calls.splice(0);
  const GET = "GET /sbx";
  const cmd = (session = "s1") => `POST /sessions/${session}/cmd`;
  const file = (session = "s1") => `POST /sessions/${session}/fs/write`;

  test("work after create reads no sandbox, and several files are one request", async () => {
    await transport.create({ labels: {}, timeoutMs: 600_000, onTimeout: "pause" });
    expect(take()).toEqual(["POST ", cmd()]);
    expect(await transport.run("sbx", "x")).toEqual({ exitCode: 0, stdout: "out", stderr: "" });
    await transport.writeFiles!("sbx", [
      { path: "/a", data: new Uint8Array([1]) },
      { path: "/b", data: new Uint8Array([2]) },
    ]);
    await transport.writeFiles!("sbx", []);
    expect(take()).toEqual([cmd(), file()]);
  });

  test("the agent's port is exposed at create, so its preview is no request", async () => {
    const labels = { gitterm_workspace: "ws", gitterm_agent_port: "4096" };
    await transport.create({ labels, timeoutMs: 600_000, onTimeout: "pause" });
    expect(api.ports).toEqual([4096]);
    take();
    expect(await transport.preview("sbx", 4096)).toEqual({
      url: "https://sub-4096.vercel.run",
      headers: {},
    });
    expect(take()).toEqual([]);

    await transport.create({
      labels: { gitterm_agent_port: "none" },
      timeoutMs: 600_000,
      onTimeout: "pause",
    });
    expect(api.ports).toEqual([]);
  });

  test("the sandbox is read again after a minute, a pause and a resume", async () => {
    await transport.run("sbx", "x");
    await transport.writeFile("sbx", "/a", new Uint8Array([1]));
    expect(take()).toEqual([GET, cmd(), file()]);
    setSystemTime(new Date(Date.now() + 61_000));
    await transport.run("sbx", "x");
    expect(take()).toEqual([GET, cmd()]);

    await transport.pause("sbx");
    take();
    await expect(transport.run("sbx", "x")).rejects.toMatchObject({ code: "not_found" });
    expect(take()).toEqual([GET]);
    await transport.resume("sbx");
    take();
    await transport.run("sbx", "x");
    expect(take()).toEqual([GET, cmd("s2")]);
  });

  test("a sandbox paused elsewhere stays paused", async () => {
    await transport.run("sbx", "x");
    take();
    api.status = "stopped";
    await expect(transport.run("sbx", "x")).rejects.toMatchObject({
      code: "not_found",
      message: "The Vercel sandbox is stopped.",
    });
    // The SDK's own Sandbox methods would have sent `resume=true` here.
    expect(take()).toEqual([cmd(), GET]);
  });

  test("after a restart elsewhere, files are retried but a command never is", async () => {
    await transport.run("sbx", "x");
    take();
    api.session = "s2";
    // The command may have started in the old session, so the caller decides. Not `not_found`:
    // the sandbox is running.
    await expect(transport.run("sbx", "x")).rejects.toMatchObject({
      code: "provider",
      message: expect.stringContaining("Run it again"),
    });
    expect(take()).toEqual([cmd(), GET]);
    expect((await transport.run("sbx", "x")).exitCode).toBe(0);
    expect(take()).toEqual([cmd("s2")]);

    api.session = "s3";
    await transport.writeFile("sbx", "/a", new Uint8Array([1]));
    expect(take()).toEqual([file("s2"), GET, file("s3")]);
  });

  test("a command refused for another reason is not repeated", async () => {
    await transport.run("sbx", "x");
    take();
    api.refuse = 403;
    await expect(transport.run("sbx", "x")).rejects.toMatchObject({ code: "auth" });
    expect(take()).toEqual([cmd(), GET]);
  });

  test("exposing a port keeps the ports another process exposed", async () => {
    await transport.run("sbx", "x");
    api.ports = [5000];
    take();
    expect(await transport.preview("sbx", 3000)).toEqual({
      url: "https://sub-3000.vercel.run",
      headers: {},
    });
    expect(api.ports).toEqual([5000, 3000]);
    expect(take()).toEqual([GET, "PATCH /sbx"]);
    // The remembered sandbox knows the new port.
    await transport.preview("sbx", 3000);
    expect(take()).toEqual([]);
  });
}
