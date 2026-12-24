import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Sandbox } from "e2b";
import { createE2BSandboxTransport } from "./e2b";

const HOUR = 60 * 60_000;
const EXPIRES = "gitterm_expires_at";
/** E2B's own times, unlike this machine's clock. */
const STARTED = new Date("2026-01-02T03:04:05.000Z");

const fail = async () => {
  throw new Error("not ready");
};

/** Every E2B request the transport makes, in order, and when the slow ones finish. */
const calls: string[] = [];
const connectTimeouts: (number | undefined)[] = [];
let probe: () => Promise<void>;
let read: () => Promise<void>;
let live: { state: string; metadata: Record<string, string>; endAt: Date };
let spies: { mockRestore(): void }[] = [];

const transport = createE2BSandboxTransport({ apiKey: "k" });
const sandbox = {
  sandboxId: "sbx1",
  commands: {
    run: async (command: string) => {
      calls.push(`run ${command}`);
      await probe();
      calls.push(`ran ${command}`);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  },
};

/**
 * Bun shares modules between test files, and machine.test.ts replaces `e2b` for good. These
 * tests need the real one to spy on, so the file runs itself again in its own process.
 */
const ISOLATED = "GITTERM_E2B_TEST_ISOLATED";
if (process.env[ISOLATED]) isolated();
else
  test("the E2B transport, in its own process", async () => {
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
  beforeEach(() => {
    calls.length = 0;
    connectTimeouts.length = 0;
    probe = read = async () => {};
    live = { state: "running", metadata: {}, endAt: new Date(Date.now() + HOUR) };
    spies = [
      spyOn(Sandbox, "create").mockImplementation((async (
        _template: string,
        options: { metadata: Record<string, string> },
      ) => {
        calls.push("create");
        live.metadata = options.metadata;
        return sandbox;
      }) as never),
      spyOn(Sandbox, "getInfo").mockImplementation((async () => {
        calls.push("getInfo");
        await read();
        calls.push("gotInfo");
        return { sandboxId: "sbx1", startedAt: STARTED, ...live };
      }) as never),
      spyOn(Sandbox, "connect").mockImplementation((async (
        _id: string,
        options: { timeoutMs?: number },
      ) => {
        calls.push("connect");
        connectTimeouts.push(options.timeoutMs);
        return sandbox;
      }) as never),
      spyOn(Sandbox, "kill").mockImplementation((async () => {
        calls.push("kill");
        return true;
      }) as never),
    ];
  });
  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  test("create reads the sandbox while the probe runs, and waits for both", async () => {
    const probed = Promise.withResolvers<void>();
    const readDone = Promise.withResolvers<void>();
    probe = () => probed.promise;
    read = () => readDone.promise;
    let settled = false;
    const created = transport.create({ labels: {}, timeoutMs: HOUR }).finally(() => {
      settled = true;
    });
    await Bun.sleep(5);
    expect(calls).toEqual(["create", "run true", "getInfo"]);
    readDone.resolve();
    await Bun.sleep(5);
    // Being listed as running is not enough: the command must have worked.
    expect(settled).toBe(false);
    probed.resolve();
    await created;
    expect(calls).toEqual(["create", "run true", "getInfo", "gotInfo", "ran true"]);
  });

  test("create reports E2B's own times", async () => {
    live.endAt = new Date("2026-01-02T04:04:06.000Z");
    const info = await transport.create({
      labels: { a: "b" },
      timeoutMs: HOUR,
      onTimeout: "pause",
    });
    expect(info).toEqual({
      id: "sbx1",
      state: "running",
      labels: { a: "b" },
      startedAt: STARTED.toISOString(),
      expiresAt: live.endAt.toISOString(),
    });
  });

  for (const failing of ["probe", "read"] as const)
    test(`create deletes the sandbox when the ${failing} fails, once both have settled`, async () => {
      const other = Promise.withResolvers<void>();
      probe = failing === "probe" ? fail : () => other.promise;
      read = failing === "read" ? fail : () => other.promise;
      const created = transport.create({ labels: {}, timeoutMs: HOUR }).catch((error) => error);
      await Bun.sleep(5);
      expect(calls).not.toContain("kill");
      other.resolve();
      expect(await created).toMatchObject({ code: "provider" });
      expect(calls.slice(-2)).toEqual([failing === "probe" ? "gotInfo" : "ran true", "kill"]);
    });

  test("resuming a sandbox with a deadline reads it once and keeps the deadline", async () => {
    live.state = "paused";
    live.metadata = { [EXPIRES]: new Date(Date.now() + 10 * 60_000).toISOString() };
    await transport.resume("sbx1");
    expect(calls).toEqual(["getInfo", "gotInfo", "connect"]);
    expect(connectTimeouts[0]).toBeGreaterThan(9 * 60_000);
    expect(connectTimeouts[0]).toBeLessThanOrEqual(10 * 60_000);
  });

  test("a sandbox past its deadline is not resumed", async () => {
    live.state = "paused";
    live.metadata = { [EXPIRES]: new Date(Date.now() - 1_000).toISOString() };
    await expect(transport.resume("sbx1")).rejects.toMatchObject({ code: "not_found" });
    expect(calls).toEqual(["getInfo", "gotInfo"]);
  });

  test("resuming a sandbox without a deadline leaves its timeout to E2B", async () => {
    live.state = "paused";
    await transport.resume("sbx1");
    expect(calls).toEqual(["getInfo", "gotInfo", "connect"]);
    expect(connectTimeouts).toEqual([undefined]);
  });
}
