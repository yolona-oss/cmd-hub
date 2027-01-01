# Administer a hub

[Documentation](../README.md) · [Access policy](../architecture/access.md) · [Node deployment](../node-deployment.md)

Use a private Telegram chat with an active master account. The trusted in-process CLI can also run shared administrative operations. The [provisioning tool](../reference/cli.md) handles certificates separately.

## Configure access

Set the master allowlist in the hub configuration. Replace the sample ID with a reviewed Telegram user ID. Include only endpoints you intend the hub to contact.

```json
{
  "access": {
    "masterTelegramIds": ["123456789"],
    "observedHubs": ["https://status.example.org/health"]
  }
}
```

The Telegram starter reads top-level `masterTelegramIds` and also requires these accounts in `testerTelegramIds`. Shared administrative commands require an audit repository. MongoDB storage provides one by default.

## Checking availability

In a private Telegram chat, a master can send `/admin_availability` for the first page. Send the full command shown beside Next or Previous, such as `/admin_availability 2`. Each reply contains up to 15 rows. Missing or out-of-range page numbers open page one. Each request reads current permissions and provider state, so entries can move when nodes connect or disconnect.

Node rows show registration state and connectivity separately. Command rows identify eligible providers and explain exclusions such as a disabled node, a command restriction, a rejected catalog entry or missing interface capabilities. A command with no eligible provider has its own row. Eligibility describes routing for this interface. A particular run can also require file or session support.

Only endpoints in `access.observedHubs` on the requested page receive a HEAD request. The report shows the configured position and URL origin. A response, including a redirect or an HTTP error, proves reachability only. The hub does not follow redirects. A failed request or three-second timeout appears as unreachable.

## Review a change

1. Use `/admin_accounts` to find the account or `/admin_availability` to inspect a node. Check the target identifier.
2. Open `/admin_prepare` and choose the action and target. Supply a reason for bans, credit corrections and node disablement. Administrative bans cannot target the master allowlist.
3. Check the preview. Send `/admin_confirm` with the displayed code from the same account and interface within five minutes. Each code works once. If it expires or the process restarts, prepare a new change.
4. Verify the resulting state and audit entry. The hub checks authorization again at confirmation. If the reply was interrupted, inspect the state before repeating the change.

The MongoDB audit retention setting is `storage.adminAuditRetentionDays` and defaults to 365 days. Transaction-capable MongoDB can commit changes and audit entries together. On standalone MongoDB, account and node updates use separate audit writes.

## Manage a node

| Action in `/admin_prepare` | Result |
| --- | --- |
| `node-approve` | Admit a pending identity |
| `node-disable` | Stop new assignments and allow running work to finish |
| `node-force-disable` | Also request cancellation of active runs after the state change commits. Persisted billing checkpoints still apply. |
| `node-enable` | Restore a disabled identity |
| `node-commands` | Choose `all`, `none` or a comma-separated list of allowed commands |

After re-enabling a worker, check its connection and eligible commands. For permanent removal, see [node-remove](../reference/cli.md#node-remove).

## Optional controls

- **Billing.** Use `/admin_billing_stats`, `/admin_billing_reconcile` and `/admin_refunds` to inspect [credits and payments](billing.md). Review prices, plan versions, promotions and campaigns with `/admin_price`, `/admin_plan`, `/admin_promo` and `/admin_campaign`. Confirm a campaign only after checking its audience and expiry.
- **Federation.** Use `/admin_operator_applications` for applications and `/admin_statements` for draft statements. [Federation](federation.md) explains ownership, settlement and the distinction between an approved statement and a paid one.

Unexpected failures include a short reference. Search for that reference in the hub logs or, for remote execution, on the serving node. Keep command inputs, callback data and payment identifiers out of support reports.
