import { expect, test } from "bun:test";
import { validateProviderConfig } from "@gitterm/schema";
import { getProviderConfigService } from "./provider-config";

const merge = (existing: Record<string, unknown>, incoming: Record<string, unknown>) =>
  (getProviderConfigService() as any).mergeConfigPreservingEncryptedFields(
    "boat",
    existing,
    incoming,
  ) as Record<string, unknown>;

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
