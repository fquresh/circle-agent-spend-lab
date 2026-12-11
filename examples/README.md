# Examples

## Telegram approver

[telegram-approver.ts](telegram-approver.ts) asks a person to approve a purchase on a separate Telegram bot chat.
It has no dependencies beyond `fetch` and `node:crypto`.

### Why an out-of-band approver

The harness asks for approval when a quote is above `approvalAboveUsdc`.
If the agent can read or answer that question, it can approve its own purchase.
A personal assistant often runs in the same terminal or browser as the person, so a local prompt is not enough.
This approver sends the question to a Telegram bot chat on a separate phone.
Only a tap from one allowlisted Telegram user id in that chat counts.
The agent has no tool that reads that chat, presses its buttons or holds the bot token.

### How it decides

1. The harness calls `approve(description, details)` with the exact terms.
2. The approver claims `details.recordId`. A second request for the same `recordId` returns `false` and sends nothing.
3. It sends one message with the terms, an expiry time and a random request nonce.
   The message has two buttons: `Approve` (`approve:<nonce>`) and `Deny` (`deny:<nonce>`).
4. It polls `getUpdates`.
   It ignores taps from other users, taps from other chats and buttons with another nonce.
5. A valid `Approve` tap returns `true`. A valid `Deny` tap returns `false`.
6. A timeout, an API error or a network error returns `false`.

### Use it with the harness

```ts
import { createTelegramApprover } from './examples/telegram-approver';

const approve = createTelegramApprover({
  botToken: process.env.TELEGRAM_BOT_TOKEN!,
  chatId: process.env.TELEGRAM_CHAT_ID!,
  allowedUserId: process.env.TELEGRAM_ALLOWED_USER_ID!,
  timeoutMs: 60_000,
});
const harness = new Harness({ service, policy, transport, identity, live, request, journal, approve });
```

Options:

| Option | Default | Meaning |
|---|---|---|
| `botToken` | required | Token of the approval bot |
| `chatId` | required | Numeric id of the chat with the bot |
| `allowedUserId` | required | Numeric Telegram user id that may approve |
| `timeoutMs` | `60_000` | Time before the request expires and denies |
| `pollIntervalMs` | `1_000` | Time between `getUpdates` calls |
| `apiBaseUrl` | `https://api.telegram.org` | Bot API address |
| `fetchImpl` | `globalThis.fetch` | Fetch function, for tests |

Keep the bot for approvals only.
The approver reads the bot's updates with `getUpdates`, so the bot must have no webhook and no other reader.
The approver never puts the token in a message, an error or the console.

### Environment variables

| Variable | Meaning |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Token of the approval bot |
| `TELEGRAM_CHAT_ID` | Numeric id of the chat with the bot |
| `TELEGRAM_ALLOWED_USER_ID` | Numeric Telegram user id that may approve |

`bun examples/telegram-approver.ts` reads these variables and runs one offline dry run.
A scripted Telegram API replaces the network, prints the message and taps `Approve`.
The dry run sends nothing to Telegram.
Without the variables, it prints a usage note and exits.

### Journal anchor

`details.journalHeadHash` is optional.
When the harness keeps a hash-chained journal and passes its head hash, the message shows it.
Each journal entry includes the hash of the entry before it, so the head hash commits to the whole journal at that point.
The Telegram chat keeps a copy of that hash off the machine.
If the journal has no entry yet, the hash is `GENESIS`.
`journal:verify --head GENESIS` passes, but that anchor protects nothing.
A later edit to the local journal changes the chain, and the copy in the chat no longer matches.
This shows that the journal changed. It does not restore the original entries.

### Limits

- The used `recordId` values and the `getUpdates` offset live in process memory. A restart forgets them.
- Telegram and the phone are outside this sample's control. If the bot token leaks, revoke it with BotFather.
- Approval is one gate. The harness checks identity, policy, budget and price before it asks, and checks identity again after the answer.
