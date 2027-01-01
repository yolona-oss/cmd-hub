# cmd-hub v2 release candidates

> We did not test Telegram workflows with a live bot or process real payments, refunds or payouts. Migration and rollback tests used synthetic data only.

## 2.0.0-rc.2

All seven [SDK packages](sdk.md) now include a README with installation steps and a runnable example. The archive check verifies that each README names its package. The SDK versions and internal dependency pins advance together. Command behavior, wire formats and storage schemas are unchanged from `2.0.0-rc.1`.

Use the [local package check](sdk.md#try-the-packages-from-a-checkout) before publication. After publication under `next`, pin each SDK package you use to the same candidate version.

## 2.0.0-rc.1

The first candidate passed isolated installation checks from both local tarballs and the public registry. At first publication npm assigned both `next` and `latest` to this pre-release. A stable release still requires separate approval.

## What changes for applications

- **Identity and access.** Telegram and browser login use the same Telegram-backed principal. The hub checks account status, command roles and provider eligibility. Web passwords and invitations are retired. Review master IDs and operator ownership before upgrading.
- **Command routing.** The hub supports explicit declarations and merge mode. Eligible nodes can advertise advisory argument validation. Telegram can ask a node to check inputs before execution. Actual dispatch still checks access, live capacity and command inputs.
- **Telegram.** Guided workflows support typed commands, saved inputs and result actions. Review field retention allowlists and keep temporary document references out of saved inputs. See [guided flows](telegram-flows.md).
- **Administration and federation.** Operators can inspect their own resources. Availability screens show eligible providers and reasons for blocked commands. Managed service sessions expose only configured paths. Review node ownership, compatibility IDs and approved session fields.
- **Billing.** Optional billing supports credits, subscriptions, refunds and operator statements. Manual payouts remain the default. Review each provider, currency, country and recipient method before enabling transfers. The YooKassa adapter does not establish support for other providers.

## Upgrade checklist

1. Read the [migration runbook](identity-migration.md). Stop writers, rehearse both restores and review every legacy identity. The upgrade removes web-only accounts and their owned data. It blocks conflicting ownership and shared modules or sessions scheduled for deletion.
2. Replace `telegram.primaryAdminId` with reviewed `access.masterTelegramIds`. Invalidate legacy browser sessions. Verify permissions, settings, aliases and service sessions for retained accounts.
3. Upgrade compatible nodes before enabling [advisory validation](node-deployment.md#rolling-out-advisory-validation). Use mTLS in both directions. Keep billing and federation disabled unless separately configured and verified.
4. Pin matching SDK versions, rebuild consumers and repeat the local verification in the [installation guide](sdk.md). The CLI packages and Telegram example are excluded from this release.

## Remaining release checks

- The Telegram walkthrough used simulated input. Live bot and client behavior still need verification.
- [Provider reconciliation](superpowers/specs/2026-12-30-billing-and-credits-design.md) includes simulated Stars and merchant events. Payout sandbox evidence covers outgoing transfers only. Verify each enabled operation against its intended test environment, including callback delivery, replay, refunds and ambiguous settlements. Keep unverified integrations disabled.
- The [rollback timing](superpowers/specs/2026-12-29-identity-and-access-design.md#migration-rehearsal-2027-01-01) used synthetic data. Each deployment needs a timed restore with its own backup, matching v1 build and configuration. On failure, stop writers and reconcile post-backup transactions before reopening.
- Before stable promotion, verify the registry tags and repeat the [isolated consumer checks](sdk.md#release-verification) with the final package versions.
