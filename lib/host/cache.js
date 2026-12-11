/**
 * The result cache and the single-flight gate.
 *
 * Both exist for the same reason: this plugin's model route is a scarce
 * resource. A gateway in front of a shared key admits one request at a time, so
 * every avoidable call is a call that starves the session the human is actually
 * talking to. Two avoidable calls dominate:
 *
 * - **The same request twice.** Click polish, get a result, click polish again
 *   (or hit retry after a transient failure) — the answer is identical, so it
 *   must come back instantly and free.
 * - **Two clicks that overlap.** A second click while the first is in flight
 *   would occupy the only admission slot twice and the second one fails with a
 *   429. Joining the run already in progress gives both callers the same answer
 *   and spends one slot.
 *
 * The cache is deliberately small, in-memory, and TTL-bounded: a polish result
 * is a pure function of the request plus the model, and the model changes
 * underneath us, so an entry that outlives a few minutes is a lie. Nothing is
 * persisted — a draft is user text and this plugin does not write user text to
 * disk (see diagnostics.js for the same rule applied to logs).
 *
 * @module dsh-prompt-polish/host/cache
 */

import { createHash } from "node:crypto";

/** Default number of cached results. */
export const DEFAULT_MAX_ENTRIES = 40;

/** Default lifetime of a cached result, in milliseconds. */
export const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** Largest TTL accepted from configuration (1h). */
export const MAX_TTL_MS = 60 * 60 * 1000;

/** Largest entry count accepted from configuration. */
export const MAX_ENTRIES_CEILING = 500;

/**
 * A stable, non-reversible key for one polish request.
 *
 * Every field that changes the answer is in the key, and nothing that does not
 * is: the session id is excluded because the same draft polished from two
 * sessions produces the same rewrite, and including it would halve the hit rate
 * for no gain.
 *
 * `policy` is the fingerprint of everything outside the request that shapes the
 * answer — the mode's instruction text and the output cap. Without it, editing a
 * mode's rules or raising `maxOutputTokens` would keep serving answers produced
 * under the old rules for the rest of the TTL, which is the one way an in-memory
 * cache can hand back a result the current code would never produce.
 *
 * @param {{text: string, mode: string, variants: number, locale?: string, provider?: string, model?: string, policy?: string}} request - the request identity.
 * @returns {string} a hex digest.
 */
export function cacheKey(request) {
  const parts = [
    request.mode,
    String(request.variants),
    request.locale ?? "",
    request.provider ?? "",
    request.model ?? "",
    request.policy ?? "",
    request.text
  ];
  return createHash("sha256").update(parts.join("\u0000"), "utf8").digest("hex").slice(0, 32);
}

/**
 * Fingerprint the parts of the policy that change what a rewrite looks like.
 *
 * Short on purpose: it is compared, never read by a human.
 *
 * @param {{mode: string, maxOutputTokens: number, systemPrompt: string}} input - the shaping policy.
 * @returns {string} a hex digest.
 */
export function policyFingerprint({ mode, maxOutputTokens, systemPrompt }) {
  return createHash("sha256")
    .update([mode, String(maxOutputTokens), systemPrompt].join("\u0000"), "utf8")
    .digest("hex")
    .slice(0, 12);
}

/**
 * A bounded TTL cache with LRU eviction.
 *
 * Written by hand rather than pulled from a dependency: the whole structure is
 * thirty lines, and this plugin ships with no runtime dependencies on purpose.
 */
export class ResultCache {
  /**
   * @param {{maxEntries?: number, ttlMs?: number, now?: () => number}} [options] - sizing and clock.
   */
  constructor(options = {}) {
    const max = Number(options.maxEntries);
    this.maxEntries = Number.isFinite(max) && max > 0 ? Math.min(Math.trunc(max), MAX_ENTRIES_CEILING) : DEFAULT_MAX_ENTRIES;
    const ttl = Number(options.ttlMs);
    this.ttlMs = Number.isFinite(ttl) && ttl > 0 ? Math.min(Math.trunc(ttl), MAX_TTL_MS) : DEFAULT_TTL_MS;
    // Injectable clock so the expiry rule is testable without sleeping.
    this.now = typeof options.now === "function" ? options.now : () => Date.now();
    /** @type {Map<string, {value: object, storedAt: number}>} */
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  /**
   * Read one entry, treating an expired one as absent.
   *
   * A hit is re-inserted so the Map's own insertion order acts as the LRU list:
   * the first key is always the coldest.
   *
   * @param {string} key - the cache key.
   * @returns {object|undefined} the cached value, or undefined.
   */
  get(key) {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.misses += 1;
      return undefined;
    }
    if (this.now() - entry.storedAt > this.ttlMs) {
      this.entries.delete(key);
      this.misses += 1;
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  /**
   * Store one result, evicting the coldest entries.
   *
   * @param {string} key - the cache key.
   * @param {object} value - the result to keep.
   * @returns {void}
   */
  set(key, value) {
    this.entries.delete(key);
    this.entries.set(key, { value, storedAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      const coldest = this.entries.keys().next();
      if (coldest.done === true) break;
      this.entries.delete(coldest.value);
    }
  }

  /** Drop every entry. @returns {void} */
  clear() {
    this.entries.clear();
  }

  /**
   * What the status endpoint reports.
   * @returns {{size: number, maxEntries: number, ttlMs: number, hits: number, misses: number}} the counters.
   */
  stats() {
    return { size: this.entries.size, maxEntries: this.maxEntries, ttlMs: this.ttlMs, hits: this.hits, misses: this.misses };
  }
}

/**
 * The single-flight gate: one in-progress run per key, shared by every caller
 * that asks for the same key while it runs.
 *
 * A joiner receives the SAME promise, so it also receives the same result and
 * the same refusal — which is the honest answer, because it is literally the
 * same request. Cancellation is intentionally per-run, not per-caller: one
 * caller hanging up must not cancel work another caller is waiting for, so the
 * runner's abort signal belongs to the gate, not to the first arrival.
 */
export class SingleFlight {
  constructor() {
    /** @type {Map<string, Promise<object>>} */
    this.runs = new Map();
    this.joins = 0;
  }

  /**
   * Run `factory` for `key`, or join the run already in flight.
   *
   * @param {string} key - the request identity.
   * @param {() => Promise<object>} factory - the work.
   * @returns {{promise: Promise<object>, joined: boolean}} the shared promise and whether this call joined an existing run.
   */
  run(key, factory) {
    const existing = this.runs.get(key);
    if (existing !== undefined) {
      this.joins += 1;
      return { promise: existing, joined: true };
    }
    const promise = (async () => factory())().finally(() => {
      // Removed on settle, not on resolve: a rejected run must not poison the
      // key for the next caller.
      this.runs.delete(key);
    });
    this.runs.set(key, promise);
    return { promise, joined: false };
  }

  /** How many runs are in flight. @returns {number} the count. */
  get size() {
    return this.runs.size;
  }
}
