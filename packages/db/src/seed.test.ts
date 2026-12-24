import { expect, test } from "bun:test";
import { E2B_SANDBOX_TEMPLATE } from "@gitterm/schema/machines";
import { RUNTIME_IMAGE_MAJOR } from "./runtime-image";
import { keepPrebuilt, seedImages } from "./seed";

test("reseeding preserves the image registered by compute:setup", () => {
  const gitterm = { image: "gitterm-opencode-server" };
  const seeded = { daytona: { image: "new-runtime" } };
  expect(keepPrebuilt({ gitterm }, seeded)).toEqual({ ...seeded, gitterm });
});

test("sandboxes start from the template of this runtime version", () => {
  expect(E2B_SANDBOX_TEMPLATE).toEndWith(`/gitterm-sandbox:${RUNTIME_IMAGE_MAJOR}`);
});

test("Pi workspaces get the gitterm CLI its instructions name", () => {
  const pi = seedImages.find((image) => image.name === "gitterm-pi")!;
  for (const [provider, metadata] of Object.entries(pi.providerMetadata))
    expect([provider, metadata.setupCommands?.join("\n")]).toEqual([
      provider,
      expect.stringContaining("@gitterm/cli@"),
    ]);
});
