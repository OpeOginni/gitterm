import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { db, eq } from "@gitterm/db";
import { user } from "@gitterm/db/schema/auth";
import { cloudProvider, image } from "@gitterm/db/schema/cloud";
import { workspace } from "@gitterm/db/schema/workspace";
import * as proxyCache from "./proxy-cache";
import { settleProviderLifecycleEvent } from "./workspace-lifecycle";

/** Needs a disposable, migrated and seeded database: DATABASE_URL and this one, both set to it. */
const testUrl = process.env.WORKSPACE_DATABASE_TEST_URL;
if (testUrl && testUrl !== process.env.DATABASE_URL)
  throw new Error("DATABASE_URL must equal the explicit disposable WORKSPACE_DATABASE_TEST_URL");
const integration = testUrl ? test : test.skip;

const userId = `lifecycle-test-${randomUUID()}`;
const mocks = [
  spyOn(proxyCache, "invalidateProxyCacheForWorkspace").mockResolvedValue(),
  spyOn(proxyCache, "invalidateAllProxyRouteAccessCache").mockResolvedValue(),
];

beforeAll(async () => {
  if (!testUrl) return;
  const now = new Date();
  await db.insert(user).values({
    id: userId,
    name: "Lifecycle test",
    email: `${userId}@example.test`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
});
afterAll(async () => {
  for (const mock of mocks) mock.mockRestore();
  if (testUrl) await db.delete(user).where(eq(user.id, userId));
});

/** The status of a workspace in this state once its provider reports the machine gone. */
async function afterMachineLost(state: Partial<typeof workspace.$inferInsert>) {
  const [provider] = await db.select().from(cloudProvider).limit(1);
  const [catalogImage] = await db.select().from(image).limit(1);
  const id = randomUUID();
  const now = new Date();
  await db.insert(workspace).values({
    id,
    externalInstanceId: `sandbox:gitterm:${id}`,
    userId,
    imageId: catalogImage!.id,
    cloudProviderId: provider!.id,
    domain: id,
    status: "pending",
    startedAt: now,
    updatedAt: now,
    ...state,
  });
  await settleProviderLifecycleEvent({
    where: eq(workspace.externalInstanceId, `sandbox:gitterm:${id}`),
    kind: "terminated",
    eventDate: now,
  });
  const [row] = await db.select().from(workspace).where(eq(workspace.id, id));
  return row!.status;
}

integration("a lost machine ends a workspace, unless its create still holds it", async () => {
  const held = new Date(Date.now() + 60_000);
  const lapsed = new Date(Date.now() - 1_000);
  expect(await afterMachineLost({ operationLeaseUntil: held })).toBe("pending");
  // Nobody is working on it.
  expect(await afterMachineLost({ operationLeaseUntil: null })).toBe("terminated");
  expect(await afterMachineLost({ operationLeaseUntil: lapsed })).toBe("terminated");
  // A restart has no other machine to continue on.
  expect(
    await afterMachineLost({ operationLeaseUntil: held, upstreamUrl: "https://agent.test" }),
  ).toBe("terminated");
  expect(await afterMachineLost({ operationLeaseUntil: held, pausedAt: new Date() })).toBe(
    "terminated",
  );
  for (const status of ["running", "paused"] as const)
    for (const operationLeaseUntil of [null, held])
      expect(await afterMachineLost({ status, operationLeaseUntil })).toBe("terminated");
});
