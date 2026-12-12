import { SITE_URL, getNav } from "@/lib/docs/content";

export const dynamic = "force-static";

export function GET() {
  const sections = getNav().map((s) =>
    [
      `## ${s.title}`,
      "",
      ...s.pages.map(
        (p) =>
          `- [${p.title}](${SITE_URL}/docs/${p.slug}.md)${p.description ? `: ${p.description}` : ""}`,
      ),
    ].join("\n"),
  );
  const body = [
    "# Gitterm",
    `> Gitterm runs commands, jobs and previews in remote sandboxes for local agents. Use Gitterm Cloud, your own provider key or a self-hosted server. Check [sandbox providers](${SITE_URL}/docs/sandboxes/providers.md) for credentials, preview visibility and cleanup. Modal and Namespace support sandboxes only. Cloud workspaces run OpenCode, Pi or T3 Code for Codex and Claude Code. Check [workspace providers](${SITE_URL}/docs/workspaces/overview.md#providers) before moving a session with /cloud. Gitterm is open source and includes a CLI, SDK and bots for Slack and Discord.`,
    [
      "Start here:",
      "",
      "- Set up every agent on a machine: `npx @gitterm/cli@latest setup`. It installs `@gitterm/opencode` for OpenCode and Gitterm's Pi extension, adds the gitterm-cloud and gitterm-sandbox skills for Codex, Claude Code and other agents, and signs you in.",
      "- Remote sandboxes for a local agent: signed in, they are billed to your Gitterm plan. With your own provider key, no Gitterm account is needed: put the account under `sandbox` in the `@gitterm/opencode` options, or run `gitterm sandbox setup`, which writes `~/.config/gitterm/sandbox.json` for every agent.",
      "- Turn sandboxes or cloud moves off for one project: `gitterm project disable sandbox` (or `cloud`, `all`) saves it for that checkout on this machine (not in the repository), and every Gitterm integration honours it.",
      "- Move a session to a cloud workspace: type `/cloud` in OpenCode or Pi, or ask another agent to move its session; the first time, it asks you to sign in to Gitterm or create an account. Bring it back with `/cloud-return`.",
      `- Every docs page is markdown at its URL plus \`.md\`, or with \`Accept: text/markdown\`. Full docs in one file: ${SITE_URL}/llms-full.txt`,
    ].join("\n"),
    ...sections,
  ].join("\n\n");
  return new Response(body + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8" } });
}
