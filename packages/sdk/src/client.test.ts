import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { ComputeAccountError, GittermError, WorkspaceLifecycleError } from "./errors";
import { createGittermClient } from "./client";
import { apiEndpoint, trpcEndpoint } from "./transport";
import type { WorkspaceCreateInput, WorkspaceProviderSelection } from "./types";

describe("createGittermClient", () => {
  test("uses the hosted API when only a token is supplied", () => {
    const client = createGittermClient({
      token: "gt_test",
      configPath: "/path/that/does/not/exist",
    });
    expect(client.serverUrl).toBe("https://api.gitterm.dev");
  });

  test("sends a saved login only to the server it was made for", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "gitterm-config-"));
    const configPath = path.join(dir, "cli.json");
    await writeFile(
      configPath,
      JSON.stringify({ serverUrl: "https://api.gitterm.dev/", token: "gt_saved", createdAt: 1 }),
    );
    const previous = { url: process.env.GITTERM_SERVER_URL, token: process.env.GITTERM_API_TOKEN };
    delete process.env.GITTERM_SERVER_URL;
    delete process.env.GITTERM_API_TOKEN;
    try {
      expect(() => createGittermClient({ configPath }).serverUrl).not.toThrow();
      expect(() =>
        createGittermClient({ serverUrl: "https://gitterm.example.com", configPath }),
      ).toThrow("Not logged in");
    } finally {
      if (previous.url !== undefined) process.env.GITTERM_SERVER_URL = previous.url;
      if (previous.token !== undefined) process.env.GITTERM_API_TOKEN = previous.token;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("keeps a proxy /api base path when calling tRPC", async () => {
    let requestedUrl = "";
    const client = createGittermClient({
      serverUrl: "https://gitterm.example.com/api",
      token: "gt_test",
      fetch: (async (input) => {
        requestedUrl = String(input);
        return new Response("upstream unavailable", { status: 502 });
      }) as typeof fetch,
    });

    await client.auth.status().catch(() => undefined);

    expect(requestedUrl).toStartWith("https://gitterm.example.com/api/trpc/");
  });
});

describe("server endpoints", () => {
  test.each([
    ["https://api.gitterm.dev", "https://api.gitterm.dev/trpc"],
    ["https://api.gitterm.dev/", "https://api.gitterm.dev/trpc"],
    ["https://host/api", "https://host/api/trpc"],
    ["https://host/api/", "https://host/api/trpc"],
    ["https://host/api/trpc", "https://host/api/trpc"],
    ["https://host/trpc", "https://host/trpc"],
  ])("trpcEndpoint(%s)", (base, expected) => {
    expect(trpcEndpoint(base)).toBe(expected);
  });

  test.each([
    ["https://api.gitterm.dev", "https://api.gitterm.dev/api/device/code"],
    ["https://host/api", "https://host/api/device/code"],
    ["https://host/gitterm", "https://host/gitterm/api/device/code"],
  ])("apiEndpoint(%s)", (base, expected) => {
    expect(apiEndpoint(base, "device/code")).toBe(expected);
  });
});

const awsSelection: WorkspaceProviderSelection = {
  type: "aws",
  region: "us-east-1",
  accessProfile: "33333333-3333-4333-8333-333333333333",
  machine: { type: "profile", key: "rendering" },
};

// @ts-expect-error E2B placement does not accept a caller-selected region.
const invalidE2bSelection: WorkspaceProviderSelection = { type: "e2b", region: "us-east-1" };

const invalidCustomMachine: WorkspaceProviderSelection = {
  type: "aws",
  // @ts-expect-error Only admin-defined machine sizes can be selected.
  machine: { type: "custom", resources: { cpu: 4 } },
};

test("provider selections retain their discriminated fields", () => {
  expect(awsSelection.type === "aws" && awsSelection.region).toBe("us-east-1");
  expect(awsSelection.type === "aws" && awsSelection.accessProfile).toBe(
    "33333333-3333-4333-8333-333333333333",
  );
  expect(invalidE2bSelection.type).toBe("e2b");
  expect(invalidCustomMachine.type).toBe("aws");
});

const phasedSetup: WorkspaceCreateInput = {
  repo: "https://github.com/gitterm/example",
  repositoryCredentials: { token: "github-pat" },
  setup: { beforeAgent: ["bun install"], afterAgent: ["bun test"] },
  secretFiles: [{ path: ".env", content: "TOKEN=secret", mode: "0400" }],
};

test("hosted workspace input exposes phased setup and strict secret modes", () => {
  expect(phasedSetup.setup?.beforeAgent).toEqual(["bun install"]);
  expect(phasedSetup.secretFiles?.[0]?.mode).toBe("0400");
  expect(phasedSetup.repositoryCredentials?.token).toBe("github-pat");
});

test("hosted workspace input attaches integrations by connection id", () => {
  const input: WorkspaceCreateInput = {
    repo: "https://github.com/gitterm/private-example",
    connections: ["github:shared", "3f7d3d0e-6f43-4a8e-9a0e-4d1c2b6f8a11"],
  };
  expect(input.connections).toContain("github:shared");
});

test("maps stable lifecycle prefixes to WorkspaceLifecycleError", async () => {
  const fetchStub = (async () =>
    new Response(
      JSON.stringify([
        {
          error: {
            message: "WORKSPACE_NOT_RUNNING: workspace is paused",
            code: -32600,
            data: { code: "BAD_REQUEST", httpStatus: 400, path: "run.create" },
          },
        },
      ]),
      { status: 400, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  const error = await client.runs
    .create({ workspace: crypto.randomUUID(), idempotencyKey: "k", prompt: "hi" })
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(WorkspaceLifecycleError);
  expect((error as WorkspaceLifecycleError).code).toBe("WORKSPACE_NOT_RUNNING");
});

test.each([
  ["WORKSPACE_NOT_RUNNING", "Workspace must be running", "WORKSPACE_NOT_RUNNING"],
  ["WORKSPACE_TERMINATED", "This workspace is gone", "WORKSPACE_TERMINATED"],
  ["WORKSPACE_START_TIMEOUT", "Startup took too long", "WORKSPACE_START_TIMEOUT"],
  // Structured data takes precedence even if the message contains another prefix.
  ["WORKSPACE_NOT_RUNNING", "WORKSPACE_TERMINATED: misleading text", "WORKSPACE_NOT_RUNNING"],
  ["UNKNOWN_CODE", "Invalid request", "BAD_REQUEST"],
  [null, "An example mentions WORKSPACE_NOT_RUNNING but is not that error", "BAD_REQUEST"],
  [null, "WORKSPACE_NOT_RUNNING: workspace is paused", "WORKSPACE_NOT_RUNNING"],
] as const)(
  "maps lifecycle data %s with message %s to %s",
  async (workspaceLifecycleCode, message, expected) => {
    const fetchStub = (async () =>
      new Response(
        JSON.stringify([
          {
            error: {
              message,
              code: -32600,
              data: {
                code: "BAD_REQUEST",
                httpStatus: 400,
                path: "run.create",
                workspaceLifecycleCode,
              },
            },
          },
        ]),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;
    const client = createGittermClient({ token: "gt_test", fetch: fetchStub });
    const error = await client.runs
      .create({ workspace: crypto.randomUUID(), prompt: "hi" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GittermError);
    expect((error as GittermError).code).toBe(expected);
    if (expected !== "BAD_REQUEST") expect(error).toBeInstanceOf(WorkspaceLifecycleError);
  },
);

test("maps a refused compute account to ComputeAccountError, and retries can use GitTerm credits", async () => {
  const bodies: unknown[] = [];
  const fetchStub = (async (_input: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(
      JSON.stringify([
        {
          error: {
            message: "COMPUTE_ACCOUNT_BILLING: Boat needs a plan change on the account.",
            code: -32600,
            data: {
              code: "PAYMENT_REQUIRED",
              httpStatus: 402,
              path: "sandbox.create",
              computeAccountError: {
                code: "COMPUTE_ACCOUNT_BILLING",
                provider: "boat",
                providerName: "Boat",
                billingUrl: "https://boat.dev/billing",
                canUseGittermCredits: true,
              },
            },
          },
        },
      ]),
      { status: 402, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  const error = await client.sandboxes
    .create({ provider: "boat", lifetimeMinutes: 30, useGittermCredits: true })
    .catch((caught: unknown) => caught);
  expect(JSON.stringify(bodies[0])).toContain('"useGittermCredits":true');
  expect(error).toBeInstanceOf(ComputeAccountError);
  expect(error).toBeInstanceOf(GittermError);
  expect(error).toMatchObject({
    code: "COMPUTE_ACCOUNT_BILLING",
    computeAccountCode: "COMPUTE_ACCOUNT_BILLING",
    provider: "boat",
    providerName: "Boat",
    billingUrl: "https://boat.dev/billing",
    canUseGittermCredits: true,
    status: 402,
  });

  // Without structured data it stays an ordinary error.
  const plain = createGittermClient({
    token: "gt_test",
    fetch: (async () =>
      new Response(
        JSON.stringify([
          {
            error: {
              message: "COMPUTE_ACCOUNT_BILLING: from an older server",
              code: -32600,
              data: { code: "BAD_REQUEST", httpStatus: 400, computeAccountError: null },
            },
          },
        ]),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch,
  });
  const older = await plain.sandboxes
    .create({ lifetimeMinutes: 30 })
    .catch((caught: unknown) => caught);
  expect(older).not.toBeInstanceOf(ComputeAccountError);
  expect((older as GittermError).code).toBe("BAD_REQUEST");
});

function trpcOk(result: unknown): Response {
  return new Response(JSON.stringify([{ result: { data: result } }]), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

/** A tRPC subscription response: one SSE frame per event, then the stream ends. */
function trpcEvents(events: unknown[]): Response {
  const body = [
    "event: connected\ndata: {}\n\n",
    ...events.map((event) => `data: ${JSON.stringify(event)}\n\n`),
    "event: return\ndata: \n\n",
  ].join("");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

const completed = {
  id: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  title: "t",
  status: "completed",
  error: null,
  finalText: "done",
  pendingInputs: [],
  context: { type: "isolated" },
  createdAt: "2026-09-03T00:00:00.000Z",
  submittedAt: null,
  completedAt: "2026-09-03T00:00:01.000Z",
};
const awaiting = {
  ...completed,
  status: "awaiting_input",
  finalText: null,
  completedAt: null,
  pendingInputs: [
    {
      id: "per_1",
      kind: "permission",
      createdAt: "2026-09-03T00:00:00.500Z",
      toolCallId: "call_1",
      permission: "bash",
      patterns: ["echo hi"],
      always: ["echo *"],
      title: "bash: echo hi",
    },
  ],
};

function eventClient(frames: unknown[][], seen: string[] = []) {
  let call = 0;
  const fetchStub = (async (input: RequestInfo | URL) => {
    const url = decodeURIComponent(String(input instanceof Request ? input.url : input));
    seen.push(url);
    if (url.includes("run.lifecycle"))
      return trpcEvents(frames[Math.min(call++, frames.length - 1)] ?? []);
    return trpcOk(completed);
  }) as unknown as typeof fetch;
  return createGittermClient({ token: "gt_test", fetch: fetchStub });
}

test("integration connections list personal and shared connections in one shape", async () => {
  const connections = [
    {
      id: "github-id",
      integration: "github",
      kind: "personal",
      name: "culinu-bot (GitHub App)",
      status: "connected",
      connectedAt: "2026-09-14T00:00:00.000Z",
      details: { integration: "github", mode: "app", accountLogin: "culinu-bot" },
    },
    {
      id: "github:shared",
      integration: "github",
      kind: "shared",
      name: "acme-bot (shared PAT)",
      status: "connected",
      connectedAt: "1970-01-01T00:00:00.000Z",
      details: { integration: "github", mode: "pat", accountLogin: "acme-bot", patSuffix: "ab12" },
    },
  ];
  const fetchStub = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("integrations.catalog"))
      return trpcOk([
        { key: "github", name: "GitHub", category: "git", allowPersonal: true, allowShared: true },
      ]);
    return trpcOk(connections);
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  const catalog = await client.integrations.catalog();
  const list = await client.integrations.connections.list({ integration: "github" });
  expect(catalog[0]?.key).toBe("github");
  expect(list.map((c) => c.kind)).toEqual(["personal", "shared"]);
  expect(list[1]?.id).toBe("github:shared");
});

test("waitFor returns an existing GitHub installation after it reconnects", async () => {
  const since = new Date("2026-09-24T12:00:00.000Z");
  let polls = 0;
  const fetchStub = (async () => {
    polls++;
    return trpcOk([
      {
        id: "existing-installation",
        integration: "github",
        kind: "personal",
        name: "acme (GitHub App)",
        status: "connected",
        connectedAt: polls === 1 ? "2026-09-14T00:00:00.000Z" : "2026-09-24T12:00:01.000Z",
        details: { integration: "github", mode: "app", accountLogin: "acme" },
      },
    ]);
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  const connection = await client.integrations.connections.waitFor({
    integration: "github",
    since,
    intervalMs: 1,
    timeoutMs: 1000,
  });

  expect(connection.id).toBe("existing-installation");
  expect(polls).toBe(2);
});

test("MCP SDK sends connection payloads to the correct mutation endpoints", async () => {
  const connection = {
    id: "11111111-1111-4111-8111-111111111111",
    integration: "mcp",
    kind: "personal",
    name: "Docs",
    status: "connected",
    connectedAt: "2026-10-01T00:00:00.000Z",
    details: {
      integration: "mcp",
      url: "https://mcp.example/mcp",
      authType: "none",
      codemode: true,
      toolCount: 2,
      serverInfo: { name: "fixture", version: "1" },
      lastCheckedAt: "2026-10-02T00:00:00.000Z",
    },
  } as const;
  const seen: Array<{ path: string; method: string | undefined; input: unknown }> = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    seen.push({
      path: url.pathname,
      method: init?.method,
      input: JSON.parse(String(init?.body))["0"],
    });
    if (url.pathname.endsWith("integrations.connections.create"))
      return trpcOk({
        status: "saved",
        connection: { ...connection, status: "error" },
        message: "Check endpoint",
        nextSteps: [],
      });
    if (url.pathname.endsWith("integrations.mcp.test"))
      return trpcOk({ status: "connected", connection, message: "Connected" });
    if (url.pathname.endsWith("integrations.mcp.update"))
      return trpcOk({ ...connection, name: "Updated" });
    throw new Error(`Unexpected endpoint: ${url.pathname}`);
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });
  const saved = await client.integrations.connections.create({
    integration: "mcp",
    name: "Docs",
    url: "https://mcp.example/mcp",
    authentication: { type: "none" },
  });
  expect(saved.status).toBe("saved");
  if (saved.status !== "pending") expect(saved.connection.connectedAt).toBe(connection.connectedAt);
  expect((await client.integrations.mcp.test(connection.id)).connection.details).toEqual(
    connection.details,
  );
  expect(
    (
      await client.integrations.mcp.update({
        id: connection.id,
        name: "Updated",
        url: connection.details.url,
      })
    ).name,
  ).toBe("Updated");
  expect(seen).toEqual([
    {
      path: "/trpc/integrations.connections.create",
      method: "POST",
      input: {
        integration: "mcp",
        name: "Docs",
        url: connection.details.url,
        authentication: { type: "none" },
      },
    },
    { path: "/trpc/integrations.mcp.test", method: "POST", input: { id: connection.id } },
    {
      path: "/trpc/integrations.mcp.update",
      method: "POST",
      input: {
        id: connection.id,
        name: "Updated",
        url: connection.details.url,
      },
    },
  ]);
});

test("MCP waitFor follows the exact connection, including reconnecting older accounts", async () => {
  let polls = 0;
  const fetchStub = (async () => {
    polls++;
    const base = {
      integration: "mcp",
      kind: "personal",
      name: "Tools",
      connectedAt: "2026-09-01T00:00:00.000Z",
      details: {
        integration: "mcp",
        url: "https://example.com/mcp",
        authType: "headers",
        codemode: true,
        toolCount: null,
        serverInfo: null,
        lastCheckedAt: null,
      },
    };
    return trpcOk([
      { ...base, id: "another-account", status: "connected" },
      { ...base, id: "selected-account", status: polls === 1 ? "needs_auth" : "connected" },
    ]);
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });
  const result = await client.integrations.connections.waitFor({
    integration: "mcp",
    connectionId: "selected-account",
    since: "2026-10-02T00:00:00.000Z",
    timeoutMs: 1000,
    intervalMs: 1,
  });
  expect(result.id).toBe("selected-account");
  expect(polls).toBe(2);
});

test("run helpers accept the run object instead of an id pair", async () => {
  const seen: string[] = [];
  const client = eventClient(
    [
      [
        { type: "snapshot", run: { ...completed, status: "running" } },
        { type: "run.updated", run: completed },
      ],
    ],
    seen,
  );

  const result = await client.runs.wait(completed as never);

  expect(result.status).toBe("completed");
  expect(seen[0]).toContain("run.lifecycle");
  expect(seen[0]).toContain(`"runId":"${completed.id}"`);
  expect(seen[0]).toContain(`"workspaceId":"${completed.workspaceId}"`);
});

test("wait returns as soon as the run needs input", async () => {
  const client = eventClient([
    [
      { type: "snapshot", run: { ...completed, status: "running" } },
      { type: "run.updated", run: awaiting },
      { type: "run.updated", run: completed },
    ],
  ]);

  const result = await client.runs.wait({ workspaceId: completed.workspaceId, id: completed.id });
  expect(result.status).toBe("awaiting_input");
  expect(result.pendingInputs[0]?.kind).toBe("permission");
});

test("watch yields every lifecycle state and ends after the terminal one", async () => {
  const client = eventClient([
    [
      { type: "snapshot", run: { ...completed, status: "running" } },
      { type: "run.updated", run: awaiting },
      { type: "run.updated", run: { ...completed, status: "running" } },
      { type: "run.updated", run: completed },
    ],
  ]);

  const statuses: string[] = [];
  for await (const run of client.runs.watch(completed as never)) statuses.push(run.status);
  expect(statuses).toEqual(["running", "awaiting_input", "running", "completed"]);
});

test("wait rejects with TIMEOUT when the run does not settle in time", async () => {
  const fetchStub = (async () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: connected\ndata: {}\n\n"));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  const error = await client.runs
    .wait(completed as never, { timeoutMs: 20 })
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(GittermError);
  expect((error as GittermError).code).toBe("TIMEOUT");
});

test("respond sends question answers keyed by question key", async () => {
  let body: unknown;
  const fetchStub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return trpcOk(completed);
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });

  await client.runs.respond(completed as never, {
    requestId: "que_1",
    reply: { type: "question", answers: { database: ["Postgres"] } },
  });

  expect(body).toMatchObject({
    "0": { workspaceId: completed.workspaceId, runId: completed.id, requestId: "que_1" },
  });
  expect((body as { "0": { reply: unknown } })["0"].reply).toEqual({
    type: "question",
    answers: { database: ["Postgres"] },
  });
});

test("credential discovery includes logical provider keys and workspace configuration", async () => {
  const client = createGittermClient({
    token: "gt_test",
    fetch: (async (input) => {
      const url = String(input);
      if (url.includes("listProviders"))
        return trpcOk({
          providers: [
            {
              id: "oauth",
              name: "openai-oauth",
              logicalProviderKey: "openai",
              displayName: "OpenAI",
              authType: "oauth",
              isRecommended: true,
            },
          ],
        });
      if (url.includes("getModelAccess"))
        return trpcOk({
          providers: [{ provider: "openai", source: "saved", label: "work", active: true }],
        });
      return trpcOk({});
    }) as typeof fetch,
  });
  expect((await client.credentials.listProviders())[0]?.logicalProviderKey).toBe("openai");
  expect((await client.workspaces.models("workspace")).providers[0]?.label).toBe("work");
});

test("stale reply errors retain a stable code", async () => {
  const client = createGittermClient({
    token: "gt_test",
    fetch: (async () =>
      Response.json(
        [
          {
            error: {
              message: "INPUT_NOT_PENDING: Input request was resolved",
              code: -32009,
              data: { code: "CONFLICT", httpStatus: 409, path: "run.respond" },
            },
          },
        ],
        { status: 409 },
      )) as unknown as typeof fetch,
  });
  await expect(
    client.runs.respond(completed, {
      requestId: "old",
      reply: { type: "permission", response: "once" },
    }),
  ).rejects.toMatchObject({ code: "INPUT_NOT_PENDING" });
});

test("wait with until: terminal skips the awaiting_input stop", async () => {
  const client = eventClient([
    [
      { type: "snapshot", run: awaiting },
      { type: "run.updated", run: completed },
    ],
  ]);
  const result = await client.runs.wait(completed as never, { until: "terminal" });
  expect(result.status).toBe("completed");
});

test("waits reject with ABORTED when the signal is already aborted", async () => {
  const fetchStub = (async () => {
    throw new Error("network should not be reached");
  }) as unknown as typeof fetch;
  const client = createGittermClient({ token: "gt_test", fetch: fetchStub });
  const controller = new AbortController();
  controller.abort();

  const error = await client.runs
    .wait(
      {
        workspaceId: "22222222-2222-4222-8222-222222222222",
        id: "11111111-1111-4111-8111-111111111111",
      },
      { signal: controller.signal },
    )
    .catch((caught: unknown) => caught);

  expect(error).toBeInstanceOf(GittermError);
  expect((error as GittermError).code).toBe("ABORTED");
});

test("sandboxes.rename always targets the sandbox it was called with", async () => {
  let body = "";
  const client = createGittermClient({
    serverUrl: "https://gitterm.example.com",
    token: "gt_test",
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      body = String(init?.body ?? "");
      return new Response("upstream unavailable", { status: 502 });
    }) as typeof fetch,
  });
  const input = { activity: "debug", sandboxId: "two" } as { activity: string };
  await client.sandboxes.rename("one", input).catch(() => undefined);
  expect(JSON.parse(body)["0"]).toMatchObject({ sandboxId: "one", activity: "debug" });
});
