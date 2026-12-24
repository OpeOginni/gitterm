import { afterAll, afterEach, beforeAll, beforeEach, expect, setSystemTime, test } from "bun:test";
import { createDaytonaSandboxTransport } from "./daytona";

/** Both Daytona SDK generations, for real, against one fake API. */
const calls: string[] = [];
let state: string;
let labels: Record<string, string>;
let exitCode: number;
let execute: () => Response;
let uploads: string[];
let transport: ReturnType<typeof createDaytonaSandboxTransport>;

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);
    calls.push(`${request.method} ${pathname}`);
    const box = () => ({ id: "trial", state, labels, toolboxProxyUrl: server.url.origin });
    if (pathname === "/trial/process/execute") return execute();
    if (pathname === "/trial/files/bulk-upload") {
      const form = await request.formData();
      uploads = [0, 1].flatMap((index) => form.get(`files[${index}].path`)?.toString() ?? []);
      return Response.json({});
    }
    if (pathname.includes("/preview-url"))
      return Response.json({ sandboxId: "trial", url: "https://p.example", token: "tok" });
    if (pathname === "/sandbox" && request.method === "POST") {
      labels = (await request.json()).labels;
      return Response.json(box());
    }
    if (pathname.endsWith("/stop")) state = "stopped";
    if (pathname.endsWith("/start")) state = "started";
    if (request.method === "DELETE") state = "destroyed";
    return Response.json(box());
  },
});
const settings = {
  DAYTONA_API_URL: server.url.origin,
  DAYTONA_V0_API_URL: server.url.origin,
  DAYTONA_USE_DEPRECATED_POLLING: "true",
};
const saved = new Map(Object.keys(settings).map((key) => [key, process.env[key]]));
beforeAll(() => void Object.assign(process.env, settings));
afterAll(() => {
  server.stop(true);
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  process.env.DAYTONA_V0_API_URL = settings.DAYTONA_V0_API_URL;
  calls.length = 0;
  state = "started";
  labels = {};
  exitCode = 0;
  execute = () => Response.json({ exitCode, result: "" });
  transport = createDaytonaSandboxTransport({ apiKey: "k" });
});
afterEach(() => void setSystemTime());

/** ComputeSDK's adapter reads its egress settings from the sandbox for every new handle. */
const EGRESS = "POST /trial/files/bulk-download";
const take = () => calls.splice(0).filter((call) => call !== EGRESS);
const GET = "GET /sandbox/trial";
const EXEC = "POST /trial/process/execute";
const UPLOAD = "POST /trial/files/bulk-upload";
const input = { labels: {}, timeoutMs: 600_000, template: "node:22" };

test("create makes the first command's lookup while it checks the sandbox", async () => {
  await transport.create(input);
  await transport.run("trial", "true");
  await transport.writeFile("trial", "/a", new Uint8Array([1]));
  await transport.preview("trial", 3000);
  const made = take();
  expect(made.filter((call) => call === GET)).toHaveLength(1);
  expect(made.filter((call) => call === EXEC)).toHaveLength(2);
  expect(made.indexOf(GET)).toBeLessThan(made.lastIndexOf(EXEC));
});

test("the adapter's own read is made once per handle, not once per command", async () => {
  for (const command of ["a", "b", "c"]) await transport.run("trial", command);
  expect(calls.filter((call) => call === EGRESS)).toHaveLength(1);
});

test("a sandbox that fails its check is deleted", async () => {
  exitCode = 1;
  await expect(transport.create(input)).rejects.toMatchObject({ code: "provider" });
  expect(state).toBe("destroyed");
});

test("several files are one upload", async () => {
  await transport.writeFiles!("trial", []);
  expect(take()).toEqual([]);
  await transport.writeFiles!("trial", [
    { path: "/a", data: new Uint8Array([1]) },
    { path: "/b", data: new Uint8Array([2]) },
  ]);
  expect(take()).toEqual([GET, UPLOAD]);
  expect(uploads).toEqual(["/a", "/b"]);
});

test("Windows uploads translate every path", async () => {
  labels = { gitterm_windows: "windows-small" };
  await transport.writeFiles!("trial", [
    { path: "/tmp/a", data: new Uint8Array([1]) },
    { path: "/tmp/b", data: new Uint8Array([2]) },
  ]);
  expect(uploads).toHaveLength(2);
  for (const path of uploads) expect(path).toMatch(/^[A-Z]:/);
});

for (const direct of [true, false])
  test(`a sandbox is read again after a minute, a pause and a resume (${direct ? "adapter" : "native"})`, async () => {
    if (!direct) {
      delete process.env.DAYTONA_V0_API_URL;
      transport = createDaytonaSandboxTransport({ apiKey: "k" });
    }
    await transport.run("trial", "true");
    await transport.run("trial", "true");
    expect(take()).toEqual([GET, EXEC, EXEC]);
    setSystemTime(new Date(Date.now() + 61_000));
    await transport.run("trial", "true");
    expect(take()).toEqual([GET, EXEC]);

    await transport.pause("trial");
    take();
    await expect(transport.run("trial", "true")).rejects.toMatchObject({ code: "not_found" });
    expect(take()).toEqual([GET]);
    await transport.resume("trial");
    take();
    await transport.run("trial", "true");
    expect(take()).toEqual([GET, EXEC]);
  });

test("a sandbox stopped elsewhere is reported as before, and the command is not repeated", async () => {
  await transport.run("trial", "true");
  take();
  state = "stopped";
  execute = () => Response.json({ message: "Is the sandbox started?" }, { status: 400 });
  await expect(transport.run("trial", "true")).rejects.toMatchObject({
    code: "not_found",
    message: "The Daytona sandbox is stopped.",
  });
  expect(take()).toEqual([EXEC, GET]);
});
