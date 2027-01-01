import { expect, test } from "bun:test";
import { validateProviderConfig } from "@gitterm/schema";
import { getProviderConfigService } from "../../service/config/provider-config";
import { resolveAwsWorkspaceRole } from "./access-profiles";

const profile = {
  id: "33333333-3333-4333-8333-333333333333",
  name: "Read-only",
  description: "Read development resources",
  roleArn: "arn:aws:iam::123456789012:role/gitterm-access-read-only",
};
const config = {
  region: "eu-central-1",
  subnetId: "subnet-0abc",
  securityGroupId: "sg-0abc",
  accessProfiles: [profile],
};

test("a workspace gets a role only through a profile of its own provider", () => {
  expect(resolveAwsWorkspaceRole(config)).toBeUndefined();
  expect(resolveAwsWorkspaceRole(config, profile.id)).toBe(profile.roleArn);
  expect(() => resolveAwsWorkspaceRole({}, profile.id)).toThrow("not available for this provider");
  expect(() => resolveAwsWorkspaceRole(config, profile.roleArn)).toThrow();
});

test("access keys are optional, but only together", () => {
  expect(validateProviderConfig("aws", config).success).toBe(true);
  const accessKeyId = "AKIA";
  expect(validateProviderConfig("aws", { ...config, accessKeyId }).success).toBe(false);
  expect(
    validateProviderConfig("aws", { ...config, accessKeyId, secretAccessKey: "s" }).success,
  ).toBe(true);
});

test("a configuration from before EC2 is incomplete, not accepted", () => {
  const old = { region: "eu-central-1", accessProfiles: [profile] };
  expect(validateProviderConfig("aws", old).success).toBe(false);
});

test("access profiles are stored as metadata, apart from the encrypted keys", () => {
  const service = getProviderConfigService() as any;
  const saved = service.separateConfigFields("aws", {
    ...config,
    accessKeyId: "key",
    secretAccessKey: "secret",
  });
  expect(saved.metadata).toEqual(config);
  expect(saved.encrypted).toEqual({ accessKeyId: "key", secretAccessKey: "secret" });
});
