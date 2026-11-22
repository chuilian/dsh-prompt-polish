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

## Configuration

Optional, in this plugin row's config block: `enabled`, `provider`/`model` (pin a
route), `maxInputChars` (8000), `maxOutputTokens` (16384), `timeoutMs` (150000),
`reasoningEffort`, `retryDelaysMs`, `trustedHosts`. See the [README](../README.md) for
details.

## Security

The polish route is fenced like DSH's own `/api` bridge: loopback / listener bind
address / declared trusted authority host check, `Sec-Fetch-Site` and `Origin` fences,
256 KiB capped and drained bodies. The Host never reads files or session logs and logs
only lengths and hashes of drafts, never their content.
