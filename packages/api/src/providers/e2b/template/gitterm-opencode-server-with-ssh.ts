import { CLAUDE_CODE_PACKAGE } from "@gitterm/schema/agent-install";
import { Template, waitForPort, type TemplateClass } from "e2b";
import { OPENCODE_PACKAGE } from "../../opencode-version";
import { GITTERM_CLI_PACKAGE } from "./cli-package";

export function createOpencodeServerWithSSHTemplate(opencodeVersion: string): TemplateClass {
  return Template()
    .fromNodeImage("22-bookworm-slim")
    .aptInstall(["git", "bash", "curl", "ca-certificates", "openssh-server"], {
      noInstallRecommends: true,
    })
    .runCmd(
      "curl -fsSL -o /usr/local/bin/websocat https://github.com/vi/websocat/releases/latest/download/websocat.x86_64-unknown-linux-musl && chmod a+x /usr/local/bin/websocat",
      { user: "root" },
    )
    .runCmd("mkdir -p /run/sshd && ssh-keygen -A", { user: "root" })
    .npmInstall(
      [`${OPENCODE_PACKAGE}@${opencodeVersion}`, CLAUDE_CODE_PACKAGE, GITTERM_CLI_PACKAGE],
      { g: true },
    )
    .setStartCmd(
      "sudo /usr/sbin/sshd && /usr/local/bin/websocat -b --exit-on-eof ws-l:0.0.0.0:8081 tcp:127.0.0.1:22",
      waitForPort(8081),
    );
}
