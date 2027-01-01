import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  AuthenticationError,
  CommandExitError,
  FileNotFoundError,
  NotFoundError,
  Sandbox,
  SandboxNotFoundError,
  TimeoutError,
} from "e2b";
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
let write: () => Promise<void>;
let live: { state: string; metadata: Record<string, string>; endAt: Date };
let spies: { mockRestore(): void }[] = [];

let transport = createE2BSandboxTransport({ apiKey: "k" });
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
  files: {
    write: async (target: string | { path: string }[]) => {
      calls.push(`write ${Array.isArray(target) ? target.map((f) => f.path).join(",") : target}`);
      await write();
    },
    read: async (path: string) => {
      calls.push(`read ${path}`);
      await write();
      return new Uint8Array([1]);
    },
  },
  trafficAccessToken: "tok",
  getHost: (port: number) => `${port}-sbx1.e2b.app`,
};
/** Reads the sandbox's state without connecting, which would resume a paused one. */
const CHECK = ["getInfo", "gotInfo"];
/** What one lookup costs. */
const LOOKUP = [...CHECK, "connect"];
const ran = (command: string) => [`run ${command}`, `ran ${command}`];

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
    probe = read = write = async () => {};
    transport = createE2BSandboxTransport({ apiKey: "k" });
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
        // As E2B does: connecting resumes a paused sandbox.
        live.state = "running";
        return sandbox;
      }) as never),
      spyOn(Sandbox, "kill").mockImplementation((async () => {
        calls.push("kill");
        return true;
      }) as never),
    ];
  });
  afterEach(() => {
    setSystemTime();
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

  test("work after create needs no lookup, and later work needs one", async () => {
    await transport.create({ labels: {}, timeoutMs: HOUR });
    calls.length = 0;
    await transport.run("sbx1", "a");
    await transport.writeFile("sbx1", "/f", new Uint8Array());
    await transport.writeFiles!("sbx1", [
      { path: "/g", data: new Uint8Array() },
      { path: "/h", data: new Uint8Array() },
    ]);
    expect(await transport.preview("sbx1", 3000)).toEqual({
      url: "https://3000-sbx1.e2b.app",
      headers: { "e2b-traffic-access-token": "tok" },
    });
    expect(calls).toEqual([...ran("a"), "write /f", "write /g,/h"]);

    // Another process starts without a connection.
    transport = createE2BSandboxTransport({ apiKey: "k" });
    calls.length = 0;
    await Promise.all([transport.run("sbx1", "b"), transport.preview("sbx1", 3000)]);
    await transport.readFile("sbx1", "/f");
    expect(calls).toEqual([...LOOKUP, ...ran("b"), "read /f"]);
  });

  test("a connection is looked up again after a minute", async () => {
    await transport.run("sbx1", "a");
    calls.length = 0;
    setSystemTime(new Date(Date.now() + 59_000));
    await transport.run("sbx1", "b");
    setSystemTime(new Date(Date.now() + 2_000));
    await transport.run("sbx1", "c");
    expect(calls).toEqual([...ran("b"), ...LOOKUP, ...ran("c")]);
  });

  test("a remembered connection is never used past the sandbox's deadline", async () => {
    live.metadata = { [EXPIRES]: new Date(Date.now() + 30_000).toISOString() };
    await transport.run("sbx1", "a");
    // Inside the minute a connection is remembered for, with a second or less of lifetime left.
    setSystemTime(new Date(Date.now() + 29_500));
    calls.length = 0;
    const work: (() => Promise<unknown>)[] = [
      () => transport.run("sbx1", "b"),
      () => transport.writeFile("sbx1", "/f", new Uint8Array()),
      () => transport.writeFiles!("sbx1", [{ path: "/f", data: new Uint8Array() }]),
      () => transport.readFile("sbx1", "/f"),
      () => transport.preview("sbx1", 3000),
    ];
    for (const attempt of work)
      await expect(attempt()).rejects.toMatchObject({
        code: "not_found",
        message: expect.stringContaining("lifetime limit"),
      });
    // Nothing ran, and nothing reconnected: a connect could have extended the deadline.
    expect(new Set(calls)).toEqual(new Set(["getInfo", "gotInfo"]));
  });

  test("a sandbox kept alive past the end E2B first gave is looked up, not refused", async () => {
    live.endAt = new Date(Date.now() + 30_000);
    await transport.run("sbx1", "a");
    live.endAt = new Date(Date.now() + HOUR);
    setSystemTime(new Date(Date.now() + 29_500));
    calls.length = 0;
    await transport.run("sbx1", "b");
    expect(calls).toEqual([...LOOKUP, ...ran("b")]);
  });

  for (const change of ["pause", "resume", "destroy", "snapshot"] as const)
    test(`${change} forgets the connection`, async () => {
      const spies = [
        spyOn(Sandbox, "pause").mockImplementation((async () => true) as never),
        spyOn(Sandbox, "createSnapshot").mockImplementation((async () => ({
          snapshotId: "snap",
        })) as never),
      ];
      try {
        await transport.run("sbx1", "a");
        if (change === "snapshot") await transport.snapshots!.create("sbx1", "s");
        else await transport[change]("sbx1");
        calls.length = 0;
        await transport.run("sbx1", "b");
        expect(calls).toEqual([...LOOKUP, ...ran("b")]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

  test("reading that the sandbox paused forgets the connection", async () => {
    await transport.run("sbx1", "a");
    live.state = "paused";
    await transport.info("sbx1");
    live.state = "running";
    calls.length = 0;
    await transport.run("sbx1", "b");
    expect(calls).toEqual([...LOOKUP, ...ran("b")]);
  });

  test("no work wakes a paused sandbox: only resume does", async () => {
    live.state = "paused";
    // Past the end E2B gave it, as a sandbox that paused at its timeout is.
    live.endAt = new Date(Date.now() - 1_000);
    const work: (() => Promise<unknown>)[] = [
      () => transport.run("sbx1", "a"),
      () => transport.writeFile("sbx1", "/f", new Uint8Array()),
      () => transport.writeFiles!("sbx1", [{ path: "/f", data: new Uint8Array() }]),
      () => transport.readFile("sbx1", "/f"),
      () => transport.preview("sbx1", 3000),
    ];
    for (const attempt of work) {
      calls.length = 0;
      await expect(attempt()).rejects.toMatchObject({
        code: "not_found",
        message: "The E2B sandbox is paused.",
      });
      expect(calls).toEqual(CHECK);
    }
  });

  test("a non-zero exit is a result and keeps the connection", async () => {
    await transport.run("sbx1", "a");
    calls.length = 0;
    probe = async () => {
      throw new CommandExitError({ exitCode: 3, stdout: "o", stderr: "e" });
    };
    expect(await transport.run("sbx1", "b")).toEqual({ exitCode: 3, stdout: "o", stderr: "e" });
    expect(calls).toEqual(["run b"]);
  });

  /** Fails the next command or file request only. */
  const once = (error: Error) => {
    let failed = false;
    return async () => {
      if (failed) return;
      failed = true;
      throw error;
    };
  };

  for (const error of [new SandboxNotFoundError("gone"), new AuthenticationError("old token")])
    test(`a command refused (${error.name}) by a running sandbox is not repeated`, async () => {
      await transport.run("sbx1", "a");
      calls.length = 0;
      probe = once(error);
      // It may have started, so the caller decides. Not `not_found`: the sandbox is running.
      await expect(transport.run("sbx1", "b")).rejects.toMatchObject({
        code: "provider",
        message: expect.stringContaining("Run it again"),
      });
      expect(calls).toEqual(["run b", ...CHECK]);
      calls.length = 0;
      expect((await transport.run("sbx1", "b")).exitCode).toBe(0);
      expect(calls).toEqual([...LOOKUP, ...ran("b")]);
    });

  for (const error of [new NotFoundError("404"), new SandboxNotFoundError("gone")])
    test(`a sandbox paused elsewhere stays paused after a command fails (${error.name})`, async () => {
      await transport.run("sbx1", "a");
      live.state = "paused";
      calls.length = 0;
      probe = once(error);
      await expect(transport.run("sbx1", "b")).rejects.toMatchObject({
        code: "not_found",
        message: "The E2B sandbox is paused.",
      });
      expect(calls).toEqual(["run b", ...CHECK]);
      expect(live.state).toBe("paused");
    });

  for (const error of [new NotFoundError("404"), new SandboxNotFoundError("gone")])
    test(`a sandbox paused during a first command is reported as paused (${error.name})`, async () => {
      calls.length = 0;
      probe = async () => {
        live.state = "paused";
        throw error;
      };
      await expect(transport.run("sbx1", "a")).rejects.toMatchObject({
        code: "not_found",
        message: "The E2B sandbox is paused.",
      });
      expect(calls).toEqual([...LOOKUP, "run a", ...CHECK]);
      expect(live.state).toBe("paused");
    });

  test("a file request on a sandbox paused elsewhere is not repeated", async () => {
    for (const attempt of [
      () => transport.writeFile("sbx1", "/f", new Uint8Array()),
      () => transport.readFile("sbx1", "/f"),
    ]) {
      live.state = "running";
      await transport.run("sbx1", "a");
      live.state = "paused";
      calls.length = 0;
      write = once(new TimeoutError("502"));
      await expect(attempt()).rejects.toMatchObject({ code: "not_found" });
      expect(calls.slice(1)).toEqual(CHECK);
    }
    expect(live.state).toBe("paused");
  });

  test("a command that may have started is never repeated", async () => {
    await transport.run("sbx1", "a");
    for (const [error, code] of [
      [new TimeoutError("deadline"), "timeout"],
      [new Error("socket hang up"), "provider"],
    ] as const) {
      calls.length = 0;
      probe = once(error);
      await expect(transport.run("sbx1", "b")).rejects.toMatchObject({ code });
      expect(calls.filter((call) => call === "run b")).toHaveLength(1);
    }
  });

  test("an upload that timed out on a running sandbox is repeated on a new connection", async () => {
    await transport.run("sbx1", "a");
    calls.length = 0;
    write = once(new TimeoutError("502"));
    await transport.writeFile("sbx1", "/f", new Uint8Array());
    expect(calls).toEqual(["write /f", ...CHECK, ...LOOKUP, "write /f"]);
  });

  test("a missing file is not a stale connection", async () => {
    await transport.run("sbx1", "a");
    calls.length = 0;
    write = once(new FileNotFoundError("no such file"));
    await expect(transport.readFile("sbx1", "/f")).rejects.toMatchObject({ code: "not_found" });
    expect(calls.filter((call) => call === "read /f")).toHaveLength(1);
  });

  test("a sandbox deleted elsewhere is reported as gone", async () => {
    await transport.run("sbx1", "a");
    probe = read = async () => {
      throw new SandboxNotFoundError("gone");
    };
    calls.length = 0;
    await expect(transport.run("sbx1", "b")).rejects.toMatchObject({
      code: "not_found",
      message: "The sandbox no longer exists.",
    });
    expect(calls).toEqual(["run b", "getInfo"]);
  });
}
