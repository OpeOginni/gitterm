import { Octokit } from "@octokit/rest";
import { and, db, eq } from "@gitterm/db";
import { account, type user } from "@gitterm/db/schema/auth";
import { getGitHubAppService } from ".";
import { githubRepositoryMode } from "./config";
import {
  githubCommitIdentity,
  resolveGitCommitIdentity,
  type GitIdentity,
} from "../git-commit-identity";
import { logger } from "../../utils/logger";

type CommitUser = Pick<
  typeof user.$inferSelect,
  "id" | "name" | "email" | "emailVerified" | "showGitTermOnCommits"
>;

/** Workspace creation waits on this, so GitHub gets a short leash. */
const GITHUB_TIMEOUT_MS = 3_000;

/** Public profile facts by GitHub user id. Only lookups that succeeded, so a failure is retried. */
const githubUsers = new Map<number, { login: string; author: GitIdentity; expiresAt: number }>();
const GITHUB_USER_TTL_MS = 30 * 60_000;
const MAX_GITHUB_USERS = 5_000;

export const clearCommitIdentityCache = () => githubUsers.clear();

/** `token` only raises the rate limit (60 an hour per IP without one): the lookup is public. */
async function githubUser(githubId: number, token?: Promise<string | undefined>) {
  const cached = githubUsers.get(githubId);
  if (cached && cached.expiresAt > Date.now()) return cached;
  const auth = await token?.catch(() => undefined);
  const { data } = await new Octokit(auth ? { auth } : {}).users.getById({
    account_id: githubId,
    request: { signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS) },
  });
  if (data.id !== githubId) throw new Error("GitHub account ID mismatch");
  const user = {
    login: data.login,
    author: githubCommitIdentity(data),
    expiresAt: Date.now() + GITHUB_USER_TTL_MS,
  };
  // Re-added last, so the first key is always the one looked up longest ago.
  githubUsers.delete(githubId);
  githubUsers.set(githubId, user);
  if (githubUsers.size > MAX_GITHUB_USERS) githubUsers.delete(githubUsers.keys().next().value!);
  return user;
}

/** The deployment's GitHub App bot, or undefined: then GitTerm commits as itself. Never throws. */
async function commitBot(): Promise<GitIdentity | undefined> {
  try {
    if ((await githubRepositoryMode())?.mode !== "app") return undefined;
    return await (await getGitHubAppService()).getCommitIdentity();
  } catch {
    logger.warn("Could not resolve the GitHub App bot; committing as GitTerm", {
      action: "resolve_commit_committer",
    });
    return undefined;
  }
}

/** `token` is a GitHub token of ours to look the user up with, when one is being issued. */
export async function getWorkspaceCommitIdentity(
  currentUser: CommitUser,
  token?: Promise<string | undefined>,
) {
  const botLookup = currentUser.showGitTermOnCommits ? commitBot() : undefined;
  const linked = await db.query.account.findFirst({
    where: and(eq(account.userId, currentUser.id), eq(account.providerId, "github")),
    columns: { accountId: true },
  });
  const name = currentUser.name.trim() || "GitTerm user";
  // Never an address that could be someone's private one: a GitHub sign-in's app email is
  // their primary GitHub email, and pushing it can be refused (GH007) or leak it.
  const unlinked = `${currentUser.id}@users.noreply.gitterm.invalid`;
  let githubLogin: string | undefined;
  let author: GitIdentity = {
    name,
    email: !linked && currentUser.emailVerified ? currentUser.email : unlinked,
  };
  const githubId = Number(linked?.accountId);
  if (Number.isSafeInteger(githubId) && githubId > 0 && String(githubId) === linked?.accountId) {
    try {
      ({ author, login: githubLogin } = await githubUser(githubId, token));
    } catch {
      logger.warn("Could not resolve the linked GitHub commit identity", {
        userId: currentUser.id,
        action: "resolve_commit_author",
      });
    }
  }

  return {
    githubLogin,
    identity: resolveGitCommitIdentity(author, currentUser.showGitTermOnCommits, await botLookup),
  };
}
