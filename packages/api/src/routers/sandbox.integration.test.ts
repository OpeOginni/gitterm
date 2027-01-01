import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Context } from "../context";
import { SandboxProviderError, type SandboxStopped } from "@gitterm/agent-runtime/sandbox/types";
import { PREPARE_PROJECT_SNAPSHOT_COMMAND } from "../providers/project-snapshot";

/**
 * Managed sandboxes against a disposable local database, with the E2B transport faked.
 * SANDBOX_DATABASE_TEST_URL must equal DATABASE_URL and point at a throwaway, migrated and
 * seeded database (`db:migrate`, `db:seed`):
 *   DATABASE_URL=$URL SANDBOX_DATABASE_TEST_URL=$URL bun test ...
 * The suite sets the server settings it needs and enables E2B, Boat and InstaBox for its duration.
 */
const testUrl = process.env.SANDBOX_DATABASE_TEST_URL;
if (testUrl && testUrl !== process.env.DATABASE_URL)
  throw new Error("DATABASE_URL must equal the explicit disposable SANDBOX_DATABASE_TEST_URL");
const integration = testUrl ? test : test.skip;

// Read when the server modules load, so they are set before the imports below.
const env = process.env as Record<string, string | undefined>;
env.ENABLE_USAGE_METERING = "true";
env.INTERNAL_API_KEY ||= "sandbox-integration-test";
const { and, db, eq, inArray, isNull } = await import("@gitterm/db");
const { user } = await import("@gitterm/db/schema/auth");
const { cloudProvider, machineProfile } = await import("@gitterm/db/schema/cloud");
const { sandboxSnapshot, usageSession, workspace, workspaceTermination } =
  await import("@gitterm/db/schema/workspace");
const { UNLIMITED_ENTITLEMENTS } = await import("@gitterm/schema/billing");
const transportModule = await import("../service/sandbox-transport");
const { sandboxRouter } = await import("./sandbox");
const billing = await import("../billing");
const activity = await import("../service/workspace-activity");
const proxyCache = await import("../service/proxy-cache");
const providerConfig = await import("../service/config/provider-config");
const { internalRouter } = await import("./internal");
const { workspaceRouter } = await import("./workspace/managment");
const { userRouter } = await import("./user/user");
const { proxyResolverRouter } = await import("./proxy");
const { getWorkspacePortUrl } = await import("../utils/routing");
const { Hono } = await import("hono");
const { auth } = await import("@gitterm/auth");
const { getWorkspaceRouteAccess } = await import("../service/workspace-route-access");
const { workspaceRouteAccess } = await import("@gitterm/db/schema/workspace-route-access");
const { holdWorkspaceOperation } = await import("../service/workspace-operation");
const { encryptWorkspacePassword } = await import("../utils/workspace-password");
const { createInstaboxSandboxTransport } = await import("@gitterm/agent-runtime/sandbox/instabox");
const { sandboxProviderConnection } = await import("@gitterm/db/schema/sandbox-connection");
const { ComputeAccountTRPCError } = await import("../utils/compute-account-error");
/** Providers this suite enabled, disabled again afterwards. */
let enabledForTest: string[] = [];
/** The deployment's preferred providers before the suite made E2B preferred. */
let preferredBefore: string[] = [];

const userId = `sandbox-test-${randomUUID()}`;
const otherId = `sandbox-other-${randomUUID()}`;
const caller = (id: string) =>
  sandboxRouter.createCaller({ session: { user: { id } } } as unknown as Context);
const created = new Map<string, Record<string, string>>();
const commands: string[] = [];
const destroyed: string[] = [];
const allowanceChecks: unknown[] = [];
let workspaceLimit = 2;
let snapshotLimit: number | null = null;
/** The plan's paused-workspace retention, in days; null keeps them. */
let retentionDays: number | null = null;
/** The providers the plan may use; null for any. */
let providerKeys: string[] | null = null;
/** Whether the plan lets workspaces stay on while idle. */
let planAlwaysOn = true;
/** Provider snapshots saved and deleted; a save fails while `failSnapshots` is set. */
const savedSnapshots: string[] = [];
const deletedSnapshots: string[] = [];
let failSnapshots = false;
/** Runs inside the fake provider's snapshot call. */
let duringSnapshot: ((machineId: string) => Promise<void>) | undefined;
let machineAccess: "any" | "smallest" = "any";
/** What each create asked the provider for. */
const requested = new Map<
  string,
  { template?: string; machine?: Record<string, unknown>; snapshot?: string }
>();
let failDestroys = 0;
/** Provider-side state; destroy marks a sandbox gone unless `acceptOnlyDestroys` is set. */
const providerStates = new Map<string, "running" | "paused" | "terminated">();
/** Why the provider says a sandbox stopped, as its status read reports it. */
const providerStopped = new Map<string, SandboxStopped>();
let acceptOnlyDestroys = false;
const WEBHOOK_SECRET = "test-webhook-secret";
const mocks: { mockRestore(): void }[] = [];
/** Runs inside the fake provider's resume call. */
let duringResume: ((id: string) => Promise<void>) | undefined;
/** The fake provider rejects pauses, as for a sandbox it no longer has. */
let failPauses = false;
/** The script that restarts services after a resume fails. */
let failResumeScripts = false;
/** Runs inside the fake provider's status read. */
let duringInfo: (() => Promise<void>) | undefined;
/** The fake provider creates this sandbox, fails to set it up, and can't delete it. */
let leftoverOnCreate: string | undefined;
/** Runs inside a create that is about to fail with `leftoverOnCreate`. */
let beforeLeftover: ((workspaceId: string) => Promise<void>) | undefined;
/** What the fake provider asked for, and the access headers its previews return. */
const providerPublic: boolean[] = [];
let previewHeaders: Record<string, string> = { "e2b-traffic-access-token": "t" };
/** Replaces the fake provider for the transport lookups that follow. */
let transportOverride: (() => unknown) | undefined;
/** The InstaBox provider config the deployment reads. */
let instaboxConfig: Record<string, unknown> = {};
/** Billing prices every machine, so machine lists show them. */
let priceAll = false;
/** Why billing refuses a run; undefined allows it. */
let denyRun: string | undefined;

beforeAll(async () => {
  if (!testUrl) return;
  const fake = {
    provider: "e2b" as const,
    home: "/home/user",
    async create(input: {
      labels: Record<string, string>;
      template?: string;
      machine?: Record<string, unknown>;
      publicPreviews?: boolean;
      snapshot?: string;
    }) {
      if (leftoverOnCreate) {
        await beforeLeftover?.(input.labels.gitterm_workspace!);
        const error = new SandboxProviderError("provider", "E2B failed to prepare the sandbox.");
        error.leftoverId = leftoverOnCreate;
        throw error;
      }
      const id = `fake-${randomUUID()}`;
      providerPublic.push(input.publicPreviews === true);
      created.set(id, { ...input.labels, template: input.template ?? "" });
      requested.set(id, {
        template: input.template,
        machine: input.machine,
        snapshot: input.snapshot,
      });
      return {
        id,
        state: "running" as const,
        labels: input.labels,
        template: "base",
        startedAt: new Date().toISOString(),
        expiresAt: null,
      };
    },
    async run(id: string, command: string) {
      commands.push(`${id}:${command}`);
      if (failResumeScripts) return { exitCode: 1, stdout: "", stderr: "resume failed" };
      return { exitCode: command === "exit 4" ? 4 : 0, stdout: `ran ${command}`, stderr: "" };
    },
    async writeFile() {},
    async readFile() {
      return new Uint8Array([1, 2, 3]);
    },
    async pause() {
      if (failPauses) throw new Error("The sandbox was not found.");
    },
    async resume(id: string) {
      await duringResume?.(id);
    },
    async destroy(id: string) {
      destroyed.push(id);
      if (failDestroys > 0) {
        failDestroys--;
        throw new Error("provider deletion failed");
      }
      // Like Daytona's default delete(): accepted, but the resource still exists for a while.
      if (!acceptOnlyDestroys) providerStates.set(id, "terminated");
    },
    async info(id: string) {
      await duringInfo?.();
      return {
        id,
        state: providerStates.get(id) ?? "running",
        stopped: providerStopped.get(id),
        labels: {},
        startedAt: null,
        expiresAt: null,
      };
    },
    async preview(_id: string, port: number) {
      return { url: `https://${port}-fake.e2b.app`, headers: previewHeaders };
    },
    snapshots: {
      async create(id: string, name: string) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        await duringSnapshot?.(id);
        if (failSnapshots) throw new SandboxProviderError("provider", "E2B failed to snapshot.");
        savedSnapshots.push(name);
        return `e2b-${name}`;
      },
      async delete(snapshotId: string) {
        deletedSnapshots.push(snapshotId);
      },
    },
  };
  mocks.push(
    // Like the real lookup, resolving the transport reads provider config from the database.
    spyOn(transportModule, "managedSandboxTransport").mockImplementation(
      async () => (
        await new Promise((resolve) => setTimeout(resolve, 50)),
        (transportOverride?.() ?? fake) as never
      ),
    ),
    spyOn(billing, "getBilling").mockResolvedValue({
      ...billing.unlimitedBilling,
      enabled: true,
      getEntitlements: async () => ({
        ...UNLIMITED_ENTITLEMENTS,
        maxRunningSandboxes: workspaceLimit,
        maxSnapshots: snapshotLimit,
        machineAccess,
        providerKeys,
        alwaysOn: planAlwaysOn,
      }),
      getEntitlementsForUsers: async (ids: string[]) =>
        new Map(
          ids.map((id) => [
            id,
            { ...UNLIMITED_ENTITLEMENTS, retentionDays, alwaysOn: planAlwaysOn },
          ]),
        ),
      getMachinePrices: async (ids: string[]) => new Map(priceAll ? ids.map((id) => [id, 1]) : []),
      checkRunAllowance: async (id: string, input: unknown) => {
        allowanceChecks.push({ id, input });
        return denyRun
          ? { allowed: false, code: "credits_exhausted", reason: denyRun }
          : { allowed: true };
      },
    }),
    spyOn(activity, "recordWorkspaceActivity").mockResolvedValue(),
    spyOn(proxyCache, "invalidateProxyCacheForWorkspace").mockResolvedValue(),
    spyOn(proxyCache, "invalidateAllProxyRouteAccessCache").mockResolvedValue(),
    spyOn(providerConfig, "getProviderConfigService").mockReturnValue({
      getProviderConfigForUse: async (name: string) => ({
        webhookSecret: WEBHOOK_SECRET,
        ...(name === "instabox" ? instaboxConfig : {}),
      }),
    } as never),
  );
  const disabled = await db
    .update(cloudProvider)
    .set({ isEnabled: true })
    .where(
      and(
        inArray(cloudProvider.providerKey, ["e2b", "boat", "instabox"]),
        eq(cloudProvider.isEnabled, false),
      ),
    )
    .returning({ id: cloudProvider.id });
  enabledForTest = disabled.map((row) => row.id);
  // E2B is faked, so it is the preferred provider: a create that names none uses it.
  preferredBefore = (
    await db
      .update(cloudProvider)
      .set({ preferredDefault: false })
      .where(eq(cloudProvider.preferredDefault, true))
      .returning({ id: cloudProvider.id })
  ).map((row) => row.id);
  await db
    .update(cloudProvider)
    .set({ preferredDefault: true })
    .where(eq(cloudProvider.providerKey, "e2b"));
  await db.insert(user).values(
    [userId, otherId].map((id) => ({
      id,
      name: "Sandbox test",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    })),
  );
});

afterAll(async () => {
  for (const mock of mocks) mock.mockRestore();
  if (!testUrl) return;
  if (enabledForTest.length)
    await db
      .update(cloudProvider)
      .set({ isEnabled: false })
      .where(inArray(cloudProvider.id, enabledForTest));
  await db
    .update(cloudProvider)
    .set({ preferredDefault: false })
    .where(eq(cloudProvider.providerKey, "e2b"));
  if (preferredBefore.length)
    await db
      .update(cloudProvider)
      .set({ preferredDefault: true })
      .where(inArray(cloudProvider.id, preferredBefore));
  const rows = await db
    .select({ id: workspace.id })
    .from(workspace)
    .where(inArray(workspace.userId, [userId, otherId]));
  if (rows.length) {
    await db.delete(workspaceTermination).where(
      inArray(
        workspaceTermination.workspaceId,
        rows.map((row) => row.id),
      ),
    );
    await db.delete(workspace).where(
      inArray(
        workspace.id,
        rows.map((row) => row.id),
      ),
    );
  }
  await db.delete(sandboxSnapshot).where(inArray(sandboxSnapshot.userId, [userId, otherId]));
  await db.delete(user).where(inArray(user.id, [userId, otherId]));
});

integration("a create without a provider uses the deployment's default", async () => {
  const offered = await caller(userId).providers();
  expect(offered.providers).toEqual(expect.arrayContaining(["e2b", "boat"]));
  expect(offered.default).toBe("e2b");
  // With several providers and none preferred, there is no default to guess.
  await db
    .update(cloudProvider)
    .set({ preferredDefault: false })
    .where(eq(cloudProvider.providerKey, "e2b"));
  try {
    expect((await caller(userId).providers()).default).toBeNull();
    await expect(caller(userId).create({ lifetimeMinutes: 5 })).rejects.toThrow(
      /no default sandbox provider/,
    );
  } finally {
    await db
      .update(cloudProvider)
      .set({ preferredDefault: true })
      .where(eq(cloudProvider.providerKey, "e2b"));
  }
});

integration(
  "a sandbox on the user's own Boat account skips GitTerm billing and limits",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected", accountLabel: "Acme" })
      .returning();
    const transportCalls = (
      transportModule.managedSandboxTransport as unknown as { mock: { calls: unknown[][] } }
    ).mock.calls;
    const checksBefore = allowanceChecks.length;
    const ids: string[] = [];
    try {
      expect((await caller(userId).providers()).providers).toContain("boat");
      // More than the plan's two running sandboxes: the user's account has no GitTerm limit.
      for (const name of ["one", "two", "three"]) {
        const sandbox = await caller(userId).create({
          name,
          provider: "boat",
          lifetimeMinutes: 30,
        });
        ids.push(sandbox.id);
        expect(transportCalls.at(-1)).toEqual(["boat", expect.any(String), connection!.id]);
      }
      const rows = await db.select().from(workspace).where(inArray(workspace.id, ids));
      expect(rows.map((row) => row.providerConnectionId)).toEqual(ids.map(() => connection!.id));
      expect(
        await db.select().from(usageSession).where(inArray(usageSession.workspaceId, ids)),
      ).toEqual([]);
      expect(allowanceChecks).toHaveLength(checksBefore);

      // A connection needing a new sign-in is explained; Boat isn't hosted here, so no credits.
      await db
        .update(sandboxProviderConnection)
        .set({ status: "needs_reauth" })
        .where(eq(sandboxProviderConnection.id, connection!.id));
      const error = await caller(userId)
        .create({ provider: "boat", lifetimeMinutes: 30 })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ComputeAccountTRPCError);
      expect((error as InstanceType<typeof ComputeAccountTRPCError>).computeAccountError).toEqual({
        code: "COMPUTE_ACCOUNT_NEEDS_REAUTH",
        provider: "boat",
        providerName: "Boat",
        billingUrl: null,
        canUseGittermCredits: false,
      });
    } finally {
      for (const sandboxId of ids) await caller(userId).terminate({ sandboxId });
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
    // Teardown reached the sandboxes through the user's account too.
    expect(transportCalls.at(-1)).toEqual(["boat", expect.any(String), connection!.id]);
  },
);

integration(
  "a paused workspace on the user's own account outlives the plan's retention",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected" })
      .returning();
    const [boat] = await db
      .select()
      .from(cloudProvider)
      .where(eq(cloudProvider.providerKey, "boat"));
    const { image } = await import("@gitterm/db/schema/cloud");
    const [anyImage] = await db.select({ id: image.id }).from(image).limit(1);
    const pausedAt = new Date(Date.now() - 3 * 86_400_000);
    const paused = (providerConnectionId: string | null) => ({
      id: randomUUID(),
      userId,
      externalInstanceId: `sandbox:boat:retention-${randomUUID()}`,
      imageId: anyImage!.id,
      cloudProviderId: boat!.id,
      domain: "",
      status: "paused" as const,
      hostingType: "cloud" as const,
      providerConnectionId,
      pausedAt,
      lastActiveAt: pausedAt,
      startedAt: pausedAt,
      updatedAt: pausedAt,
    });
    const own = paused(connection!.id);
    const hosted = paused(null);
    await db.insert(workspace).values([own, hosted]);
    retentionDays = 2;
    try {
      const due = (await internal().getLongTermInactiveWorkspaces()).map((row) => row.id);
      // GitTerm stores the hosted one, so its plan's retention applies; the user pays for theirs.
      expect(due).toContain(hosted.id);
      expect(due).not.toContain(own.id);
    } finally {
      retentionDays = null;
      await db.delete(workspace).where(inArray(workspace.id, [own.id, hosted.id]));
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

/** A running Boat workspace idle for a day, on the user's own account or with null GitTerm's. */
async function idleBoatWorkspace(providerConnectionId: string | null, alwaysOn = false) {
  const [boat] = await db.select().from(cloudProvider).where(eq(cloudProvider.providerKey, "boat"));
  const { image } = await import("@gitterm/db/schema/cloud");
  const [anyImage] = await db.select({ id: image.id }).from(image).limit(1);
  const idleSince = new Date(Date.now() - 86_400_000);
  const id = randomUUID();
  await db.insert(workspace).values({
    id,
    userId,
    externalInstanceId: `sandbox:boat:idle-${id}`,
    imageId: anyImage!.id,
    cloudProviderId: boat!.id,
    domain: "",
    status: "running",
    hostingType: "cloud",
    providerConnectionId,
    alwaysOn,
    lastActiveAt: idleSince,
    startedAt: idleSince,
    updatedAt: idleSince,
  });
  return id;
}

integration(
  "the idle sweep pauses workspaces on the user's own account unless its setting is off",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected" })
      .returning();
    expect(connection!.pauseWhenIdle).toBe(true);
    const own = await idleBoatWorkspace(connection!.id);
    const hosted = await idleBoatWorkspace(null);
    const idle = async () => (await internal().getIdleWorkspaces()).map((row) => row.id);
    try {
      expect(await idle()).toEqual(expect.arrayContaining([own, hosted]));

      await db
        .update(sandboxProviderConnection)
        .set({ pauseWhenIdle: false })
        .where(eq(sandboxProviderConnection.id, connection!.id));
      const afterOff = await idle();
      expect(afterOff).toContain(hosted);
      expect(afterOff).not.toContain(own);
    } finally {
      await db.delete(workspace).where(inArray(workspace.id, [own, hosted]));
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

integration(
  "a workspace on the user's own account can stay on while idle without the plan allowing it",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected" })
      .returning();
    const own = await idleBoatWorkspace(connection!.id, true);
    const hosted = await idleBoatWorkspace(null, true);
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    planAlwaysOn = false;
    try {
      const idle = (await internal().getIdleWorkspaces()).map((row) => row.id);
      expect(idle).toContain(hosted);
      expect(idle).not.toContain(own);

      await workspaces.setAlwaysOn({ workspaceId: own, alwaysOn: false });
      expect(await workspaces.setAlwaysOn({ workspaceId: own, alwaysOn: true })).toEqual({
        alwaysOn: true,
      });
      await expect(workspaces.setAlwaysOn({ workspaceId: hosted, alwaysOn: true })).rejects.toThrow(
        "Always-on workspaces require a paid plan.",
      );
    } finally {
      planAlwaysOn = true;
      await db.delete(workspace).where(inArray(workspace.id, [own, hosted]));
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

integration(
  "a workspace create by provider type asks to reconnect an account needing a new sign-in",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "needs_reauth" })
      .returning();
    // The plan itself can't use Boat: only the user's own account could run it.
    providerKeys = ["gitterm"];
    try {
      const error = await workspaceRouter
        .createCaller({ session: { user: { id: userId } } } as unknown as Context)
        .createWorkspace({ provider: { type: "boat" } })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(ComputeAccountTRPCError);
      expect(
        (error as InstanceType<typeof ComputeAccountTRPCError>).computeAccountError,
      ).toMatchObject({ code: "COMPUTE_ACCOUNT_NEEDS_REAUTH", provider: "boat" });
    } finally {
      providerKeys = null;
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

integration(
  "a provider the plan can't use can be the default once the user connects their own account",
  async () => {
    const [boat] = await db
      .select({ id: cloudProvider.id })
      .from(cloudProvider)
      .where(eq(cloudProvider.providerKey, "boat"));
    const users = userRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    providerKeys = ["gitterm"];
    let connectionId: string | undefined;
    try {
      await expect(users.setDefaultCloudProvider({ cloudProviderId: boat!.id })).rejects.toThrow(
        "Your plan can't use this provider",
      );
      const [connection] = await db
        .insert(sandboxProviderConnection)
        .values({ userId, providerKey: "boat", status: "connected" })
        .returning();
      connectionId = connection!.id;
      expect(await users.setDefaultCloudProvider({ cloudProviderId: boat!.id })).toMatchObject({
        cloudProviderId: boat!.id,
      });
    } finally {
      providerKeys = null;
      await users.setDefaultCloudProvider({ cloudProviderId: null });
      if (connectionId)
        await db
          .delete(sandboxProviderConnection)
          .where(eq(sandboxProviderConnection.id, connectionId));
    }
  },
);

integration(
  "snapshots in the user's own account skip the plan's limits and stay in that account",
  async () => {
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected" })
      .returning();
    const ids: string[] = [];
    // Creates on GitTerm credits check the allowance; later tests count those checks.
    const checksBefore = allowanceChecks.length;
    const create = async (input: Parameters<ReturnType<typeof caller>["create"]>[0]) => {
      const sandbox = await caller(userId).create(input);
      ids.push(sandbox.id);
      return sandbox;
    };
    try {
      // A plan without snapshots still saves, and lists, one in the user's own account.
      snapshotLimit = 0;
      const own = await create({ provider: "boat", lifetimeMinutes: 30 });
      const ownSnapshot = await caller(userId).saveSnapshot({ sandboxId: own.id, label: "own" });
      const [ownRow] = await db
        .select()
        .from(sandboxSnapshot)
        .where(eq(sandboxSnapshot.id, ownSnapshot.id));
      expect(ownRow!.providerConnectionId).toBe(connection!.id);
      expect((await caller(userId).snapshots()).map((row) => row.id)).toContain(ownSnapshot.id);

      // On GitTerm's account the plan still decides, and the user's own snapshots don't count.
      const hosted = await create({
        provider: "boat",
        lifetimeMinutes: 30,
        useGittermCredits: true,
      });
      await expect(
        caller(userId).saveSnapshot({ sandboxId: hosted.id, label: "hosted" }),
      ).rejects.toThrow("doesn't include sandbox snapshots");
      const hostedBefore = await db
        .select({ id: sandboxSnapshot.id })
        .from(sandboxSnapshot)
        .where(
          and(eq(sandboxSnapshot.userId, userId), isNull(sandboxSnapshot.providerConnectionId)),
        );
      snapshotLimit = hostedBefore.length + 1;
      const hostedSnapshot = await caller(userId).saveSnapshot({
        sandboxId: hosted.id,
        label: "hosted",
      });
      await expect(
        caller(userId).saveSnapshot({ sandboxId: hosted.id, label: "over" }),
      ).rejects.toThrow("plan limit");

      // Each snapshot starts sandboxes only in the account it is stored in.
      await expect(
        create({
          provider: "boat",
          lifetimeMinutes: 30,
          snapshotId: ownSnapshot.id,
          useGittermCredits: true,
        }),
      ).rejects.toThrow("stored in your own boat account");
      await expect(
        create({ provider: "boat", lifetimeMinutes: 30, snapshotId: hostedSnapshot.id }),
      ).rejects.toThrow("stored in GitTerm's boat account");
      const restored = await create({
        provider: "boat",
        lifetimeMinutes: 30,
        snapshotId: ownSnapshot.id,
      });
      const [restoredRow] = await db.select().from(workspace).where(eq(workspace.id, restored.id));
      expect(restoredRow!.providerConnectionId).toBe(connection!.id);
      expect(
        (
          await create({
            provider: "boat",
            lifetimeMinutes: 30,
            snapshotId: hostedSnapshot.id,
            useGittermCredits: true,
          })
        ).id,
      ).toBeString();
    } finally {
      snapshotLimit = null;
      allowanceChecks.length = checksBefore;
      for (const sandboxId of ids) await caller(userId).terminate({ sandboxId });
      await db
        .delete(sandboxSnapshot)
        .where(
          and(
            eq(sandboxSnapshot.userId, userId),
            inArray(sandboxSnapshot.label, ["own", "hosted", "over"]),
          ),
        );
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

integration(
  "managed sandboxes are billed workspaces with usage sessions and plan limits",
  async () => {
    const sandbox = await caller(userId).create({
      name: "managed",
      lifetimeMinutes: 30,
      metadata: { purpose: "test" },
    });
    expect(sandbox.status).toBe("running");
    expect(sandbox.expiresAt).not.toBeNull();

    const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    expect(row).toMatchObject({ userId, status: "running", serverOnly: true });
    expect(row!.machineProfileId).not.toBeNull();
    // Plan allowance is checked against the machine profile the sandbox is billed at.
    expect(allowanceChecks).toEqual([
      { id: userId, input: { action: "create", machineProfileId: row!.machineProfileId } },
    ]);
    // The provider handle is self-describing and labels identify the workspace and owner.
    expect(sandbox.provider).toBe("e2b");
    expect(row!.externalInstanceId).toStartWith("sandbox:e2b:");
    const providerId = row!.externalInstanceId.slice("sandbox:e2b:".length);
    expect(created.get(providerId)).toMatchObject({
      gitterm_workspace: sandbox.id,
      gitterm_workload: "sandbox",
      gitterm_user: userId,
    });

    const sessions = await db
      .select()
      .from(usageSession)
      .where(eq(usageSession.workspaceId, sandbox.id));
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.stoppedAt).toBeNull();

    // Command failure is a result; the provider-side command ran in this sandbox only.
    expect(await caller(userId).run({ sandboxId: sandbox.id, command: "exit 4" })).toMatchObject({
      exitCode: 4,
    });
    expect(commands.at(-1)).toBe(`${providerId}:exit 4`);

    // Another user cannot see or operate it.
    await expect(caller(otherId).get({ sandboxId: sandbox.id })).rejects.toThrow(/not found/i);
    await expect(caller(otherId).run({ sandboxId: sandbox.id, command: "id" })).rejects.toThrow(
      /not found/i,
    );
    await expect(caller(otherId).terminate({ sandboxId: sandbox.id })).rejects.toThrow(
      /not found/i,
    );
    expect(await caller(otherId).list()).toEqual([]);

    await caller(userId).create({ name: "second", lifetimeMinutes: 5 });
    await expect(caller(userId).create({ name: "third", lifetimeMinutes: 5 })).rejects.toThrow(
      /You have 2 sandboxes running/,
    );

    await caller(userId).terminate({ sandboxId: sandbox.id });
    // Termination reached the sandbox transport through the provider handle wrapper.
    expect(destroyed).toContain(providerId);
    const [after] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    expect(after!.status).toBe("terminated");
    const closed = await db
      .select()
      .from(usageSession)
      .where(eq(usageSession.workspaceId, sandbox.id));
    expect(closed[0]!.stoppedAt).not.toBeNull();
    expect(closed[0]!.stopSource).toBe("manual");
    await expect(caller(userId).run({ sandboxId: sandbox.id, command: "id" })).rejects.toThrow(
      /terminated/,
    );
  },
);

integration("Gitterm serves managed previews: public to anyone, private to the owner", async () => {
  await terminateAll(userId);
  const resolver = new Hono().get("/resolve", proxyResolverRouter);
  const resolve = (subdomain: string, port: number, headers: Record<string, string> = {}) =>
    resolver.request("/resolve", {
      headers: {
        "X-Internal-Key": process.env.INTERNAL_API_KEY!,
        "X-Routing-Mode": "path",
        "X-Original-URI": `/ws/${port}-${subdomain}`,
        ...headers,
      },
    });

  providerPublic.length = 0;
  const sandbox = await caller(userId).create({
    name: "previews",
    lifetimeMinutes: 30,
    publicPreviews: true,
  });
  // Gitterm decides who sees previews, so the provider URL itself stays private.
  expect(providerPublic).toEqual([false]);

  const [mine, shared] = await Promise.all([
    caller(userId).preview({ sandboxId: sandbox.id, port: 3000 }),
    caller(userId).preview({ sandboxId: sandbox.id, port: 5173, public: true }),
  ]);
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  const subdomain = row!.subdomain!;
  // Concurrent previews share one subdomain and keep each other's ports.
  expect(mine!.gittermUrl).toBe(getWorkspacePortUrl(subdomain, 3000));
  expect(shared!.gittermUrl).toBe(getWorkspacePortUrl(subdomain, 5173));
  expect(row!.exposedPorts).toEqual({
    "3000": { port: 3000, upstreamUrl: "https://3000-fake.e2b.app", visibility: "private" },
    "5173": { port: 5173, upstreamUrl: "https://5173-fake.e2b.app", visibility: "public" },
  });
  // Direct access is still returned, for local proxies.
  expect(mine).toMatchObject({ headers: { "e2b-traffic-access-token": "t" } });

  // A request that only observes the workspace is routed, but is not counted as use of it:
  // watching a workspace must not hold off its idle pause.
  const recordActivity = activity.recordWorkspaceActivity as unknown as {
    mock: { calls: string[][] };
  };
  const recorded = () =>
    recordActivity.mock.calls.filter(([workspaceId]) => workspaceId === sandbox.id).length;
  const before = recorded();
  const watched = await resolve(subdomain, 5173, { "X-Passive-Request": "1" });
  expect(watched.status).toBe(200);
  expect(watched.headers.get("X-Upstream-URL")).toBe("https://5173-fake.e2b.app/");
  expect(recorded()).toBe(before);

  const open = await resolve(subdomain, 5173);
  expect(recorded()).toBe(before + 1);
  expect(open.status).toBe(200);
  expect(await open.text()).toBe("");
  expect(open.headers.get("X-Upstream-URL")).toBe("https://5173-fake.e2b.app/");
  expect(open.headers.get("e2b-traffic-access-token")).toBe("t");
  expect((await resolve(subdomain, 3000)).status).toBe(403);
  // Signed in as the owner, the private port resolves to its own upstream.
  const signedIn = spyOn(auth.api, "getSession").mockResolvedValue({
    user: { id: userId },
  } as never);
  try {
    const owner = await resolve(subdomain, 3000);
    expect(owner.status).toBe(200);
    expect(owner.headers.get("X-Upstream-URL")).toBe("https://3000-fake.e2b.app/");
    expect(owner.headers.get("e2b-traffic-access-token")).toBe("t");
    const spoofed = await resolve(subdomain, 5173, { "X-Subdomain": `3000-${subdomain}` });
    expect(spoofed.status).toBe(200);
    expect(spoofed.headers.get("X-Upstream-URL")).toBe("https://5173-fake.e2b.app/");
  } finally {
    signedIn.mockRestore();
  }

  // Boat's access cookie reaches the proxy as the header its Caddy route turns back into one.
  previewHeaders = { cookie: "_port_auth=boat-token" };
  try {
    const boat = await caller(userId).create({
      provider: "boat",
      name: "boat",
      lifetimeMinutes: 30,
    });
    await caller(userId).preview({ sandboxId: boat.id, port: 8080, public: true });
    const [boatRow] = await db.select().from(workspace).where(eq(workspace.id, boat.id));
    const routed = await resolve(boatRow!.subdomain!, 8080);
    expect(routed.status).toBe(200);
    expect(routed.headers.get("X-GitTerm-Boat-Token")).toBe("boat-token");

    // InstaBox's private port token reaches Caddy as the header it turns back into Authorization.
    await terminateAll(userId);
    previewHeaders = { Authorization: "Bearer ibp_first" };
    const instabox = await caller(userId).create({
      provider: "instabox",
      name: "instabox",
      lifetimeMinutes: 30,
    });
    await caller(userId).preview({ sandboxId: instabox.id, port: 3000 });
    const [instaboxRow] = await db.select().from(workspace).where(eq(workspace.id, instabox.id));
    const signedInOwner = spyOn(auth.api, "getSession").mockResolvedValue({
      user: { id: userId },
    } as never);
    try {
      const routedInstabox = await resolve(instaboxRow!.subdomain!, 3000);
      expect(routedInstabox.status).toBe(200);
      expect(routedInstabox.headers.get("X-GitTerm-Boxd-Auth")).toBe("Bearer ibp_first");
    } finally {
      signedInOwner.mockRestore();
    }
    // The token never expires, so a day-old route keeps it: a refresh would rotate it and
    // close the preview's open connections.
    previewHeaders = { Authorization: "Bearer ibp_rotated" };
    await db
      .update(workspaceRouteAccess)
      .set({ updatedAt: new Date(Date.now() - 2 * 24 * 60 * 60_000) })
      .where(eq(workspaceRouteAccess.workspaceId, instabox.id));
    expect(await getWorkspaceRouteAccess(instabox.id, 3000)).toEqual({
      "X-GitTerm-Boxd-Auth": "Bearer ibp_first",
    });
  } finally {
    previewHeaders = { "e2b-traffic-access-token": "t" };
    await terminateAll(userId);
  }
});

integration(
  "a reopened InstaBox preview reuses its stored token instead of rotating it",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({
      provider: "instabox",
      name: "instabox-reopen",
      lifetimeMinutes: 30,
    });
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    let token = 0;
    const instaboxFetch = (async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname;
      if ((init?.method ?? "GET") === "GET")
        return Response.json({ id: path.split("/")[3], state: "running", metadata: {} });
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ path, body });
      // Like InstaBox: a token only when the port is first published or rotated.
      const fresh = token === 0 || body.rotateToken === true;
      if (fresh) token++;
      return Response.json({
        port: body.port,
        access: "private",
        url: "https://3000-box.instabox.sh",
        ...(fresh ? { token: `ibp_${token}` } : {}),
      });
    }) as unknown as typeof fetch;
    // Each request resolves a fresh transport, as each server process does: no cached token.
    transportOverride = () => createInstaboxSandboxTransport({ apiKey: "ibk_test" }, instaboxFetch);
    try {
      const first = await caller(userId).preview({ sandboxId: sandbox.id, port: 3000 });
      const second = await caller(userId).preview({
        sandboxId: sandbox.id,
        port: 3000,
        public: true,
      });
      expect(first!.headers).toEqual({ Authorization: "Bearer ibp_1" });
      expect(second!.headers).toEqual({ Authorization: "Bearer ibp_1" });
      expect(requests.filter((request) => request.body.rotateToken === true)).toHaveLength(0);
      expect(requests).toHaveLength(1);
      // Visibility still changes, and the route keeps the same token.
      const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
      expect(row!.exposedPorts?.["3000"]?.visibility).toBe("public");
      expect(await getWorkspaceRouteAccess(sandbox.id, 3000)).toEqual({
        "X-GitTerm-Boxd-Auth": "Bearer ibp_1",
      });
    } finally {
      transportOverride = undefined;
      await terminateAll(userId);
    }
  },
);

integration(
  "an InstaBox Mac is offered only once the admin accepts its 24-hour lease",
  async () => {
    await terminateAll(userId);
    // The seeded InstaBox Mac.
    const macKey = "mac";
    priceAll = true;
    const workspaceCaller = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    const offered = async () => ({
      sandbox: (await caller(userId).machines({ provider: "instabox" })).map((p) => p.key),
      workspace: (await workspaceCaller.listCloudProviders()).cloudProviders
        .filter((provider) => provider.providerKey === "instabox")
        .flatMap((provider) => provider.machineProfiles.map((p) => p.key)),
    });
    try {
      for (const acceptMinimumLease of [undefined, false, "false"]) {
        instaboxConfig = { acceptMinimumLease };
        const keys = await offered();
        expect(keys.sandbox).toContain("medium");
        expect(keys.workspace).toContain("medium");
        expect(keys.sandbox).not.toContain(macKey);
        expect(keys.workspace).not.toContain(macKey);
        // Its old name asks for the same lease.
        for (const machine of [macKey, "macos"])
          await expect(
            caller(userId).create({ provider: "instabox", machine, lifetimeMinutes: 5 }),
          ).rejects.toThrow(/24-hour minimum Mac lease/);
      }
      instaboxConfig = { acceptMinimumLease: true };
      const keys = await offered();
      expect(keys.sandbox).toContain(macKey);
      expect(keys.workspace).toContain(macKey);
      // InstaBox Windows runs sandboxes only.
      expect(keys.sandbox).toContain("windows-medium");
      expect(keys.workspace).not.toContain("windows-medium");
      const sandbox = await caller(userId).create({
        provider: "instabox",
        machine: macKey,
        lifetimeMinutes: 5,
      });
      const providerId = (
        await db.select().from(workspace).where(eq(workspace.id, sandbox.id))
      )[0]!.externalInstanceId.slice("sandbox:instabox:".length);
      expect(requested.get(providerId)?.machine).toEqual({ macOS: true });
    } finally {
      instaboxConfig = {};
      priceAll = false;
      await terminateAll(userId);
    }
  },
);

const internal = () =>
  internalRouter.createCaller({
    internalApiKey: process.env.INTERNAL_API_KEY,
    e2bSignature: null,
  } as unknown as Context);

async function terminateAll(id: string) {
  const rows = await db
    .select({ id: workspace.id })
    .from(workspace)
    .where(eq(workspace.userId, id));
  for (const row of rows)
    await caller(id)
      .terminate({ sandboxId: row.id })
      .catch(() => {});
}

integration(
  "#4 a failed provider deletion stays queued and is retried, never reported done",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "delete-fails", lifetimeMinutes: 5 });
    const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    const providerId = row!.externalInstanceId.split(":").at(-1)!;

    failDestroys = 1;
    const before = destroyed.length;
    await expect(caller(userId).terminate({ sandboxId: sandbox.id })).rejects.toThrow();
    expect(destroyed.slice(before)).toEqual([providerId]);
    // The cleanup is durably queued and the sandbox is not reported as deleted.
    expect(
      await db
        .select()
        .from(workspaceTermination)
        .where(eq(workspaceTermination.workspaceId, sandbox.id)),
    ).toHaveLength(1);
    expect((await caller(userId).get({ sandboxId: sandbox.id })).deleted).toBe(false);

    // A retry calls the provider again and only then confirms deletion.
    await caller(userId).terminate({ sandboxId: sandbox.id });
    expect(destroyed.slice(before)).toEqual([providerId, providerId]);
    expect(
      await db
        .select()
        .from(workspaceTermination)
        .where(eq(workspaceTermination.workspaceId, sandbox.id)),
    ).toHaveLength(0);
    expect((await caller(userId).get({ sandboxId: sandbox.id })).deleted).toBe(true);
  },
);

/** Delivers a signed E2B lifecycle webhook, as the listener does. */
async function e2bWebhook(
  providerId: string,
  type: "paused" | "resumed",
  at = new Date(Date.now() + 1_000),
) {
  const event = {
    id: randomUUID(),
    version: "v2",
    type: `sandbox.lifecycle.${type}`,
    timestamp: at.toISOString(),
    eventData: {},
    event_category: "lifecycle",
    event_label: type === "paused" ? "pause" : "resume",
    sandbox_id: providerId,
    sandbox_execution_id: randomUUID(),
    sandbox_template_id: "base",
    sandbox_build_id: "b",
    sandbox_team_id: randomUUID(),
  };
  const rawBody = JSON.stringify(event);
  const signature = createHash("sha256")
    .update(WEBHOOK_SECRET + rawBody)
    .digest("base64")
    .replace(/=+$/, "");
  return (await internalRouter
    .createCaller({
      internalApiKey: process.env.INTERNAL_API_KEY,
      e2bSignature: signature,
    } as unknown as Context)
    .processE2bWebhook({ ...event, rawBody } as never)) as { updated: unknown[] };
}

integration("#5 a signed E2B pause webhook settles a sandbox's status and usage", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "webhook", lifetimeMinutes: 5 });
  await caller(userId).preview({ sandboxId: sandbox.id, port: 3000, public: true });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  const providerId = row!.externalInstanceId.split(":").at(-1)!;
  expect((await e2bWebhook(providerId, "paused")).updated).toHaveLength(1);
  expect((await caller(userId).get({ sandboxId: sandbox.id })).status).toBe("paused");
  const sessions = await db
    .select()
    .from(usageSession)
    .where(eq(usageSession.workspaceId, sandbox.id));
  expect(sessions[0]!.stoppedAt).not.toBeNull();
  // The preview keeps its provider access, so its shared URL works again after a resume.
  expect(await getWorkspaceRouteAccess(sandbox.id, 3000)).toEqual({
    "e2b-traffic-access-token": "t",
  });
});

integration(
  "a delayed pause doesn't hide a newer resume, reopens metering, and ignores retried pauses",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "late-pause", lifetimeMinutes: 5 });
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    // Last active before both events, and started, so a resume is checked against its time.
    const [row] = await db
      .update(workspace)
      .set({
        startedAt: minutesAgo(10),
        lastActiveAt: minutesAgo(10),
        upstreamUrl: "https://3000-fake.e2b.app",
      })
      .where(eq(workspace.id, sandbox.id))
      .returning();
    const providerId = row!.externalInstanceId.split(":").at(-1)!;
    const current = async () =>
      (await db.select().from(workspace).where(eq(workspace.id, sandbox.id)))[0]!;
    const openSessions = async () =>
      (await db.select().from(usageSession).where(eq(usageSession.workspaceId, sandbox.id))).filter(
        (session) => !session.stoppedAt,
      );

    const pauseAt = minutesAgo(5);
    const resumeAt = minutesAgo(4);
    expect((await current()).status).toBe("running");
    expect(await openSessions()).toHaveLength(1);

    expect((await e2bWebhook(providerId, "paused", pauseAt)).updated).toHaveLength(1);
    expect((await current()).status).toBe("paused");
    expect(await openSessions()).toHaveLength(0);

    // Provider-initiated resume brings it back to running, clears pausedAt, and reopens 1 session.
    expect((await e2bWebhook(providerId, "resumed", resumeAt)).updated).toHaveLength(1);
    expect(await current()).toMatchObject({ status: "running", pausedAt: null });
    expect(await openSessions()).toHaveLength(1);

    // Retrying the earlier pause event must not undo the newer resume or close its session.
    expect((await e2bWebhook(providerId, "paused", pauseAt)).updated).toHaveLength(0);
    expect((await current()).status).toBe("running");
    expect(await openSessions()).toHaveLength(1);

    // Even for a plain sandbox (no upstreamUrl), a newer pause blocks a retry of an older resume,
    // and ensureOpenUsageSession never opens billing on a paused workspace.
    await db.update(workspace).set({ upstreamUrl: null }).where(eq(workspace.id, sandbox.id));
    const secondPauseAt = minutesAgo(2);
    expect((await e2bWebhook(providerId, "paused", secondPauseAt)).updated).toHaveLength(1);
    expect((await current()).status).toBe("paused");
    expect(await openSessions()).toHaveLength(0);

    expect((await e2bWebhook(providerId, "resumed", resumeAt)).updated).toHaveLength(0);
    expect((await current()).status).toBe("paused");
    expect(await openSessions()).toHaveLength(0);

    const { ensureOpenUsageSession } = await import("../utils/metering");
    expect(await ensureOpenUsageSession(sandbox.id, userId, resumeAt)).toBeNull();
    expect(await openSessions()).toHaveLength(0);

    // A restart leaves the workspace pending with the pause still recorded: a resume from before
    // that pause is stale, while a newer one takes it over.
    await db.update(workspace).set({ status: "pending" }).where(eq(workspace.id, sandbox.id));
    expect((await e2bWebhook(providerId, "resumed", resumeAt)).updated).toHaveLength(0);
    expect((await current()).status).toBe("pending");
    expect(await openSessions()).toHaveLength(0);

    expect((await e2bWebhook(providerId, "resumed", minutesAgo(1))).updated).toHaveLength(1);
    expect(await current()).toMatchObject({ status: "running", pausedAt: null });
    expect(await openSessions()).toHaveLength(1);
  },
);

integration("pauses and resumes end in the provider's latest state in any order", async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
  const pause = { type: "paused", at: minutesAgo(5) } as const;
  const resume = { type: "resumed", at: minutesAgo(4) } as const;
  const pauseAgain = { type: "paused", at: minutesAgo(3) } as const;
  for (const { delivered, status } of [
    { delivered: [resume, pause], status: "running" },
    { delivered: [pause, pauseAgain, resume], status: "paused" },
    { delivered: [pauseAgain, resume, pause], status: "paused" },
  ]) {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "any-order", lifetimeMinutes: 5 });
    const [row] = await db
      .update(workspace)
      .set({ startedAt: minutesAgo(10), lastActiveAt: minutesAgo(10) })
      .where(eq(workspace.id, sandbox.id))
      .returning();
    const providerId = row!.externalInstanceId.split(":").at(-1)!;
    for (const event of delivered) await e2bWebhook(providerId, event.type, event.at);
    const [settled] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    expect(settled!.status).toBe(status as "running" | "paused");
    const sessions = await db
      .select()
      .from(usageSession)
      .where(eq(usageSession.workspaceId, sandbox.id));
    expect(sessions.filter((session) => !session.stoppedAt)).toHaveLength(
      status === "running" ? 1 : 0,
    );
  }
});

integration("a sandbox is provisioned at the machine profile it is billed at", async () => {
  await terminateAll(userId);
  machineAccess = "smallest";
  try {
    const sandbox = await caller(userId).create({ name: "small", lifetimeMinutes: 5 });
    const [row] = await db
      .select({ handle: workspace.externalInstanceId, profile: machineProfile })
      .from(workspace)
      .innerJoin(machineProfile, eq(workspace.machineProfileId, machineProfile.id))
      .where(eq(workspace.id, sandbox.id));
    expect(row!.profile.key).toBe("small");
    expect(requested.get(row!.handle.split(":").at(-1)!)).toMatchObject({
      machine: { templateSuffix: "-sm" },
    });
  } finally {
    machineAccess = "any";
  }
});

integration("a name given at create is locked; an activity is not", async () => {
  await terminateAll(userId);
  const named = await caller(userId).create({ name: "My box", lifetimeMinutes: 5 });
  const agentNamed = await caller(userId).create({ activity: "run e2e.", lifetimeMinutes: 5 });
  expect(agentNamed.name).toBe("run e2e");
  expect(await caller(userId).rename({ sandboxId: named.id, activity: "x" })).toMatchObject({
    name: "My box",
    applied: false,
  });
  expect(await caller(userId).rename({ sandboxId: agentNamed.id, activity: "y" })).toMatchObject({
    name: "y",
    applied: true,
  });
  await terminateAll(userId);
});

integration("only the owner can open the primary Pi terminal without its password", async () => {
  const { image } = await import("@gitterm/db/schema/cloud");
  const [pi] = await db.select({ id: image.id }).from(image).where(eq(image.name, "gitterm-pi"));
  const [provider] = await db
    .select({ id: cloudProvider.id })
    .from(cloudProvider)
    .where(eq(cloudProvider.providerKey, "boat"));
  const id = randomUUID();
  const subdomain = `pi${id.replaceAll("-", "")}`;
  await db.insert(workspace).values({
    id,
    userId,
    imageId: pi!.id,
    cloudProviderId: provider!.id,
    externalInstanceId: "sandbox:boat:fixture",
    startedAt: new Date(),
    updatedAt: new Date(),
    status: "running",
    subdomain,
    domain: subdomain,
    serverOnly: false,
    upstreamUrl: "https://pi.example.com",
    serverPassword: encryptWorkspacePassword("test-password", { id, userId }),
  });
  const resolver = new Hono().get("/resolve", proxyResolverRouter);
  const resolve = () =>
    resolver.request("/resolve", {
      headers: {
        "X-Internal-Key": process.env.INTERNAL_API_KEY!,
        "X-Routing-Mode": "path",
        "X-Original-URI": `/ws/${subdomain}/`,
      },
    });
  const session = spyOn(auth.api, "getSession");
  try {
    session.mockResolvedValue({ user: { id: otherId } } as never);
    const denied = await resolve();
    expect(denied.status).toBe(403);
    expect(denied.headers.has("X-GitTerm-Pi-Auth")).toBe(false);

    session.mockResolvedValue({ user: { id: userId } } as never);
    const allowed = await resolve();
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("X-GitTerm-Pi-Auth")).toBe(
      `Basic ${Buffer.from("opencode:test-password").toString("base64")}`,
    );
  } finally {
    session.mockRestore();
    await db.delete(workspace).where(eq(workspace.id, id));
  }
});

integration(
  "a Gitterm sandbox runs at the chosen size, and Gitterm is offered for workspaces",
  async () => {
    await terminateAll(userId);
    // What ensureComputeProvider creates on gitterm.dev.
    const [compute] = await db
      .insert(cloudProvider)
      .values({
        name: `Gitterm ${randomUUID()}`,
        providerKey: "gitterm",
        isSandbox: true,
        supportsRegions: false,
        machineSelectionPolicy: { mode: "profiles" },
      })
      .returning();
    try {
      for (const [key, vcpus, isDefault] of [
        ["small", 2, false],
        ["medium", 4, true],
        ["large", 8, false],
      ] as const)
        await db.insert(machineProfile).values({
          cloudProviderId: compute!.id,
          key,
          name: key,
          vcpus,
          memoryGb: vcpus * 2,
          providerOptions: { size: key },
          isDefault,
        });
      // Where the deployment runs Gitterm's own sandboxes, they are the default.
      expect((await caller(userId).providers()).default).toBe("gitterm");
      const sandbox = await caller(userId).create({
        provider: "gitterm",
        name: "compute",
        lifetimeMinutes: 5,
        machine: "large",
      });
      const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
      expect(row!.externalInstanceId).toStartWith("sandbox:gitterm:");
      expect(requested.get(row!.externalInstanceId.split(":").at(-1)!)).toEqual({
        template: undefined,
        machine: { size: "large" },
      });
      const providers = workspaceRouter.createCaller({
        session: { user: { id: userId } },
      } as unknown as Context);
      const forWorkspaces = (await providers.listCloudProviders({ cloudOnly: true }))
        .cloudProviders;
      expect(forWorkspaces.some((provider) => provider.id === compute!.id)).toBe(true);
    } finally {
      await terminateAll(userId);
      await db.delete(cloudProvider).where(eq(cloudProvider.id, compute!.id));
    }
  },
);

integration(
  "a sandboxes-only provider is offered for sandboxes but never for workspaces",
  async () => {
    const [row] = await db
      .update(cloudProvider)
      .set({ isEnabled: true })
      .where(and(eq(cloudProvider.providerKey, "computesdk"), eq(cloudProvider.isEnabled, false)))
      .returning({ id: cloudProvider.id });
    try {
      const providers = workspaceRouter.createCaller({
        session: { user: { id: userId } },
      } as unknown as Context);
      const all = (await providers.listCloudProviders({ cloudOnly: true })).cloudProviders;
      const computesdk = all.find((provider) => provider.providerKey === "computesdk");
      expect(computesdk?.workloads).toEqual(["sandbox"]);
      expect(all.find((provider) => provider.providerKey === "e2b")?.workloads).toEqual([
        "workspace",
        "sandbox",
      ]);
      const forWorkspaces = (
        await providers.listCloudProviders({ cloudOnly: true, workload: "workspace" })
      ).cloudProviders;
      expect(forWorkspaces.some((provider) => provider.providerKey === "computesdk")).toBe(false);
      expect(forWorkspaces.some((provider) => provider.providerKey === "e2b")).toBe(true);
      const catalog = await providers.getWorkspaceCatalog();
      expect(catalog.providers.some((provider) => provider.type === "computesdk")).toBe(false);
      expect((await caller(userId).providers()).providers).toContain("computesdk");
    } finally {
      if (row)
        await db
          .update(cloudProvider)
          .set({ isEnabled: false })
          .where(eq(cloudProvider.id, row.id));
    }
  },
);

integration("the caller chooses a machine profile within the plan", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({
    name: "large",
    lifetimeMinutes: 5,
    machine: "cpu-large",
  });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  expect(requested.get(row!.externalInstanceId.split(":").at(-1)!)?.machine).toEqual({
    templateSuffix: "-lg",
  });
  await terminateAll(userId);

  // A short or old name is billed as the machine it stands for.
  for (const machine of ["linux", "standard"]) {
    const { id } = await caller(userId).create({ name: machine, lifetimeMinutes: 5, machine });
    const [named] = await db
      .select({ key: machineProfile.key })
      .from(workspace)
      .innerJoin(machineProfile, eq(workspace.machineProfileId, machineProfile.id))
      .where(eq(workspace.id, id));
    expect(named!.key).toBe("medium");
    await terminateAll(userId);
  }

  machineAccess = "smallest";
  try {
    await expect(
      caller(userId).create({ name: "denied", lifetimeMinutes: 5, machine: "cpu-large" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("small") });
    // `linux` is this plan's default, not the provider's larger one.
    for (const machine of ["linux", "standard"]) {
      const { id } = await caller(userId).create({ name: machine, lifetimeMinutes: 5, machine });
      const [named] = await db
        .select({ key: machineProfile.key })
        .from(workspace)
        .innerJoin(machineProfile, eq(workspace.machineProfileId, machineProfile.id))
        .where(eq(workspace.id, id));
      expect(named!.key).toBe("small");
      await terminateAll(userId);
    }
  } finally {
    machineAccess = "any";
  }
  await expect(
    caller(userId).create({ name: "unknown", lifetimeMinutes: 5, machine: "huge" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

integration(
  "a resume webhook that arrives during the resume leaves the sandbox running",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "resume-race", lifetimeMinutes: 5 });
    const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    const providerId = row!.externalInstanceId.split(":").at(-1)!;
    await e2bWebhook(providerId, "paused");
    duringResume = async (id) => {
      expect((await e2bWebhook(id, "resumed")).updated).toHaveLength(1);
    };
    try {
      const restarted = await workspaceRouter
        .createCaller({ session: { user: { id: userId } } } as unknown as Context)
        .restartWorkspace({ workspaceId: sandbox.id });
      expect(restarted.status).toBe("running");
    } finally {
      duringResume = undefined;
    }
    expect((await caller(userId).get({ sandboxId: sandbox.id })).status).toBe("running");
    const open = await db
      .select()
      .from(usageSession)
      .where(eq(usageSession.workspaceId, sandbox.id));
    expect(open.filter((session) => !session.stoppedAt)).toHaveLength(1);
  },
);

integration("parallel resumes of a paused sandbox join one restart", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "parallel-resume", lifetimeMinutes: 5 });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  const providerId = row!.externalInstanceId.split(":").at(-1)!;
  await e2bWebhook(providerId, "paused");
  let resumes = 0;
  duringResume = async () => {
    resumes++;
    await new Promise((resolve) => setTimeout(resolve, 200));
  };
  try {
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    const results = await Promise.all(
      [1, 2, 3].map(() => workspaces.restartWorkspace({ workspaceId: sandbox.id })),
    );
    for (const result of results) expect(["running", "pending"]).toContain(result.status);
  } finally {
    duringResume = undefined;
  }
  expect(resumes).toBe(1);
  // E2B reports the resume by webhook.
  await e2bWebhook(providerId, "resumed");
  expect((await caller(userId).get({ sandboxId: sandbox.id })).status).toBe("running");
});

integration(
  "manual restart and auto-connect report the same disk recovery requirement",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "disk-recovery", lifetimeMinutes: 5 });
    const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    const providerId = row!.externalInstanceId.split(":").at(-1)!;
    await e2bWebhook(providerId, "paused");
    duringResume = async () => {
      throw new SandboxProviderError("disk_resume_required", "Restart from disk.");
    };
    try {
      const workspaces = workspaceRouter.createCaller({
        session: { user: { id: userId } },
      } as unknown as Context);
      const expected = {
        code: "CONFLICT",
        workspaceLifecycleCode: "WORKSPACE_DISK_RESUME_REQUIRED",
      };
      await expect(workspaces.ensureRunning({ workspaceId: sandbox.id })).rejects.toMatchObject(
        expected,
      );
      await expect(workspaces.restartWorkspace({ workspaceId: sandbox.id })).rejects.toMatchObject(
        expected,
      );
      const [current] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
      expect(current).toMatchObject({ status: "paused", operationLeaseUntil: null });
    } finally {
      duringResume = undefined;
    }
  },
);

integration.each(["resume", "resume script"] as const)(
  "a failed %s that may have left the machine running keeps the sandbox tracked until it stops",
  async (failure) => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "failed-resume", lifetimeMinutes: 5 });
    const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
    await e2bWebhook(row!.externalInstanceId.split(":").at(-1)!, "paused");
    await db
      .update(workspace)
      .set({ lastActiveAt: new Date(Date.now() - 24 * 60 * 60_000) })
      .where(eq(workspace.id, sandbox.id));
    if (failure === "resume")
      duringResume = async () => {
        const error = new SandboxProviderError("provider", "The start got no answer.");
        error.mayBeRunning = true;
        throw error;
      };
    else failResumeScripts = failPauses = true;
    const openSessions = async () =>
      (await db.select().from(usageSession).where(eq(usageSession.workspaceId, sandbox.id))).filter(
        (session) => !session.stoppedAt,
      );
    try {
      await expect(
        workspaceRouter
          .createCaller({ session: { user: { id: userId } } } as unknown as Context)
          .restartWorkspace({ workspaceId: sandbox.id }),
      ).rejects.toThrow();
    } finally {
      duringResume = undefined;
      failResumeScripts = failPauses = false;
    }
    const current = async () =>
      (await db.select().from(workspace).where(eq(workspace.id, sandbox.id)))[0];
    expect(await current()).toMatchObject({
      status: "running",
      pausedAt: null,
      operationLeaseUntil: null,
    });
    expect(await openSessions()).toHaveLength(1);

    // The worker's next idle pass stops it.
    expect((await internal().getIdleWorkspaces()).map(({ id }) => id)).toContain(sandbox.id);
    await internal().pauseWorkspaceInternal({ workspaceId: sandbox.id, stopSource: "idle" });
    expect((await current())!.status).toBe("paused");
    expect(await openSessions()).toHaveLength(0);
  },
);

integration("a sandbox the provider made but couldn't delete is queued for cleanup", async () => {
  await terminateAll(userId);
  const leftover = `fake-${randomUUID()}`;
  leftoverOnCreate = leftover;
  try {
    await expect(caller(userId).create({ name: "leftover", lifetimeMinutes: 5 })).rejects.toThrow();
  } finally {
    leftoverOnCreate = undefined;
  }
  const [row] = await db
    .select()
    .from(workspace)
    .where(eq(workspace.externalInstanceId, `sandbox:e2b:${leftover}`));
  expect(row!.status).toBe("terminated");
  await internal().retryWorkspaceTerminations();
  expect(destroyed).toContain(leftover);
  const [after] = await db.select().from(workspace).where(eq(workspace.id, row!.id));
  expect(after!.externalInstanceId).toBe("");
});

integration(
  "a leftover from a failed create outlives a cleanup that started before it",
  async () => {
    await terminateAll(userId);
    const leftover = `fake-${randomUUID()}`;
    let workspaceId = "";
    let earlierGeneration = "";
    leftoverOnCreate = leftover;
    // A cleanup claims the queue entry while the handle is still empty.
    beforeLeftover = async (id) => {
      workspaceId = id;
      const [claimed] = await db
        .insert(workspaceTermination)
        .values({ workspaceId: id })
        .returning();
      earlierGeneration = claimed!.generation;
    };
    try {
      await expect(caller(userId).create({ name: "late", lifetimeMinutes: 5 })).rejects.toThrow();
    } finally {
      leftoverOnCreate = undefined;
      beforeLeftover = undefined;
    }
    // That cleanup finishes: it had no handle to delete, and removes only its own generation.
    await db
      .delete(workspaceTermination)
      .where(
        and(
          eq(workspaceTermination.workspaceId, workspaceId),
          eq(workspaceTermination.generation, earlierGeneration),
        ),
      );
    const queued = await db
      .select()
      .from(workspaceTermination)
      .where(eq(workspaceTermination.workspaceId, workspaceId));
    expect(queued).toHaveLength(1);
    await internal().retryWorkspaceTerminations();
    expect(destroyed).toContain(leftover);
  },
);

integration(
  "a pending restart is its owner's while the lease is held, then the provider's",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "leased", lifetimeMinutes: 5 });
    const restarting = (operationLeaseUntil: Date) =>
      db
        .update(workspace)
        .set({ status: "pending", upstreamUrl: "https://agent.test", operationLeaseUntil })
        .where(eq(workspace.id, sandbox.id));
    const access = () =>
      workspaceRouter
        .createCaller({ session: { user: { id: userId } } } as unknown as Context)
        .getRuntimeAccess({ workspaceId: sandbox.id });
    const status = async () =>
      (await db.select().from(workspace).where(eq(workspace.id, sandbox.id)))[0]!.status;

    // The provider already reports the machine running; the restart hasn't settled yet.
    await restarting(new Date(Date.now() + 60_000));
    await access();
    expect(await status()).toBe("pending");
    // Its owner died: the lease lapsed without renewal.
    await restarting(new Date(Date.now() - 1_000));
    await access();
    expect(await status()).toBe("running");
  },
);

integration("an operation releases its lease, but never one a later owner holds", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "lease", lifetimeMinutes: 5 });
  const lease = async () =>
    (await db.select().from(workspace).where(eq(workspace.id, sandbox.id)))[0]!.operationLeaseUntil;
  await holdWorkspaceOperation(sandbox.id, async () => {
    expect((await lease())!.getTime()).toBeGreaterThan(Date.now());
  });
  expect(await lease()).toBeNull();
  const later = new Date(Date.now() + 90_000);
  await holdWorkspaceOperation(sandbox.id, async () => {
    await db
      .update(workspace)
      .set({ operationLeaseUntil: later })
      .where(eq(workspace.id, sandbox.id));
  });
  expect(await lease()).toEqual(later);
});

integration("runtime access never publishes a restart another call has claimed", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "claimed", lifetimeMinutes: 5 });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  await e2bWebhook(row!.externalInstanceId.split(":").at(-1)!, "paused");
  // A restart claims it while runtime access asks the provider, which already says running.
  duringInfo = async () => {
    await db
      .update(workspace)
      .set({ status: "pending", updatedAt: new Date() })
      .where(eq(workspace.id, sandbox.id));
  };
  try {
    await workspaceRouter
      .createCaller({ session: { user: { id: userId } } } as unknown as Context)
      .getRuntimeAccess({ workspaceId: sandbox.id });
  } finally {
    duringInfo = undefined;
  }
  const [after] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  expect(after!.status).toBe("pending");
});

integration("the status sweep finds an always-on sandbox the provider paused", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "always-on-sweep", lifetimeMinutes: 5 });
  const [row] = await db
    .update(workspace)
    .set({ alwaysOn: true, updatedAt: new Date(Date.now() - 60 * 60_000) })
    .where(eq(workspace.id, sandbox.id))
    .returning();
  providerStates.set(row!.externalInstanceId.split(":").at(-1)!, "paused");
  expect((await internal().settleProviderPausedWorkspaces()).paused).toBe(1);
  const [after] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  expect(after!.status).toBe("paused");
});

integration("an idle pause of a sandbox the provider lost terminates it", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({ name: "lost", lifetimeMinutes: 5 });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  const providerId = row!.externalInstanceId.split(":").at(-1)!;
  providerStates.set(providerId, "terminated");
  failPauses = true;
  try {
    await internal().pauseWorkspaceInternal({ workspaceId: sandbox.id, stopSource: "idle" });
  } finally {
    failPauses = false;
  }
  const [after] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  expect(after!.status).toBe("terminated");
  expect(after!.externalInstanceId).toBe("");
  const sessions = await db
    .select()
    .from(usageSession)
    .where(eq(usageSession.workspaceId, sandbox.id));
  expect(sessions.filter((session) => !session.stoppedAt)).toHaveLength(0);
});

integration("#5 a signed Boat archive webhook pauses a Boat sandbox", async () => {
  await terminateAll(userId);
  const sandbox = await caller(userId).create({
    provider: "boat",
    name: "boat-webhook",
    lifetimeMinutes: 5,
  });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
  expect(row!.externalInstanceId).toStartWith("sandbox:boat:");
  const boxId = row!.externalInstanceId.split(":").at(-1)!;
  const event = {
    id: randomUUID(),
    type: "box.archived",
    createdAt: new Date(Date.now() + 1_000).toISOString(),
    data: { box: { id: boxId } },
  };
  const rawBody = JSON.stringify(event);
  const delivery = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v1=${createHmac("sha256", WEBHOOK_SECRET).update(`${delivery}.${timestamp}.${rawBody}`).digest("hex")}`;
  const result = await internal().processBoatWebhook({
    ...event,
    rawBody,
    delivery,
    timestamp,
    signature,
  } as never);
  expect((result as { updated: unknown[] }).updated).toHaveLength(1);
  expect((await caller(userId).get({ sandboxId: sandbox.id })).status).toBe("paused");
});

/** Delivers a Daytona error webhook signed per Standard Webhooks, as the listener does. */
async function daytonaErrorWebhook(sandboxId: string) {
  const rawBody = JSON.stringify({
    event: "sandbox.state.updated",
    id: sandboxId,
    newState: "error",
    errorReason: "Sandbox failed",
    updatedAt: new Date(Date.now() + 1_000).toISOString(),
  });
  const webhookId = `msg_${randomUUID()}`;
  const webhookTimestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(WEBHOOK_SECRET, "base64");
  const webhookSignature = `v1,${createHmac("sha256", key).update(`${webhookId}.${webhookTimestamp}.${rawBody}`).digest("base64")}`;
  return (await internal().processDaytonaWebhook({
    rawBody,
    webhookId,
    webhookTimestamp,
    webhookSignature,
  } as never)) as { updated: { id: string; status: string }[] };
}

integration(
  "a Daytona error webhook asks the provider: a running sandbox stays, a stop keeps its reason",
  async () => {
    await terminateAll(userId);
    const [daytona] = await db
      .select({ id: cloudProvider.id })
      .from(cloudProvider)
      .where(eq(cloudProvider.providerKey, "daytona"));
    const [recovered, crashed] = await Promise.all(
      ["daytona-recovered", "daytona-crashed"].map(async (name) => {
        const sandbox = await caller(userId).create({ name, lifetimeMinutes: 5 });
        const [row] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
        const providerId = row!.externalInstanceId.split(":").at(-1)!;
        await db
          .update(workspace)
          .set({
            cloudProviderId: daytona!.id,
            externalInstanceId: `sandbox:daytona:${providerId}`,
          })
          .where(eq(workspace.id, sandbox.id));
        return { id: sandbox.id, providerId };
      }),
    );
    const stopReasonOf = async (id: string) =>
      (
        await db
          .select({ status: workspace.status, stopReason: workspace.stopReason })
          .from(workspace)
          .where(eq(workspace.id, id))
      )[0];

    // The provider says it runs again, so the error is stale.
    expect((await daytonaErrorWebhook(recovered!.providerId)).updated).toHaveLength(0);
    expect(await stopReasonOf(recovered!.id)).toEqual({ status: "running", stopReason: null });

    // The provider's own reason beats the event's generic error.
    providerStates.set(crashed!.providerId, "paused");
    providerStopped.set(crashed!.providerId, { reason: "oom", detail: "OOMKilled" });
    try {
      const result = await daytonaErrorWebhook(crashed!.providerId);
      expect(result.updated.map((row) => [row.id, row.status])).toEqual([[crashed!.id, "paused"]]);
    } finally {
      providerStopped.delete(crashed!.providerId);
    }
    expect(await stopReasonOf(crashed!.id)).toEqual({ status: "paused", stopReason: "oom" });
  },
);

/** Delivers an InstaBox lifecycle webhook signed per Standard Webhooks, as the listener does. */
async function instaboxWebhook(
  type: string,
  sandboxId: string,
  createdAt: Date,
  secret = WEBHOOK_SECRET,
) {
  const event = {
    id: randomUUID(),
    type,
    createdAt: createdAt.toISOString(),
    data: { sandbox: { id: sandboxId } },
  };
  const rawBody = JSON.stringify(event);
  const webhookId = `msg_${randomUUID()}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = `v1,${createHmac("sha256", secret).update(`${webhookId}.${timestamp}.${rawBody}`).digest("base64")}`;
  return (await internal().processInstaboxWebhook({
    ...event,
    rawBody,
    webhookId,
    timestamp,
    signature,
  } as never)) as { updated: { id: string; status: string }[] };
}

integration("#5 signed InstaBox lifecycle webhooks settle InstaBox sandboxes", async () => {
  await terminateAll(userId);
  const [windows, mac] = await Promise.all(
    ["instabox-win", "instabox-mac"].map((name) =>
      caller(userId).create({ provider: "instabox", name, lifetimeMinutes: 5 }),
    ),
  );
  // Windows and Mac sandboxes keep a platform prefix on the ID InstaBox reports in events.
  await db
    .update(workspace)
    .set({ externalInstanceId: "sandbox:instabox:win-ib-windows" })
    .where(eq(workspace.id, windows!.id));
  await db
    .update(workspace)
    .set({ externalInstanceId: "sandbox:instabox:mac-ib-mac" })
    .where(eq(workspace.id, mac!.id));
  const later = new Date(Date.now() + 1_000);
  const statusOf = async (id: string) => (await caller(userId).get({ sandboxId: id })).status;

  await expect(
    instaboxWebhook("sandbox.suspended", "ib-windows", later, "wrong-secret"),
  ).rejects.toThrow(/signature verification failed/);
  expect(await statusOf(windows!.id)).toBe("running");

  // A retried delivery of an event that predates the sandbox's activity changes nothing.
  const stale = await instaboxWebhook(
    "sandbox.suspended",
    "ib-windows",
    new Date(Date.now() - 3_600_000),
  );
  expect(stale.updated).toHaveLength(0);
  expect(await statusOf(windows!.id)).toBe("running");

  const suspended = await instaboxWebhook("sandbox.suspended", "ib-windows", later);
  expect(suspended.updated.map((row) => [row.id, row.status])).toEqual([[windows!.id, "paused"]]);
  expect(await statusOf(windows!.id)).toBe("paused");
  const sessions = await db
    .select()
    .from(usageSession)
    .where(eq(usageSession.workspaceId, windows!.id));
  expect(sessions.filter((session) => !session.stoppedAt)).toHaveLength(0);

  // A delayed error event stops metering at the provider event timestamp and records "error".
  const erroredBox = await caller(userId).create({
    provider: "instabox",
    name: "instabox-err",
    lifetimeMinutes: 5,
  });
  const startedTenMinAgo = new Date(Date.now() - 10 * 60_000);
  const erroredFiveMinAgo = new Date(Date.now() - 5 * 60_000);
  await db
    .update(workspace)
    .set({
      externalInstanceId: "sandbox:instabox:ib-err",
      startedAt: startedTenMinAgo,
      lastActiveAt: startedTenMinAgo,
    })
    .where(eq(workspace.id, erroredBox.id));
  await db
    .update(usageSession)
    .set({ startedAt: startedTenMinAgo })
    .where(eq(usageSession.workspaceId, erroredBox.id));
  const errored = await instaboxWebhook("sandbox.error", "ib-err", erroredFiveMinAgo);
  expect(errored.updated.map((row) => [row.id, row.status])).toEqual([
    [erroredBox.id, "terminated"],
  ]);
  const [errWorkspace] = await db
    .select({ stopReason: workspace.stopReason })
    .from(workspace)
    .where(eq(workspace.id, erroredBox.id));
  expect(errWorkspace?.stopReason).toBe("error");
  const [errSession] = await db
    .select()
    .from(usageSession)
    .where(eq(usageSession.workspaceId, erroredBox.id));
  expect(errSession?.stopSource).toBe("error");
  expect(
    Math.abs((errSession?.stoppedAt?.getTime() ?? 0) - erroredFiveMinAgo.getTime()),
  ).toBeLessThan(1_000);
  expect(errSession?.durationMinutes).toBe(5);

  // Deletion settles paused and running sandboxes alike and drops the provider handle.
  for (const [sandbox, sandboxId] of [
    [windows!, "ib-windows"],
    [mac!, "ib-mac"],
  ] as const) {
    const deleted = await instaboxWebhook("sandbox.deleted", sandboxId, later);
    expect(deleted.updated.map((row) => [row.id, row.status])).toEqual([
      [sandbox.id, "terminated"],
    ]);
    expect(await handleOf(sandbox.id)).toBe("");
  }
});

integration(
  "#5 a delayed InstaBox deletion terminates despite newer activity, and while pending",
  async () => {
    await terminateAll(userId);
    const [active, starting] = await Promise.all(
      ["instabox-active", "instabox-pending"].map((name) =>
        caller(userId).create({ provider: "instabox", name, lifetimeMinutes: 5 }),
      ),
    );
    // The user worked in the sandbox after InstaBox deleted it; the delivery arrives late.
    const deletedAt = new Date(Date.now() - 60_000);
    await db
      .update(workspace)
      .set({ externalInstanceId: "sandbox:instabox:ib-active", lastActiveAt: new Date() })
      .where(eq(workspace.id, active!.id));
    await db
      .update(workspace)
      .set({
        externalInstanceId: "sandbox:instabox:ib-pending",
        status: "pending",
        lastActiveAt: new Date(),
      })
      .where(eq(workspace.id, starting!.id));

    for (const [sandbox, sandboxId] of [
      [active!, "ib-active"],
      [starting!, "ib-pending"],
    ] as const) {
      const deleted = await instaboxWebhook("sandbox.deleted", sandboxId, deletedAt);
      expect(deleted.updated.map((row) => [row.id, row.status])).toEqual([
        [sandbox.id, "terminated"],
      ]);
      expect(await handleOf(sandbox.id)).toBe("");
      const sessions = await db
        .select()
        .from(usageSession)
        .where(eq(usageSession.workspaceId, sandbox.id));
      expect(sessions.filter((session) => !session.stoppedAt)).toHaveLength(0);
    }
  },
);

integration("#6 concurrent creates cannot exceed the plan's workspace limit", async () => {
  await terminateAll(userId);
  workspaceLimit = 1;
  try {
    const results = await Promise.allSettled(
      [1, 2, 3].map((index) =>
        caller(userId).create({ name: `race-${index}`, lifetimeMinutes: 5 }),
      ),
    );
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  } finally {
    workspaceLimit = 2;
    await terminateAll(userId);
  }
});

integration("paused sandboxes don't count, but resuming one checks the running limit", async () => {
  await terminateAll(userId);
  workspaceLimit = 1;
  try {
    const first = await caller(userId).create({ name: "paused-first", lifetimeMinutes: 5 });
    const [row] = await db.select().from(workspace).where(eq(workspace.id, first.id));
    await e2bWebhook(row!.externalInstanceId.split(":").at(-1)!, "paused");
    // The paused one doesn't count, so another can start.
    await caller(userId).create({ name: "running-second", lifetimeMinutes: 5 });
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    await expect(workspaces.restartWorkspace({ workspaceId: first.id })).rejects.toThrow(
      /You have 1 sandbox running/,
    );
    expect((await caller(userId).get({ sandboxId: first.id })).status).toBe("paused");
  } finally {
    workspaceLimit = 2;
    await terminateAll(userId);
  }
});

const handleOf = async (id: string) =>
  (await db.select().from(workspace).where(eq(workspace.id, id)))[0]!.externalInstanceId;

integration(
  "#4 reconcile never clears a provider handle on the provider's word alone",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "reconcile", lifetimeMinutes: 5 });
    const handle = await handleOf(sandbox.id);
    providerStates.set(handle.split(":").at(-1)!, "terminated");
    const seen = await caller(userId).get({ sandboxId: sandbox.id });
    // Billing stops, but deletion is only recorded once cleanup confirms it.
    expect(seen.status).toBe("terminated");
    expect(seen.deleted).toBe(false);
    expect(await handleOf(sandbox.id)).toBe(handle);
    expect(
      await db
        .select()
        .from(workspaceTermination)
        .where(eq(workspaceTermination.workspaceId, sandbox.id)),
    ).toHaveLength(1);
  },
);

integration(
  "#5 terminate reports deletion only after the provider confirms it",
  async () => {
    await terminateAll(userId);
    const sandbox = await caller(userId).create({ name: "confirm", lifetimeMinutes: 5 });
    acceptOnlyDestroys = true;
    try {
      await expect(caller(userId).terminate({ sandboxId: sandbox.id })).rejects.toThrow();
      expect((await caller(userId).get({ sandboxId: sandbox.id })).deleted).toBe(false);
      expect(await handleOf(sandbox.id)).not.toBe("");
      expect(
        await db
          .select()
          .from(workspaceTermination)
          .where(eq(workspaceTermination.workspaceId, sandbox.id)),
      ).toHaveLength(1);
    } finally {
      acceptOnlyDestroys = false;
    }
    // Once the provider reports it gone, a retry confirms and completes cleanup.
    providerStates.set((await handleOf(sandbox.id)).split(":").at(-1)!, "terminated");
    expect(await caller(userId).terminate({ sandboxId: sandbox.id })).toMatchObject({
      deleted: true,
    });
    expect(await handleOf(sandbox.id)).toBe("");
  },
  60_000,
);

integration(
  "snapshots are limited per plan, owned by their user, and start new sandboxes",
  async () => {
    const previousLimit = workspaceLimit;
    workspaceLimit = 10;
    try {
      const sandbox = await caller(userId).create({ name: "snap", lifetimeMinutes: 30 });

      snapshotLimit = 0;
      await expect(
        caller(userId).saveSnapshot({ sandboxId: sandbox.id, label: "deps" }),
      ).rejects.toThrow("doesn't include sandbox snapshots");

      // Parallel saves can't pass the limit.
      snapshotLimit = 2;
      const results = await Promise.allSettled(
        ["a", "b", "c"].map((label) =>
          caller(userId).saveSnapshot({ sandboxId: sandbox.id, label }),
        ),
      );
      expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(2);
      const refused = results.find(
        (result) => result.status === "rejected",
      ) as PromiseRejectedResult;
      expect(String(refused.reason)).toContain("plan limit of 2 snapshots");
      // Provider names come from Gitterm's ids, never from the caller's label.
      expect(savedSnapshots.every((name) => /^gitterm-[0-9a-f-]{36}$/.test(name))).toBe(true);

      const listed = await caller(userId).snapshots();
      expect(listed).toHaveLength(2);
      expect(await caller(otherId).snapshots()).toEqual([]);
      await expect(caller(otherId).deleteSnapshot({ snapshotId: listed[0]!.id })).rejects.toThrow(
        "Snapshot not found",
      );
      await expect(
        caller(otherId).create({ lifetimeMinutes: 5, snapshotId: listed[0]!.id }),
      ).rejects.toThrow("Snapshot not found");
      // The snapshot is read early, but a provider the plan can't use is still reported first.
      providerKeys = [];
      try {
        await expect(
          caller(userId).create({ provider: "e2b", lifetimeMinutes: 5, snapshotId: randomUUID() }),
        ).rejects.toThrow("Your plan cannot use e2b compute");
      } finally {
        providerKeys = null;
      }

      // A new sandbox starts from it, at the size it was saved at.
      const [source] = await db.select().from(workspace).where(eq(workspace.id, sandbox.id));
      const fromSnapshot = await caller(userId).create({
        lifetimeMinutes: 5,
        snapshotId: listed[0]!.id,
      });
      expect(fromSnapshot.machineProfileId).toBe(source!.machineProfileId);
      const [started] = await db.select().from(workspace).where(eq(workspace.id, fromSnapshot.id));
      const providerId = started!.externalInstanceId.slice("sandbox:e2b:".length);
      expect(requested.get(providerId)?.snapshot).toBe(`e2b-gitterm-${listed[0]!.id}`);
      // The sandbox remembers its snapshot, so the dashboard can show where it came from.
      expect(started!.snapshotId).toBe(listed[0]!.id);

      await db
        .update(machineProfile)
        .set({ isEnabled: false })
        .where(eq(machineProfile.id, source!.machineProfileId!));
      try {
        await expect(
          caller(userId).create({ lifetimeMinutes: 5, snapshotId: listed[0]!.id }),
        ).rejects.toThrow("saved at a size your plan can no longer use");
      } finally {
        await db
          .update(machineProfile)
          .set({ isEnabled: true })
          .where(eq(machineProfile.id, source!.machineProfileId!));
      }

      // Deleting removes it at the provider and frees the slot; a failed save takes none.
      await caller(userId).deleteSnapshot({ snapshotId: listed[0]!.id });
      expect(deletedSnapshots).toEqual([`e2b-gitterm-${listed[0]!.id}`]);
      const [afterDelete] = await db
        .select({ snapshotId: workspace.snapshotId })
        .from(workspace)
        .where(eq(workspace.id, fromSnapshot.id));
      expect(afterDelete!.snapshotId).toBeNull();
      failSnapshots = true;
      await expect(
        caller(userId).saveSnapshot({ sandboxId: sandbox.id, label: "x" }),
      ).rejects.toThrow("E2B failed to snapshot");
      failSnapshots = false;
      await caller(userId).saveSnapshot({ sandboxId: sandbox.id, label: "d" });
      expect(await caller(userId).snapshots()).toHaveLength(2);

      for (const id of [sandbox.id, fromSnapshot.id])
        await caller(userId).terminate({ sandboxId: id });
    } finally {
      snapshotLimit = null;
      failSnapshots = false;
      workspaceLimit = previousLimit;
    }
  },
);

integration(
  "a cloud workspace is kept as its repository's snapshot when it is deleted, one per repository",
  async () => {
    const { image, agentType } = await import("@gitterm/db/schema/cloud");
    const { findProjectSnapshot } = await import("../service/project-snapshot");
    const terminated = () => destroyed.filter((id) => id.startsWith("machine-"));
    const [e2b] = await db.select().from(cloudProvider).where(eq(cloudProvider.providerKey, "e2b"));
    const [opencode] = await db
      .select({ id: image.id })
      .from(image)
      .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
      .where(eq(agentType.key, "opencode"));
    const repositoryUrl = `https://github.com/acme/app-${randomUUID().slice(0, 8)}`;
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    const cloudWorkspace = async (machine: string) => {
      const id = randomUUID();
      await db.insert(workspace).values({
        id,
        userId,
        externalInstanceId: `sandbox:e2b:${machine}`,
        imageId: opencode!.id,
        cloudProviderId: e2b!.id,
        repositoryUrl,
        domain: "",
        status: "running",
        startedAt: new Date(),
        updatedAt: new Date(),
      });
      return id;
    };
    const kept = () =>
      db
        .select()
        .from(sandboxSnapshot)
        .where(
          and(eq(sandboxSnapshot.userId, userId), eq(sandboxSnapshot.repositoryUrl, repositoryUrl)),
        );
    const status = async (id: string) =>
      (await db.select().from(workspace).where(eq(workspace.id, id)))[0]!.status;
    try {
      // A plan without snapshots: nothing is offered, and asking anyway deletes nothing.
      const first = await cloudWorkspace("machine-1");
      snapshotLimit = 0;
      expect(await workspaces.projectSnapshot({ workspaceId: first })).toEqual({
        available: false,
        reason: "plan",
        existing: null,
      });
      await expect(
        workspaces.deleteWorkspace({ workspaceId: first, saveSnapshot: true }),
      ).rejects.toThrow(/plan doesn't include snapshots/);
      expect(await status(first)).toBe("running");

      // With room for one more: the workspace is prepared, saved, then deleted.
      const others = await db
        .select({ id: sandboxSnapshot.id })
        .from(sandboxSnapshot)
        .where(eq(sandboxSnapshot.userId, userId));
      snapshotLimit = others.length + 1;
      savedSnapshots.length = 0;
      expect(await workspaces.projectSnapshot({ workspaceId: first })).toMatchObject({
        available: true,
        existing: null,
      });
      const deleted = await workspaces.deleteWorkspace({ workspaceId: first, saveSnapshot: true });
      expect(commands).toContain(`machine-1:${PREPARE_PROJECT_SNAPSHOT_COMMAND}`);
      expect(terminated()).toEqual(["machine-1"]);
      expect(await status(first)).toBe("terminated");
      const [saved] = await kept();
      expect(deleted.snapshot).toEqual({ id: saved!.id });
      expect(saved).toMatchObject({
        label: repositoryUrl.replace("https://github.com/", ""),
        imageId: opencode!.id,
        externalSnapshotId: `e2b-gitterm-${saved!.id}`,
      });

      // The next workspace for the repository finds it, on the same image only.
      const lookup = { userId, repositoryUrl, cloudProviderId: e2b!.id };
      expect((await findProjectSnapshot({ ...lookup, imageId: opencode!.id }))?.id).toBe(saved!.id);
      expect(await findProjectSnapshot({ ...lookup, imageId: randomUUID() })).toBeUndefined();
      expect(await findProjectSnapshot({ ...lookup, userId: otherId })).toBeUndefined();
      // It is a whole workspace, so a sandbox cannot start from it.
      await expect(
        caller(userId).create({ name: "from-project", lifetimeMinutes: 30, snapshotId: saved!.id }),
      ).rejects.toThrow(/cloud workspace snapshot/);

      // Keeping it again replaces it, even at the plan limit: still one, the older one gone.
      const second = await cloudWorkspace("machine-2");
      expect(await workspaces.projectSnapshot({ workspaceId: second })).toMatchObject({
        available: true,
        existing: { id: saved!.id },
      });
      deletedSnapshots.length = 0;
      await workspaces.deleteWorkspace({ workspaceId: second, saveSnapshot: true });
      const after = await kept();
      expect(after.map((row) => row.id)).not.toContain(saved!.id);
      expect(after).toHaveLength(1);
      expect(deletedSnapshots).toEqual([saved!.externalSnapshotId!]);

      // A provider that refuses the save leaves the workspace and the kept snapshot alone.
      const third = await cloudWorkspace("machine-3");
      failSnapshots = true;
      await expect(
        workspaces.deleteWorkspace({ workspaceId: third, saveSnapshot: true }),
      ).rejects.toThrow(/E2B failed to snapshot/);
      expect(await status(third)).toBe("running");
      expect((await kept()).map((row) => row.id)).toEqual(after.map((row) => row.id));
      // Deleting without a snapshot still works.
      failSnapshots = false;
      expect((await workspaces.deleteWorkspace({ workspaceId: third })).snapshot).toBeNull();
      expect(await status(third)).toBe("terminated");
    } finally {
      failSnapshots = false;
      snapshotLimit = null;
      await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.repositoryUrl, repositoryUrl));
    }
  },
);

integration(
  "two workspaces of one repository saved at once both finish, and one snapshot is kept",
  async () => {
    const { image, agentType } = await import("@gitterm/db/schema/cloud");
    const [e2b] = await db.select().from(cloudProvider).where(eq(cloudProvider.providerKey, "e2b"));
    const [opencode] = await db
      .select({ id: image.id })
      .from(image)
      .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
      .where(eq(agentType.key, "opencode"));
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    // The provider may finish either save first.
    for (const finishesFirst of ["started-first", "started-second"]) {
      const repositoryUrl = `https://github.com/acme/both-${randomUUID().slice(0, 8)}`;
      const saving = new Map<string, PromiseWithResolvers<void>>();
      const reached = new Map<string, PromiseWithResolvers<void>>();
      for (const machine of ["started-first", "started-second"]) {
        saving.set(machine, Promise.withResolvers());
        reached.set(machine, Promise.withResolvers());
      }
      duringSnapshot = async (machine) => {
        reached.get(machine)!.resolve();
        await saving.get(machine)!.promise;
      };
      savedSnapshots.length = 0;
      deletedSnapshots.length = 0;
      try {
        const deletions = new Map<string, Promise<{ snapshot: { id: string } | null }>>();
        for (const machine of saving.keys()) {
          const id = randomUUID();
          await db.insert(workspace).values({
            id,
            userId,
            externalInstanceId: `sandbox:e2b:${machine}`,
            imageId: opencode!.id,
            cloudProviderId: e2b!.id,
            repositoryUrl,
            domain: "",
            status: "running",
            startedAt: new Date(),
            updatedAt: new Date(),
          });
          deletions.set(
            machine,
            workspaces.deleteWorkspace({ workspaceId: id, saveSnapshot: true }),
          );
          await reached.get(machine)!.promise;
        }
        const finishesLast = [...saving.keys()].find((machine) => machine !== finishesFirst)!;
        saving.get(finishesFirst)!.resolve();
        await deletions.get(finishesFirst);
        saving.get(finishesLast)!.resolve();
        const last = await deletions.get(finishesLast)!;

        const kept = await db
          .select()
          .from(sandboxSnapshot)
          .where(eq(sandboxSnapshot.repositoryUrl, repositoryUrl));
        expect(kept).toHaveLength(1);
        expect(last.snapshot).toEqual({ id: kept[0]!.id });
        // The provider holds that one and nothing else.
        const held = savedSnapshots
          .map((name) => `e2b-${name}`)
          .filter((id) => !deletedSnapshots.includes(id));
        expect(savedSnapshots).toHaveLength(2);
        expect(held).toEqual([kept[0]!.externalSnapshotId!]);
        const rows = await db
          .select({ status: workspace.status })
          .from(workspace)
          .where(eq(workspace.repositoryUrl, repositoryUrl));
        expect(rows.map((row) => row.status)).toEqual(["terminated", "terminated"]);
      } finally {
        duringSnapshot = undefined;
        await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.repositoryUrl, repositoryUrl));
      }
    }
  },
);

integration(
  "a workspace on the user's own account keeps its project snapshot there, outside the plan",
  async () => {
    const { image, agentType } = await import("@gitterm/db/schema/cloud");
    const { findProjectSnapshot } = await import("../service/project-snapshot");
    const [connection] = await db
      .insert(sandboxProviderConnection)
      .values({ userId, providerKey: "boat", status: "connected" })
      .returning();
    const [boat] = await db
      .select()
      .from(cloudProvider)
      .where(eq(cloudProvider.providerKey, "boat"));
    const [opencode] = await db
      .select({ id: image.id })
      .from(image)
      .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
      .where(eq(agentType.key, "opencode"));
    const repositoryUrl = `https://github.com/acme/own-${randomUUID().slice(0, 8)}`;
    const workspaces = workspaceRouter.createCaller({
      session: { user: { id: userId } },
    } as unknown as Context);
    const id = randomUUID();
    await db.insert(workspace).values({
      id,
      userId,
      externalInstanceId: `sandbox:boat:own-machine-${id}`,
      imageId: opencode!.id,
      cloudProviderId: boat!.id,
      repositoryUrl,
      providerConnectionId: connection!.id,
      domain: "",
      status: "running",
      startedAt: new Date(),
      updatedAt: new Date(),
    });
    try {
      // A plan without snapshots doesn't stop a snapshot kept in the user's own account.
      snapshotLimit = 0;
      expect(await workspaces.projectSnapshot({ workspaceId: id })).toMatchObject({
        available: true,
      });
      const deleted = await workspaces.deleteWorkspace({ workspaceId: id, saveSnapshot: true });
      const [saved] = await db
        .select()
        .from(sandboxSnapshot)
        .where(eq(sandboxSnapshot.id, deleted.snapshot!.id));
      expect(saved!.providerConnectionId).toBe(connection!.id);

      // Only a workspace on the same account starts from it.
      const lookup = { userId, repositoryUrl, cloudProviderId: boat!.id, imageId: opencode!.id };
      expect(
        (await findProjectSnapshot({ ...lookup, providerConnectionId: connection!.id }))?.id,
      ).toBe(saved!.id);
      expect(await findProjectSnapshot({ ...lookup, providerConnectionId: null })).toBeUndefined();
    } finally {
      snapshotLimit = null;
      await db.delete(sandboxSnapshot).where(eq(sandboxSnapshot.repositoryUrl, repositoryUrl));
      await db
        .delete(sandboxProviderConnection)
        .where(eq(sandboxProviderConnection.id, connection!.id));
    }
  },
);

integration("Gitterm's own sandboxes are the default where the plan may use them", async () => {
  await terminateAll(userId);
  const [gitterm] = await db
    .insert(cloudProvider)
    .values({ name: "Gitterm (test)", providerKey: "gitterm", isEnabled: true, isSandbox: true })
    .returning();
  try {
    // E2B is the preferred provider, and still comes second.
    expect((await caller(userId).providers()).default).toBe("gitterm");
    const own = await caller(userId).create({ lifetimeMinutes: 5 });
    expect(own.provider).toBe("gitterm");
    await caller(userId).terminate({ sandboxId: own.id });
    providerKeys = ["e2b"];
    const other = await caller(userId).create({ lifetimeMinutes: 5 });
    expect(other.provider).toBe("e2b");
  } finally {
    providerKeys = null;
    await terminateAll(userId);
    await db.delete(workspace).where(eq(workspace.cloudProviderId, gitterm!.id));
    await db.delete(cloudProvider).where(eq(cloudProvider.id, gitterm!.id));
  }
});

integration("a refused create reaches no provider and leaves no sandbox", async () => {
  await terminateAll(userId);
  const rows = () => db.$count(workspace, eq(workspace.userId, userId));
  const before = { rows: await rows(), created: created.size };
  const create = () => caller(userId).create({ provider: "e2b", lifetimeMinutes: 5 });
  try {
    // Billing's answer wins over a provider that isn't configured either.
    denyRun = "Your GitTerm credits have run out.";
    transportOverride = () => {
      throw new Error("not configured");
    };
    await expect(create()).rejects.toMatchObject({ code: "FORBIDDEN", message: denyRun });
    denyRun = undefined;
    await expect(create()).rejects.toThrow("not configured");
    transportOverride = undefined;
    workspaceLimit = 0;
    await expect(create()).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: expect.stringContaining("You have 0 sandboxes running"),
    });
    expect({ rows: await rows(), created: created.size }).toEqual(before);
  } finally {
    denyRun = undefined;
    transportOverride = undefined;
    workspaceLimit = 2;
  }
});

integration(
  "a retried create returns the same sandbox, even with billing and the provider down",
  async () => {
    await terminateAll(userId);
    workspaceLimit = 1;
    try {
      const input = { lifetimeMinutes: 5, idempotencyKey: randomUUID() };
      const first = await caller(userId).create(input);
      const made = created.size;
      transportOverride = () => {
        throw new Error("provider down");
      };
      const down = spyOn(billing, "getBilling").mockRejectedValueOnce(new Error("billing down"));
      // The queued failure is left for the next create, which has a new key.
      expect((await caller(userId).create(input)).id).toBe(first.id);
      await expect(
        caller(userId).create({ ...input, idempotencyKey: randomUUID() }),
      ).rejects.toThrow("billing down");
      expect(down).toHaveBeenCalled();
      expect(created.size).toBe(made);
    } finally {
      transportOverride = undefined;
      workspaceLimit = 2;
      await terminateAll(userId);
    }
  },
);
