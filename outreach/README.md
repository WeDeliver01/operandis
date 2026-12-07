# Outreach: one-time consent requests

Sends short, individually written emails to researched prospects through Resend, from `admin@operandis.co.za`.
Each email points out a specific, observed problem and asks once whether the business would like more information.

## Why it works this way (POPIA s69)

Electronic direct marketing needs prior consent. A business that has not refused may be approached **once** to ask for
that consent. The tool enforces this:

- **Dry run by default.** Nothing leaves without `--live`, an API key and a typed `SEND` confirmation.
- **Explicit approval per prospect.** Drafts start as `"approved": false`.
- **Holds.** Drafts whose research is thin (single directory source, website not checked, or notes asking for confirmation) carry `"hold": true` and cannot be sent, even if approved, until released.
- **Once per address, across every campaign.** Every send is written to `state/sent-ledger.jsonl`; an address in the ledger is never emailed again, whatever campaign file it appears in.
- **Refusals stick.** A "no" or unsubscribe reply goes to `state/suppression.jsonl` and is never contacted again.
- **No follow-up chasers.** A non-reply is a non-consent. Only a "yes" leads to further email.

This is engineering, not legal advice: have the approach reviewed before scaling up.

## Data stays off GitHub

This repository is public. Prospect files (`outreach/data/*`) and send state (`outreach/state/`) are gitignored because they hold
third-party contact details. Copy the campaign file to the server directly, e.g.

```bash
scp prospects.json user@web01.operandis.co.za:/srv/operandis/outreach/data/
```

Back up `outreach/state/` on the server: the ledger is what guarantees nobody is emailed twice.
`data/example-campaign.json` is fictional and documents the format.

## Commands

Node 22+, no dependencies. Run from the repository root.

```bash
node outreach/send.mjs status                     # who would be sent, and why not
node outreach/send.mjs preview                    # writes outreach/state/preview-<campaign>.html
node outreach/send.mjs approve P-002 P-016        # approve specific drafts
node outreach/send.mjs release P-140              # clear a hold once you have verified the business
node outreach/send.mjs send                       # dry run: lists what would go out
RESEND_API_KEY=re_xxx node outreach/send.mjs send --live --limit 5
node outreach/send.mjs response P-002 yes         # they said yes: send the overview yourself
node outreach/send.mjs response P-016 no          # suppress
node outreach/send.mjs suppress someone@example.co.za "asked not to be contacted"
```

Options: `--file <campaign.json>` (default `outreach/data/prospects.json`), `--state <dir>`, `--limit <n>` (default 10),
`--delay <ms>` between sends (default 2000), `--yes` to skip the typed confirmation.

A failed send stops the run so you can check the error; already-sent prospects are recorded and will be skipped next time.
Retries are safe: each request carries an idempotency key of `<campaign>:<prospect id>`.

## Before the first live run

1. Confirm `admin@operandis.co.za` receives mail. Replies are the whole point, and Resend's MX record showing as pending does not tell you whether the mailbox works. Send it a test from a personal address.
2. Add a DMARC record for operandis.co.za if there isn't one (start with `v=DMARC1; p=none; rua=mailto:admin@operandis.co.za`).
3. Start small: `--limit 3`, check the emails arrive in Gmail and Outlook inboxes rather than spam, then continue.

## Tests

```bash
pnpm run test:outreach
```
