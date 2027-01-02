# Verify and publish SDK packages

[Documentation](../README.md) · [Contributor guide](README.md)

Run these checks on the reviewed release commit with Node.js 24 and pnpm 10.33.0. Use the [SDK guide](../sdk.md) for installing the released packages in an application.

## Keep SDK versions aligned

Set the SDK version in [the common package manifest](../../packages/common/package.json) and run `pnpm run sync:sdk-version` from the root. This updates the seven package manifests, publication channels and existing version exports. Review the diff and update the [changelog](../../CHANGELOG.md) in the same PR. This command runs locally and creates no Git or registry tags.

## Verify the archives

From the repository root, with Git, Bash and tar available, run the following in Fish.

```fish
pnpm install --frozen-lockfile
pnpm run check:sdk
```

The [SDK check](../../scripts/check-sdk.mjs) cleans the seven SDK build directories and rebuilds them. Avoid running it alongside another build. It packs with pnpm, compares each archive with tracked sources and checks package versions, dependencies, public entry points and declarations. Each archive must include a root README that names the package. The transport package needs both generated gRPC bindings. The web package needs its HTML page. Unexpected files, stale output and common embedded credential patterns fail the check. Review the release diff for sensitive material as well.

The check installs the archives in a temporary project outside the workspace. It redirects internal dependencies to the same tarballs after verifying their packed versions. It disables hoisting, compiles the sales demo and test harness with strict declaration checks and runs the `telegram-release` scenario against a local hub, node and MongoDB replica set. The test uses simulated Telegram input. It exercises typed dispatch, permissions, pagination and concurrent service sessions.

Successful runs print a new `.local/sdk-*` directory containing only the seven verified archives. Keep that exact set together. The check needs temporary loopback ports. On a cold machine pnpm and MongoDB may download dependencies and a database binary. With populated caches, `pnpm run check:sdk --offline` uses pnpm's offline mode. MongoDB maintains a separate binary cache.

To compare two builds, use the same Node and pnpm versions and run `env UV_THREADPOOL_SIZE=1 pnpm run check:sdk --offline` with warm caches. During the v2.0.0 release, concurrent workspace dependency resolution changed the key order in some packed manifests. Investigate any differences before publishing.

## Publish and verify the downloads

1. Confirm the npm scope owner, publishing account, package access, versions and tag. Check the registry for existing versions and record the current tags. Obtain separate publication approval after release review.
2. Run `pnpm run check:sdk` on the approved commit. Stop on any failure. Publish only verified archives, in dependency order. Start with common, then transport, core, node, storage-mongo, ui-telegram and ui-web. Explicitly select the approved staging tag. Exclude both CLI packages and all private workspaces.
3. After publication, run `pnpm run check:sdk --published` from the same commit with read access to the intended registry. This installs the exact manifest versions without local overrides. Verify the downloaded archive digest for each package. Promote `latest` only after the stable versions pass these checks and receive approval. Verify both `latest` and `next` on every package.
4. If any package fails, stop promotion. Preserve the previous stable tag or restore its recorded target with authorization. Correct the package, issue a new version and rerun the checks.

A new package can acquire `latest` on first publication even when you choose `next`. Check the actual registry state before announcing a candidate. Record the commit, tags, integrity checks, consumer results and live testing limits in the [release record](../releases/verification.md).
