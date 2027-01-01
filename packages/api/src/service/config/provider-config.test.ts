import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { db } from "@gitterm/db";
import { validateProviderConfig } from "@gitterm/schema";
import { getProviderConfigService } from "./provider-config";

const merge = (existing: Record<string, unknown>, incoming: Record<string, unknown>) =>
  (getProviderConfigService() as any).mergeConfigPreservingEncryptedFields(
    "boat",
    existing,
    incoming,
  ) as Record<string, unknown>;

afterEach(() => {
  mock.restore();
  getProviderConfigService().clearCache();
});

test("a config is read once until it changes, and callers can't change each other's", async () => {
  const service = getProviderConfigService();
  const row = { config: { apiKey: "one", accessProfiles: [{ id: "a" }] } };
  spyOn(service as any, "decryptConfig").mockImplementation((value: unknown) =>
    structuredClone(value),
  );
  const read = spyOn(db.query.providerConfig, "findFirst").mockResolvedValue(row as never);
  spyOn(db, "delete").mockReturnValue({ where: async () => {} } as never);

  const first = await service.getProviderConfigById("c1");
  first!.config.apiKey = "changed";
  first!.config.accessProfiles.push({ id: "b" });
  expect((await service.getProviderConfigById("c1"))!.config).toEqual(row.config);
  expect(read).toHaveBeenCalledTimes(1);

  // Any write drops them all.
  await service.deleteProviderConfig("c2");
  await service.getProviderConfigById("c1");
  expect(read).toHaveBeenCalledTimes(2);

  // One that isn't there yet is looked for again.
  read.mockResolvedValue(undefined as never);
  expect(await service.getProviderConfigById("c3")).toBeNull();
  read.mockResolvedValue(row as never);
  expect(await service.getProviderConfigById("c3")).not.toBeNull();
});

test("a read that began before a write does not bring the old config back", async () => {
  const service = getProviderConfigService();
  spyOn(service as any, "decryptConfig").mockImplementation((value: unknown) => value);
  const reading = Promise.withResolvers<unknown>();
  const read = spyOn(db.query.providerConfig, "findFirst").mockReturnValue(
    reading.promise as never,
  );
  const stale = service.getProviderConfigById("c1");
  service.clearCache();
  reading.resolve({ config: { apiKey: "old" } });
  await stale;

  read.mockResolvedValue({ config: { apiKey: "new" } } as never);
  expect((await service.getProviderConfigById("c1"))!.config.apiKey).toBe("new");
});

test("a blank secret keeps the saved one and null clears it", () => {
  const saved = { apiKey: "boat_key", oauthClientId: "app", oauthClientSecret: "secret" };
  expect(merge(saved, { apiKey: "", oauthClientSecret: undefined })).toEqual(saved);

  // OAuth only: the deployment's key goes, and the app becomes a public client.
  const cleared = merge(saved, { apiKey: null, oauthClientSecret: null });
  expect(cleared).toEqual({ oauthClientId: "app" });
  expect(validateProviderConfig("boat", cleared).success).toBe(true);

  // Nothing left to run on: the provider schema still refuses it.
  const empty = merge({ apiKey: "boat_key" }, { apiKey: null });
  expect(empty).toEqual({});
  expect(validateProviderConfig("boat", empty).success).toBe(false);
});
