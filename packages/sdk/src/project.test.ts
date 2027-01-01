import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  approveEverywhere,
  approveProject,
  computerSettings,
  projectApproves,
  projectSettings,
  projectsFilePath,
  resetProject,
  setProjectFeatures,
} from "./project.js";

const previousHome = process.env.HOME;
let home: string;
let checkout: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "gitterm-home-"));
  checkout = mkdtempSync(path.join(tmpdir(), "gitterm-checkout-"));
  process.env.HOME = home;
});
afterEach(() => {
  process.env.HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(checkout, { recursive: true, force: true });
});
const approves = (scope: string) => projectApproves(projectSettings(checkout), scope);

test("approving a machine covers that machine and uploads to its account, nothing else", () => {
  expect(approves("gitterm/@default")).toBe(false);
  approveProject(checkout, "gitterm/@default");
  expect(approves("gitterm/@default")).toBe(true);
  expect(approves("gitterm")).toBe(true);
  expect(approves("gitterm/gpu-t4")).toBe(false);
  expect(approves("modal/@default")).toBe(false);
  expect(approves("modal")).toBe(false);
  // An account whose name starts the same is another account.
  expect(approves("gitterm-eu")).toBe(false);

  // A machine an admin named `default` isn't the account's default one.
  expect(approves("gitterm/default")).toBe(false);

  approveProject(checkout, "gitterm/gpu-t4");
  approveProject(checkout, "gitterm/gpu-t4");
  expect(projectSettings(checkout).approvals).toEqual(["gitterm/@default", "gitterm/gpu-t4"]);
  resetProject(checkout);
  expect(approves("gitterm/@default")).toBe(false);
});

test("approving uploads to an account never creates a machine there", () => {
  approveProject(checkout, "modal");
  expect(approves("modal")).toBe(true);
  expect(approves("modal/@default")).toBe(false);
});

test("an approval from before machines were named covers default machines only, and is kept", () => {
  mkdirSync(path.dirname(projectsFilePath()), { recursive: true });
  const { root } = approveProject(checkout, "x");
  writeFileSync(projectsFilePath(), JSON.stringify({ [root!]: { approved: true } }));
  expect(approves("gitterm/@default")).toBe(true);
  expect(approves("gitterm")).toBe(true);
  expect(approves("gitterm/gpu-t4")).toBe(false);
  expect(approves("gitterm/default")).toBe(false);
  approveProject(checkout, "gitterm/gpu-t4");
  expect(approves("gitterm/gpu-t4")).toBe(true);
  expect(approves("gitterm/@default")).toBe(true);
});

test("a Git worktree shares its checkout's settings, both ways", () => {
  const worktree = mkdtempSync(path.join(tmpdir(), "gitterm-worktree-"));
  try {
    writeFileSync(
      path.join(worktree, ".git"),
      `gitdir: ${path.join(checkout, ".git", "worktrees", "feature")}\n`,
    );
    setProjectFeatures(checkout, ["sandbox"], false);
    expect(projectSettings(worktree).sandbox).toBe(false);
    approveProject(worktree, "gitterm/@default");
    expect(approves("gitterm/@default")).toBe(true);
  } finally {
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("approving every project leaves each project's own settings alone", () => {
  approveEverywhere("gitterm/@default");
  expect(projectApproves(computerSettings(), "gitterm/@default")).toBe(true);
  expect(approves("gitterm/@default")).toBe(false);
});
