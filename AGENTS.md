# AGENTS.md

cmd-hub is a TypeScript SDK for routing Telegram, web and CLI commands through a hub to local handlers or worker nodes. These instructions apply repository-wide.

## Source and tests

- Each workspace keeps TypeScript in `src/`. Under `packages/`, `common` defines contracts, `core` runs the hub, `transport` handles gRPC, `node` executes commands and `cli` provisions nodes.
- `plugins/storage/mongo/` implements MongoDB storage and GridFS. `plugins/ui/` contains the CLI, Telegram and web adapters.
- Jest uses each workspace's `jest.config.js` and `src/**/__tests__/**/*.test.ts`. The shared Chalk mock lives in `packages/common/src/__mocks__/`.
- The [tutorial](docs/tutorial/README.md) contains the small runnable lessons. The sales demo lives in `examples/sales-report/` and smoke scenarios in `tests/integration/telegram/`.

## Validation

Use Node.js 24 and pnpm 10.33.0 from the repository root. Run the [CI checks](.github/workflows/ci.yml) in order for implementation changes.

```fish
pnpm install --frozen-lockfile
pnpm run build
pnpm run test:coverage
pnpm --filter @cmd-hub/telegram-example run smoke --suite all
```

- Build before focused tests. For example, run `pnpm --filter @cmd-hub/ui-telegram exec jest --runInBand src/__tests__/guided-flow.test.ts`.
- `test:coverage` runs workspace tests including the Markdown tutorial, enforces per-package coverage thresholds and checks dependency declarations. Telegram smoke runs separately with simulated updates and payments.
- Integration and smoke tests need local MongoDB and gRPC ports. A cold cache may require a MongoDB binary download. Report skipped or failed checks.
- Test wire changes against a peer without the new capability.
- For documentation changes, verify relative links and heading anchors. Preserve the [published SDK guide paths](docs/contributing/README.md#maintain-the-guides).

## Formatting and generated files

- Write Markdown in English and terminal examples in Fish. Shell scripts follow their shebang.
- Use four spaces, single quotes and no trailing semicolons in hand-written TypeScript. Import across workspaces by package name, such as `@cmd-hub/common`.
- Under `packages/transport/src/grpc/`, edit `protos/*.proto` and regenerate tracked `generated/*.ts` with `pnpm --filter @cmd-hub/transport run gen-proto`. If the bundled compiler is missing, set `CMD_HUB_PROTOC` to the system `protoc` path.
- Keep `build/`, `coverage/`, `tsconfig.tsbuildinfo`, `.local/`, `.env` and private `config.json` files out of Git. Use `examples/sales-report/config.example.json` for shared defaults.

## Deployment boundaries

- The hub owns the catalog, account records, access checks and billing decisions. Each node registers with one hub, advertises capabilities and validates remote inputs before execution.
- Use [mutual TLS](docs/node-deployment.md) for both gRPC directions in production and HTTPS for cross-host GridFS uploads. Reserve `insecure: true` for local development and tests.
