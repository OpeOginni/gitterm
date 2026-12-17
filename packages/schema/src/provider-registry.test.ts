import { describe, expect, test } from "bun:test";
import { getProviderDefinition } from "./provider-registry";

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
