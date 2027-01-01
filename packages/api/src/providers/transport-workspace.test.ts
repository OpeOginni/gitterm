import { afterAll, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SandboxProviderError,
  terminated,
  type SandboxCreateInput,
} from "@gitterm/agent-runtime/sandbox/types";
import * as sandboxWorkspace from "@gitterm/agent-runtime/sandbox/workspace";
import { PROVIDER_MACHINES } from "@gitterm/schema/machines";
import type { ImageProviderMetadata } from "@gitterm/db/schema/cloud";
import * as transportModule from "../service/sandbox-transport";
import { withCustomImage, type ResolvedCustomImage } from "../service/workspace-image";
import * as timeouts from "../service/workspace-timeouts";
import type { WorkspaceConfig } from "./compute";
import { getProviderByCloudProviderId } from ".";
import { imageSupportsProvider } from "./image-compat";
import { inspectWorkspaceAgentExit, withSandboxHandles } from "./sandbox-handles";
import {
  gittermProvider,
  TransportWorkspaceProvider,
  userAccountMetadata,
} from "./transport-workspace";

const created: SandboxCreateInput[] = [];
const commands: { command: string; cwd?: string; env?: Record<string, string> }[] = [];
const files = new Map<string, string>();
const destroyed: string[] = [];
let failOn: string | undefined;

const fake = {
  provider: "gitterm" as const,
  home: "/home/user",
  async create(input: SandboxCreateInput) {
    created.push(input);
    return { id: "sbx1", state: "running" as const, labels: {}, startedAt: null, expiresAt: null };
  },
  async run(
    _id: string,
    command: string,
    options: { cwd?: string; env?: Record<string, string> } = {},
  ) {
    commands.push({ command, ...options });
    if (failOn && command.includes(failOn)) return { exitCode: 1, stdout: "", stderr: "nope" };
    return {
      exitCode: 0,
      stdout: command.endsWith("mint-token") ? "pairing-token\n" : "",
      stderr: "",
    };
  },
  async writeFile(_id: string, path: string, data: Uint8Array) {
    files.set(path, Buffer.from(data).toString());
  },
  async preview(_id: string, port: number) {
    // Like Boat: the access token is a cookie, which the proxy takes as a named header.
    return { url: `https://${port}.preview.example`, headers: { cookie: "_port_auth=token" } };
  },
  async destroy(id: string) {
    destroyed.push(id);
  },
  async resume() {},
};

const mocks = [
  spyOn(transportModule, "managedSandboxTransport").mockResolvedValue(fake as never),
  spyOn(timeouts, "getWorkspaceIdleTimeoutMs").mockResolvedValue(30 * 60_000),
];
afterAll(() => mocks.forEach((mock) => mock.mockRestore()));

const config = (): WorkspaceConfig => ({
  workspaceId: "ws1",
  userId: "u1",
  imageId: "image",
  subdomain: "ws1",
  imageProviderMetadata: { gitterm: { image: "gitterm-opencode-server", size: "medium" } },
  environmentVariables: { USER_VAR: "from-user" } as never,
  provisioningSpec: {
    repo: { url: "https://github.com/acme/app", name: "app", branch: "main", authToken: "t" },
    agent: {
      files: [
        { path: "~/.config/agent.json", contentBase64: Buffer.from("{}").toString("base64") },
        {
          path: "/run/gitterm/secret",
          contentBase64: Buffer.from("s").toString("base64"),
          mode: 0o600,
        },
      ],
      env: { AGENT_VAR: "agent", USER_VAR: "from-agent" },
      usesServerPassword: false,
      serve: {
        command: "opencode serve --port 4096",
        port: 4096,
        accessCredentialCommand: "mint-token",
      },
    },
    workspaceProfile: "standard",
    editorAccessEnabled: false,
  } as never,
});

test("only the server's approved role is added to an AWS machine", async () => {
  const provider = new TransportWorkspaceProvider("aws", { label: "AWS" });
  const aws = { setupCommands: ["true"], instanceType: "m7i.xlarge" };
  const roleArn = "arn:aws:iam::123456789012:role/gitterm-access-s3";
  for (const awsRoleArn of [undefined, roleArn])
    await provider.createWorkspace({
      ...config(),
      imageProviderMetadata: { aws },
      awsRoleArn,
    });
  expect(created.splice(0).map(({ machine }) => machine)).toEqual([
    { instanceType: "m7i.xlarge" },
    { instanceType: "m7i.xlarge", roleArn },
  ]);
  commands.length = 0;
});

test("a Gitterm workspace is set up through sandbox calls and keeps a sandbox handle", async () => {
  const info = await gittermProvider.createWorkspace(config());

  expect(created[0]).toMatchObject({
    template: "gitterm-opencode-server",
    machine: { size: "medium" },
    onTimeout: "pause",
    timeoutMs: 30 * 60_000,
    labels: { gitterm_workspace: "ws1" },
    // The workspace's own env wins over the agent's defaults.
    env: { AGENT_VAR: "agent", USER_VAR: "from-user" },
  });
  // A resume brings the agent back only if it isn't already answering.
  expect(created[0]!.resumeCommand).toContain("/dev/tcp/127.0.0.1/4096");
  expect(created[0]!.resumeCommand).toContain("cd '/home/user/workspace/app'");

  const ran = commands.map((entry) => entry.command);
  expect(ran.some((command) => command.includes("credential.helper"))).toBe(true);
  // One exec makes the directory, signs git in and clones.
  const clone = ran.find((command) => command.includes("git clone"));
  expect(clone).toStartWith("mkdir -p '/home/user/workspace/app' || exit\n");
  expect(clone).toContain("cd '/home/user/workspace/app' || exit\n");
  expect(clone).toContain("credential.helper");
  // Contents travel in the env, in one batch or, when some wait for the clone, two.
  const contentsWith = (part: string) =>
    Object.values(commands.find(({ command }) => command.includes(part))?.env ?? {});
  expect(contentsWith("sudo -n mkdir -p '/run/gitterm'")).toContain("cw==");
  expect(contentsWith(`"$HOME"'/.config/agent.json'`)).toContain("e30=");
  expect(ran.some((command) => command.includes("nohup setsid bash -lc"))).toBe(true);

  expect(info).toMatchObject({
    externalServiceId: "sandbox:gitterm:sbx1",
    upstreamUrl: "https://4096.preview.example",
    upstreamAccess: { headers: { "X-GitTerm-Boat-Token": "token" } },
    accessCredential: "pairing-token",
  });

  const port = await gittermProvider.createOrGetExposedPortDomain("sandbox:gitterm:sbx1", 3000);
  expect(port).toEqual({
    domain: "https://3000.preview.example",
    externalPortDomainId: "sbx1:3000",
    upstreamAccess: { headers: { "X-GitTerm-Boat-Token": "token" } },
  });
});

test("a workspace started from a project snapshot refreshes its clone instead of cloning", async () => {
  created.length = 0;
  commands.length = 0;
  await gittermProvider.createWorkspace({ ...config(), snapshot: "snap1" });
  expect(created[0]).toMatchObject({ snapshot: "snap1", template: "gitterm-opencode-server" });
  const checkout = commands.find((entry) => entry.command.includes("git fetch --prune origin"));
  expect(checkout?.command).toContain("cd '/home/user/workspace/app' || exit\n");
  // Still a clone when the snapshot turns out to hold no checkout.
  expect(checkout?.command).toContain(
    "git clone --branch 'main' 'https://github.com/acme/app.git' .",
  );
  // Credentials and agent files are written afresh, and the agent is started as usual.
  expect(commands.some((entry) => entry.command.includes("credential.helper"))).toBe(true);
  expect(commands.some(({ command }) => command.includes(`"$HOME"'/.config/agent.json'`))).toBe(
    true,
  );
  expect(commands.some((entry) => entry.command.includes("opencode serve --port 4096"))).toBe(true);
});

test("one managed exec writes agent files in order with their requested modes", async () => {
  const home = await mkdtemp(join(tmpdir(), "gitterm-batch-"));
  const input = config();
  const path = "~/.config/agent's file";
  const bytes = Buffer.from([0, 255, 10]);
  input.provisioningSpec!.agent.files = [
    { path, contentBase64: "" },
    { path, contentBase64: bytes.toString("base64"), mode: 0o600 },
    { path: "~/.config/empty", contentBase64: "" },
  ];
  const batches: string[] = [];
  mocks[0]!.mockResolvedValue({
    ...fake,
    home,
    async run(id: string, command: string, options?: { env?: Record<string, string> }) {
      if (options?.env) {
        batches.push(command);
        execFileSync("sh", ["-c", command], {
          env: { ...process.env, ...options.env, HOME: home },
        });
      }
      return fake.run(id, command);
    },
  } as never);
  try {
    await gittermProvider.createWorkspace(input);
    expect(batches).toHaveLength(1);
    expect(batches[0]).not.toContain(bytes.toString("base64"));
    const target = join(home, ".config/agent's file");
    expect(await readFile(target)).toEqual(bytes);
    expect((await stat(target)).mode & 0o777).toBe(0o600);
    expect((await stat(join(home, ".config/empty"))).size).toBe(0);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
    await rm(home, { recursive: true, force: true });
  }
});

test("a large agent file uses the file API while the rest stay batched", async () => {
  const content = "x".repeat(128 * 1024);
  const input = config();
  input.provisioningSpec!.agent.files = [
    {
      path: "large.txt",
      relativeToRepo: true,
      contentBase64: Buffer.from(content).toString("base64"),
    },
    { path: "small.txt", relativeToRepo: true, contentBase64: "cw==" },
  ];
  const start = commands.length;
  await gittermProvider.createWorkspace(input);
  expect(files.get("/home/user/workspace/app/large.txt")).toBe(content);
  expect(commands.slice(start).filter(({ env }) => env)).toMatchObject([
    { env: { GITTERM_FILE_1: "cw==" } },
  ]);
});

test("a fresh clone takes the pinned commit, and is partial only with a token that is renewed", async () => {
  const clone = async (repo: { inlineAuth?: boolean; authToken?: string }) => {
    const input = config();
    Object.assign(input.provisioningSpec!.repo!, { baseCommit: "a".repeat(40), ...repo });
    const start = commands.length;
    await gittermProvider.createWorkspace(input);
    return commands.slice(start).find(({ command }) => command.includes("git clone"))!.command;
  };
  const partial = "git clone --filter=blob:none --branch 'main'";
  expect(await clone({ inlineAuth: false })).toContain(partial);
  expect(await clone({ authToken: undefined })).toContain(partial);
  const inline = await clone({ inlineAuth: true });
  expect(inline).toContain("git clone --branch 'main'");
  expect(inline).not.toContain("--filter");
  expect(inline).toEndWith(`git checkout --detach '${"a".repeat(40)}'`);
});

test("a failed clone says why and removes the sandbox", async () => {
  failOn = "git clone";
  try {
    await expect(gittermProvider.createWorkspace(config())).rejects.toMatchObject({
      name: "WorkspaceProvisionError",
      code: "BAD_REQUEST",
      message: expect.stringContaining(
        "Couldn't clone https://github.com/acme/app (branch main): nope",
      ),
    });
    expect(destroyed).toEqual(["sbx1"]);
  } finally {
    failOn = undefined;
  }
});

/** Runs `check` with git commands run for real, in a directory standing in for the checkout. */
async function withRealGit(
  check: (machine: {
    git: (...args: string[]) => string;
    checkout: string;
    origin: string;
    /** Creates a workspace from the origin, on what `checkout` holds. */
    create: (input: { snapshot?: string; branch?: string }) => Promise<unknown>;
  }) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "gitterm-checkout-"));
  const origin = join(root, "app.git");
  const checkout = join(root, "machine");
  const env = { ...process.env, HOME: root, GIT_CONFIG_GLOBAL: join(root, ".gitconfig") };
  const gitIn = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  mocks[0]!.mockResolvedValue({
    ...fake,
    async run(id: string, command: string) {
      if (!command.startsWith("mkdir -p '/home/user/workspace/app'")) return fake.run(id, command);
      try {
        const script = command.replaceAll("/home/user/workspace/app", checkout);
        const stdout = execFileSync("bash", ["-c", script], {
          env,
          encoding: "utf8",
          stdio: "pipe",
        });
        return { exitCode: 0, stdout, stderr: "" };
      } catch (error) {
        const { status, stdout, stderr } = error as Record<"stdout" | "stderr", string> & {
          status: number;
        };
        return { exitCode: status, stdout, stderr };
      }
    },
  } as never);
  try {
    await mkdir(origin);
    gitIn(origin, "init", "-q", "-b", "main");
    await writeFile(join(origin, "app.txt"), "one\n");
    gitIn(origin, "add", ".");
    gitIn(origin, "commit", "-qm", "one");
    gitIn(origin, "branch", "release");
    await check({
      git: (...args) => gitIn(checkout, ...args),
      checkout,
      origin,
      create: ({ snapshot, branch = "main" }) => {
        const input = config();
        Object.assign(input.provisioningSpec!.repo!, {
          url: origin,
          branch,
          authToken: undefined,
        });
        return gittermProvider.createWorkspace({ ...input, snapshot });
      },
    });
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "a snapshot whose checkout is damaged isn't blamed on the repository",
  () =>
    withRealGit(async ({ git, checkout, create }) => {
      // The saved checkout, on `main`: `release` exists only as origin's.
      await create({});
      await create({ snapshot: "snap1", branch: "main" });
      const damaged = { name: "WorkspaceProvisionError", code: "INTERNAL_SERVER_ERROR" };
      const lock = join(checkout, ".git/index.lock");
      await writeFile(lock, "");
      for (const branch of ["main", "release"])
        await expect(create({ snapshot: "snap1", branch })).rejects.toMatchObject({
          ...damaged,
          message: expect.stringContaining("Couldn't refresh the project snapshot's checkout"),
        });
      await rm(lock);

      await writeFile(join(checkout, ".git/index"), "not an index");
      await expect(create({ snapshot: "snap1" })).rejects.toMatchObject(damaged);
      await rm(join(checkout, ".git/index"));

      await writeFile(join(checkout, ".git/HEAD"), "not a ref\n");
      await expect(create({ snapshot: "snap1" })).rejects.toMatchObject(damaged);
      await writeFile(join(checkout, ".git/HEAD"), "ref: refs/heads/main\n");

      // Repaired, it starts again.
      await create({ snapshot: "snap1", branch: "release" });
      expect(git("symbolic-ref", "--short", "HEAD").trim()).toBe("release");
    }),
  30_000,
);

test(
  "a missing branch or repository is the caller's to fix, on a snapshot or a fresh machine",
  () =>
    withRealGit(async ({ checkout, origin, create }) => {
      const theirs = {
        name: "WorkspaceProvisionError",
        code: "BAD_REQUEST",
        message: expect.stringContaining("Check the URL and branch"),
      };
      await expect(create({ branch: "gone" })).rejects.toMatchObject(theirs);
      await rm(checkout, { recursive: true, force: true });
      await create({});
      await expect(create({ snapshot: "snap1", branch: "gone" })).rejects.toMatchObject(theirs);

      await rm(origin, { recursive: true });
      await expect(create({ snapshot: "snap1" })).rejects.toMatchObject(theirs);
      await rm(checkout, { recursive: true });
      await expect(create({})).rejects.toMatchObject(theirs);
    }),
  30_000,
);

test("a snapshot's refresh tells a refused repository from a failure of its own", async () => {
  const outcome = async (stderr: string, snapshot: string | undefined = "snap1") => {
    mocks[0]!.mockResolvedValue({
      ...fake,
      run: async (id: string, command: string) =>
        command.includes("git clone")
          ? { exitCode: 128, stdout: "", stderr }
          : fake.run(id, command),
    } as never);
    const failure = await gittermProvider
      .createWorkspace({ ...config(), snapshot })
      .catch((error: unknown) => error);
    return (failure as { code?: string }).code;
  };
  try {
    for (const refused of [
      "remote: Repository not found.\nfatal: repository 'https://github.com/acme/app.git/' not found",
      "remote: Invalid username or token.\nfatal: Authentication failed for 'https://github.com/acme/app.git/'",
      "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
      "remote: Permission to acme/app.git denied to dev.\nfatal: unable to access 'https://github.com/acme/app.git/': The requested URL returned error: 403",
      "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\nand the repository exists.",
      "fatal: couldn't find remote ref gone",
      // `git checkout` on a ref that isn't there, as different versions of git say it.
      "error: pathspec 'main' did not match any file(s) known to git",
      "fatal: invalid reference: main",
    ])
      expect([refused, await outcome(refused)]).toEqual([refused, "BAD_REQUEST"]);
    for (const own of [
      "fatal: Unable to create '/w/app/.git/index.lock': File exists.",
      "error: unable to create file app.txt: Permission denied",
      "error: object file .git/objects/ab/cd is empty\nfatal: loose object abcd is corrupt",
      "fatal: could not reset index file to revision 'HEAD'.",
      "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com",
    ]) {
      expect([own, await outcome(own)]).toEqual([own, "INTERNAL_SERVER_ERROR"]);
      expect([own, await outcome(own, "")]).toEqual([own, "BAD_REQUEST"]);
    }
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("agent files are written during the clone only on a machine without a snapshot", async () => {
  const provision = spyOn(sandboxWorkspace, "provisionWorkspace");
  const duringClone = async (snapshots: { project?: string; admin?: string }) => {
    await gittermProvider.createWorkspace({
      ...config(),
      snapshot: snapshots.project,
      imageProviderMetadata: { gitterm: { image: "agent", snapshot: snapshots.admin } } as never,
    });
    return provision.mock.lastCall![1].checkout!.filesDuringClone;
  };
  try {
    expect(await duringClone({})).toBe(true);
    expect(await duringClone({ project: "snap1" })).toBe(false);
    expect(await duringClone({ admin: "agent-snap" })).toBe(false);
    expect(await duringClone({ project: "snap1", admin: "agent-snap" })).toBe(false);
  } finally {
    provision.mockRestore();
  }
});

test("a sandbox the provider made but couldn't delete is recorded, so cleanup can delete it", async () => {
  const error = new SandboxProviderError("provider", "boot failed");
  error.leftoverId = "sbx9";
  mocks[0]!.mockResolvedValue({ ...fake, create: () => Promise.reject(error) } as never);
  const recorded: string[] = [];
  try {
    await expect(
      gittermProvider.createWorkspace({
        ...config(),
        onProvisioned: async (info) => void recorded.push(info.externalServiceId),
      }),
    ).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(recorded).toEqual(["sandbox:gitterm:sbx9"]);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("a managed Railway sandbox is deleted through its handle, as Railway hosts no workspaces", async () => {
  const removed: string[] = [];
  mocks[0]!.mockResolvedValue({
    provider: "railway",
    destroy: async (id: string) => void removed.push(id),
    info: async (id: string) => terminated(id),
  } as never);
  try {
    const provider = await getProviderByCloudProviderId("railway", "cp1");
    await provider.terminateWorkspace("sandbox:railway:svc1");
    expect(removed).toEqual(["svc1"]);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("an image the sandbox service doesn't offer is refused before anything is created", async () => {
  const before = created.length;
  await expect(
    gittermProvider.createWorkspace({ ...config(), imageProviderMetadata: {} }),
  ).rejects.toThrow("not available on Gitterm");
  expect(created).toHaveLength(before);
});

/** A transport for `provider` that records what the generic provider asks of it. */
function recorder(
  provider: "daytona" | "exedev" | "e2b" | "vercel" | "boat" | "instabox",
  home: string,
  sandboxHome = home,
) {
  const ran: string[] = [];
  /** Files by the shell target they were written to, or by their path in the file API. */
  const written = new Map<string, string>();
  const inputs: SandboxCreateInput[] = [];
  const transport = {
    ...fake,
    provider,
    home,
    async create(input: SandboxCreateInput) {
      inputs.push(input);
      return { id: "s1", state: "running" as const, labels: {}, startedAt: null, expiresAt: null };
    },
    async run(_id: string, command: string, options: { env?: Record<string, string> } = {}) {
      ran.push(command);
      for (const [, key, target] of command.matchAll(
        /"\$(GITTERM_FILE_\d+)" \| base64 -d > ([^ )]+)/g,
      ))
        written.set(target!, Buffer.from(options.env![key!]!, "base64").toString());
      const stdout = command.endsWith("mint-token")
        ? "pairing-token\n"
        : command.includes('"$HOME"')
          ? sandboxHome
          : "";
      return { exitCode: 0, stdout, stderr: "" };
    },
    async writeFile(_id: string, path: string, data: Uint8Array) {
      written.set(path, Buffer.from(data).toString());
    },
    async info(id: string) {
      return {
        id,
        state: "running" as const,
        labels: inputs[0]!.labels,
        startedAt: null,
        expiresAt: null,
      };
    },
    previews: 0,
    async preview(_id: string, port: number) {
      transport.previews++;
      return { url: `https://${port}-session${transport.previews}.example`, headers: {} };
    },
  };
  mocks[0]!.mockResolvedValue(transport as never);
  return { transport, ran, written, inputs };
}

test("any provider's transport hosts workspaces, and a resume starts the agent again", async () => {
  const { ran, written, inputs } = recorder("daytona", "/home/daytona");
  try {
    const provider = new TransportWorkspaceProvider("daytona", {
      label: "Daytona",
    });
    const info = await provider.createWorkspace({
      ...config(),
      // The image's template and the machine profile's options, merged by the caller.
      imageProviderMetadata: {
        daytona: { image: "gitterm-opencode-server:1", resources: { cpu: 4 } },
      },
    });
    expect(inputs[0]).toMatchObject({
      template: "gitterm-opencode-server:1",
      machine: { resources: { cpu: 4 } },
      labels: { gitterm_workspace: "ws1", gitterm_agent_port: "4096" },
    });
    // Only env the agent uses: entrypoint-only keys stay out (Vercel caps env at 4 KiB).
    expect(Object.keys(inputs[0]!.env!).sort()).toEqual(["AGENT_VAR", "USER_VAR"]);
    // Daytona doesn't run a resume command, so the workspace keeps one on disk instead.
    expect(inputs[0]!.resumeCommand).toBeUndefined();
    const script = written.get(`"$HOME"'/.gitterm/resume.sh'`);
    expect(script).toContain("cd '/workspace/app'");
    expect(script).toContain("/dev/tcp/127.0.0.1/4096");
    expect(info.externalServiceId).toBe("sandbox:daytona:s1");

    ran.length = 0;
    expect(
      await withSandboxHandles(provider).resumeWorkspace(info.externalServiceId),
    ).toBeUndefined();
    expect(ran).toEqual(['[ ! -f "$HOME/.gitterm/resume.sh" ] || bash "$HOME/.gitterm/resume.sh"']);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("an InstaBox Windows machine is refused for workspaces before anything is created", async () => {
  const { inputs } = recorder("instabox", "/data/home");
  try {
    const provider = new TransportWorkspaceProvider("instabox", { label: "InstaBox" });
    for (const machine of [{ windows: true }, { template: "windows" }])
      await expect(
        provider.createWorkspace({
          ...config(),
          imageProviderMetadata: { instabox: { setupCommands: ["true"], ...machine } } as never,
        }),
      ).rejects.toThrow(/InstaBox Windows is supported for sandboxes only/);
    expect(inputs).toHaveLength(0);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("agent files go to the image's own home, which can differ from the provider's", async () => {
  const { written } = recorder("daytona", "/home/daytona", "/workspace");
  const large = "x".repeat(64 * 1024);
  const input = config();
  input.provisioningSpec!.agent.files.push({
    path: "~/.config/large.json",
    contentBase64: Buffer.from(large).toString("base64"),
  });
  try {
    await new TransportWorkspaceProvider("daytona", {
      label: "Daytona",
    }).createWorkspace({
      ...input,
      imageProviderMetadata: { daytona: { image: "img" } },
    });
    // The shell expands the home in a batch; the file API needs the path the sandbox reports.
    expect(written.get(`"$HOME"'/.config/agent.json'`)).toBe("{}");
    expect(written.get("/workspace/.config/large.json")).toBe(large);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("an image's setup commands install the agent, except from a project snapshot", async () => {
  const { ran, inputs } = recorder("boat", "/home/user");
  try {
    const provider = new TransportWorkspaceProvider("boat", { label: "Boat" });
    const metadata = { boat: { setupCommands: ["npm install -g @opencode/cli@2"], size: "large" } };
    await provider.createWorkspace({ ...config(), imageProviderMetadata: metadata as never });
    // No image: the provider's own default image, with the agent installed before the clone.
    expect(inputs[0]!.template).toBeUndefined();
    expect(inputs[0]!.machine).toEqual({ size: "large" });
    const install = ran.findIndex((command) => command.endsWith("npm install -g @opencode/cli@2"));
    expect(install).toBeGreaterThan(-1);
    expect(install).toBeLessThan(ran.findIndex((command) => command.includes("git clone")));

    ran.length = 0;
    await provider.createWorkspace({
      ...config(),
      snapshot: "snap1",
      imageProviderMetadata: metadata as never,
    });
    expect(ran.some((command) => command.includes("npm install -g @opencode/cli@2"))).toBe(false);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("E2B's template id is the template, and its SSH variant is not used", async () => {
  const { inputs } = recorder("e2b", "/home/user");
  try {
    await new TransportWorkspaceProvider("e2b", { label: "E2B" }).createWorkspace({
      ...config(),
      imageProviderMetadata: {
        e2b: {
          templateId: "gitterm-opencode-server",
          sshTemplateId: "with-ssh",
          templateSuffix: "-lg",
        },
      },
    });
    expect(inputs[0]!.template).toBe("gitterm-opencode-server");
    expect(inputs[0]!.machine).toEqual({ templateSuffix: "-lg" });
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("a Vercel resume returns the agent's new URL, as Vercel's change per session", async () => {
  const { transport } = recorder("vercel", "/home/vercel-sandbox");
  try {
    const provider = new TransportWorkspaceProvider("vercel", {
      label: "Vercel",
    });
    const info = await provider.createWorkspace({
      ...config(),
      imageProviderMetadata: { vercel: { runtime: "node22", vcpus: 2 } },
    });
    expect(info.upstreamUrl).toBe("https://4096-session1.example");
    expect(await withSandboxHandles(provider).resumeWorkspace(info.externalServiceId)).toEqual({
      upstreamUrl: "https://4096-session2.example",
    });
    expect(transport.previews).toBe(2);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("a transport that runs resume commands itself is not sent the script", async () => {
  commands.length = 0;
  await withSandboxHandles(gittermProvider).resumeWorkspace("sandbox:gitterm:sbx1");
  expect(commands).toEqual([]);
});

test("an exe.dev cold resume checks agent auth through the existing private preview", async () => {
  const requests: (string | null)[] = [];
  const preview = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      expect(request.headers.get("x-exedev-authorization")).toBe("Bearer preview-token");
      requests.push(request.headers.get("authorization"));
      return requests.at(-1) ? Response.json({ pid: 1 }) : new Response(null, { status: 401 });
    },
  });
  const env = { OPENCODE_PASSWORD: "test-password" };
  mocks[0]!.mockResolvedValue({
    ...fake,
    provider: "exedev",
    async resume() {
      return { fromDisk: true };
    },
    async run(_id: string, command: string, options: { env?: Record<string, string> }) {
      expect(command).toContain("resume.sh");
      expect(options.env).toEqual(env);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  } as never);
  try {
    const provider = new TransportWorkspaceProvider("exedev", { label: "exe.dev" });
    const result = await withSandboxHandles(provider).resumeWorkspace(
      "sandbox:exedev:vm1",
      undefined,
      undefined,
      {
        env,
        health: { path: "/api/info", port: 4096, headers: { authorization: "Basic test" } },
        route: {
          url: preview.url.href,
          headers: { "X-Exedev-Authorization": "Bearer preview-token" },
        },
      },
    );
    expect(result).toEqual({ fromDisk: true });
    expect(requests).toEqual(["Basic test", null]);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
    preview.stop(true);
  }
});

test("an admin's prebuilt snapshot starts the workspace and replaces the install", async () => {
  const { ran, inputs } = recorder("daytona", "/home/daytona");
  try {
    const provider = new TransportWorkspaceProvider("daytona", { label: "Daytona" });
    await provider.createWorkspace({
      ...config(),
      imageProviderMetadata: {
        daytona: { image: "node:24", setupCommands: ["install-agent"], snapshot: "agent-snap" },
      },
    });
    expect(inputs[0]).toMatchObject({ snapshot: "agent-snap" });
    expect(ran).not.toContain("install-agent");
    // Unlike a project snapshot, it holds no checkout: the repository is cloned.
    expect(ran.some((command) => command.includes("git clone --branch 'main'"))).toBe(true);
    expect(ran.some((command) => command.includes("git fetch --prune origin"))).toBe(false);

    ran.length = 0;
    await provider.createWorkspace({
      ...config(),
      imageProviderMetadata: { daytona: { image: "node:24", setupCommands: ["install-agent"] } },
    });
    expect(ran).toContain('export PATH="$HOME/.local/bin:$PATH"; install-agent');
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("the provisioner takes exactly the images the catalog offers", async () => {
  const { inputs } = recorder("vercel", "/vercel/sandbox");
  try {
    const provider = new TransportWorkspaceProvider("vercel", { label: "Vercel" });
    // A prebuilt snapshot alone is enough to start from.
    const snapshotOnly = { vercel: { snapshot: "agent-snap" } };
    expect(imageSupportsProvider("vercel", snapshotOnly)).toBe(true);
    await provider.createWorkspace({ ...config(), imageProviderMetadata: snapshotOnly });
    expect(inputs[0]).toMatchObject({ snapshot: "agent-snap" });
    // Settings with nothing to start from are refused by both.
    const nothing = { vercel: { vcpus: 2 } };
    expect(imageSupportsProvider("vercel", nothing)).toBe(false);
    await expect(
      provider.createWorkspace({ ...config(), imageProviderMetadata: nothing }),
    ).rejects.toThrow("not available on Vercel");
    expect(inputs).toHaveLength(1);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("an admin's E2B template already has the agent", async () => {
  const { ran, inputs } = recorder("e2b", "/home/user");
  try {
    await new TransportWorkspaceProvider("e2b", { label: "E2B" }).createWorkspace({
      ...config(),
      imageProviderMetadata: {
        e2b: { templateId: "acme/opencode", setupCommands: ["install-agent"] },
      },
    });
    expect(inputs[0]!.template).toBe("acme/opencode");
    expect(ran.some((command) => command.includes("install-agent"))).toBe(false);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("a sandbox status carries why the provider stopped it", async () => {
  const stopped = { reason: "oom" as const, detail: "OOMKilled", exitCode: 137 };
  mocks[0]!.mockResolvedValue({
    ...fake,
    info: async (id: string) => ({
      id,
      state: "terminated" as const,
      labels: {},
      startedAt: null,
      expiresAt: null,
      stopped,
    }),
  } as never);
  try {
    expect(await withSandboxHandles(gittermProvider).getStatus("sandbox:gitterm:sbx1")).toEqual({
      status: "terminated",
      stopped,
    });
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("an agent that died inside a running sandbox is reported with its exit", async () => {
  let stdout = "exit=137\noom=1\n";
  mocks[0]!.mockResolvedValue({
    ...fake,
    run: async () => ({ exitCode: 0, stdout, stderr: "" }),
  } as never);
  try {
    expect(await inspectWorkspaceAgentExit("sandbox:gitterm:sbx1")).toEqual({
      reason: "oom",
      detail: "The agent ran out of memory (exit 137). Use a larger machine size.",
      exitCode: 137,
    });
    stdout = "exit=1\n";
    expect(await inspectWorkspaceAgentExit("sandbox:gitterm:sbx1")).toMatchObject({
      reason: "error",
      exitCode: 1,
    });
    // Still running: no exit recorded.
    stdout = "";
    expect(await inspectWorkspaceAgentExit("sandbox:gitterm:sbx1")).toBeNull();
    // Not a sandbox handle (a container service, say): nothing to read.
    expect(await inspectWorkspaceAgentExit('{"serviceArn":"x"}')).toBeNull();
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("on the user's own account, the admin's prebuilt images give way to the install", async () => {
  const { ran, inputs } = recorder("instabox", "/home/user");
  try {
    const provider = new TransportWorkspaceProvider("instabox", { label: "InstaBox" });
    const metadata = {
      instabox: {
        setupCommands: ["install-agent"],
        snapshot: "admin-snap",
        templateId: "admin-template",
        image: "admin-image",
        template: "gpu",
        gpu: "t4",
      },
    };
    await provider.createWorkspace({
      ...config(),
      providerConnectionId: "conn-1",
      imageProviderMetadata: metadata as never,
    });
    expect(mocks[0]!).toHaveBeenLastCalledWith("instabox", undefined, "conn-1");
    // InstaBox's public GPU template and the machine stay; the admin's snapshot does not.
    expect(inputs[0]).toMatchObject({ template: "gpu", machine: { gpu: "t4" } });
    expect(inputs[0]!.snapshot).toBeUndefined();
    expect(ran).toContain('export PATH="$HOME/.local/bin:$PATH"; install-agent');

    // A custom template lives in the admin's account only; the user's project snapshot stays.
    await provider.createWorkspace({
      ...config(),
      providerConnectionId: "conn-1",
      snapshot: "user-snap",
      imageProviderMetadata: { instabox: { ...metadata.instabox, template: "admin-custom" } },
    });
    expect(inputs[1]!.template).toBeUndefined();
    expect(inputs[1]!.snapshot).toBe("user-snap");
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("on the user's own account, the caller's image starts and the admin's does not", async () => {
  const start = async (
    provider: "daytona" | "exedev" | "e2b",
    catalog: Record<string, unknown>,
    image?: ResolvedCustomImage,
  ) => {
    const { ran, inputs } = recorder(provider, "/home/user");
    const metadata = { [provider]: catalog } as ImageProviderMetadata;
    await new TransportWorkspaceProvider(provider, { label: provider }).createWorkspace({
      ...config(),
      providerConnectionId: "conn-1",
      imageProviderMetadata: image ? withCustomImage(metadata, provider, image) : metadata,
      customImage: image && (image.kind === "registry" ? image.reference : image.templateId),
    });
    return {
      input: inputs[0]!,
      installed: ran.some((command) => command.includes("install-agent")),
    };
  };
  try {
    const catalog = {
      image: "admin-image",
      snapshot: "admin-snap",
      setupCommands: ["install-agent"],
    };
    const registry = { kind: "registry", reference: "ghcr.io/acme/runner:1" } as const;
    for (const provider of ["daytona", "exedev"] as const) {
      const own = await start(provider, { ...catalog, cpu: 4 }, registry);
      expect(own.input).toMatchObject({ template: registry.reference, machine: { cpu: 4 } });
      expect(own.input.snapshot).toBeUndefined();
      expect(own.installed).toBe(true);
      expect((await start(provider, catalog)).input.template).toBeUndefined();
    }

    const template = { kind: "e2b-template", templateId: "acme-template" } as const;
    const e2b = { templateId: "admin-template", setupCommands: ["install-agent"] };
    const own = await start("e2b", e2b, template);
    expect(own.input.template).toBe("acme-template");
    expect(own.installed).toBe(false);
    expect((await start("e2b", e2b)).input.template).toBeUndefined();
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("a custom image is refused on a native Daytona machine before anything is created", async () => {
  const { inputs } = recorder("daytona", "/home/daytona");
  try {
    for (const machine of [{ macModel: "m4-10c-16g" }, { windows: "windows-small" }])
      for (const providerConnectionId of [null, "conn-1"])
        await expect(
          new TransportWorkspaceProvider("daytona", { label: "Daytona" }).createWorkspace({
            ...config(),
            providerConnectionId,
            customImage: "ghcr.io/acme/runner:1",
            imageProviderMetadata: {
              daytona: { image: "ghcr.io/acme/runner:1", ...machine },
            } as never,
          }),
        ).rejects.toThrow("A custom image cannot start a native Daytona workspace");
    expect(inputs).toHaveLength(0);
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("on the user's own account, a billing refusal reaches the router as the provider said", async () => {
  const billing = new SandboxProviderError("billing", "Boat needs a plan.");
  const { transport } = recorder("boat", "/home/user");
  transport.create = async () => {
    throw billing;
  };
  try {
    const provider = new TransportWorkspaceProvider("boat", { label: "Boat" });
    const metadata = { boat: { setupCommands: ["install-agent"] } } as never;
    await expect(
      provider.createWorkspace({
        ...config(),
        providerConnectionId: "conn-1",
        imageProviderMetadata: metadata,
      }),
    ).rejects.toBe(billing);
    // On GitTerm's account it stays a provisioning failure.
    await expect(
      provider.createWorkspace({ ...config(), imageProviderMetadata: metadata }),
    ).rejects.toThrow("Boat couldn't start a machine. Boat needs a plan.");
  } finally {
    mocks[0]!.mockResolvedValue(fake as never);
  }
});

test("every machine starts as itself on the user's own Boat or InstaBox account", () => {
  for (const { providerOptions } of [...PROVIDER_MACHINES.boat!, ...PROVIDER_MACHINES.instabox!])
    expect(userAccountMetadata(providerOptions)).toEqual(providerOptions);
  // An admin's own template is in the deployment's account, so it is left out.
  const custom: Record<string, unknown> = { template: "our-image", vcpus: 8 };
  expect(userAccountMetadata(custom)).toEqual({ vcpus: 8 });
});
