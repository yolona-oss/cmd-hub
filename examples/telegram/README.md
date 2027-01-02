# The Telegram example moved

The [Sales Report Bot](../sales-report/README.md) now has its own directory. Older npm READMEs link here. Use the [hub](../sales-report/src/hub/app.ts) and [node](../sales-report/src/node/app.ts) sources in the new location.

- Follow the [tutorial](../../docs/tutorial/README.md) for a first command, a reading-time bot and a text file worker.
- Run the [integration checks](../../tests/integration/telegram/README.md) without a bot token.

Existing ignored configuration and node identities stay here. The new app reads its own configuration under `examples/sales-report/`.
