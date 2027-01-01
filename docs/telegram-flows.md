# Telegram guided flows

In a private chat, `/start` and `/menu` open the Telegram Home screen. The default Tools menu builds a form from the selected command's current argument tree. It fills in eligible saved values and defaults, asks for missing required values, and shows a review before submitting. Review buttons edit individual fields. Settings lists every field, including optional and nested ones.

A field with fixed choices or a boolean type uses buttons. Choice lists with more than 12 entries offer search. A text or number field accepts a typed value and may also offer a suggested value. Successful guided replies are removed from the chat when Telegram permits deletion.

## Empty-chat welcome banner

Set `telegram.welcomeBanner` to publish a bot description when the Telegram UI starts. Telegram displays this text in an empty private chat before the user sends `/start`. The description is stored by Telegram and can be displayed while the bot process is offline.

```json
{
  "telegram": {
    "welcomeBanner": {
      "description": "Compare monthly sales and see where refunds changed your result.",
      "translations": {
        "en": "Compare monthly sales and estimate the impact of refunds."
      }
    }
  }
}
```

The default description and each translation can contain up to 512 characters. Use a two-letter language key for translations. An empty string clears that description. Omit the entire setting to leave existing descriptions alone. Omitting a previously configured language leaves that language's description in place. A failed automatic sync is logged and the bot continues to start.

For the image or video shown above the description, open the bot in BotFather and choose **Edit Description Picture**. Telegram documents this as a separate field. [Telegram bot description and media](https://core.telegram.org/bots/features#about-text-description-and-profile-media)

## Catalog labels and sections

The hub's `commandCatalog.menu` maps command names to labels and sections. An explicit remote command can also carry its own `menu` declaration. Provide strings for all locales or objects with an English default and an optional Russian label.

```ts
const commandCatalog = {
    mode: 'merge',
    menu: {
        check_links: {
            label: { en: 'Check links' },
            section: { id: 'reports', label: { en: 'Reports' } },
        },
    },
} satisfies CommandCatalogOptions
```

Telegram uses sections as filters and searches command names, descriptions, labels, and the account's aliases. Web autocomplete uses the same role-filtered command menu and shows its labels and sections. Developers of other adapters can call `dispatcher.commandMenuFor()`; the CLI command and completion workflow continues through its existing entry points.

## Advisory field checks on Review

Generated forms show Review immediately. If a compatible node rejects a supplied value, Review lists the field under a correction prompt. Open Settings to edit it. In a batch, open the named tool and edit its fields. Run stays available when funding and access permit. A timeout or an older node leaves Review unchanged.

Declare a synchronous, side-effect-free `@CmdArg` validator on the node. For example, `@CmdArg({ validator: raw => URL.canParse(raw) })` checks URL syntax. The hub checks access and selects a live provider before sending only the declared validator inputs. Document references and contents stay out of Review requests. The node returns field paths, so write clear field descriptions for users who need to correct a value.

Review does not reserve credits or select the execution provider. Submission uses current access, pricing, balance and provider availability. To disable checks, [withdraw the node capability](node-deployment.md#rolling-out-advisory-validation) or roll back the Telegram integration independently.

## Drafts, history, and presets

Mongo storage publishes draft and activity repositories. The bot stores one unfinished generated form per account and bot for 24 hours after the 30-minute idle period. Opening a form after a restart loads the current command contract and checks eligibility again. The in-memory flow also works with a storage driver that supplies neither repository.

The default persistence policy saves the command and run summary. Allowlist individual argument paths under `telegram.draftFields` to retain their values in drafts, history, and presets.

```json
{
  "telegram": {
    "draftFields": {
      "check_links": ["report/title"]
    }
  }
}
```

Allow only values suitable for saving across sessions. Leave passwords, bearer tokens, private URLs and temporary file references out of this list. Reopening a saved form asks for any required values that were omitted or are no longer valid.

History covers guided runs for 30 days. The result and the history menu offer Again and Save preset. Presets can be renamed, replaced with confirmation, or deleted. Clearing history keeps presets. Use the bot's `start` payloads `run_<command>` and `preset_<id>` to open a form.

## Paste a link to open a form

Configure link rules in the hub's command catalog. For an explicit remote declaration, add `accepts` to the command. For local commands or merged remote offerings, use `commandCatalog.linkInputs`.

```ts
const commandCatalog = {
    mode: 'merge',
    linkInputs: [{
        command: 'check_links',
        arg: 'source/url',
        pattern: { hostname: 'example.org', pathPrefix: '/docs' },
    }],
} satisfies CommandCatalogOptions
```

The target is a slash-delimited string argument path from the command descriptor. Hostnames match exactly, with case ignored. The path prefix matches whole path segments. An empty pattern accepts any whole HTTP or HTTPS URL without embedded credentials. The hub checks the input locally and does not request the URL.

Outside a prompt, one eligible match opens its form with the link filled in. Several matches open a picker and offer a sequential batch. The batch review lists every selected command. Open any command to fill missing required fields or edit its settings. Returning to the batch keeps accepted answers. Discard edits restores the previous answers. The Run batch action appears when all selected forms are ready. Each command checks the current contract and access at submission. The bot combines text results in one summary, splitting it only at Telegram's message limit. Output files are delivered separately. Batch edits stay in the current flow session and leave the separate command draft intact. A URL sent while answering a question stays with that question.

The batch summary shows Again and Save preset for each run with a saved history entry. Each button names its command.

## Fields with multiple selections

Set `telegram.listFields` to map command names and slash-delimited string argument paths to choices. The argument should accept a JSON string containing an array of strings and should have no scalar `choices` constraint.

```json
{
  "telegram": {
    "listFields": {
      "check_links": {
        "output/sections": ["Summary", "Broken links", "Redirects"]
      }
    }
  }
}
```

The picker paginates large lists. Back cancels the edit and Done accepts the selection in the configured order. Required fields need at least one selection. Custom flows can use `mode: 'multi-select'` with `selection: { choices, required }`.

## Custom flows

For a custom bot, call `TelegramUI.useFlow()` before starting the UI.

```ts
import { TelegramUI } from '@cmd-hub/ui-telegram'

const telegram = new TelegramUI().useFlow({
    home: 'home',
    screens: {
        home: {
            text: 'Link Desk',
            rows: [[{ kind: 'screen', label: 'New report', to: 'title' }]],
        },
        title: {
            text: 'Choose a suggestion or type your own report title.',
            rows: [
                [
                    { kind: 'answer', label: 'Site audit', value: 'Site audit' },
                    { kind: 'answer', label: 'Link report', value: 'Link report' },
                ],
                [{ kind: 'back', label: 'Back' }],
            ],
            prompt: {
                key: 'title',
                mode: 'suggestions',
                next: 'review',
                validate: value => value.trim().length > 0 && value.length <= 40
                    ? undefined
                    : 'Enter a title between 1 and 40 characters.',
            },
        },
        review: {
            text: answers => `Create “${answers.get('title')}”?`,
            rows: [
                [{ kind: 'run', label: 'Create report', command: 'report', args: { title: { answer: 'title' } } }],
                [{ kind: 'back', label: 'Edit title' }],
            ],
        },
    },
})

app.useUI(telegram)
```

The example requires a registered `report` command with a string argument path named `title`. In explicit catalog mode, declare the command and its argument contract in the hub catalog.

- Use `text` for direct entry, `choice` for button selection, and `suggestions` for both. The same prompt validator runs for button and typed input. The dispatcher checks the current account and command availability on execution. Command argument choices, types, and required fields also apply when the flow submits its mapped values.
- Use `kind: 'form'` to open the form generated from a catalog command, or `kind: 'command'` to route through the existing typed command handler. Use `kind: 'run'` to submit a custom argument mapping directly. A mapping can supply a prior answer or a fixed value.
- Supply static screen text and rows or compute them from the current answers and authenticated context. A prompt's `next` can also be a function. Return the destination screen ID. Use `delivery: 'send'` for a new message. The default edits the active message.
- Use a custom prompt's `picker` to request a contact, location, or group chat. Values are serialized as a phone number, a latitude and longitude pair separated by a comma, or a chat ID. Generated string fields can opt in through `displayHint` values `telegram:contact`, `telegram:location`, or `telegram:chat`. For document input, use the prompt's `document` hook to consume Telegram file metadata and return the application's argument value.
- Set `includeActivityScreens: true` to include the built-in history and preset screens in a custom flow when an activity repository is installed. Link to the `history` and `presets` screens from your home menu.
- Guided responses bypass raw message history. Custom flow navigation is held in memory and expires after 30 minutes of inactivity. External links use Telegram URL buttons. Applications can use the existing Telegram plugin hooks for direct Telegraf integration.

## Accept documents in a generated form

Set `displayHint: 'telegram:document'` on a string argument and install a file backend with `writeInput`, such as GridFS. Telegram downloads the attachment through the bot's configured HTTP agent when present. The built-in limit is 20 MiB per Telegram upload. A remote invocation also has a 20 MiB combined document limit.

The argument holds a temporary reference. Resolve it in the local command through the same Telegram UI instance:

```ts
const chunks = await telegram.openInputFile(
    ctx, 'import_rows', 'document', args.getOrThrow('document'),
)
for await (const chunk of chunks) {
    // Consume a chunk of the uploaded document.
}
```

For a remote command, the hub sends the document bytes and metadata to one compatible node on the existing Invoke RPC. The node must advertise `node.invocationInputFiles.v1` and declare the same document field. A remote one-shot can read `ctx.inputFiles?.get('document')`. A subclass of `BaseCommandService` can read `this.getInputFile('document')` after construction. Both APIs take argument paths relative to the application argument tree. The remote string argument contains the filename.

References are scoped to one account, command, and field. A new run can use an attachment for up to 30 minutes after upload, or until the bot restarts. After confirmed completion, the hub removes the input once all active runs release it. Validation retries keep the input available, and an uncertain outcome leaves cleanup to expiry. References are excluded from drafts, history, and presets. GridFS sweeps expired input blobs and their metadata. A custom document hook remains available for applications with their own transfer contract.

## Telegram client smoke test

Apps can call `telegram.hideRunPanelFor('read_document')` to skip automatic posting of the progress panel for a command. The run remains available from Active jobs while it runs, and its result is delivered normally.

Use a staging bot, a test account, and a node that advertises input document support. A document command should report a harmless property such as the number of bytes read.

1. In a private chat, open `/start`, find the command, and attach a small test document. Verify that the review shows the attachment. Run the command and compare its result with the uploaded size.
2. Open a second command with fixed choices and a custom text alternative. Try both routes, return to the menu, and resume the form.
3. Paste a URL with several matches, review a batch, and tap Run twice. Verify one result per selected command.
4. Open an active job and return to the menu. Check that the progress panel updates and the final reply arrives separately.
5. Test the native picker used by the app. Check that Telegram dismisses the temporary keyboard after an answer or Back.


## Billing and operator commands

With `storage.billingLedger` enabled, `/credits` shows available credits. Configure Stars packages under `telegram.starsPackages`, with a package key and positive integer `stars` and `credits` values. Use `/credits CODE` for a purchase discount, `/redeem CODE` for an expiring-credit grant, and `/renew` to review a prepaid subscription renewal. Guided batch review defaults to full funding. Set `telegram.billingBatchMode` to `partial` to run the funded items and keep the remaining items for another confirmation.

Masters can use `/admin_accounts` and `/admin_availability` for read-only inspection. Use `/admin_prepare` for account and node changes. Billing controls include `/admin_price`, `/admin_plan`, `/admin_promo`, `/admin_campaign`, `/admin_refunds`, and `/admin_billing_stats`. A prepared mutation shows a code for `/admin_confirm`. Codes expire after five minutes and are tied to the actor and interface. The trusted local CLI uses the same operations.

### Checking availability

In a private Telegram chat, a master can send `/admin_availability` for the first page. Send the full command shown beside Next or Previous, such as `/admin_availability 2`. Each reply contains up to 15 rows. Missing or out-of-range page numbers open page one. Each request reads current permissions and provider state, so entries can move when nodes connect or disconnect.

Node rows show registration state and connectivity separately. Command rows identify eligible providers and explain exclusions such as a disabled node, a command restriction, a rejected catalog entry or missing interface capabilities. A command with no eligible provider has its own row. Eligibility describes routing for this interface. A particular run can also require file or session support.

Only endpoints in `access.observedHubs` on the requested page receive a HEAD request. The report shows the configured position and URL origin. A response, including a redirect or an HTTP error, proves reachability only. The hub does not follow redirects. A failed request or three-second timeout appears as unreachable.
