# Email Sorter

`email-sorter` is a terminal UI for IMAP inbox triage with pluggable LLM providers:

- OpenAI Platform API
- Anthropic API
- OpenAI ChatGPT/Codex OAuth for personal-use local workflows

## What It Does

- connects to an IMAP mailbox
- shows a folder-centric dashboard
- classifies messages into configurable categories
- supports `triage-only`, `suggest-and-confirm`, and `auto-apply-safe-actions`
- stores config separately from secrets and writes an audit history log

## Quick Start

```bash
npm install
npm run dev
```

The first launch opens a setup wizard in the terminal UI and stores:

- config in `~/.config/email-sorter/config.json`
- secrets in `~/.local/state/email-sorter/secrets.json`
- history in `~/.local/state/email-sorter/history.jsonl`
- learning memory in `~/.local/state/email-sorter/learning.json`

During setup, provider and model are selected from in-app lists using arrow keys or `j`/`k`, then `Enter`.

The Codex OAuth picker includes the current subscription-visible choices shown in the Codex model menu, including `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.3-codex`, `gpt-5.2-codex`, `gpt-5.2`, `gpt-5.1-codex-max`, and `gpt-5.1-codex-mini`.

## Controls

- `tab`: switch between folders, messages, and batch results when a batch has been classified
- `up/down` or `j/k`: move the current selection
- `c`: classify the current message
- `b`: classify a batch of messages from the current folder and open batch results
- `e`: edit the selected batch review entry when focus is on batch results
- `a`: apply the suggested action, or apply the selected reviewed batch action
- `A`: apply all reviewed batch actions with a mailbox change
- `m`: cycle mode
- `s`: edit provider and model settings
- `r`: refresh mailbox state
- `q`: quit

## Notes

- The Codex OAuth path mirrors the current local OAuth pattern used by personal Codex-style tooling. It is intentionally isolated from the standard OpenAI Platform path because upstream behavior may change.
- Mailbox writes in this version are limited to move/archive operations.
- Manual batch review edits are stored as learning memory. Future classifications pull the most relevant learned sender, domain, and topic patterns into the system prompt as advisory mailbox behavior.
