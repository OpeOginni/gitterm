import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import type { ComputeProvider } from "./compute";
import * as transports from "../service/sandbox-transport";
import { withSandboxHandles } from "./sandbox-handles";

const originalFetch = globalThis.fetch;
const pause = mock(async () => {});
/** What the agent answers a request with its password, and one without. */
let answer: (authorized: boolean, request: number) => Response | Promise<Response>;
let requests: { authorized: boolean; at: number }[] = [];

beforeEach(() => {
  requests = [];
  pause.mockClear();
  spyOn(transports, "transportForSandboxHandle").mockResolvedValue({
    id: "s1",
    transport: {
      provider: "gitterm",
      resume: async () => ({ fromDisk: false }),
      preview: async () => ({ url: "https://agent.example", headers: {} }),
      pause,
    },
  } as never);
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const authorized = new Request(input, init).headers.has("authorization");
    requests.push({ authorized, at: performance.now() });
    return answer(authorized, requests.length);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  mock.restore();
});

const ready = () => Response.json({ ok: true });
const resume = () =>
  withSandboxHandles({} as ComputeProvider).resumeWorkspace(
    "sandbox:gitterm:s1",
    undefined,
    undefined,
    { health: { path: "/api/info", port: 4096, headers: { authorization: "Basic x" } } } as never,
  );

test("a warm resume notices the agent at once and checks it still wants its password", async () => {
  answer = (authorized, request) =>
    !authorized
      ? new Response(null, { status: 401 })
      : request < 4
        ? new Response(null, { status: 502 })
        : ready();
  expect(await resume()).toMatchObject({ fromDisk: false, upstreamUrl: "https://agent.example" });
  expect(requests.map((request) => request.authorized)).toEqual([true, true, true, true, false]);
  // Three waits of 100 ms, where the usual ones take 1.75 s.
  expect(requests[3]!.at - requests[0]!.at).toBeLessThan(1_000);
  expect(pause).not.toHaveBeenCalled();
});

test("an agent that came back without its password is paused, not opened", async () => {
  answer = ready;
  await expect(resume()).rejects.toThrow("did not pass the connection check");
  expect(requests).toHaveLength(2);
  expect(pause).toHaveBeenCalledTimes(1);
});

test("a password check that gets no answer is asked once more, and never passes on silence", async () => {
  answer = (authorized, request) => {
    if (authorized) return ready();
    if (request === 2) throw new Error("connection reset");
    return new Response(null, { status: 401 });
  };
  await resume();
  expect(requests).toHaveLength(3);

  answer = (authorized) => {
    if (authorized) return ready();
    throw new Error("connection reset");
  };
  await expect(resume()).rejects.toThrow("did not pass the connection check");
  expect(pause).toHaveBeenCalledTimes(1);
});
