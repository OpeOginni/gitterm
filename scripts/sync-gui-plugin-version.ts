// OpenCode's GUI plugin manifest carries its own version, which the desktop app shows when it
// asks to enable the plugin. Changesets only bumps package.json, so copy that version over.
const manifest = "packages/opencode/gui/plugin.toml";
const { version } = await Bun.file("packages/opencode/package.json").json();
const text = await Bun.file(manifest).text();
await Bun.write(manifest, text.replace(/^version = ".*"$/m, `version = "${version}"`));
