import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, eq } from "@gitterm/db";
import { user } from "@gitterm/db/schema/auth";
import { agentType, cloudProvider, image } from "@gitterm/db/schema/cloud";
import { workspace } from "@gitterm/db/schema/workspace";
import type { Context } from "../../context";
import { workspaceJWT } from "../../service/auth/workspace-jwt";
import { settleWorkspaceProvisioning } from "../../service/workspace-provisioning";
import { workspaceRouter } from "./managment";
import { workspaceOperationsRouter } from "./operations";
import { sandboxRouter } from "../sandbox";

/**
 * Workspace and sandbox renaming against a disposable, migrated and seeded local database:
 *   DATABASE_URL=$URL WORKSPACE_DATABASE_TEST_URL=$URL bun test ...
 */
const testUrl = process.env.WORKSPACE_DATABASE_TEST_URL;
if (testUrl && testUrl !== process.env.DATABASE_URL)
  throw new Error("DATABASE_URL must equal the explicit disposable WORKSPACE_DATABASE_TEST_URL");
const integration = testUrl ? test : test.skip;

const userId = `rename-test-${randomUUID()}`;
const otherId = `rename-other-${randomUUID()}`;
const session = (id: string) => ({ session: { user: { id } } }) as unknown as Context;
const owner = () => workspaceRouter.createCaller(session(userId));
const sandboxes = () => sandboxRouter.createCaller(session(userId));
const agent = (
  workspaceId: string,
  scopes = ["workspace:read", "workspace:name", "workspace:sessions", "port:*"],
) =>
  workspaceOperationsRouter.createCaller({
    session: null,
    bearerToken: workspaceJWT.generateToken(workspaceId, userId, scopes, "workspace"),
  } as unknown as Context);

async function createWorkspace(
  values: Partial<typeof workspace.$inferInsert> & { agent?: string } = {},
) {
  const { agent: agentKey = "opencode", ...rest } = values;
  const [provider] = await db
    .select()
    .from(cloudProvider)
    .where(eq(cloudProvider.providerKey, "e2b"));
  const [agentImage] = await db
    .select({ id: image.id })
    .from(image)
    .innerJoin(agentType, eq(image.agentTypeId, agentType.id))
    .where(eq(agentType.key, agentKey))
    .limit(1);
  const id = randomUUID();
  const now = new Date();
  await db.insert(workspace).values({
    id,
    userId,
    externalInstanceId: `sandbox:e2b:sbx-${id}`,
    imageId: agentImage!.id,
    cloudProviderId: provider!.id,
    domain: "",
    status: "running",
    name: "Workspace",
    startedAt: now,
    updatedAt: now,
    ...rest,
  });
  return id;
}

const read = async (id: string) =>
  (await db.select().from(workspace).where(eq(workspace.id, id)))[0]!;

beforeAll(async () => {
  if (!testUrl) return;
  const now = new Date();
  await db.insert(user).values(
    [userId, otherId].map((id) => ({
      id,
      name: "Rename test",
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })),
  );
});

afterAll(async () => {
  if (!testUrl) return;
  await db.delete(workspace).where(eq(workspace.userId, userId));
  await db.delete(user).where(eq(user.id, userId));
  await db.delete(user).where(eq(user.id, otherId));
});

integration("workspace.rename cleans the name and locks it", async () => {
  const id = await createWorkspace();
  const result = await owner().rename({ workspaceId: id, name: '  "My\u0000  repo work"  ' });
  expect(result).toEqual({
    success: true,
    workspace: { id, name: "My repo work", nameLocked: true },
  });
  expect((await read(id)).nameLocked).toBe(true);

  await expect(owner().rename({ workspaceId: id, name: "\u0001\u0002" })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    workspaceRouter.createCaller(session(otherId)).rename({ workspaceId: id, name: "Mine" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });

  const ended = await createWorkspace({ status: "terminated" });
  await expect(owner().rename({ workspaceId: ended, name: "Late" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

integration("workspaceOps.setTitle titles the workspace with the activity", async () => {
  const id = await createWorkspace({
    repositoryUrl: "https://github.com/OpeOginni/gitterm.git",
  });
  expect(await agent(id).setTitle({ activity: "Fix login redirect." })).toEqual({
    name: "Fix login redirect",
    applied: true,
  });
  expect((await read(id)).name).toBe("Fix login redirect");
  expect((await read(id)).nameLocked).toBe(false);

  // Renaming leaves the lifecycle clock alone.
  const before = (await read(id)).updatedAt;
  expect(await agent(id).setTitle({ activity: "Ship docs" })).toEqual({
    name: "Ship docs",
    applied: true,
  });
  expect((await read(id)).updatedAt).toEqual(before);

  await expect(agent(id).setTitle({ activity: "..." })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    agent(id, ["workspace:read", "port:*"]).setTitle({ activity: "Anything" }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

integration("workspaceOps.setTitle leaves a user-named workspace alone", async () => {
  const id = await createWorkspace({ repositoryUrl: "OpeOginni/gitterm" });
  await owner().rename({ workspaceId: id, name: "Release prep" });
  expect(await agent(id).setTitle({ activity: "Refactor auth" })).toEqual({
    name: "Release prep",
    applied: false,
  });
  expect((await read(id)).name).toBe("Release prep");
  // Validated before the lock is consulted.
  await expect(agent(id).setTitle({ activity: "--" })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });

  await db.update(workspace).set({ status: "terminated" }).where(eq(workspace.id, id));
  await expect(agent(id).setTitle({ activity: "Late" })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
});

integration("workspaceOps.reportSessions stores the count without touching updatedAt", async () => {
  const id = await createWorkspace();
  const before = await read(id);
  expect(before.sessionCount).toBeNull();
  expect(await agent(id).reportSessions({ count: 3 })).toEqual({ applied: true });
  expect(await agent(id).reportSessions({ count: 0 })).toEqual({ applied: true });
  const after = await read(id);
  expect(after.sessionCount).toBe(0);
  expect(after.updatedAt).toEqual(before.updatedAt);

  await expect(agent(id).reportSessions({ count: -1 })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  await expect(
    agent(id, ["workspace:read", "workspace:name", "port:*"]).reportSessions({ count: 1 }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });

  await db.update(workspace).set({ status: "terminated" }).where(eq(workspace.id, id));
  await expect(agent(id).reportSessions({ count: 5 })).rejects.toMatchObject({
    code: "UNAUTHORIZED",
  });
  expect((await read(id)).sessionCount).toBe(0);
});

integration("sandbox.rename takes an agent activity or a literal name", async () => {
  const id = await createWorkspace({ agent: "sandbox", name: "Sandbox" });
  const created = (await read(id)).updatedAt;
  const renamed = await sandboxes().rename({
    sandboxId: id,
    activity: "Run integration tests in CI right now please",
  });
  expect(renamed).toMatchObject({
    name: "Run integration tests in CI right now",
    applied: true,
  });
  expect((await read(id)).nameLocked).toBe(false);
  expect((await read(id)).updatedAt).toEqual(created);

  expect(await sandboxes().rename({ sandboxId: id, name: " 'Build box' " })).toMatchObject({
    name: "Build box",
    applied: true,
  });
  expect(await sandboxes().rename({ sandboxId: id, activity: "Refactor auth" })).toMatchObject({
    name: "Build box",
    applied: false,
  });
  expect((await read(id)).name).toBe("Build box");
  await expect(sandboxes().rename({ sandboxId: id })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });
  // Validated before the lock is consulted.
  await expect(sandboxes().rename({ sandboxId: id, activity: "--" })).rejects.toMatchObject({
    code: "BAD_REQUEST",
  });

  await db.update(workspace).set({ status: "terminated" }).where(eq(workspace.id, id));
  await expect(sandboxes().rename({ sandboxId: id, name: "Late" })).rejects.toMatchObject({
    code: "CONFLICT",
  });
});

integration("sandbox.create rejects a name with nothing printable", async () => {
  await expect(
    sandboxes().create({ name: "\u0000\u0007", lifetimeMinutes: 5 }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

integration("settling a pending workspace keeps a name given to it meanwhile", async () => {
  const settle = (id: string) =>
    settleWorkspaceProvisioning(
      {
        id,
        userId,
        externalInstanceId: `sandbox:e2b:sbx-${id}`,
        name: "sub-domain",
        status: "running",
      },
      null,
      null,
    );
  const renamed = await createWorkspace({ status: "pending", name: "sub-domain" });
  await owner().rename({ workspaceId: renamed, name: "Release prep" });
  expect((await settle(renamed)).workspace).toMatchObject({
    name: "Release prep",
    nameLocked: true,
    status: "running",
  });

  // Agents can title the workspace before provisioning finishes.
  const titled = await createWorkspace({ status: "pending", name: "demo-repo" });
  await agent(titled).setTitle({ activity: "Triage flaky tests" });
  expect((await settle(titled)).workspace).toMatchObject({
    name: "Triage flaky tests",
    nameLocked: false,
    status: "running",
  });

  // The name is set when the workspace is reserved; settling never changes it.
  const untouched = await createWorkspace({ status: "pending", name: "pending" });
  expect((await settle(untouched)).workspace).toMatchObject({
    name: "pending",
    nameLocked: false,
    status: "running",
  });
});
