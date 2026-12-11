/**
 * The polishing call: route resolution, the deadline, the stream, and the
 * translation of every failure into this plugin's own refusal vocabulary.
 *
 * The call is an *auxiliary* model request, not an agent turn. It is deliberately
 * stateless: the draft arrives from the composer, the rewrite goes back to the
 * composer, and nothing is appended to a session. A polished draft is not part of
 * the conversation until the human accepts it with the composer's own submit
 * action, so it must not become conversation history merely because it was
 * previewed.
 *
 * Three layers of cost control sit around the call, in this order:
 *
 * 1. **Single flight** — a second click on the same draft joins the run already
 *    in progress instead of competing for the gateway's one admission slot.
 * 2. **Cache** — an identical request inside the TTL answers instantly, and is
 *    reported as `cached` so the panel can say so.
 * 3. **Local lint** — the draft and the rewrite are both scored by the rule
 *    engine in `lint.js`, so the panel can show what the rewrite actually fixed
 *    without a second model call.
 *
 * @module dsh-prompt-polish/host/polish
 */

import { ResultCache, SingleFlight, cacheKey, policyFingerprint } from "./cache.js";
import { compareReports, lintDraft } from "./lint.js";
import { DEFAULT_MODE, resolveMode, systemPromptFor } from "./modes.js";
import { logFailure } from "./diagnostics.js";
import {
  CODES,
  classifyFailure,
  collectText,
  decodeCandidates,
  decodeTruncatedCandidates,
  effectiveConfig,
  frameDraft,
  isChineseLocale,
  looksChinese,
  validateDraft
} from "./prompt.js";

/**
 * Resolve the model route to call.
 *
 * Order: the plugin's own pinned route, then the profile's default model
 * selection. The default is what the composer is already using, so the polish
 * matches the model the user is talking to.
 *
 * @param {object} ctx - host context.
 * @param {{provider?: string, model?: string}} config - resolved plugin config.
 * @returns {{provider: string, model: string, source: string}|undefined} the route, or undefined when none is resolvable.
 */
export function resolveRoute(ctx, config) {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model, source: "config" };
  }
  let selection;
  try {
    selection = ctx.get?.("agentDefaultModel")?.currentSelection?.();
  } catch {
    return undefined;
  }
  if (typeof selection?.provider === "string" && selection.provider !== "" && typeof selection?.model === "string" && selection.model !== "") {
    return { provider: selection.provider, model: selection.model, source: "agent-default-model" };
  }
  return undefined;
}

/**
 * The process-wide cache and gate.
 *
 * Module-level on purpose: the Host mounts this plugin once, and the whole point
 * of both structures is to be shared across every request that reaches the
 * route. A per-request instance would be a no-op.
 */
const cache = new ResultCache();
const flight = new SingleFlight();

/**
 * What the status endpoint reports about the cost-control layer.
 * @returns {{cache: object, inflight: number, joins: number}} the counters.
 */
export function costControlStats() {
  return { cache: cache.stats(), inflight: flight.size, joins: flight.joins };
}

/** Drop every cached result. Used by the tests and by a config change. @returns {void} */
export function clearCache() {
  cache.clear();
}

/**
 * A deadline that is distinguishable from a caller's own cancellation, because
 * the two produce different advice for the user.
 *
 * @param {number} timeoutMs - how long the call may take.
 * @param {AbortSignal|undefined} external - the caller's signal, set when the human closed the panel.
 * @returns {{signal: AbortSignal, timedOut: () => boolean, cancelled: () => boolean, dispose: () => void}} the deadline.
 */
function deadline(timeoutMs, external) {
  const controller = new AbortController();
  let timedOut = false;
  let cancelled = false;
  // Deliberately not `unref`'d: the timer is cleared in `polishDraft`'s `finally`
  // before the call returns, so it cannot leak, and leaving it referenced is what
  // guarantees the deadline fires even if the request is the only work in flight.
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  // The client aborts its `fetch` when the human dismisses the panel, which closes
  // the connection. Without this the Host would keep paying for a full model call
  // whose answer is already known to be unwanted.
  const onExternalAbort = () => {
    cancelled = true;
    controller.abort();
  };
  if (external !== undefined && external !== null) {
    if (external.aborted) onExternalAbort();
    else external.addEventListener("abort", onExternalAbort, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    cancelled: () => cancelled,
    dispose: () => {
      clearTimeout(timer);
      if (external !== undefined && external !== null) external.removeEventListener("abort", onExternalAbort);
    }
  };
}

/**
 * Narrow a configured reasoning effort to one the chosen model declares.
 *
 * `dsh-llm` rejects a request whose `reasoningEffort` the model does not declare
 * (`UNSUPPORTED_REASONING_EFFORT`), and rejects ANY effort on a model with no
 * reasoning support at all. Clamping `high` down to `medium` therefore turned a
 * preference into a hard 502 on every model that does not offer `medium` — the
 * error surfaced as a generic transport failure. Send the value only when the
 * model lists it; otherwise leave the field out and let the route decide.
 *
 * When the capability lookup itself fails, the field is left out as well: a lost
 * speed tweak is cheaper than a failed polish.
 *
 * @param {object} llm - the mounted LLM service.
 * @param {{provider: string, model: string}} route - the resolved route.
 * @param {string|undefined} configured - the configured effort.
 * @param {AbortSignal} signal - the call's deadline signal.
 * @returns {Promise<string|undefined>} a supported effort, or undefined to defer.
 */
async function supportedEffort(llm, route, configured, signal) {
  if (configured === undefined) return undefined;
  if (typeof llm.resolveModelInfo !== "function") return undefined;
  let info;
  try {
    info = await llm.resolveModelInfo(route.provider, route.model, signal);
  } catch {
    return undefined;
  }
  const reasoning = info?.reasoning;
  if (reasoning === undefined) return undefined; // the model takes no effort at all
  const efforts = Array.isArray(reasoning.efforts) ? reasoning.efforts.map((entry) => entry?.id) : [];
  return efforts.includes(configured) ? configured : undefined;
}

/**
 * Wait for `ms`, waking early when the call is cancelled or its deadline passes.
 *
 * @param {number} ms - how long to wait.
 * @param {AbortSignal} signal - the call's deadline signal.
 * @returns {Promise<boolean>} true when the wait ran to completion, false when it was cut short.
 */
function pause(ms, signal) {
  if (signal?.aborted === true) return Promise.resolve(false);
  return new Promise((resolve) => {
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/**
 * Drop the internal retry flag before a result leaves the module: the client
 * contract is `code` plus `message`, and an extra field in the JSON would be an
 * undocumented second contract.
 *
 * @param {object} result - a result carrying an optional `retryable` flag.
 * @returns {object} the same result without that flag.
 */
function withoutRetryFlag(result) {
  if (result.retryable === undefined) return result;
  const { retryable: _retryFlag, ...rest } = result;
  return rest;
}

/**
 * Build the value the panel receives from one decoded reply.
 *
 * The shape is additive to the historical contract: `original`, `prompt`,
 * `changes`, `summary`, `structured`, `unchanged`, `route`, `elapsedMs`, and
 * `usage` keep their meaning, and everything new (`mode`, `candidates`, `lint`,
 * `cached`) is extra. A client that predates this change therefore still works.
 *
 * @param {object} input - the decoded reply plus the request context.
 * @returns {object} the result value.
 */
function buildValue({ original, candidates, mode, route, elapsedMs, truncated, cached, before, after, variantCount }) {
  const primary = candidates[0];
  return {
    original,
    prompt: primary.prompt,
    changes: primary.changes,
    summary: primary.summary,
    label: primary.label,
    structured: primary.structured,
    unchanged: primary.prompt === original,
    truncated: truncated === true,
    mode,
    cached: cached === true,
    // Each candidate carries its own local re-check, measured against the same
    // `before`. Without it, switching alternatives would leave the lint panel
    // showing the first answer's score while the panes show another one — the
    // panel would be reporting on a rewrite that is no longer on screen.
    candidates: candidates.map((entry) => {
      const after = lintDraft(entry.prompt);
      return {
        prompt: entry.prompt,
        changes: entry.changes,
        summary: entry.summary,
        label: entry.label,
        // `structured` travels per candidate: switching alternatives must not make
        // the panel claim the model answered in prose when it did not.
        structured: entry.structured,
        unchanged: entry.prompt === original,
        lint: { after, delta: compareReports(before, after) }
      };
    }),
    // The local re-check: what the rule engine said before and after. Always
    // computed, because it costs microseconds and it is the panel's evidence that
    // the rewrite improved anything.
    lint: { before, after, delta: compareReports(before, after) },
    variantCount,
    route: { provider: route.provider, model: route.model, source: route.source },
    elapsedMs,
    usage: { inputChars: original.length, outputChars: primary.prompt.length }
  };
}

/**
 * Polish one draft through the mounted LLM service.
 *
 * A capacity refusal (a gateway admitting one request at a time, which is what
 * a 429 on a shared key means) is retried here before it becomes the human
 * answer: the request never reached the model, so asking again duplicates
 * nothing, and the alternative is a button that fails whenever the session is
 * mid-generation.
 *
 * @param {object} ctx - host context exposing `llm` and optionally `agentDefaultModel`.
 * @param {object} options - the request.
 * @param {unknown} options.text - the raw draft.
 * @param {string|undefined} options.locale - the caller's locale tag.
 * @param {string|undefined} options.sessionId - the calling session, for attribution only.
 * @param {string|undefined} options.mode - the requested rewrite mode.
 * @param {number|undefined} options.variants - how many alternative rewrites to ask for.
 * @param {boolean|undefined} options.force - skip the cache for this request.
 * @param {object|undefined} options.config - this plugin row's config.
 * @param {AbortSignal|undefined} options.signal - set when the caller went away (the human closed the panel).
 * @returns {Promise<{ok: true, value: object}|{ok: false, status: number, code: string, message: string}>} the result or a refusal.
 */
export async function polishDraft(ctx, { text, locale, sessionId, mode, variants, force, config, signal }) {
  const live = effectiveConfig(config);
  if (!live.enabled) {
    return { ok: false, status: 404, code: CODES.disabled, message: "prompt-polish 已在配置中关闭" };
  }
  const draft = validateDraft(text, live.maxInputChars);
  if (!draft.ok) {
    return { ok: false, status: 400, code: draft.code, message: draft.message };
  }
  const llm = ctx.get?.("llm");
  if (llm === undefined || llm === null) {
    return { ok: false, status: 503, code: CODES.noRoute, message: "这个部署没有挂载模型服务，无法美化" };
  }
  const route = resolveRoute(ctx, live);
  if (route === undefined) {
    return {
      ok: false,
      status: 503,
      code: CODES.noRoute,
      message: "无法确定使用哪个模型：请在插件配置里设置 provider 与 model，或先在本机选好默认模型"
    };
  }

  const resolved = resolveMode(mode);
  const requestedVariants = clampVariants(variants, live.maxVariants);
  // The instruction language is decided once here and used for both the call and
  // the cache fingerprint, so a cached answer can never come from a prompt written
  // in the other language.
  const chinese = looksChinese(draft.text) || isChineseLocale(locale);
  const system = systemPromptFor(chinese, resolved.id);
  const key = cacheKey({
    text: draft.text,
    mode: resolved.id,
    variants: requestedVariants,
    locale,
    provider: route.provider,
    model: route.model,
    // Editing a mode's rules or raising the output cap changes the answer, so a
    // result produced under the old policy must not be served under the new one.
    policy: policyFingerprint({ mode: resolved.id, maxOutputTokens: live.maxOutputTokens, systemPrompt: system })
  });

  // The cache is consulted before the gate: a hit must not occupy the admission
  // slot at all, and must answer while a different run is in flight.
  if (force !== true && live.cacheTtlMs > 0) {
    const hit = cache.get(key);
    if (hit !== undefined) return { ok: true, value: { ...hit, cached: true } };
  }

  const joined = flight.run(key, () =>
    runPolish({
      ctx,
      draft,
      locale,
      sessionId,
      mode: resolved.id,
      variants: requestedVariants,
      config: live,
      route,
      system,
      chinese,
      signal
    })
  );
  const result = await joined.promise;
  // A joiner gets the same answer but must not write a second copy: the winner
  // already stored it. Storing twice would only reset the entry's age.
  if (result.ok === true && joined.joined === false && live.cacheTtlMs > 0) cache.set(key, result.value);
  return result;
}

/**
 * Clamp the requested variant count into what the config allows.
 *
 * @param {unknown} value - the requested count.
 * @param {number} max - the configured ceiling.
 * @returns {number} a count in `[1, max]`.
 */
function clampVariants(value, max) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return 1;
  return Math.min(Math.trunc(number), Math.max(1, max));
}

/**
 * One polish, with the deadline, the retry loop, and the local lint comparison.
 *
 * Split out of `polishDraft` so the cache and the gate above it stay a straight
 * line of decisions while this function owns the model interaction.
 *
 * @returns {Promise<{ok: true, value: object}|{ok: false, status: number, code: string, message: string}>} the result.
 */
async function runPolish({ ctx, draft, locale, sessionId, mode, variants, config: live, route, system, chinese, signal }) {
  const call = deadline(live.timeoutMs, signal);
  const startedAt = Date.now();
  const before = lintDraft(draft.text);
  try {
    // Resolved against the chosen model's declared efforts BEFORE the call: see
    // supportedEffort() for why an unverified value is a hard 502.
    const effort = await supportedEffort(ctx.get?.("llm"), route, live.reasoningEffort, call.signal);
    // Measured where it is reported, not once at the end: the old shape assigned it
    // only after a successful `collectText`, so every timeout and transport failure
    // logged `elapsed=0ms` — indistinguishable from a call that died instantly.
    const elapsed = () => Date.now() - startedAt;
    const delays = live.retryDelaysMs;
    for (let attempt = 0; ; attempt += 1) {
      // Same deadline for every attempt: retrying must not buy the call more
      // wall-clock time than one call was promised.
      const result = await polishOnce({
        ctx,
        call,
        llm: ctx.get?.("llm"),
        live,
        route,
        effort,
        draft,
        locale,
        sessionId,
        mode,
        variants,
        before,
        elapsed,
        system,
        chinese
      });
      if (result.ok === true || result.retryable !== true || attempt >= delays.length) {
        return withoutRetryFlag(result);
      }
      const delayMs = delays[attempt];
      // Not enough of the deadline left to wait and still be useful: report the
      // refusal now instead of answering long after the caller gave up.
      if (live.timeoutMs - elapsed() <= delayMs) return withoutRetryFlag(result);
      if (!(await pause(delayMs, call.signal))) return withoutRetryFlag(result);
    }
  } finally {
    call.dispose();
  }
}

/**
 * One attempt at the call: the whole stream lifecycle for a single request.
 *
 * @returns {Promise<object>} the result, with `retryable` set when another attempt may succeed.
 */
async function polishOnce({ ctx, call, llm, live, route, effort, draft, locale, sessionId, mode, variants, before, elapsed, system, chinese }) {
  try {
    const stream = llm.stream({
      provider: route.provider,
      model: route.model,
      messages: [
        {
          role: "user",
          content: [{ type: "text", text: frameDraft(draft.text, locale, variants) }]
        }
      ],
      system,
      maxTokens: live.maxOutputTokens,
      // Rewriting is editing, not reasoning: without this the route's own default
      // (often `high`) would spend most of a long call thinking about text it is
      // about to copy. Undefined leaves the route in charge.
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
      // An auxiliary purpose keeps this call out of the agent-loop attribution
      // path and lets provider extensions treat it as a side request.
      purpose: "prompt-polish",
      signal: call.signal,
      ...(typeof sessionId === "string" && sessionId !== "" ? { sessionId } : {})
    });
    const { deltas, finish } = await collectText(stream);

    // The caller is gone: its answer has nowhere to go, so it is dropped before
    // it is decoded rather than handed back to a socket that no longer exists.
    if (call.cancelled()) {
      return { ok: false, status: 499, ...classifyFailure(undefined, false, true) };
    }
    if (call.timedOut()) {
      return { ok: false, status: 504, ...classifyFailure(undefined, true) };
    }
    const reason = finish?.reason;
    if (reason === undefined || typeof reason !== "object") {
      return {
        ok: false,
        status: 502,
        code: CODES.transport,
        message: "模型调用没有正常结束，请重试"
      };
    }
    if (reason.kind !== "stop") {
      if (reason.kind === "max-tokens") {
        // Whatever the model managed to write is still worth more than a refusal:
        // throwing it away turned a long draft into a dead button after a minute
        // of waiting. Recovery only accepts a rewrite that ends on real sentence
        // punctuation, so a half-thought is never pasted into the composer.
        const recovered = decodeTruncatedCandidates(deltas.join(""));
        if (recovered.ok) {
          return {
            ok: true,
            value: buildValue({
              original: draft.text,
              candidates: recovered.candidates,
              mode,
              route,
              elapsedMs: elapsed(),
              truncated: true,
              cached: false,
              before,
              after: lintDraft(recovered.candidates[0].prompt),
              variantCount: recovered.candidates.length
            })
          };
        }
        return {
          ok: false,
          status: 502,
          code: recovered.code,
          message: `${recovered.message}（当前上限 ${String(live.maxOutputTokens)}）`
        };
      }
      const refusal = classifyFailure(reason.failure, false);
      return {
        ok: false,
        status: refusal.code === CODES.aborted ? 499 : 502,
        code: refusal.code,
        message: refusal.message,
        retryable: refusal.retryable === true
      };
    }

    const decoded = decodeCandidates(deltas.join(""), variants);
    if (!decoded.ok) {
      return { ok: false, status: 502, code: decoded.code, message: decoded.message };
    }
    return {
      ok: true,
      value: buildValue({
        original: draft.text,
        candidates: decoded.candidates,
        mode,
        route,
        elapsedMs: elapsed(),
        truncated: false,
        cached: false,
        before,
        after: lintDraft(decoded.candidates[0].prompt),
        variantCount: decoded.candidates.length
      })
    };
  } catch (error) {
    // A cancellation is a decision, not a fault: the caller's socket closed, so
    // there is nothing to report and a stack trace would only be noise.
    if (call.cancelled()) {
      return { ok: false, status: 499, ...classifyFailure(undefined, false, true) };
    }
    const refusal = classifyFailure({ code: error?.code, message: error?.message }, call.timedOut());
    // No stack and no draft text: see diagnostics.js for why the free text is
    // dropped. What survives is enough to correlate this fault with the next
    // one and to localise it to a frame.
    logFailure(ctx.logger, `call to ${route.provider}/${route.model}`, error, {
      draft: draft.text,
      elapsedMs: elapsed()
    });
    return {
      ok: false,
      status: refusal.code === CODES.timeout ? 504 : 502,
      code: refusal.code,
      message: refusal.message,
      retryable: refusal.retryable === true
    };
  }
}

export { DEFAULT_MODE };
