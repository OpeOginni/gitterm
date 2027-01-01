import { expect, test } from "bun:test";
import type { GittermClient, WorkspaceCatalog } from "@gitterm/sdk";
import { gittermCloud } from "./gitterm.js";

const provider = (id: string, type: string, agentKeys: string[], isDefault = false) =>
  ({ id, type, agentKeys, isDefault }) as WorkspaceCatalog["providers"][number];

/** A GitTerm client that only knows its providers and keeps what it was asked to create. */
function client(providers: WorkspaceCatalog["providers"]) {
  const created: Array<{ provider?: unknown }> = [];
  const fake = {
    catalog: { workspaceOptions: async () => ({ agents: [], providers }) },
    workspaces: {
      create: async (input: { provider?: unknown }) => {
        created.push(input);
        return { workspace: { id: "ws1" } };
      },
    },
  } as unknown as GittermClient;
  return { fake, created };
}

const create = (cloud: ReturnType<typeof gittermCloud>, agent: string) =>
  cloud.create({ agent, activity: "s", metadata: {}, idempotencyKey: "k" });

test("a move picks a provider that runs the agent when the default doesn't", async () => {
  const { fake, created } = client([
    provider("p-e2b", "e2b", ["opencode", "t3code"], true),
    provider("p-aws", "aws", ["pi"]),
    provider("p-daytona", "daytona", ["opencode", "pi"]),
  ]);
  await create(gittermCloud(fake), "pi");
  // The default when it runs the agent.
  await create(gittermCloud(fake), "t3code");
  // The one asked for, as it is.
  await create(gittermCloud(fake, { provider: "vercel" }), "pi");
  expect(created.map((input) => input.provider)).toEqual([
    { type: "daytona", providerId: "p-daytona" },
    { type: "e2b", providerId: "p-e2b" },
    { type: "vercel" },
  ]);
  await expect(create(gittermCloud(fake), "codex")).rejects.toThrow(
    "None of your GitTerm providers can run codex workspaces.",
  );
});

test("a move passes the connections you named and whether to add your defaults", async () => {
  const { fake, created } = client([provider("p", "e2b", ["t3code"])]);
  const withRepo = {
    agent: "t3code",
    repo: "https://github.com/o/r",
    metadata: {},
    idempotencyKey: "k",
  };
  await gittermCloud(fake).create(withRepo);
  await gittermCloud(fake, { connections: ["executor"], defaultConnections: false }).create(
    withRepo,
  );
  expect(
    created.map((input) => {
      const { connections, defaultConnections } = input as {
        connections?: string[];
        defaultConnections?: boolean;
      };
      return { connections, defaultConnections };
    }),
  ).toEqual([
    { connections: undefined, defaultConnections: undefined },
    { connections: ["executor"], defaultConnections: false },
  ]);
});

test("a workspace is reached with what waiting for it returned, in one request", async () => {
  const asked: unknown[] = [];
  let url: string | null = "https://ws1.example.test";
  const fake = {
    workspaces: {
      ensureRunning: async (id: string, options?: { signal?: AbortSignal }) => {
        asked.push([id, options?.signal]);
        return {
          workspace: { id, status: "running" },
          runtime: {
            url,
            directory: "/workspace/r",
            headers: { "x-access": "h" },
            password: "p",
            providerKey: "e2b",
          },
        };
      },
    },
  } as unknown as GittermClient;
  const { signal } = new AbortController();
  expect(await gittermCloud(fake).ready("ws1", signal)).toEqual({
    url: "https://ws1.example.test",
    directory: "/workspace/r",
    headers: { "x-access": "h" },
    password: "p",
    canExec: true,
  });
  expect(asked).toEqual([["ws1", signal]]);
  url = null;
  await expect(gittermCloud(fake).ready("ws1")).rejects.toThrow("no public URL");
});
