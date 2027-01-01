import { describe, expect, test } from "bun:test";
import {
  buildDirectGittermInstructions,
  buildDirectProvisioningPlan,
  DIRECT_OPENCODE_SERVER_IMAGE,
  DIRECT_GITTERM_INSTRUCTIONS,
  cloneRepositoryScript,
  railwayContainerEnvironment,
  resolveDirectImage,
  setupCommandScript,
} from "./provisioning";

describe("direct provisioning plan", () => {
  test("keeps native plugin options and permission rules without adding legacy defaults", () => {
    const plugin = { package: "example", options: { strict: true } };
    const permissions = [{ action: "external_directory", resource: "*", effect: "deny" }];
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "ephemeral",
      password: "password",
      opencode: {
        config: { plugins: [plugin], permissions, theme: "tokyonight" },
        plugins: ["example", "extra"],
      },
    });
    const config = JSON.parse(
      Buffer.from(
        plan.agent.files.find((file) => file.path.endsWith("/opencode.json"))!.contentBase64,
        "base64",
      ).toString(),
    );
    expect(config.plugins).toEqual([plugin, "extra"]);
    expect(config.permissions).toEqual(permissions);
    expect(config.permission).toBeUndefined();
    expect(config.theme).toBeUndefined();
    const cli = JSON.parse(
      Buffer.from(
        plan.agent.files.find((file) => file.path.endsWith("/cli.json"))!.contentBase64,
        "base64",
      ).toString(),
    );
    expect(cli.theme).toEqual({ name: "tokyonight" });
  });
  test("GitHub inline credentials remain available to Git and gh after clone", () => {
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "ephemeral",
      password: "password",
      repo: "https://github.com/acme/project",
      repositoryCredentials: { token: "caller-token" },
      setup: { beforeAgent: ["gh pr list"] },
    });
    const configFile = plan.agent.files.find((entry) => entry.path.endsWith("github/config.json"))!;
    const credentialFile = plan.agent.files.find(
      (entry) => entry.path === "/run/gitterm/github/credential.json",
    )!;
    const config = Buffer.from(configFile.contentBase64, "base64").toString();
    expect(JSON.parse(config)).toMatchObject({
      username: "x-access-token",
      renewable: false,
    });
    expect(config).not.toContain("caller-token");
    expect(
      JSON.parse(Buffer.from(credentialFile.contentBase64, "base64").toString()),
    ).toMatchObject({
      token: "caller-token",
      username: "x-access-token",
    });
    expect(plan.setup.beforeAgent.at(-1)).toBe("gh pr list");
    expect(plan.agent.command).toContain(".gitterm/bin");
    expect(JSON.stringify(plan.agent.environmentVariables)).not.toContain("caller-token");
  });
  test("normalizes one plan for native and container providers", () => {
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "persistent",
      password: "password",
      repo: "https://gitlab.com/acme/project.git",
      branch: "main",
      repositoryCredentials: { username: "oauth2", token: "repo-token" },
      environmentVariables: {
        OPENCODE_SERVER_USERNAME: "admin",
        GITTERM_DIRECT_PROVIDER: "daytona",
        CUSTOM_VALUE: "custom",
      },
      models: { providers: { anthropic: { source: "apiKey", apiKey: "model-key" } } },
      setup: { beforeAgent: ["bun install"], afterAgent: ["bun test"] },
      secretFiles: [{ path: "~/.secrets/token", content: "secret", mode: 0o400 }],
    });

    expect(plan.repository?.name).toBe("project");
    expect(plan.repository?.authUsername).toBe("oauth2");
    expect(plan.repository?.authToken).toBe("repo-token");
    expect(plan.agent.environmentVariables).toEqual({
      CUSTOM_VALUE: "custom",
      OPENCODE_PASSWORD: "password",
    });
    expect(plan.agent.files).toHaveLength(6);
    expect(plan.agent.files[0]).toMatchObject({ path: "~/.gitterm/opencode/credentials.json" });
    expect(plan.agent.files.at(-1)).toMatchObject({ path: "~/.secrets/token", mode: 0o400 });
    expect(setupCommandScript(plan.setup.beforeAgent)).toContain("bun install");
    expect(plan.setup.afterAgent).toEqual(["bun test"]);
    expect(railwayContainerEnvironment(plan)).toMatchObject({
      REPO_URL: "https://gitlab.com/acme/project.git",
      REPO_NAME: "project",
      GITTERM_GIT_USERNAME: "oauth2",
      GITTERM_GIT_TOKEN: "repo-token",
      GITTERM_DIRECT_PROVIDER: "railway",
      OPENCODE_PASSWORD: "password",
    });
  });

  test("keeps long repository names whole so checkouts stay distinct", () => {
    const base = "acme-platform-monorepo-with-a-very-long-name-shared-services";
    const names = ["web", "cli"].map((suffix) => {
      const plan = buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        repo: `https://github.com/acme/${base}-${suffix}.git`,
      });
      return railwayContainerEnvironment(plan).REPO_NAME;
    });

    expect(names).toEqual([`${base}-web`, `${base}-cli`]);
  });

  test("workspaces receive the credentials file and importer plugin", () => {
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "ephemeral",
      password: "password",
      models: {
        providers: {
          anthropic: { source: "apiKey", apiKey: "model-key", label: "work" },
          "github-copilot": { source: "oauth", refreshToken: "refresh" },
        },
      },
    });
    const paths = plan.agent.files.map((file) => file.path);
    expect(paths).not.toContain("~/.local/share/opencode/auth.json");
    expect(paths).toContain("~/.config/opencode/plugins/gitterm-credentials.js");
    const credentials = plan.agent.files.find(
      (file) => file.path === "~/.gitterm/opencode/credentials.json",
    )!;
    expect(credentials.mode).toBe(0o600);
    expect(JSON.parse(Buffer.from(credentials.contentBase64, "base64").toString())).toEqual([
      {
        integration: "anthropic",
        label: "work",
        active: true,
        value: { type: "api", key: "model-key" },
      },
      {
        integration: "github-copilot",
        label: "Gitterm",
        active: true,
        value: { type: "oauth", refresh: "refresh", access: "", expires: 0 },
      },
    ]);
  });

  test("rejects path traversal and duplicate credentials", () => {
    expect(() =>
      buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        opencode: { skills: [{ name: "../escape", content: "bad" }] },
      }),
    ).toThrow("Invalid skill name");
    expect(() =>
      buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        models: {
          providers: {
            anthropic: { source: "apiKey", apiKey: "one" },
            " anthropic ": { source: "apiKey", apiKey: "two" },
          },
        },
      }),
    ).toThrow("Duplicate model credential");
    expect(() =>
      buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        branch: "main",
        repositoryCredentials: { token: "repo-token" },
      }),
    ).toThrow("require repo");
    expect(resolveDirectImage(undefined)).toBe(DIRECT_OPENCODE_SERVER_IMAGE);
    expect(resolveDirectImage("  ")).toBe(DIRECT_OPENCODE_SERVER_IMAGE);
    expect(resolveDirectImage("my-registry/opencode:1.2.3")).toBe("my-registry/opencode:1.2.3");
    expect(
      cloneRepositoryScript({
        url: "https://github.com/acme/project.git",
        name: "project",
        authToken: "repo-token",
      }),
    ).toContain("rm -rf /tmp/gitterm");
    expect(() =>
      buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        secretFiles: [{ path: "~/../token", content: "bad" }],
      }),
    ).toThrow("Invalid secret file path");
    expect(() =>
      buildDirectProvisioningPlan({
        id: "workspace-1",
        lifecycle: "ephemeral",
        password: "password",
        secretFiles: [{ path: "/run/token", content: "bad", mode: 0o1000 }],
      }),
    ).toThrow("Secret file mode");
  });

  test("a clone with a token fetches every file's history, as the token won't last", () => {
    const script = (url: string, authToken?: string) =>
      cloneRepositoryScript({ url, name: "project", authToken });
    for (const url of ["https://gitlab.com/acme/project", "https://github.com/acme/project"]) {
      expect(script(url)).toContain("--filter=blob:none");
      expect(script(url, "token")).toContain(`git clone '${url}' .`);
      expect(script(url, "token")).not.toContain("--filter=blob:none");
    }
  });

  test("appends additional agent instructions to the global AGENTS.md", () => {
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "ephemeral",
      password: "password",
      additionalAgentInstructions: "You are operating as a Slack bot.\nUse concise replies.",
    });
    const instructions = plan.agent.files.find(
      (file) => file.path === "~/.config/opencode/AGENTS.md",
    );

    expect(Buffer.from(instructions!.contentBase64, "base64").toString()).toBe(
      buildDirectGittermInstructions("You are operating as a Slack bot.\nUse concise replies."),
    );
    expect(buildDirectGittermInstructions("  ")).toBe(DIRECT_GITTERM_INSTRUCTIONS);
    expect(() => buildDirectGittermInstructions("x".repeat(50_001))).toThrow(
      "additionalAgentInstructions is too large",
    );
  });

  test("writes portable OAuth credentials into OpenCode auth", () => {
    const plan = buildDirectProvisioningPlan({
      id: "workspace-1",
      lifecycle: "ephemeral",
      password: "password",
      models: {
        providers: {
          openai: {
            source: "oauth",
            refreshToken: "refresh-token",
            accessToken: "access-token",
            expiresAt: 123_000,
            accountId: "account-1",
          },
        },
      },
    });
    const auth = JSON.parse(Buffer.from(plan.agent.files[0]!.contentBase64, "base64").toString());

    expect(auth[0].value).toEqual({
      type: "oauth",
      refresh: "refresh-token",
      access: "access-token",
      expires: 123_000,
      accountId: "account-1",
    });
  });
});
