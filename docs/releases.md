# Releasing GitTerm

Feature PRs that need a new npm version add a Changeset (`bun run changeset`).
To release, run `bun run release:version` on a branch off an up-to-date `main`.
It turns the pending Changesets into version, changelog and lockfile changes.
Open a release PR and merge it after CI passes.

## One-time setup

1. Create a GitHub environment `npm-production` restricted to the `main`
   branch. It needs no reviewers: npm's 2FA approval is the release gate.
2. Create a GitHub environment `image-production` restricted to `main` that
   requires your approval. It gates bot image publishing and moving the runtime
   and platform image aliases.
3. For each of `@gitterm/{agent-runtime,sdk,opencode,cli,bot,slack-bot,discord-bot}`, add an
   [npm trusted publisher](https://docs.npmjs.com/trusted-publishers):
   repository `OpeOginni/gitterm`, workflow `release-npm.yml`, environment
   `npm-production`. Leave direct publish **unchecked** so the workflow can
   only stage versions. Names are case-sensitive and npm only checks them on
   the first publish. Remove any old npm automation token once a release has
   gone through.

Docker Hub and E2B credentials stay as repository secrets.

## Release npm packages

1. Dispatch **Release npm packages** on `main`. It packs every package whose
   version is not on npm yet and smoke-tests the CLI and bot tarballs.
2. The run stages those tarballs on npm. Staged versions are not installable
   yet.
3. On npmjs.com, open each package's **Staged Packages** tab and approve the
   new version with 2FA (or run `npm stage approve <stage-id>`). Approve
   dependencies first (SDK before the bots) and the CLI last. Each version goes to `latest` when you approve it.

When the release includes a bot package, the same run queues a rebuild of
`ghcr.io/opeoginni/gitterm-bot`. After approving the npm versions, approve
`image-production` on GitHub. The job checks that all three bot versions in the
release commit match npm `latest` before pushing the image. It tags the image
with `latest`, the bot engine version, all three versions together
(`v<bot>-slack.<slack>-discord.<discord>`), and the commit. To rebuild on its own,
run **Publish Bot Image**.

When the release includes the CLI, or `.docker/` changed since the last
runtime release, run **Release GitTerm** with `target=runtimes` after the CLI
is live on npm (it refuses a version that isn't). That updates the images and
E2B templates that self-hosted installs use.

If staging fails partway, rerun the failed job. Versions already live are
skipped.

## Release runtimes and the platform

1. If the release affects Compute, merge a pin PR in the private Compute repo
   for the exact published runtime and CLI versions, and check the deployed
   revision is healthy.
2. Run **Release GitTerm** on `main` (`target=runtimes`, `platform` or `both`).
   Use **Pi version** to build `opeoginni/gitterm-pi` from `latest` or an exact
   version. Publish runtimes before the first platform release that expects
   this image.
3. Apply only the database migrations or catalog updates the release needs.
   For managed provider catalog changes, run `compute:setup` inside the Gitterm
   Railway service after Compute advertises the expected images. Back up and
   drain old workspaces before destructive migrations.
4. Approve `image-production` to move the image aliases.
