# Changelog

## 2.1.0 (unreleased)

- Register interfaces and middleware through `hub.use()`. Existing `useUI()` calls remain supported. Plugins can declare local capability requirements and UIs can release resources in `onAppDetach()`. See the [plugin guide](docs/architecture/plugins.md).
- Read a script option with `argument()` or opt into [application startup arguments](docs/reference/startup-arguments.md). Apps, middleware, UIs and scripts can use Zod schemas for inferred types, required values, defaults and custom validation. Existing Node option declarations still work.
- Use `app.start()` for startup and shutdown, or `app.loadConfig()` for configuration-only tasks. Hub and node applications share configuration validation. Telegram and web adapters can take settings from their host application.
- Application-managed bootstrap settings are read-only through `/config`. Edit the source settings and restart. Keep system and user settings in their repositories. Conflicting constructor and application settings now fail explicitly.
- The [sales example](examples/sales-report/README.md#upgrade-an-earlier-checkout) uses a private worker identity and one configuration file for the hub and banner. Migrate earlier flat demo settings before running it.

## 2.0.0

See the [release notes](docs/releases/v2.0.0.md) and [verification record](docs/releases/verification.md).
