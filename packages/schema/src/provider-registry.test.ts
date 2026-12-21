import { describe, expect, test } from "bun:test";
import { getProviderDefinition, isOAuthSandboxProvider } from "./provider-registry";

describe("ComputeSDK provider config", () => {
  const schema = getProviderDefinition("computesdk")!.configSchema;

  test("the provider order is optional, so saved routing and credits apply", () => {
    expect(schema.safeParse({ apiKey: "key" }).success).toBe(true);
    expect(schema.safeParse({ apiKey: "key", providerOrder: "" }).success).toBe(true);
    expect(schema.safeParse({ apiKey: "key", providerOrder: "   " }).success).toBe(true);
    expect(
      getProviderDefinition("computesdk")!.fields.find(
        (field) => field.fieldName === "providerOrder",
      )?.isRequired,
    ).toBe(false);
  });

  test("a provider order lists provider ids separated by commas", () => {
    expect(schema.safeParse({ apiKey: "key", providerOrder: "e2b" }).success).toBe(true);
    expect(schema.safeParse({ apiKey: "key", providerOrder: " e2b, daytona " }).success).toBe(true);
    expect(schema.safeParse({ apiKey: "key", providerOrder: "e2b,," }).success).toBe(false);
    expect(schema.safeParse({ apiKey: "key", providerOrder: "E2B; daytona" }).success).toBe(false);
  });
});

describe("OAuth sandbox provider config", () => {
  for (const provider of ["boat", "instabox"]) {
    const definition = getProviderDefinition(provider)!;

    test(`${provider} accepts an API key, an OAuth client, or both`, () => {
      expect(definition.configSchema.safeParse({ apiKey: "key" }).success).toBe(true);
      expect(definition.configSchema.safeParse({ oauthClientId: "client" }).success).toBe(true);
      expect(
        definition.configSchema.safeParse({
          oauthClientId: "client",
          oauthClientSecret: "secret",
        }).success,
      ).toBe(true);
      expect(
        definition.configSchema.safeParse({ apiKey: "key", oauthClientId: "client" }).success,
      ).toBe(true);
    });

    test(`${provider} needs one of them`, () => {
      for (const config of [{}, { apiKey: "", oauthClientId: "  " }, { oauthClientSecret: "s" }]) {
        const result = definition.configSchema.safeParse(config);
        expect(result.success).toBe(false);
        expect(result.error?.issues[0]?.message).toBe(
          "Provide either an API key or an OAuth client ID.",
        );
      }
    });

    test(`${provider} stores the client secret encrypted and the client ID in the clear`, () => {
      const field = (name: string) => definition.fields.find((f) => f.fieldName === name);
      expect(field("apiKey")?.isRequired).toBe(false);
      expect(field("oauthClientId")).toMatchObject({ isRequired: false, isEncrypted: false });
      expect(field("oauthClientSecret")).toMatchObject({ isRequired: false, isEncrypted: true });
    });
  }

  test("only Boat and InstaBox take OAuth compute accounts", () => {
    expect(isOAuthSandboxProvider("boat")).toBe(true);
    expect(isOAuthSandboxProvider("instabox")).toBe(true);
    expect(isOAuthSandboxProvider("e2b")).toBe(false);
  });
});
