import { expect, test } from "bun:test";
import { keepPrebuilt, seedImages, seedMachineProfiles } from "./seed";

test("reseeding preserves the image registered by compute:setup", () => {
  const gitterm = { image: "gitterm-opencode-server" };
  const seeded = { daytona: { image: "new-runtime" } };
  expect(keepPrebuilt({ gitterm }, seeded)).toEqual({ ...seeded, gitterm });
});

test("an extra profile marked default stays the provider's default", () => {
  const instabox = seedMachineProfiles.filter((profile) => profile.providerName === "InstaBox");
  expect(instabox.filter((profile) => profile.isDefault).map((profile) => profile.key)).toEqual([
    "standard",
  ]);
});

test("Pi workspaces get the gitterm CLI its instructions name", () => {
  const pi = seedImages.find((image) => image.name === "gitterm-pi")!;
  for (const [provider, metadata] of Object.entries(pi.providerMetadata))
    expect([provider, metadata.setupCommands?.join("\n")]).toEqual([
      provider,
      expect.stringContaining("@gitterm/cli@"),
    ]);
});
