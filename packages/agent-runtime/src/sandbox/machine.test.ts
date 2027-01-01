import { afterAll, expect, mock, spyOn, test } from "bun:test";

/** A managed sandbox's machine profile reaches each provider's create call. */
const calls: unknown[] = [];
const stop = (args: unknown) => {
  calls.push(args);
  throw new Error("stop after create");
};

// Put back afterwards, because other test files in this process need the real ones.
const e2b = { ...(await import("e2b")) };
mock.module("e2b", () => ({
  ...e2b,
  Sandbox: { create: (template: string) => stop(template) },
}));
const { Daytona } = await import("@daytonaio/sdk");
const daytonaCreate = spyOn(Daytona.prototype, "create").mockImplementation(stop);
const vercel = { ...(await import("@vercel/sandbox")) };
mock.module("@vercel/sandbox", () => ({
  ...vercel,
  Sandbox: { create: (params: unknown) => stop(params) },
}));
const { BoatApi } = await import("@boatdev/sdk");
const boatCreate = spyOn(BoatApi.prototype, "create").mockImplementation(stop);
const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
  _url: string,
  init: RequestInit,
) => {
  calls.push(init.body);
  return new Response("stop", { status: 500 });
}) as never);
afterAll(() => {
  fetchSpy.mockRestore();
  daytonaCreate.mockRestore();
  boatCreate.mockRestore();
  mock.module("e2b", () => e2b);
  mock.module("@vercel/sandbox", () => vercel);
});

const { createSandboxTransport } = await import("./index");

async function created(
  transport: ReturnType<typeof createSandboxTransport>,
  machine: object,
  onTimeout: "kill" | "pause" = "pause",
) {
  calls.length = 0;
  await expect(
    transport.create({
      labels: {},
      timeoutMs: 600_000,
      onTimeout,
      machine: { ...machine },
    }),
  ).rejects.toThrow();
  return calls[0];
}

test("E2B uses the template built for the size", async () => {
  const transport = createSandboxTransport({ provider: "e2b", apiKey: "k" });
  calls.length = 0;
  await expect(
    transport.create({
      labels: {},
      timeoutMs: 600_000,
      template: "gitterm-sandbox",
      machine: { templateSuffix: "-sm" },
    }),
  ).rejects.toThrow();
  expect(calls[0]).toBe("gitterm-sandbox-sm");
});

test("E2B puts the size before a template tag", async () => {
  const transport = createSandboxTransport({ provider: "e2b", apiKey: "k" });
  calls.length = 0;
  await expect(
    transport.create({
      labels: {},
      timeoutMs: 600_000,
      template: "owner/gitterm-sandbox:1",
      machine: { templateSuffix: "-sm" },
    }),
  ).rejects.toThrow();
  expect(calls[0]).toBe("owner/gitterm-sandbox-sm:1");
});

test("Daytona requests the profile's resources", async () => {
  // The SDK otherwise opens an event socket in the constructor, before the create spy.
  const polling = process.env.DAYTONA_USE_DEPRECATED_POLLING;
  process.env.DAYTONA_USE_DEPRECATED_POLLING = "true";
  try {
    const transport = createSandboxTransport({ provider: "daytona", apiKey: "k" });
    expect(await created(transport, { resources: { cpu: 1, memory: 2 } })).toMatchObject({
      resources: { cpu: 1, memory: 2, disk: 10 },
    });
    expect(await created(transport, { resources: { disk: 5 } })).toMatchObject({
      resources: { disk: 5 },
    });
    // A GPU machine keeps the size Daytona gives its GPU.
    expect(await created(transport, { gpu: "H100" }, "kill")).toMatchObject({
      resources: { gpu: 1, gpuType: "H100" },
    });
  } finally {
    if (polling === undefined) delete process.env.DAYTONA_USE_DEPRECATED_POLLING;
    else process.env.DAYTONA_USE_DEPRECATED_POLLING = polling;
  }
});

test("Vercel requests the profile's vCPUs", async () => {
  const transport = createSandboxTransport({
    provider: "vercel",
    apiKey: "k",
    teamId: "t",
    projectId: "p",
  });
  expect(await created(transport, { vcpus: 1 })).toMatchObject({ resources: { vcpus: 1 } });
});

test("Boat requests the profile's sandbox size", async () => {
  const transport = createSandboxTransport({ provider: "boat", apiKey: "k" });
  expect(await created(transport, { size: "small" })).toMatchObject({
    createSandboxRequest: { type: "small" },
  });
});

test("exe.dev requests the profile's CPU, memory, and disk", async () => {
  const transport = createSandboxTransport({ provider: "exedev", apiKey: "k" });
  expect(await created(transport, { cpu: 1, memory: "2GB", disk: "20GB" })).toContain(
    "--cpu='1' --memory='2GB' --disk='20GB'",
  );
});
