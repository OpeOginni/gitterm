import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { commandWithSandboxEnv, createComputeSdkSandboxTransport } from "./computesdk-router";
import { accountHash } from "./types";

const transport = createComputeSdkSandboxTransport({
  apiKey: "csk_test",
  providerOrder: ["e2b", "daytona"],
});
const scratch = await mkdtemp(path.join(tmpdir(), "gitterm-computesdk-"));
/** The transport works under /tmp/gitterm; the fake keeps that inside the scratch directory. */
const local = (value: string) => value.replaceAll("/tmp/gitterm", scratch);

type Call = { method: string; path: string; body: Record<string, any>; auth: string | null };
const calls: Call[] = [];
let fetchSpy: ReturnType<typeof spyOn> | undefined;
let sandbox: Record<string, unknown> = {};

/** A fake Sandbox Router. Commands run in a local shell; files land in the scratch directory. */
function mockApi(handle: (call: Call) => Response | undefined = () => undefined) {
  calls.length = 0;
  sandbox = { id: "sbx1", status: "running", provider: "e2b", label: "" };
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
    url: RequestInfo | URL,
    init?: RequestInit,
  ) => {
    const target = new URL(String(url));
    const call: Call = {
      method: init?.method ?? "GET",
      path: target.pathname.replace("/api/v1", "") + target.search,
      body: init?.body ? JSON.parse(String(init.body)) : {},
      auth: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    const handled = handle(call);
    if (handled) return handled;
    if (call.method === "POST" && call.path === "/sandboxes") {
      sandbox = { ...sandbox, label: call.body.label };
      return Response.json({ sandbox });
    }
    if (call.method === "GET" && call.path === "/sandboxes/sbx1") return Response.json({ sandbox });
    if (call.path === "/sandboxes/sbx1/commands") {
      const result = Bun.spawnSync(["sh", "-c", local(call.body.command)], {
        cwd: call.body.cwd ? local(call.body.cwd) : scratch,
        env: { ...process.env, ...call.body.env },
      });
      return Response.json({
        stdout: result.stdout.toString(),
        stderr: result.stderr.toString(),
        exitCode: result.exitCode,
      });
    }
    if (call.method === "POST" && call.path === "/sandboxes/sbx1/files") {
      const file = local(call.body.path);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, call.body.content);
      return Response.json({});
    }
    return Response.json({});
  }) as typeof fetch);
}

afterEach(() => fetchSpy?.mockRestore());
afterAll(() => rm(scratch, { recursive: true, force: true }));

test("create places a sandbox on the pinned providers and keeps the owner in its label", async () => {
  mockApi();
  const info = await transport.create({
    labels: { gitterm_account: "me@example.com", gitterm_workspace: "ws1" },
    timeoutMs: 30 * 60_000,
    machine: { cpus: 2, memoryMb: 4096, diskMb: 20_480 },
    env: { FOO: "bar baz" },
  });
  const create = calls.find((call) => call.method === "POST" && call.path === "/sandboxes")!;
  expect(create.auth).toBe("Bearer csk_test");
  expect(create.body).toMatchObject({
    label: `gitterm-${accountHash("me@example.com")}-ws1`,
    timeoutMs: 30 * 60_000,
    resources: { cpus: 2, memoryMb: 4096, ephemeralDiskMb: 20_480 },
    providerOrder: ["e2b", "daytona"],
  });
  expect(create.body.size).toBeUndefined();
  expect(create.body.idempotencyKey).toMatch(/^gitterm:/);
  expect(info).toMatchObject({
    id: "sbx1",
    state: "running",
    labels: {
      gitterm_workload: "sandbox",
      gitterm_account_hash: accountHash("me@example.com"),
      gitterm_workspace: "ws1",
    },
  });
  // Sandbox-wide variables reach later commands; per-command ones win.
  const run = await transport.run("sbx1", 'echo "$FOO|$BAR"', { env: { BAR: "qux" } });
  expect(run).toMatchObject({ exitCode: 0, stdout: "bar baz|qux\n" });
  const override = await transport.run("sbx1", 'echo "$FOO"', { env: { FOO: "mine" } });
  expect(override).toMatchObject({ exitCode: 0, stdout: "mine\n" });
  expect(calls.at(-1)!.body.env).toEqual({ FOO: "mine" });
  expect(calls.at(-1)!.body.command).not.toContain("mine");
});

test("without a provider order, the organization's saved routing places the sandbox", async () => {
  mockApi();
  await createComputeSdkSandboxTransport({ apiKey: "csk_test" }).create({
    labels: {},
    timeoutMs: 60_000,
  });
  const create = calls.find((call) => call.method === "POST" && call.path === "/sandboxes")!;
  expect(create.body).not.toHaveProperty("providerOrder");
});

test("container defaults < sandbox env < command env, in a real shell", async () => {
  await mkdir(scratch, { recursive: true });
  await writeFile(
    path.join(scratch, ".gitterm-env"),
    "export SANDBOX=sandbox\nexport BOTH=sandbox\nexport EMPTY=sandbox\nexport ALL=sandbox\n",
  );
  const env = { BOTH: "command-secret", EMPTY: "", ONLY: "command" };
  const command = commandWithSandboxEnv(
    'printf "%s|%s|%s|%s|%s|%s|%s" "$CONTAINER" "$SANDBOX" "$BOTH" "[$EMPTY]" "$ONLY" "$ALL" "$__gitterm0"',
    env,
  );
  expect(command).not.toContain("command-secret");
  const result = Bun.spawnSync(["sh", "-c", local(command)], {
    env: { PATH: process.env.PATH, CONTAINER: "container", ALL: "container", ...env },
  });
  expect(result.stdout.toString()).toBe("container|sandbox|command-secret|[]|command|sandbox|");
  expect(result.exitCode).toBe(0);
});

test("without per-command env the command is unchanged, and odd names are left alone", () => {
  const plain = commandWithSandboxEnv("true");
  expect(plain).toBe(commandWithSandboxEnv("true", {}));
  expect(plain).toBe("[ -f /tmp/gitterm/.gitterm-env ] && . /tmp/gitterm/.gitterm-env; true");
  expect(commandWithSandboxEnv("true", { "BAD-NAME": "x" })).toBe(plain);
});

test("a create that never runs a command is deleted, and the error says why", async () => {
  mockApi((call) =>
    call.path === "/sandboxes/sbx1/commands"
      ? Response.json({ stdout: "", stderr: "", exitCode: 1 })
      : undefined,
  );
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => (now += 120_000);
  try {
    await expect(transport.create({ labels: {}, timeoutMs: 60_000 })).rejects.toThrow(
      "did not start",
    );
  } finally {
    Date.now = originalNow;
  }
  expect(calls.some((call) => call.method === "DELETE" && call.path === "/sandboxes/sbx1")).toBe(
    true,
  );
});

test("list returns only this account's live Gitterm sandboxes", async () => {
  const mine = `gitterm-${accountHash("me")}`;
  mockApi((call) =>
    call.path.startsWith("/sandboxes?")
      ? Response.json({
          sandboxes: [
            { id: "a", status: "running", label: `${mine}-ws1` },
            { id: "b", status: "running", label: `gitterm-${accountHash("someone")}` },
            { id: "c", status: "running", label: "made by hand" },
            { id: "d", status: "destroyed", label: mine },
          ],
        })
      : undefined,
  );
  const items = await transport.list({ gitterm_account: "me" });
  expect(items.map((item) => item.id)).toEqual(["a"]);
});

test("files go up through the files API in parts and come back intact", async () => {
  mockApi();
  await mkdir(scratch, { recursive: true });
  const data = new Uint8Array(randomBytes(5 * 1024 * 1024 + 123));
  await transport.writeFile("sbx1", "/tmp/gitterm/project/archive.bin", data);
  const uploads = calls.filter((call) => call.path === "/sandboxes/sbx1/files");
  expect(uploads.length).toBe(3);
  const back = await transport.readFile("sbx1", "/tmp/gitterm/project/archive.bin");
  expect(Buffer.from(back).equals(Buffer.from(data))).toBe(true);
});

test("a missing sandbox reads as terminated, and pause is refused", async () => {
  mockApi((call) =>
    call.path === "/sandboxes/sbx1" ? new Response("gone", { status: 404 }) : undefined,
  );
  expect((await transport.info("sbx1")).state).toBe("terminated");
  await expect(transport.pause("sbx1")).rejects.toThrow("cannot be paused");
});

test("previews are public URLs, with a clear error where the provider has none", async () => {
  mockApi((call) =>
    call.path === "/sandboxes/sbx1/urls"
      ? Response.json({ url: "https://3000-sbx1.example.dev" })
      : undefined,
  );
  expect(await transport.preview("sbx1", 3000)).toEqual({
    url: "https://3000-sbx1.example.dev",
    headers: {},
  });
  expect(calls.at(-1)).toMatchObject({ method: "POST", body: { port: 3000 } });

  fetchSpy?.mockRestore();
  mockApi((call) =>
    call.path === "/sandboxes/sbx1/urls" ? new Response("", { status: 501 }) : undefined,
  );
  await expect(transport.preview("sbx1", 3000)).rejects.toThrow("ComputeSDK Settings");
});

test("a rejected key is reported as an auth failure without the response body", async () => {
  mockApi(() => new Response("secret echo", { status: 401 }));
  const error = await transport.info("sbx1").catch((caught: unknown) => caught);
  expect(error).toMatchObject({ code: "auth" });
  expect(String((error as Error).message)).not.toContain("secret echo");
});
