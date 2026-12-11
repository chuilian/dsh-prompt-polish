# dsh-prompt-polish


**提示词美化 / Prompt polish** — a one-click prompt rewriter for the DeepSeek Harness Web composer.

Your draft usually reaches the agent exactly as you typed it. This plugin adds the missing
step: a sparkle pill in the composer that rewrites the draft into a professional,
unambiguous, executable prompt, and then shows you the before/after comparison before
anything is sent.

![icon](icon.svg)

## What it does

Click **美化** (or **Polish**) in the composer's control row:

1. The Host analyses the draft and rewrites it with the profile's own model — the same
   route the composer is already talking to.
2. The rewrite is held back for review. Nothing is sent to the agent.
3. A comparison panel opens with the original on the left, the rewrite on the right, and a
   list naming every edit.
4. **替换输入框** replaces the draft so you can keep editing or send it. **复制** copies the
   rewrite, **重新美化** runs the model again.

Everything else the panel offers is described under [Beyond one rewrite](#beyond-one-rewrite).

The rewriting policy, in the order the instructions state it:

| Duty | What that means in practice |
|---|---|
| Preserve intent | No requirement, file, technology, or datum is invented; no constraint, name, path, number, or example the author gave is dropped. An unknowable detail stays an explicit placeholder (`<目标文件>`) rather than a silent guess. |
| Remove vagueness | "优化一下", "有点问题", "差不多", "something like" become concrete and checkable. |
| Fix language | Grammar, punctuation, spelling, and casual or unprofessional wording, in the draft's own language — the rewrite is never translated. |
| Improve logic and executability | Organized as goal → requirements → constraints → deliverables → acceptance criteria, numbered when it helps, with every requirement independently checkable and obvious missing prerequisites filled in. |
| Repair logic | Contradictions, duplication, reversed causation, and missing preconditions are merged or reordered. |
| Stay proportionate | A short request stays short. No padding, no boilerplate, no invented persona. |
| Preserve code | Code blocks, commands, paths, and quotations are reproduced verbatim. |

## Where the button is

The composer's **bottom-right control cluster**, immediately left of the model selector —
the seat DSH's own slot contract calls "compact controls before the composer submit
action" (`conversation.input.right`, a list slot with room allocated for it).

It is deliberately *not* a floating button over the top-right corner of the input box. DSH's
composer reserves no trailing inset for the text surface, so a persistent control there
would sit on top of the first line of a long draft. Moving it is one constant
(`SLOT_BUTTON` in `lib/client.js`) if you would rather have the overlay look.

## Install

### From GitHub (recommended)

```
dsh plugin --profile <name> add github:chuilian/dsh-prompt-polish
```

…or through the Web GUI's plugin manager, or through the `plugin_manager` tool
(`install_bundle` with `github:chuilian/dsh-prompt-polish` as `target`). Reload the
page afterwards — the client half is a browser bundle.

### From a source directory (development)

```
dsh plugin --profile <name> add link:/absolute/path/to/dsh-prompt-polish
```

Each route has its own prerequisite, because they are easy to confuse:

| Route | What it does | What you must still do |
|---|---|---|
| `dsh plugin … add github:` / `link:` | Installs the dependency only | Add `dsh-prompt-polish` to `dsh.profile.bundles` yourself, or nothing loads |
| `plugin_manager` / `install_bundle` | Adds the bundle **and** hot-reloads the profile | Refresh the page — the client half is a browser bundle |

Whichever route you take, a change to `lib/host/*` needs a DSH restart and a
change to `lib/client.js` needs a page refresh. Nothing here hot-reloads.

> ⚠️ **After a `link:` install, do not run `pnpm install` in the same profile.**
> It recomputes `node_modules` from the lockfile, which reverts the `link:` symlinks
> to the registry versions. If your plugin manager reports
> `ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED` (the `minimumReleaseAge` policy
> without a `no handleResolutionPolicyViolations` callback), install from GitHub
> instead, or register the bundle by hand.

## Beyond one rewrite

A single rewrite is the core, but a draft is usually the wrong shape before it is the wrong
words, and the one thing a model call cannot do is run while the session is generating. The
panel therefore carries a set of things that cost nothing on the model route.

### Six modes

The picker in the panel's toolbar changes *what* the model is asked to do, not just how it
says it:

| Mode | What it produces |
|---|---|
| `polish` | The default rewrite: same intent, concrete, checkable |
| `clarify` | Keeps the draft as an interview: it turns the ambiguity into the questions that must be answered first |
| `structure` | Reorganises the draft into goal → requirements → constraints → deliverables → acceptance criteria without adding content |
| `concise` | Cuts to the shortest version that still carries every constraint and datum |
| `spec` | Expands the draft into an implementable specification, marking every invented detail as an explicit placeholder |
| `diagnose` | Reframes the draft as a debugging request: symptom, expected behaviour, evidence, and the checks that would isolate it |

### Alternatives, side by side

Asking for 2 or 3 alternatives returns 2 or 3 complete rewrites; the picker above the panes
switches between them and the diff and lint panels follow the selection. The model names each
one when it can, so "which of these is the terser one" is answerable without reading all of
them.

### A word-level diff

The **差异** tab marks what was actually added and removed, token by token, CJK-aware (a
Chinese character is its own token, so a Chinese draft does not collapse into one
all-or-nothing block). This is the fastest answer to "did it change my constraints".

### A local lint score

Every rewrite is scored by a rule-based check that runs **on the Host, with no model call**:
vague wording, missing acceptance criteria, missing deliverable, run-on sentences, unclosed
code fences, leftover placeholders, unbounded scope, hedging, vague references, filler, and
missing structure. The panel shows the score before and after, which rules disappeared, and
which survived. A rewrite that scores worse is visible as such.

### Preset templates

Ten prompt skeletons in five categories — code, debug, data, ops, writing — rendered locally
with the draft carried into the template. A preset is the answer when the route is busy: it
needs no model at all, so it works precisely when the polish cannot. Pressing one writes the
rendered prompt straight into the composer, and that write is undoable like any other.

### Undo and redo

Replacing the draft is recorded — including a replacement made by a preset — so **撤销** steps
back through the last 20 replacements (the bound is `historySize`) and **重做** walks forward
again, without re-running anything. The panel stays open after a replacement for exactly this
reason: closing it would hide the undo that the same click just created.

### A result cache

An identical draft asked for twice within `cacheTtlMs` is answered from memory, and the panel
says so instead of pretending a model call just happened. The cache is keyed by draft, mode,
alternative count and route, so changing any of those is a real call.

## Configuration

Optional, read from this plugin row's `config:` block. A later patch layer replaces the whole
block rather than merging into it, so restate any key you keep.

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Answer the routes at all |
| `provider` / `model` | unset | Pin an explicit model route. Unset uses the profile's default model, so the polish matches the model you are talking to. Setting only one half is ignored — it is treated as unset rather than half-applied. |
| `maxInputChars` | `8000` | Longest draft accepted, in characters |
| `maxOutputTokens` | `16384` | Output cap for the polishing call. A measured 317-character draft about two subtasks produced 1200 characters of rewrite plus change notes, which overflowed the old `4096` default and made the plugin discard the whole rewrite |
| `timeoutMs` | `150000` | Deadline for one polishing call. Measured on the live installation: 46–65 s per call, flat across draft sizes (see [Measured behaviour](#measured-behaviour)). The old `90000` default was tight for anything longer |
| `reasoningEffort` | unset | `off`/`low`/`medium` are honoured; `high`/`max` are capped to `medium`. Unset leaves the route's own default, which is often `high` — correct, but slow on long drafts |
| `retryDelaysMs` | `[2000, 4000]` | Waits between attempts when the route refuses for lack of capacity — two re-asks, about six seconds in all. `[]` switches the re-asking off |
| `maxVariants` | `3` | Most alternatives one run may ask for. Clamped to 1–3; the client cannot ask for more |
| `cacheTtlMs` | `600000` | How long an identical draft may reuse its answer. `0` disables the cache entirely |
| `historySize` | `20` | How many accepted rewrites the panel can undo. Clamped to 0–100; `0` turns the undo list off |
| `trustedHosts` | `[]` | Extra non-loopback authorities allowed to call the routes |

Changing any of these takes effect on the next request; no remount is needed.

### When the route is busy

Some deployments put a gateway in front of the model, and a gateway on a shared key can
admit exactly one request at a time. A polish started while the session itself is
generating is then refused at admission — an HTTP 429 — which DSH reports as a generic
transport failure and which used to reach the human as 「模型调用失败，请重试」 with no
hint that waiting would have fixed it.

That refusal now has its own code, `model-busy`, and is retried on the schedule in
`retryDelaysMs` before anything is reported. The retry costs nothing on the provider
side: admission refused the request before the model saw it, so no tokens are spent and
no output is duplicated. If the route is still busy after the last attempt, the refusal
says so — the code and its wording are in `docs/SPEC.md`.

The retry shares one deadline: it never buys the call more wall-clock time than
`timeoutMs` promised, and it gives up early rather than answering after the caller has
gone.

## How it works

```
composer draft ──click──▶ POST /prompt-polish/polish  { text, mode, variants }
                              │
                              ├─ caller fences (loopback/trusted authority, no cross-site)
                              ├─ draft validation (non-empty, under the character cap)
                              ├─ route resolution (pinned → profile default model)
                              ├─ result cache (same draft + mode + count + route → no call)
                              ├─ ctx.llm.stream({ system, messages, maxTokens, purpose })
                              ├─ caller disconnection (panel closed → the model call is aborted)
                              ├─ reply decoding (JSON → 1…n candidates + changes + summary)
                              └─ lint before/after (local rules, no model)
                              ▼
                     before/after panel ──替换输入框──▶ composer draft
                              │
                              └─ POST /prompt-polish/diff  (local, word-level)

  no model at all:  POST /prompt-polish/{lint,preset,diff}  →  answered before a route is resolved
```

- **Host half** (`lib/index.js`, `lib/host/*`): the route, the safety decisions, the model
  call, and the reply decoding. It imports **nothing** from DSH — only Node built-ins — so it
  cannot break on a Harness version change.
- **Client half** (`lib/client.js`): the button, the comparison panel, the banners, and the
  shared store. It is hand-written in DSH's lazy-CJS dialect and requires only the platform
  module table (`react`, `@deepseek-ai/dsh-client-ui-primitives`,
  `@deepseek-ai/dsh-client-store`).

The polishing call is an **auxiliary** model request, not an agent turn: it is stateless,
nothing is appended to the session, and a polished draft only becomes conversation when the
human sends it. That is also why the model's answer is asked for as JSON and decoded
defensively rather than trusted — a model that answers with prose still produces a usable
rewrite.

## Measured behaviour

The system prompt tells the model to keep the rewrite "proportionate to the
draft", which reads like a promise that a long draft takes proportionally
longer. Measured against the running installation, it does not. Same seeded
text, truncated to each length, through the real route:

| Draft in | Elapsed | Rewrite out | Change notes |
|---|---|---|---|
| 2 000 chars | 65.1 s | 1 077 chars | 7 |
| 6 000 chars | 57.9 s | 1 150 chars | 6 |
| 8 000 chars | 46.1 s | 1 373 chars | 7 |

The rewrite stays around 1 100–1 400 characters whatever goes in, and the
elapsed time does not grow with the input — run-to-run spread on the same work
(46 s to 65 s) is wider than any input-size effect. The call is bounded by how
much it *writes*, not by how much it reads, so `maxInputChars` at `8000` is
honest and the default deadline has ample headroom.

**Which model produced that.** The three rows were measured on 2026-10-13
through the profile default, `minimax-cn / MiniMax-M3.1-Flash-Preview`. The
earlier 317-character sample was a different route, `deepseek-flash`. Both are
fast non-reasoning routes, which matters: the flat output length above is the
*model's* choice to rewrite concisely, not a guarantee the system prompt can
extract from any route. A reasoning route, or one that expands a long draft
instead of compressing it, would write more and take proportionally longer, and
this table would not predict it. Check `GET /prompt-polish/status` for the route
currently in play, and treat the numbers as the flash-route baseline rather than
as a property of the plugin.

Worth recording how that went: the defaults were originally justified by
extrapolating from a single 317-character sample, which predicted that a long
draft would overflow `maxOutputTokens` and then the deadline. Neither
happened. The table is the reason the defaults are what they are, because the
argument that replaced the extrapolation is weaker than running it.

## Security

`/prompt-polish/polish` spends the deployment's model quota and is reachable from a page, so
it is fenced exactly the way DSH fences its own `/api` bridge: the request authority must be
loopback, the listener's own bind address, or an authority this deployment declares (including
the connection service's own `trustedHosts`), `Sec-Fetch-Site` may not be `cross-site`, and `Origin`, when present, must
match the request authority. Bodies are capped at 256 KiB and drained on overflow. The Host
never reads a file, never touches the session log, and returns no credential or route
secret — only the provider and model id already visible in the composer.

Failure logging follows the same rule about text. A provider's rejection
message is the one channel that can quote the draft back, and a log line
outlives the session that wrote it, so `lib/host/diagnostics.js` records the
error class, its machine-readable code, and the *length plus a short hash* of
both the message and the draft — never either body. The stack's top three
frames are kept, because those localise a bug in this plugin; its header line,
which carries the message, is not.

## Development

```
npm test            # 90 tests: host policy, host routes, diagnostics, client bundle
npm run test:host
npm run test:client
```

The client test loads `lib/client.js` exactly the way the browser does — a stub
`window.__ModuleLoader__` captures the registration and a stub `require` answers only the
platform module table — which is what catches a plugin requiring a module the platform does
not expose or declaring a service it cannot have. Those are contract and logic tests; they
are not a substitute for looking at the running page.

## Limits

Attribution matters more than the count, so each one says whether it is a
platform boundary, a choice, or simply not done.

| # | Limit | Whose |
|---|---|---|
| L1 | The **rendered** button and panel have never been looked at. Verification reached the Host route, the live client-module graph and the served bundle bytes, and stopped there | Platform — this session has no browser control, so nobody can claim it looks right |
| L2 | A model that ignores the JSON contract still yields a rewrite, but with no change list | Platform — the other party to the call |
| L3 | **替换输入框** replaces the composer draft only if this DSH version's `InputActions.setDraft` replaces the whole value. A version that appends or reformats would silently alter the user's own text | Platform, and **unverified** — `setDraft`'s semantics are not something this plugin can read a contract for |
| L4 | Closing the panel during a call **cancels** it: the client aborts the request, the Host aborts the model call, and the answer is dropped rather than pushed into a panel the human already dismissed | My decision — a discarded answer costs one call, while a reopening panel costs the user's attention |
| L5 | How long a call takes, and how long the answer is, is the **model's** call. The measured flatness (see above) is what a non-reasoning flash route does when asked to keep the rewrite proportionate; a route that expands a long draft instead of compressing it would write more and take proportionally longer, and `timeoutMs` has been tuned against the compressing case only | Platform — the model is the other party, and which model is in play changes with the profile default |

L1 and L3 are the honest "this may genuinely be broken" entries. Nothing in
this list is a placeholder for work that was skipped silently.

### Where the plugin actually stands

| Tier | Means | What is in it |
|---|---|---|
| **Verified** | Exercised against the running installation | Host route, caller fences, every refusal path, client store and panel logic under a stubbed module loader, served bundle bytes, live calls at 317 / 2 000 / 6 000 / 8 000 characters, and the cancellation regression on both halves |
| **Unverified** | Never looked at — treat as possibly broken | L1, L3 |
| **Fixed** | Was broken; the defect and its regression test are both recorded | The panel reopening itself when a late answer arrived after the human had closed it — closed-panel cancellation, client and Host, each with a test that fails against the old code |
