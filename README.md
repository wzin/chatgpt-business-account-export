# chatgpt-business-account-export

A browser console script that exports **all** of your ChatGPT conversations —
including on Business/Team/Enterprise workspace accounts, where the built-in
"Export data" feature is often unavailable or takes forever to arrive by email.

It talks directly to the same backend API the ChatGPT web app uses, so it
exports everything: full message trees, code blocks, tool calls, and
references to file attachments.

## Why

OpenAI's official data export is account-wide, arrives by email after an
unpredictable delay, and isn't reliably available for Business/workspace
accounts. This script exports conversations directly from your logged-in
browser session, with no server-side request or waiting period.

## Features

- Exports every conversation (including archived ones) as full JSON, with
  complete message trees — not just the visible transcript.
- Works with personal **and** workspace/Business accounts (auto-detects the
  workspace account ID from your session cookie).
- Resumable: progress is saved to IndexedDB, so if the tab is closed, the
  browser crashes, or you get rate-limited, rerunning the script picks up
  where it left off instead of starting over.
- Handles rate limiting (HTTP 429) and transient server errors with
  exponential backoff and jitter, plus periodic cooldown pauses to avoid
  tripping rate limits during large exports.
- Downloads results in chunks (JSON files of ~100 conversations each) so a
  large account doesn't produce one unmanageable file.
- Produces a manifest file summarizing the run: counts, errors, and a list of
  file attachments referenced across all exported conversations.

## Usage

1. Log in to [chatgpt.com](https://chatgpt.com) in your browser, on the
   account/workspace you want to export.
2. Open DevTools (`F12` or `Cmd+Option+I` / `Ctrl+Shift+I`) and go to the
   **Console** tab.
3. Copy the entire contents of [`export.js`](./export.js), paste it into the
   console, and press Enter.
4. Wait. The script logs progress as it goes (`[ChatGPT Export] ...`) and
   your browser will download files automatically as it goes — allow multiple
   downloads if prompted.
5. If it stops partway (rate limit, closed tab, network issue), just paste
   and run the script again in the same browser — it resumes automatically
   from saved progress instead of starting over.

Exporting is intentionally slow (roughly one conversation every ~12 seconds,
plus periodic cooldowns) to stay well under ChatGPT's rate limits. For an
account with thousands of conversations, expect the export to take several
hours; leave the tab open and your computer awake.

## Output files

- `chatgpt-export-chunk-NNNN.json` — one file per chunk of ~100
  conversations, each containing full conversation data.
- `chatgpt-export-manifest.json` — a summary of the run: how many
  conversations were listed/exported/failed, any errors encountered, and a
  map of file attachments (name, id, and which conversation referenced them).
  Note that this script only records attachment metadata — it does not
  download the attachment files themselves.

## Configuration

All tunables live in the `CONFIG` object at the top of `export.js`:

| Key | Purpose |
|---|---|
| `PAGE_SIZE` | Conversations listed per page when fetching the conversation list |
| `DELAY_BETWEEN_FETCHES` | Delay between fetching individual conversations |
| `DELAY_BETWEEN_PAGES` | Delay between listing pages |
| `MAX_RETRIES` / `INITIAL_BACKOFF` / `MAX_BACKOFF` | Retry/backoff behavior on rate limits and server errors |
| `PAUSE_EVERY` / `PAUSE_FOR` | Cooldown pause after every N conversations |
| `CHUNK_SIZE` | Conversations per downloaded chunk file |

If you have a smaller account and want a faster export, you can lower the
delay values — at the risk of hitting rate limits sooner.

## How it works

The script fetches an access token from ChatGPT's own session endpoint (using
your existing logged-in browser cookies — no credentials are entered or
stored anywhere else), then calls the same `backend-api` endpoints the web
app uses to list and fetch conversations. Progress (the conversation list,
which ones are done, errors) is saved to an IndexedDB database
(`chatgpt_export_db`) in your browser after each conversation, so the export
can be safely resumed. Once every conversation is exported successfully, the
saved progress is cleared automatically.

## Disclaimer

This project is not affiliated with, endorsed by, or associated with OpenAI.
It uses your own authenticated browser session to export your own data via
endpoints already used by the ChatGPT web app. Use it only on accounts you
own or are authorized to export, and in accordance with OpenAI's Terms of
Use. The author provides no warranty and is not responsible for any account
action taken as a result of using this script — see [LICENSE](./LICENSE).

## License

MIT — see [LICENSE](./LICENSE).
