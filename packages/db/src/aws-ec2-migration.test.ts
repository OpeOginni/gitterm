import { afterAll, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { user } from "./schema/auth";
import { agentType, cloudProvider, image, machineProfile } from "./schema/cloud";
import { workspace, workspaceTermination } from "./schema/workspace";

/** Runs in a database of its own, made on the server of WORKSPACE_DATABASE_TEST_URL. */
const testUrl = process.env.WORKSPACE_DATABASE_TEST_URL;
const integration = testUrl ? test : test.skip;
const migrations = join(import.meta.dir, "migrations");
const name = `aws_ec2_${randomUUID().replaceAll("-", "")}`;
const id = randomUUID();
let admin: Pool;
let pool: Pool;
let before: string;

beforeAll(async () => {
  if (!testUrl) return;
  admin = new Pool({ connectionString: testUrl });
  await admin.query(`CREATE DATABASE ${name}`);
  const url = new URL(testUrl);
  url.pathname = `/${name}`;
  pool = new Pool({ connectionString: url.href });
  before = await mkdtemp(join(tmpdir(), "gitterm-migrations-"));
  await cp(migrations, before, { recursive: true });
  const journalPath = join(before, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8"));
  const end = journal.entries.findIndex(({ tag }: { tag: string }) => tag === "0061_aws_ec2");
  journal.entries.length = end;
  await writeFile(journalPath, JSON.stringify(journal));
});

afterAll(async () => {
  if (!testUrl) return;
  await pool?.end();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.end();
  if (before) await rm(before, { recursive: true });
});

integration(
  "0061 changes nothing until every ECS workspace is cleaned up",
  async () => {
    const db = drizzle(pool);
    await migrate(db, { migrationsFolder: before });
    const now = new Date();
    await db
      .insert(user)
      .values({
        id,
        name: id,
        email: `${id}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
    await db.insert(agentType).values({ id, key: id, name: id });
    await db.insert(image).values({ id, name: id, imageId: id, agentTypeId: id });
    await db.insert(cloudProvider).values({ id, name: id, providerKey: "aws" });
    await db.insert(machineProfile).values({ cloudProviderId: id, key: "ecs", name: "ECS" });
    await db.insert(workspace).values({
      id,
      userId: id,
      imageId: id,
      cloudProviderId: id,
      externalInstanceId: "arn:aws:ecs:service",
      domain: "",
      status: "paused",
      startedAt: now,
      updatedAt: now,
    });
    const upgrade = () => migrate(db, { migrationsFolder: migrations });
    const machines = async () =>
      (await db.select().from(machineProfile).where(eq(machineProfile.cloudProviderId, id))).map(
        ({ key }) => key,
      );
    const refused = async () => {
      const error = await upgrade().then(
        () => undefined,
        (error: Error) => error,
      );
      expect(String(error?.cause ?? error)).toContain(`pending deletion: ${id}`);
      expect(await machines()).toEqual(["ecs"]);
      const [provider] = await db.select().from(cloudProvider).where(eq(cloudProvider.id, id));
      expect(provider!.isEnabled).toBe(true);
    };

    await refused();
    // Deleted for the user, but its ECS service is still known.
    await db.update(workspace).set({ status: "terminated" });
    await refused();
    await db.update(workspace).set({ status: "pending", externalInstanceId: "" });
    await refused();
    await db.update(workspace).set({ status: "terminated" });
    await db.insert(workspaceTermination).values({ workspaceId: id });
    await refused();
    expect(await db.select().from(workspaceTermination)).toHaveLength(1);

    await db.delete(workspaceTermination);
    await upgrade();
    expect((await machines()).toSorted()).toEqual([
      "2xlarge",
      "large",
      "medium",
      "small",
      "xlarge",
    ]);
  },
  60_000,
);
