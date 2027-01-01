import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import {
  AuthenticationError,
  type Boxd,
  BoxdError,
  ConflictError,
  type Machine as BoxdMachine,
  MachineFileNotFoundError,
  NotFoundError,
  RateLimitError,
  RegionNotEnabledError,
} from "@boxd-sh/sdk/web";
import { createBoxdSandboxTransport } from "./boxd";

function makeMachine(overrides: Partial<BoxdMachine> = {}): BoxdMachine {
  return {
    id: "vm_123",
    name: "gitterm-sbx-abcdef123456",
    status: "running",
    imageRef: "ubuntu:24.04",
    restartPolicy: null,
    createdAt: new Date("2026-12-09T12:00:00.000Z"),
    resources: { vcpu: 2, memoryBytes: 8 * 1024 ** 3, diskBytes: 100 * 1024 ** 3 },
    org: null,
    shared: false,
    networking: { networks: [], isolated: true },
    egressAllow: [],
    labels: { gitterm_account: "boxd", gitterm_workload: "sandbox" },
    access: {
      sshPort: null,
      domain: "boxd.sh",
      url: "https://gitterm-sbx-abcdef123456.boxd.sh",
      desktopUrl: "",
      customDomains: [],
    },
    idle: { suspendAfter: 300, hibernateAfter: 3600, destroyAfter: 0 },
    botProtection: false,
    botProtectionMode: "off",
    idleIgnoreOutbound: false,
    ssh: false,
    os: "linux",
    rdp: null,
    deleteAt: new Date("2026-12-09T13:00:00.000Z"),
    deleteAfterCron: null,
    source: null,
    hibernatedAt: null,
    lastConnectedAt: null,
    bootTimeMs: 120,
    pausedAutomations: 0,
    spec: null,
    createdSpec: null,
    createdBy: null,
    createdByName: null,
    requirements: [],
    packages: [],
    region: "fra",
    ...overrides,
  };
}

function fakeBoxd(overrides: Record<string, any> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    <T>(method: string, fn: (...args: any[]) => Promise<T>) =>
    async (...args: any[]) => {
      calls.push({ method, args });
      return fn(...args);
    };

  const machine = makeMachine(overrides.machine);
  const client = {
    machines: {
      create: record("machines.create", overrides.create ?? (async () => machine)),
      get: record("machines.get", overrides.get ?? (async () => machine)),
      list: record("machines.list", overrides.list ?? (async () => [machine])),
      delete: record("machines.delete", overrides.delete ?? (async () => undefined)),
      waitUntilReady: record(
        "machines.waitUntilReady",
        overrides.waitUntilReady ?? (async () => machine),
      ),
      hibernate: record("machines.hibernate", overrides.hibernate ?? (async () => undefined)),
      wake: record("machines.wake", overrides.wake ?? (async () => undefined)),
      start: record("machines.start", overrides.start ?? (async () => undefined)),
      setDeleteAfter: record(
        "machines.setDeleteAfter",
        overrides.setDeleteAfter ?? (async () => new Date()),
      ),
      exec: record(
        "machines.exec",
        overrides.exec ??
          (async () => ({ exitCode: 0, stdout: "ok\n", stderr: "", success: true })),
      ),
      fs: {
        write: record("machines.fs.write", overrides.fsWrite ?? (async () => ({}))),
        read: record(
          "machines.fs.read",
          overrides.fsRead ?? (async () => new Uint8Array([1, 2, 3])),
        ),
      },
      proxies: {
        list: record("machines.proxies.list", overrides.proxiesList ?? (async () => [])),
        create: record(
          "machines.proxies.create",
          overrides.proxiesCreate ??
            (async (_id: string, name: string, port: number, opts?: { auth?: string }) => ({
              name,
              port,
              auth: opts?.auth === "on",
              authSetting: opts?.auth ?? "inherit",
              authSource: "proxy",
            })),
        ),
        setPort: record("machines.proxies.setPort", overrides.proxiesSetPort ?? (async () => {})),
        setAuth: record("machines.proxies.setAuth", overrides.proxiesSetAuth ?? (async () => ({}))),
      },
    },
    machineTokens: {
      create: record(
        "machineTokens.create",
        overrides.machineTokenCreate ??
          (async () => ({
            token: "bxdm_secret_token",
            expiresAt: new Date(Date.now() + 86_400_000),
            machineIds: [machine.id],
          })),
      ),
    },
    snapshots: {
      create: record(
        "snapshots.create",
        overrides.snapshotsCreate ??
          (async (_id: string, name: string) => ({
            id: "snap_1",
            name,
            version: 1,
            status: "pending",
          })),
      ),
      get: record(
        "snapshots.get",
        overrides.snapshotsGet ??
          (async (name: string) => ({ id: "snap_1", name, status: "ready" })),
      ),
      delete: record("snapshots.delete", overrides.snapshotsDelete ?? (async () => undefined)),
    },
  } as unknown as Boxd;

  return { client, calls };
}

afterEach(() => void setSystemTime());

describe("boxd sandbox transport", () => {
  test("create provisions an isolated machine with deleteAfter and waits until ready", async () => {
    const { client, calls } = fakeBoxd();
    const transport = createBoxdSandboxTransport({ apiKey: "bxd_test", vcpu: 4 }, client);
    const info = await transport.create({
      labels: { gitterm_workspace: "ws1" },
      timeoutMs: 30 * 60_000,
      env: { FOO: "bar" },
    });
    expect(info).toMatchObject({
      id: "vm_123",
      state: "running",
      startedAt: "2026-12-09T12:00:00.000Z",
      expiresAt: "2026-12-09T13:00:00.000Z",
    });
    const createCall = calls.find((c) => c.method === "machines.create")!;
    expect(createCall.args[0]).toMatchObject({
      isolated: true,
      deleteAfter: 1800,
      env: { FOO: "bar" },
      labels: { gitterm_workspace: "ws1" },
      config: { vcpu: 4, ssh: false },
    });
    expect(calls.some((c) => c.method === "machines.waitUntilReady")).toBe(true);
  });

  test("create with onTimeout=pause omits deleteAfter, and snapshot+env uses a spec", async () => {
    const { client, calls } = fakeBoxd({ machine: { deleteAt: null } });
    const transport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, client);
    const info = await transport.create({
      labels: { gitterm_workspace: "ws1" },
      timeoutMs: 30 * 60_000,
      onTimeout: "pause",
      snapshot: "golden",
      env: { SECRET: "val" },
    });
    expect(info.expiresAt).toBeNull();
    const params = calls.find((c) => c.method === "machines.create")!.args[0] as Record<
      string,
      any
    >;
    expect(params.deleteAfter).toBeUndefined();
    expect(params.fromSnapshot).toBe("golden");
    expect(params.env).toBeUndefined();
    expect(params.spec.resolve()).toMatchObject({
      isolated: true,
      labels: { gitterm_workspace: "ws1" },
      env: { SECRET: "val" },
    });
  });

  test("create destroys the machine when waitUntilReady fails", async () => {
    const { client, calls } = fakeBoxd({
      waitUntilReady: async () => {
        throw new BoxdError("deadline exceeded", 4);
      },
    });
    const transport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, client);
    await expect(transport.create({ labels: {}, timeoutMs: 60_000 })).rejects.toMatchObject({
      code: "timeout",
    });
    expect(calls.some((c) => c.method === "machines.delete" && c.args[0] === "vm_123")).toBe(true);
  });

  test("pause hibernates running machines and resume wakes hibernated or starts stopped ones", async () => {
    let status: BoxdMachine["status"] = "running";
    const { client, calls } = fakeBoxd({
      get: async () => makeMachine({ status }),
      hibernate: async () => {
        status = "hibernated";
      },
      wake: async () => {
        status = "running";
      },
      start: async () => {
        status = "running";
      },
    });
    const transport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, client);

    await transport.pause("vm_123");
    expect(calls.some((c) => c.method === "machines.hibernate")).toBe(true);
    expect((await transport.info("vm_123")).state).toBe("paused");
    expect((await transport.info("vm_123")).stopped).toBeUndefined();

    // Pausing an already hibernated machine is a no-op.
    const countBefore = calls.filter((c) => c.method === "machines.hibernate").length;
    await transport.pause("vm_123");
    expect(calls.filter((c) => c.method === "machines.hibernate").length).toBe(countBefore);

    // Waking a hibernated machine keeps memory (no fromDisk flag).
    expect(await transport.resume("vm_123")).toBeUndefined();
    expect(calls.some((c) => c.method === "machines.wake")).toBe(true);

    // Starting a stopped machine reports fromDisk: true.
    status = "stopped";
    expect(await transport.resume("vm_123")).toEqual({ fromDisk: true });
    expect(calls.some((c) => c.method === "machines.start")).toBe(true);
  });

  test("keepAlive extends deleteAfter only when the machine has a deleteAt timer", async () => {
    const withTimer = fakeBoxd({ machine: { deleteAt: new Date("2026-12-09T13:00:00Z") } });
    await createBoxdSandboxTransport({ apiKey: "bxd_test" }, withTimer.client).keepAlive!(
      "vm_123",
      120_000,
    );
    expect(
      withTimer.calls.some((c) => c.method === "machines.setDeleteAfter" && c.args[1] === 120),
    ).toBe(true);

    const withoutTimer = fakeBoxd({ machine: { deleteAt: null } });
    await createBoxdSandboxTransport({ apiKey: "bxd_test" }, withoutTimer.client).keepAlive!(
      "vm_123",
      120_000,
    );
    expect(withoutTimer.calls.some((c) => c.method === "machines.setDeleteAfter")).toBe(false);
  });

  test("run, writeFile, and readFile require a running machine and map errors", async () => {
    const paused = fakeBoxd({ machine: { status: "hibernated" } });
    const pausedTransport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, paused.client);
    await expect(pausedTransport.run("vm_123", "echo hi")).rejects.toMatchObject({
      code: "not_found",
    });
    expect(paused.calls.some((c) => c.method === "machines.exec")).toBe(false);

    const live = fakeBoxd({
      exec: async () => ({ exitCode: 2, stdout: "out", stderr: "err", success: false }),
      fsRead: async () => {
        throw new MachineFileNotFoundError("no such file", 5, "/missing");
      },
    });
    const liveTransport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, live.client);
    expect(
      await liveTransport.run("vm_123", "echo out", {
        cwd: "/home/boxd",
        env: { A: "1" },
        timeoutMs: 10_000,
      }),
    ).toEqual({ exitCode: 2, stdout: "out", stderr: "err" });
    expect(live.calls.find((c) => c.method === "machines.exec")!.args[1]).toEqual({
      command: ["bash", "-c", "echo out"],
      cwd: "/home/boxd",
      env: { A: "1" },
      timeout: 10_000,
    });

    await liveTransport.writeFile("vm_123", "/home/boxd/a.txt", new Uint8Array([65]));
    expect(live.calls.some((c) => c.method === "machines.fs.write")).toBe(true);
    await expect(liveTransport.readFile("vm_123", "/missing")).rejects.toMatchObject({
      code: "not_found",
    });
  });

  test("error classification maps auth, not_found, rate_limited, and region errors", async () => {
    const missing = fakeBoxd({
      get: async () => {
        throw new NotFoundError("gone", 5);
      },
    });
    expect(
      (await createBoxdSandboxTransport({ apiKey: "bxd_test" }, missing.client).info("gone")).state,
    ).toBe("terminated");

    const failed = fakeBoxd({ get: async () => makeMachine({ status: "failed" }) });
    expect(
      await createBoxdSandboxTransport({ apiKey: "bxd_test" }, failed.client).info("vm_123"),
    ).toMatchObject({ state: "terminated", stopped: { reason: "error" } });

    const badAuth = fakeBoxd({
      list: async () => {
        throw new AuthenticationError("bad key", 16);
      },
    });
    await expect(
      createBoxdSandboxTransport({ apiKey: "bxd_bad" }, badAuth.client).list({}),
    ).rejects.toMatchObject({ code: "auth" });

    const limited = fakeBoxd({
      create: async () => {
        throw new RateLimitError("quota", 8);
      },
    });
    await expect(
      createBoxdSandboxTransport({ apiKey: "bxd_test" }, limited.client).create({
        labels: {},
        timeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });

    const regionDenied = fakeBoxd({
      create: async () => {
        throw new RegionNotEnabledError("not enabled", "nyc", "available");
      },
    });
    await expect(
      createBoxdSandboxTransport({ apiKey: "bxd_test", region: "nyc" }, regionDenied.client).create(
        { labels: {}, timeoutMs: 60_000 },
      ),
    ).rejects.toMatchObject({ code: "provider" });
  });

  test("preview creates and caches private or public subdomain proxies", async () => {
    const proxies: Array<{ name: string; domain: string; port: number; auth: boolean }> = [];
    const priv = fakeBoxd({
      proxiesList: async () => proxies,
      proxiesCreate: async (_id: string, name: string, port: number, opts?: { auth?: string }) => {
        proxies.push({
          name,
          domain: `${name}.gitterm-sbx-abcdef123456.boxd.sh`,
          port,
          auth: opts?.auth === "on",
        });
        return { name, port, auth: opts?.auth === "on" };
      },
    });
    const privTransport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, priv.client);
    const first = await privTransport.preview("vm_123", 3000);
    expect(first).toEqual({
      url: "https://p3000.gitterm-sbx-abcdef123456.boxd.sh",
      headers: { Authorization: "Bearer bxdm_secret_token" },
    });
    // Second call reuses both proxy and cached machine token.
    await privTransport.preview("vm_123", 3000);
    expect(priv.calls.filter((c) => c.method === "machines.proxies.create")).toHaveLength(1);
    expect(priv.calls.filter((c) => c.method === "machineTokens.create")).toHaveLength(1);

    const pubProxies: Array<{ name: string; domain: string; port: number; auth: boolean }> = [];
    const pub = fakeBoxd({
      machine: { labels: { gitterm_public_previews: "true", gitterm_agent_port: "4096" } },
      proxiesList: async () => pubProxies,
      proxiesCreate: async (_id: string, name: string, port: number, opts?: { auth?: string }) => {
        pubProxies.push({
          name,
          domain: `${name}.gitterm-sbx-abcdef123456.boxd.sh`,
          port,
          auth: opts?.auth === "on",
        });
        return { name, port, auth: opts?.auth === "on" };
      },
    });
    const pubTransport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, pub.client);
    expect(await pubTransport.preview("vm_123", 4096)).toEqual({
      url: "https://p4096.gitterm-sbx-abcdef123456.boxd.sh",
      headers: {},
    });
    expect(pub.calls.filter((c) => c.method === "machineTokens.create")).toHaveLength(0);
    expect((await pubTransport.preview("vm_123", 3000)).headers.Authorization).toBe(
      "Bearer bxdm_secret_token",
    );
    expect(pubProxies.find((proxy) => proxy.port === 3000)?.auth).toBe(true);
  });

  test("snapshots create waits until ready and delete ignores missing snapshots", async () => {
    const { client, calls } = fakeBoxd({
      snapshotsDelete: async () => {
        throw new NotFoundError("missing", 5);
      },
    });
    const transport = createBoxdSandboxTransport({ apiKey: "bxd_test" }, client);
    expect(await transport.snapshots!.create("vm_123", "setup-v1")).toBe("setup-v1");
    await transport.snapshots!.delete("setup-v1");
    expect(calls.some((c) => c.method === "snapshots.create")).toBe(true);
    expect(calls.some((c) => c.method === "snapshots.delete")).toBe(true);
  });

  const methods = (calls: { method: string }[]) => calls.splice(0).map((call) => call.method);
  const input = { labels: {}, timeoutMs: 60_000 };

  test("work after create reads no machine, and concurrent work shares one read", async () => {
    const { client, calls } = fakeBoxd();
    const created = createBoxdSandboxTransport({ apiKey: "k" }, client);
    await created.create(input);
    methods(calls);
    await created.run("vm_123", "true");
    await created.writeFile("vm_123", "/a", new Uint8Array());
    expect(methods(calls)).toEqual(["machines.exec", "machines.fs.write"]);

    const other = createBoxdSandboxTransport({ apiKey: "k" }, client);
    await Promise.all([other.run("vm_123", "a"), other.run("vm_123", "b")]);
    expect(methods(calls)).toEqual(["machines.get", "machines.exec", "machines.exec"]);
    setSystemTime(new Date(Date.now() + 61_000));
    await other.run("vm_123", "true");
    expect(methods(calls)).toEqual(["machines.get", "machines.exec"]);
  });

  test("a lifecycle change forgets the machine, even one read while it was under way", async () => {
    let status: BoxdMachine["status"] = "running";
    let during: Promise<unknown> | undefined;
    const { client, calls } = fakeBoxd({
      get: async () => makeMachine({ status }),
      hibernate: async () => {
        // This read still sees a running machine.
        during = transport.run("vm_123", "during");
        await during;
        status = "hibernated";
      },
      wake: async () => void (status = "running"),
    });
    const transport = createBoxdSandboxTransport({ apiKey: "k" }, client);
    await transport.run("vm_123", "true");
    await transport.pause("vm_123");
    expect(during).toBeDefined();
    methods(calls);
    // boxd wakes a hibernated machine for any command, so none may be sent.
    await expect(transport.run("vm_123", "true")).rejects.toMatchObject({ code: "not_found" });
    expect(methods(calls)).toEqual(["machines.get"]);

    await transport.resume("vm_123");
    methods(calls);
    await transport.run("vm_123", "true");
    await transport.destroy("vm_123");
    await transport.run("vm_123", "true");
    expect(methods(calls)).toEqual([
      "machines.get",
      "machines.exec",
      "machines.delete",
      "machines.get",
      "machines.exec",
    ]);
  });

  test("a failure on a remembered machine is checked against a new read, never repeated", async () => {
    let gone = false;
    const { client, calls } = fakeBoxd({
      get: async () => {
        if (gone) throw new NotFoundError("gone", 5);
        return makeMachine();
      },
      exec: async () => {
        throw new BoxdError("connection reset", 14);
      },
    });
    const transport = createBoxdSandboxTransport({ apiKey: "k" }, client);
    await transport.writeFile("vm_123", "/a", new Uint8Array());
    methods(calls);
    await expect(transport.run("vm_123", "x")).rejects.toMatchObject({ code: "provider" });
    expect(methods(calls)).toEqual(["machines.exec", "machines.get"]);
    gone = true;
    await expect(transport.run("vm_123", "x")).rejects.toMatchObject({ code: "not_found" });
    expect(methods(calls)).toEqual(["machines.exec", "machines.get"]);
  });

  test("a new preview route needs no second list unless the zone is unknown", async () => {
    const { client, calls } = fakeBoxd();
    const transport = createBoxdSandboxTransport({ apiKey: "k" }, client);
    expect((await transport.preview("vm_123", 3000)).url).toBe(
      "https://p3000.gitterm-sbx-abcdef123456.boxd.sh",
    );
    expect(methods(calls).filter((method) => method === "machines.proxies.list")).toHaveLength(1);

    const access = { ...makeMachine().access, domain: "" };
    let made = false;
    const unknown = fakeBoxd({
      machine: { access },
      proxiesCreate: async () => void (made = true),
      proxiesList: async () =>
        made ? [{ name: "p3000", domain: "p3000.vm.zone", port: 3000, auth: true }] : [],
    });
    expect(
      (await createBoxdSandboxTransport({ apiKey: "k" }, unknown.client).preview("vm_123", 3000))
        .url,
    ).toBe("https://p3000.vm.zone");
  });

  test("a route another caller made first is still turned private", async () => {
    let lists = 0;
    const { client, calls } = fakeBoxd({
      proxiesList: async () =>
        lists++ ? [{ name: "p3000", domain: "p3000.vm.zone", port: 3000, auth: false }] : [],
      proxiesCreate: async () => {
        throw new ConflictError("exists", 6);
      },
    });
    const transport = createBoxdSandboxTransport({ apiKey: "k" }, client);
    expect(await transport.preview("vm_123", 3000)).toEqual({
      url: "https://p3000.vm.zone",
      headers: { Authorization: "Bearer bxdm_secret_token" },
    });
    expect(calls.find((call) => call.method === "machines.proxies.setAuth")!.args[1]).toBe("on");
  });
});
