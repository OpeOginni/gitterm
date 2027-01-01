import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { db } from "@gitterm/db";
import { AwsProvider } from ".";
import { getProviderConfigService } from "../../service/config/provider-config";

afterEach(() => mock.restore());

test("region resolution refuses to fall back to another region's resources", async () => {
  spyOn(db.query.cloudProvider, "findMany").mockResolvedValue([]);
  spyOn(getProviderConfigService(), "getProviderConfigForUse").mockResolvedValue({
    accessKeyId: "test",
    secretAccessKey: "test",
    defaultRegion: "us-east-1",
  });
  await expect(new AwsProvider().getConfig("eu-central-1")).rejects.toThrow(
    "Refusing to use us-east-1 infrastructure",
  );
});

test("a region whose config is missing cannot fall through to another config", async () => {
  spyOn(db.query.cloudProvider, "findMany").mockResolvedValue([
    { providerConfigId: "config", regions: [{ externalRegionIdentifier: "eu-central-1" }] },
  ] as any);
  spyOn(getProviderConfigService(), "getProviderConfigById").mockResolvedValue(null);
  const fallback = spyOn(getProviderConfigService(), "getProviderConfigForUse");
  await expect(new AwsProvider().getConfig("eu-central-1")).rejects.toThrow("is not configured");
  expect(fallback).not.toHaveBeenCalled();
});
