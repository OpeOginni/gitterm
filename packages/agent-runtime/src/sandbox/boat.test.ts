import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createBoatSandboxTransport } from "./boat";
import { classifyFailure, SandboxProviderError } from "./types";

type Handler = (request: Request) => Response | Promise<Response>;

let restore: (() => void) | undefined;
afterEach(() => restore?.());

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
    // Later requests use the replacement directly.
    await transport.info("trial");
    expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer new");
    expect(failed).toHaveLength(1);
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
