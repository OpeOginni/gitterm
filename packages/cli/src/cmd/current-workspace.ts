import { createGittermWorkspaceClient, type WorkspacePortVisibility } from "@gitterm/sdk";
import { handleError, printJson, startSpinner, success, warn } from "../ui.js";

type JsonArgs = { json?: boolean };

export async function runCurrentWorkspaceInfo(args: JsonArgs) {
  const spin = startSpinner("Fetching workspace...", args.json);
  try {
    const result = await createGittermWorkspaceClient().self.get();
    spin?.stop();
    if (args.json) return printJson(result);
    console.log(`${result.name ?? "GitTerm workspace"} (${result.id})`);
    console.log(`Status: ${result.status}`);
    if (result.repositoryUrl) console.log(`Repository: ${result.repositoryUrl}`);
    if (result.url) console.log(`URL: ${result.url}`);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}

/**
 * Titles this workspace `<repo>: <activity>`. The server takes the repo from the workspace's
 * repository URL first; `--repo` or the checkout name only help a workspace without one.
 */
export async function runCurrentWorkspaceRename(
  args: JsonArgs & { activity: string; repo?: string },
) {
  const spin = startSpinner("Renaming workspace...", args.json);
  try {
    const result = await createGittermWorkspaceClient().self.setTitle(args.activity, {
      repo: args.repo,
    });
    spin?.stop();
    if (args.json) return printJson(result);
    if (result.applied) success(`Renamed workspace to ${result.name}`);
    else warn(`Workspace name is locked by the user (${result.name}); kept existing name.`);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}

export async function runPortList(args: JsonArgs) {
  try {
    const ports = await createGittermWorkspaceClient().ports.list();
    if (args.json) return printJson(ports);
    if (ports.length === 0) {
      console.log("No ports are open.");
      return;
    }
    for (const port of ports) {
      console.log(`${port.port}\t${port.visibility}\t${port.name ?? ""}\t${port.url ?? ""}`);
    }
  } catch (error) {
    handleError(error, args.json);
  }
}

export async function runPortOpen(
  args: JsonArgs & { port: number; name?: string; visibility?: WorkspacePortVisibility },
) {
  const spin = startSpinner(`Opening port ${args.port}...`, args.json);
  try {
    const port = await createGittermWorkspaceClient().ports.open(args.port, {
      name: args.name,
      visibility: args.visibility,
    });
    spin?.stop();
    if (args.json) return printJson(port);
    success(`Port ${port.port} opened (${port.visibility})${port.url ? `: ${port.url}` : "."}`);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}

export async function runPortVisibility(
  args: JsonArgs & { port: number; visibility: WorkspacePortVisibility },
) {
  const spin = startSpinner(`Making port ${args.port} ${args.visibility}...`, args.json);
  try {
    const port = await createGittermWorkspaceClient().ports.setVisibility(
      args.port,
      args.visibility,
    );
    spin?.stop();
    if (args.json) return printJson(port);
    success(`Port ${port.port} is now ${port.visibility}.`);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}

export async function runPortClose(args: JsonArgs & { port: number }) {
  const spin = startSpinner(`Closing port ${args.port}...`, args.json);
  try {
    const result = await createGittermWorkspaceClient().ports.close(args.port);
    spin?.stop();
    if (args.json) return printJson(result);
    success(`Port ${result.port} closed.`);
  } catch (error) {
    spin?.stop();
    handleError(error, args.json);
  }
}
