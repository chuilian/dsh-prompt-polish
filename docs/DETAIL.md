# Prompt polish

One-click prompt rewriting for the DeepSeek Harness Web composer: a sparkle button
rewrites the draft into a professional, unambiguous, executable prompt using the
profile's own model, then shows a before/after comparison before anything is sent.

## What it does

Click **美化** / **Polish** in the composer control row. The Host rewrites the draft,
holds the result for review, opens a comparison panel naming every edit, and lets you
replace the composer draft or copy the rewrite. Nothing is sent to the agent until
you send it yourself. The rewrite preserves intent, removes vagueness, fixes language,
improves logic and executability, and reproduces code and paths verbatim.

Around that one call the panel adds what does not need a model at all:

- **Six modes** — `polish`, `clarify`, `structure`, `concise`, `spec`, `diagnose` — chosen
  from the toolbar; the mode changes the task, not just the tone.
- **Alternatives** — ask for 2 or 3 rewrites and switch between them; the diff and the lint
  score follow the selection.
- **A word-level diff** — what was added and removed, token by token, CJK-aware.
- **A local lint score** — eleven rule checks on the Host with no model call, shown as
  before → after with the rules that were fixed and the rules that survived.
- **Preset templates** — five categories of skeleton rendered locally, so they work exactly
  when the model route is busy.
- **Undo and redo** — the last 20 replacements can be stepped back and walked forward again
  without re-running anything; a preset write counts as a replacement.
- **A busy route says so** — a 429 at admission is retried on `retryDelaysMs` and then reported
  as `model-busy` ("the model is busy, try again in a few seconds"), not as a generic failure.
- **A result cache** — an identical draft asked twice inside `cacheTtlMs` is answered from
  memory and the panel says so.

## Configuration

Optional, in this plugin row's config block: `enabled`, `provider`/`model` (pin a
route), `maxInputChars` (8000), `maxOutputTokens` (16384), `timeoutMs` (150000),
`reasoningEffort`, `retryDelaysMs`, `maxVariants` (3), `cacheTtlMs` (600000),
`historySize` (20), `trustedHosts`. See the [README](../README.md) for details.

## Security

The polish route is fenced like DSH's own `/api` bridge: loopback / listener bind
address / declared trusted authority host check, `Sec-Fetch-Site` and `Origin` fences,
256 KiB capped and drained bodies. The Host never reads files or session logs and logs
only lengths and hashes of drafts, never their content.
