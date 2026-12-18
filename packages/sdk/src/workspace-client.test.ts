import { describe, expect, test } from "bun:test";
import { GittermError } from "./errors";
import { createGittermWorkspaceClient, getWorkspaceEnvironment } from "./workspace-client";

describe("getWorkspaceEnvironment", () => {
  test("returns null outside a workspace", () => {
    expect(getWorkspaceEnvironment({})).toBeNull();
  });

  test("requires the complete workspace identity", () => {
    expect(() => getWorkspaceEnvironment({ WORKSPACE_ID: "workspace" })).toThrow(GittermError);
  });

  test("returns only workspace-scoped credentials", () => {
    expect(
      getWorkspaceEnvironment({
        WORKSPACE_ID: "workspace",
        WORKSPACE_API_URL: "https://api.example.com",
        WORKSPACE_AUTH_TOKEN: "workspace-token",
        GITTERM_API_TOKEN: "account-token",
      }),
    ).toEqual({
      workspaceId: "workspace",
      serverUrl: "https://api.example.com",
      token: "workspace-token",
    });
  });

  test("complete explicit credentials ignore an incomplete environment", () => {
    const previous = process.env.WORKSPACE_ID;
    process.env.WORKSPACE_ID = "incomplete";
    try {
      const client = createGittermWorkspaceClient({
        workspaceId: "explicit",
        serverUrl: "https://api.example.com",
        token: "token",
      });
      expect(client.workspaceId).toBe("explicit");
    } finally {
      if (previous === undefined) delete process.env.WORKSPACE_ID;
      else process.env.WORKSPACE_ID = previous;
    }
  });

  test("preserves a public proxy tRPC path", async () => {
    let requestedUrl = "";
    const client = createGittermWorkspaceClient({
      workspaceId: "workspace",
      serverUrl: "https://tunnel.example.com/api/trpc",
      token: "token",
      fetch: (async (input) => {
        requestedUrl = String(input);
        return new Response("upstream unavailable", { status: 502 });
      }) as typeof fetch,
    });

    await client.self.get().catch(() => undefined);

    expect(requestedUrl).toStartWith("https://tunnel.example.com/api/trpc/");
  });

  test("keeps a proxy /api base path", async () => {
    let requestedUrl = "";
    const client = createGittermWorkspaceClient({
      workspaceId: "workspace",
      serverUrl: "https://gitterm.example.com/api",
      token: "token",
      fetch: (async (input) => {
        requestedUrl = String(input);
        return new Response("upstream unavailable", { status: 502 });
      }) as typeof fetch,
    });

    await client.self.get().catch(() => undefined);

    expect(requestedUrl).toStartWith("https://gitterm.example.com/api/trpc/");
  });

  test("adds the direct server tRPC path", async () => {
    let requestedUrl = "";
    const client = createGittermWorkspaceClient({
      workspaceId: "workspace",
      serverUrl: "https://api.example.com",
      token: "token",
      fetch: (async (input) => {
        requestedUrl = String(input);
        return new Response("upstream unavailable", { status: 502 });
      }) as typeof fetch,
    });

    await client.self.get().catch(() => undefined);

    expect(requestedUrl).toStartWith("https://api.example.com/trpc/");
  });

  test("sets port visibility through the workspace-scoped API", async () => {
    let requestedUrl = "";
    let requestBody = "";
    const client = createGittermWorkspaceClient({
      workspaceId: "workspace",
      serverUrl: "https://api.example.com",
      token: "token",
      fetch: (async (input, init) => {
        requestedUrl = String(input);
        requestBody = String(init?.body ?? "");
        const data = { port: 3000, name: null, visibility: "public", url: null };
        return new Response(JSON.stringify([{ result: { data } }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const port = await client.ports.setVisibility(3000, "public");

    expect(requestedUrl).toContain("workspaceOps.setPortVisibility");
    expect(JSON.parse(requestBody)).toEqual({ "0": { port: 3000, visibility: "public" } });
    expect(port.visibility).toBe("public");
  });

  test("sets the workspace title through the workspace-scoped API", async () => {
    let requestedUrl = "";
    let requestBody = "";
    const client = createGittermWorkspaceClient({
      workspaceId: "workspace",
      serverUrl: "https://api.example.com",
      token: "token",
      fetch: (async (input, init) => {
        requestedUrl = String(input);
        requestBody = String(init?.body ?? "");
        const data = { name: "gitterm: fix login", applied: true };
        return new Response(JSON.stringify([{ result: { data } }]), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    const result = await client.self.setTitle("fix login", { repo: "gitterm" });

    expect(requestedUrl).toContain("workspaceOps.setTitle");
    expect(JSON.parse(requestBody)).toEqual({ "0": { activity: "fix login", repo: "gitterm" } });
    expect(result).toEqual({ name: "gitterm: fix login", applied: true });
  });
});
