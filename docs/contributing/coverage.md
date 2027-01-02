# Package coverage

[Documentation](../README.md) · [Contributor guide](README.md)

Run the following from the repository root with Node 24 and pnpm 10.33.0.

```fish
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:coverage
pnpm --filter @cmd-hub/telegram-example run smoke --suite all
```

The [test script](../../scripts/test.sh) runs both CLI test scripts unchanged. It then runs each SDK package’s Jest suite in a separate process with Babel coverage and checks workspace dependency declarations after the suites pass. Use `pnpm run test` for the regular uninstrumented run. The Telegram harness compiles and runs the tutorial during the workspace tests. Smoke scenarios run separately.

Each covered workspace writes `coverage/coverage-summary.json`. The [workflow](../../.github/workflows/ci.yml) uploads the summaries as one `package-coverage` artifact, preserving workspace paths. A failed package threshold still allows the other packages to produce reports. Inspect the `total` entry for package results and the file entries for gaps.

## Baseline and minimums

Two local runs on 2027-01-01 with Node 24.24.0 and pnpm 10.33.0 produced identical per-file counts and totals against the source at `f13f9b5`. The seven reports included 327 source files, 54 of which had executable lines but no hits. Both coverage runs passed 597 tests.

Each cell lists the measured percentage followed by the enforced minimum percentage. The minimum takes the whole number below the measurement and subtracts one percentage point to allow small variations. Jest checks each package independently using `coverageThreshold.global` in its own `jest.config.js`.

| Package | Statements | Branches | Functions | Lines |
| --- | ---: | ---: | ---: | ---: |
| [`@cmd-hub/common`](../../packages/common/jest.config.js) | 49.53 / 48 | 33.83 / 32 | 32.46 / 31 | 49.82 / 48 |
| [`@cmd-hub/core`](../../packages/core/jest.config.js) | 54.91 / 53 | 46.19 / 45 | 47.23 / 46 | 57.21 / 56 |
| [`@cmd-hub/node`](../../packages/node/jest.config.js) | 77.49 / 76 | 64.17 / 63 | 81.75 / 80 | 79.58 / 78 |
| [`@cmd-hub/transport`](../../packages/transport/jest.config.js) | 45.24 / 44 | 39.38 / 38 | 41.61 / 40 | 45.67 / 44 |
| [`@cmd-hub/storage-mongo`](../../plugins/storage/mongo/jest.config.js) | 61.98 / 60 | 64.10 / 63 | 60.19 / 59 | 65.08 / 64 |
| [`@cmd-hub/ui-telegram`](../../plugins/ui/telegram/jest.config.js) | 67.17 / 66 | 60.52 / 59 | 63.16 / 62 | 70.62 / 69 |
| [`@cmd-hub/ui-web`](../../plugins/ui/web/jest.config.js) | 52.51 / 51 | 41.79 / 40 | 48.57 / 47 | 56.17 / 55 |

Coverage includes TypeScript under each workspace’s `src`, including files the tests never import. The source glob excludes declarations, tests, mocks, fixtures and generated bindings. Build output is outside the source tree. Type-only modules can have no executable statements to report. A package gets credit only for its own suite. The separate smoke scenarios do not contribute to the percentages.

## Verification and rollback

A negative check raised the common package’s line minimum to 100% for one run. All 124 tests passed, but Jest reported 49.82% line coverage and pnpm exited with status 1. The test used a temporary output directory and left the workspace minimum unchanged.

When a package misses a minimum, inspect changed source and its per-file results first. If repeated runs of the same revision show an unstable metric, remove that metric from the affected workspace’s threshold while investigating. Keep collection, artifact upload, dependency checks and smoke scenarios enabled.
