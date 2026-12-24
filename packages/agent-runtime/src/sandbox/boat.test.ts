import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { createBoatSandboxTransport } from "./boat";
import { accountHash, classifyFailure, SandboxProviderError } from "./types";

type Handler = (request: Request) => Response | Promise<Response>;

let restore: (() => void) | undefined;
afterEach(() => {
  setSystemTime();
  restore?.();
});

/** Routes every Boat request through `handler` and records it. */
function mockBoat(handler: Handler) {
  const requests: Request[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (input, init) => {
    const request = new Request(input, init);
    requests.push(request.clone());
    return handler(request);
  }) as typeof fetch);
  restore = () => spy.mockRestore();
  return requests;
}

const box = (state = "ready") => Response.json({ sandbox: { id: "trial", state, name: "test" } });
const pathOf = (request: Request) =>
  `${request.method} ${new URL(request.url).pathname.replace("/api/v1", "")}`;

async function failureOf(promise: Promise<unknown>): Promise<SandboxProviderError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SandboxProviderError);
    return error as SandboxProviderError;
  }
  throw new Error("expected a failure");
}

describe("Boat credentials", () => {
  test("requires an accessToken or apiKey", () => {
    expect(() => createBoatSandboxTransport({})).toThrow(SandboxProviderError);
    expect(() => createBoatSandboxTransport({ apiKey: " " })).toThrow(SandboxProviderError);
  });

  test("reads the token before every request and sends the organization header", async () => {
    let calls = 0;
    const requests = mockBoat(() => box());
    const transport = createBoatSandboxTransport({
      accessToken: async () => `boat_oauth_${++calls}`,
      org: "org_1",
    });
    await transport.info("trial");
    await transport.info("trial");
    expect(requests.map((r) => r.headers.get("authorization"))).toEqual([
      "Bearer boat_oauth_1",
      "Bearer boat_oauth_2",
    ]);
    for (const request of requests) expect(request.headers.get("x-boat-org")).toBe("org_1");
  });

  test("omits the organization header without an org", async () => {
    const requests = mockBoat(() => box());
    await createBoatSandboxTransport({ apiKey: "key" }).info("trial");
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer key");
    expect(requests[0]!.headers.has("x-boat-org")).toBe(false);
  });

  test("refreshes a rejected token once and retries with the replacement", async () => {
    const failed: string[] = [];
    const requests = mockBoat((request) =>
      request.headers.get("authorization") === "Bearer old"
        ? Response.json({ code: "unauthorized" }, { status: 401 })
        : box(),
    );
    const transport = createBoatSandboxTransport({
      accessToken: "old",
      onAuthExpired: async (token) => {
        failed.push(token);
        return "new";
      },
    });
    expect((await transport.info("trial")).state).toBe("running");
    expect(failed).toEqual(["old"]);
    expect(requests.map((r) => r.headers.get("authorization"))).toEqual([
      "Bearer old",
      "Bearer new",
    ]);
  });

  test("a second 401 or a refused refresh is an auth failure", async () => {
    let refreshes = 0;
    const revoked: string[] = [];
    const requests = mockBoat(() => Response.json({ code: "unauthorized" }, { status: 401 }));
    const retrying = createBoatSandboxTransport({
      accessToken: "old",
      onAuthExpired: async () => (refreshes++, "new"),
      // Its failure never hides the 401.
      onAuthRevoked: async (token) => {
        revoked.push(token);
        throw new Error("database down");
      },
    });
    expect(await failureOf(retrying.destroy("trial"))).toMatchObject({
      code: "auth",
      providerCode: "unauthorized",
    });
    expect(refreshes).toBe(1);
    expect(requests).toHaveLength(2);
    // Only the replacement that was refused too is reported, not the token that just expired.
    expect(revoked).toEqual(["new"]);

    const refused = createBoatSandboxTransport({
      accessToken: "old",
      onAuthExpired: async () => null,
      onAuthRevoked: async (token) => void revoked.push(token),
    });
    expect((await failureOf(refused.destroy("trial"))).code).toBe("auth");
    expect(requests).toHaveLength(3);
    // A refused refresh already recorded the dead grant itself.
    expect(revoked).toEqual(["new"]);
  });
});

describe("Boat lifecycle calls", () => {
  test("delete, stop and snapshots go straight to the Boat API with the org header", async () => {
    let stopped = false;
    const requests = mockBoat((request) => {
      const path = pathOf(request);
      if (path === "DELETE /sandboxes/trial") return Response.json({});
      if (path === "POST /sandboxes/trial/stop") {
        stopped = true;
        return Response.json({ sandbox: { id: "trial", state: "archiving" } });
      }
      if (path === "GET /sandboxes/trial") return box(stopped ? "archived" : "ready");
      if (path === "POST /named-snapshots")
        return Response.json({ snapshot: { name: "base", status: "ready" } }, { status: 202 });
      if (path === "DELETE /named-snapshots/base") return Response.json({});
      if (path === "DELETE /named-snapshots/gone") return new Response(null, { status: 404 });
      return new Response(null, { status: 500 });
    });
    const transport = createBoatSandboxTransport({ accessToken: async () => "t", org: "org_1" });

    await transport.destroy("trial");
    await transport.pause("trial");
    expect(await transport.snapshots!.create("trial", "base")).toBe("base");
    await transport.snapshots!.delete("base");
    await transport.snapshots!.delete("gone");

    expect(requests.map(pathOf)).toEqual([
      "DELETE /sandboxes/trial",
      "POST /sandboxes/trial/stop",
      "GET /sandboxes/trial",
      "POST /named-snapshots",
      "DELETE /named-snapshots/base",
      "DELETE /named-snapshots/gone",
    ]);
    expect(requests[0]!.headers.get("x-ascii-confirm-delete")).toBe("trial");
    expect(await requests[3]!.json()).toEqual({ sandboxId: "trial", name: "base" });
    for (const request of requests) {
      expect(request.headers.get("authorization")).toBe("Bearer t");
      expect(request.headers.get("x-boat-org")).toBe("org_1");
    }
  });

  test("a stop Boat reports as failing is an error", async () => {
    mockBoat((request) =>
      pathOf(request) === "POST /sandboxes/trial/stop"
        ? Response.json({})
        : Response.json({
            sandbox: {
              id: "trial",
              state: "ready",
              stop: { id: "s", status: "failing", error: "disk" },
            },
          }),
    );
    const error = await failureOf(createBoatSandboxTransport({ apiKey: "k" }).pause("trial"));
    expect(error.code).toBe("provider");
  });
});

describe("Boat round trips", () => {
  const input = { labels: { gitterm_account: "acct" }, timeoutMs: 600_000 };
  const GET = "GET /sandboxes/trial";
  const RUN = "POST /sandboxes/trial/commands";
  const ran = () =>
    Response.json({
      ok: true,
      type: "command.finished",
      success: true,
      exitCode: 0,
      stdout: "",
      stderr: "",
      timedOut: false,
    });

  /** A Boat that answers create with `created`, then reports the box as `box()`. */
  function boat(options: { created?: object; named?: boolean; command?: Handler } = {}) {
    const state = { box: "ready", name: "" };
    const requests = mockBoat(async (request) => {
      const path = pathOf(request);
      if (path === "POST /sandboxes") {
        if (options.named !== false) state.name = (await request.json()).name;
        return Response.json({
          sandbox: { id: "trial", name: state.name, state: "provisioning", ...options.created },
        });
      }
      if (path === "PATCH /sandboxes/trial") state.name = (await request.json()).name;
      if (path === RUN && options.command) return options.command(request);
      if (path === RUN) return ran();
      if (path === "POST /sandboxes/trial/stop") state.box = "archived";
      if (path === "POST /sandboxes/trial/resume") state.box = "ready";
      if (path.endsWith("/host")) return Response.json({ url: "https://p.example/?_token=t" });
      return Response.json({ sandbox: { id: "trial", name: state.name, state: state.box } });
    });
    return { state, calls: () => requests.splice(0).map(pathOf) };
  }

  test("create names the box itself, then runs commands without reading it again", async () => {
    const { calls } = boat();
    const transport = createBoatSandboxTransport({ apiKey: "k" });
    expect(await transport.create(input)).toMatchObject({
      id: "trial",
      state: "running",
      labels: { gitterm_account_hash: accountHash("acct"), gitterm_workload: "sandbox" },
    });
    expect(calls()).toEqual(["POST /sandboxes", GET]);
    await transport.run("trial", "true");
    await transport.preview("trial", 3000);
    expect(calls()).toEqual([RUN, "POST /sandboxes/trial/host"]);
  });

  test("a box that is ready in the create answer is not read at all", async () => {
    const { calls } = boat({ created: { state: "ready" } });
    await createBoatSandboxTransport({ apiKey: "k" }).create(input);
    expect(calls()).toEqual(["POST /sandboxes"]);
  });

  test("a box created without its name is renamed: the name holds the owning account", async () => {
    const { calls } = boat({ named: false });
    const created = await createBoatSandboxTransport({ apiKey: "k" }).create(input);
    expect(created.labels.gitterm_account_hash).toBe(accountHash("acct"));
    expect(calls()).toEqual(["POST /sandboxes", GET, "PATCH /sandboxes/trial", GET]);
  });

  test("a box is read again after a minute, a pause and a resume", async () => {
    const { calls } = boat();
    const transport = createBoatSandboxTransport({ apiKey: "k" });
    await transport.run("trial", "true");
    await transport.run("trial", "true");
    expect(calls()).toEqual([GET, RUN, RUN]);

    setSystemTime(new Date(Date.now() + 61_000));
    await transport.run("trial", "true");
    expect(calls()).toEqual([GET, RUN]);

    await transport.pause("trial");
    calls();
    expect((await failureOf(transport.run("trial", "true"))).code).toBe("not_found");
    expect(calls()).toEqual([GET]);

    await transport.resume("trial");
    calls();
    await transport.run("trial", "true");
    expect(calls()).toEqual([GET, RUN]);
  });

  test("a box archived elsewhere is reported as before, and the command is not repeated", async () => {
    const { state, calls } = boat({
      command: () =>
        state.box === "ready" ? ran() : Response.json({ code: "not_running" }, { status: 409 }),
    });
    const transport = createBoatSandboxTransport({ apiKey: "k" });
    await transport.run("trial", "true");
    calls();
    state.box = "archived";
    expect(await failureOf(transport.run("trial", "true"))).toMatchObject({
      code: "not_found",
      message: "The Boat box is archived.",
    });
    expect(calls()).toEqual([RUN, GET]);
  });

  test("a failed command on a running box keeps its own error", async () => {
    const { calls } = boat({
      command: () => Response.json({ code: "limit_reached" }, { status: 429 }),
    });
    const transport = createBoatSandboxTransport({ apiKey: "k" });
    await transport.preview("trial", 3000);
    calls();
    expect((await failureOf(transport.run("trial", "true"))).code).toBe("rate_limited");
    expect(calls()).toEqual([RUN, GET]);
  });

  test("a remembered box still reads the current token for every request", async () => {
    let token = 0;
    const requests = mockBoat((request) => (pathOf(request) === RUN ? ran() : box()));
    const transport = createBoatSandboxTransport({ accessToken: async () => `t${++token}` });
    await transport.run("trial", "true");
    await transport.run("trial", "true");
    expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
      "Bearer t1",
      "Bearer t2",
      "Bearer t3",
    ]);
  });
});

describe("Boat error classification", () => {
  const failWith = async (status: number, body: unknown) => {
    mockBoat(() => Response.json(body, { status }));
    return failureOf(
      createBoatSandboxTransport({ apiKey: "k" }).create({ labels: {}, timeoutMs: 600_000 }),
    );
  };

  test("402 billing_required carries Boat's billing link", async () => {
    const error = await failWith(402, {
      code: "billing_required",
      billingUrl: "https://boat.dev/billing",
    });
    expect(error).toMatchObject({
      code: "billing",
      providerCode: "billing_required",
      billingUrl: "https://boat.dev/billing",
    });
  });

  test("a nested error body is read too", async () => {
    const error = await failWith(402, {
      error: { code: "team_member_cap_reached", details: { billingUrl: "https://boat.dev/team" } },
    });
    expect(error).toMatchObject({
      code: "billing",
      providerCode: "team_member_cap_reached",
      billingUrl: "https://boat.dev/team",
    });
  });

  test("403 plan_required as a string error is billing", async () => {
    const error = await failWith(403, { error: "plan_required", message: "Upgrade" });
    expect(error).toMatchObject({ code: "billing", providerCode: "plan_required" });
    expect(error.billingUrl).toBeUndefined();
  });

  test("403 api_key_action_forbidden is a scope failure; other 403s are auth", async () => {
    expect(await failWith(403, { code: "api_key_action_forbidden" })).toMatchObject({
      code: "scope",
      providerCode: "api_key_action_forbidden",
    });
    expect((await failWith(403, { code: "forbidden" })).code).toBe("auth");
  });

  test("429 limit_reached is rate limited", async () => {
    expect(await failWith(429, { code: "limit_reached" })).toMatchObject({
      code: "rate_limited",
      providerCode: "limit_reached",
    });
  });

  test("400 org_required explains how to fix it", async () => {
    const error = await failWith(400, { code: "org_required" });
    expect(error).toMatchObject({ code: "provider", providerCode: "org_required" });
    expect(error.message).toMatch(/set org/);
  });

  test("a non-JSON error body still classifies by status", async () => {
    mockBoat(() => new Response("<html>", { status: 401 }));
    const error = await failureOf(createBoatSandboxTransport({ apiKey: "k" }).info("trial"));
    expect(error.code).toBe("auth");
  });
});

test("classifyFailure maps 402 to billing", () => {
  expect(classifyFailure("X", { status: 402 }, "create").code).toBe("billing");
  expect(new SandboxProviderError("auth", "m").billingUrl).toBeUndefined();
});
