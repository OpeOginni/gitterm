import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createNamespaceSandboxTransport } from "./namespace";

const transport = createNamespaceSandboxTransport({ apiKey: "test-token" });
const scratch = await mkdtemp(path.join(tmpdir(), "gitterm-namespace-"));
const running = { instanceId: "inst1", status: "RUNNING", labels: [] };

type Call = { method: string; body: Record<string, any>; auth: string | null };
const calls: Call[] = [];
let fetchSpy: ReturnType<typeof spyOn> | undefined;

/**
 * A fake Compute API. Commands run in a local Bash, without the `timeout` wrapper, which
 * macOS lacks; output comes back base64-encoded as Connect JSON sends bytes.
 */
function mockApi(handle: (method: string, body: Record<string, any>) => Response | undefined) {
  calls.length = 0;
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const method = String(url).split("/").pop()!;
    const body = JSON.parse(String(init?.body));
    calls.push({ method, body, auth: new Headers(init?.headers).get("authorization") });
    const handled = handle(method, body);
    if (handled) return handled;
    if (method === "DescribeInstance") return Response.json({ metadata: running });
    if (method === "RunCommandSync") {
      const argv = body.command.command.slice(4) as string[];
      const result = Bun.spawnSync(argv, { cwd: body.command.cwd ?? scratch });
      return Response.json({
        stdout: Buffer.from(result.stdout).toString("base64"),
        stderr: Buffer.from(result.stderr).toString("base64"),
        exitCode: result.exitCode,
      });
    }
    return Response.json({});
  }) as typeof fetch);
}

afterEach(() => fetchSpy?.mockRestore());
afterAll(() => rm(scratch, { recursive: true, force: true }));

test("create asks for one long-running container and waits until it runs commands", async () => {
  let labels: { name: string; value: string }[] = [];
  mockApi((method, body) => {
    if (method === "CreateInstance") {
      labels = body.labels;
      return Response.json({ metadata: running });
    }
    if (method === "DescribeInstance") return Response.json({ metadata: { ...running, labels } });
  });
  const info = await transport.create({
    labels: { gitterm_workspace: "ws1" },
    timeoutMs: 30 * 60_000,
    machine: { vcpus: 4 },
    env: { FOO: "bar" },
  });
  expect(info).toMatchObject({ id: "inst1", state: "running" });
  const create = calls.find((call) => call.method === "CreateInstance")!;
  expect(create.auth).toBe("Bearer test-token");
  expect(create.body.shape).toEqual({
    os: "linux",
    machineArch: "amd64",
    virtualCpu: 4,
    memoryMegabytes: 8192,
  });
  for (const { name } of labels) expect(name).toMatch(/^[a-z]([a-z0-9-.]*[a-z0-9])?$/);
  expect(info.labels.gitterm_workspace).toBe("ws1");
  await transport.list({ gitterm_workspace: "ws1" });
  expect(calls.at(-1)!.body.labelFilter).toEqual(
    labels.map((label) => ({ ...label, op: "EQUAL" })),
  );
  expect(create.body.containers[0]).toMatchObject({
    name: "main",
    network: "HOST",
    entrypoint: ["sleep", "infinity"],
    envVars: [{ name: "FOO", value: "bar" }],
  });
  expect(Date.parse(create.body.deadline) - Date.now()).toBeGreaterThan(29 * 60_000);
  expect(calls.map((call) => call.method)).toContain("WaitInstanceSync");
});

test("an instance that fails setup is destroyed", async () => {
  mockApi((method) => {
    if (method === "CreateInstance") return Response.json({ metadata: running });
    if (method === "RunCommandSync")
      return Response.json({ code: "unavailable", message: "boom" }, { status: 503 });
    return undefined;
  });
  await expect(transport.create({ labels: {}, timeoutMs: 60_000 })).rejects.toThrow();
  expect(calls.map((call) => call.method)).toContain("DestroyInstance");
});

test("files over one command's limit go up in parts and come back intact", async () => {
  mockApi(() => undefined);
  const data = new Uint8Array(randomBytes(300 * 1024));
  const target = path.join(scratch, "nested", "file.bin");
  await Bun.write(`${target}.tmp`, "unrelated");
  await transport.writeFile("inst1", target, data);
  expect(await Bun.file(`${target}.tmp`).text()).toBe("unrelated");
  const uploads = calls.filter((call) => call.method === "RunCommandSync");
  // Every command stays under Linux's 128 KiB limit for one argument.
  for (const call of uploads)
    expect(call.body.command.command.at(-1).length).toBeLessThan(128 * 1024);
  expect(Buffer.from(await Bun.file(target).arrayBuffer()).equals(Buffer.from(data))).toBe(true);
  expect(Buffer.from(await transport.readFile("inst1", target)).equals(Buffer.from(data))).toBe(
    true,
  );
});

test("commands return output and exit code, and a non-zero exit is a result", async () => {
  mockApi(() => undefined);
  const result = await transport.run("inst1", "echo out; echo err >&2; exit 3", {
    env: { A: "1" },
  });
  expect(result).toEqual({ exitCode: 3, stdout: "out\n", stderr: "err\n" });
  const call = calls.find((item) => item.method === "RunCommandSync")!;
  expect(call.body.command.envVars).toEqual([{ name: "A", value: "1" }]);
});

test("a missing instance reads as terminated and a rejected token as auth", async () => {
  mockApi((method) =>
    method === "DescribeInstance"
      ? Response.json({ code: "not_found", message: "no" }, { status: 404 })
      : undefined,
  );
  expect((await transport.info("gone")).state).toBe("terminated");
  fetchSpy?.mockRestore();
  mockApi(() => Response.json({ code: "unauthenticated", message: "no" }, { status: 401 }));
  await expect(transport.list({})).rejects.toMatchObject({ code: "auth" });
});

test("pause is refused: Namespace cannot pause an instance", async () => {
  mockApi(() => undefined);
  await expect(transport.pause("inst1")).rejects.toMatchObject({ code: "provider" });
  expect(calls).toHaveLength(0);
});

test("a port opens as a public ingress, reused when it already exists", async () => {
  mockApi((method) =>
    method === "ListIngresses"
      ? Response.json({ allocatedIngresses: [{ name: "port-3000", fqdn: "a.namespace.host" }] })
      : undefined,
  );
  expect(await transport.preview("inst1", 3000)).toEqual({
    url: "https://a.namespace.host",
    headers: {},
  });
  expect(calls.map((call) => call.method)).not.toContain("CreateIngress");
});
