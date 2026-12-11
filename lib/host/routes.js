/**
 * HTTP surface of prompt polishing.
 *
 * One prefix route (`/prompt-polish`) carries the whole API, so the plugin adds
 * exactly one row to the webserver's route table and cannot collide with another
 * plugin's paths. Every response is JSON; the mutating verb is a POST.
 *
 * The client half calls this with same-origin `fetch`, which is the transport a
 * third-party DSH plugin can rely on: DSH's typed Remote namespaces are
 * assembled at build time from an explicit package list, so an out-of-tree plugin
 * cannot contribute one, while the webserver's route registry is a documented
 * public seam.
 *
 * Actions:
 *
 * | Method | Path | Purpose |
 * |---|---|---|
 * | `GET` | `/prompt-polish/status` | readiness, deadline, and the cost-control counters |
 * | `GET` | `/prompt-polish/meta` | the mode and preset catalogues, so the panel never hard-codes them |
 * | `POST` | `/prompt-polish/lint` | the local rule engine, no model call |
 * | `POST` | `/prompt-polish/preset` | render one preset, no model call |
 * | `POST` | `/prompt-polish/diff` | a word-level diff, no model call |
 * | `POST` | `/prompt-polish/polish` | one model call (cached, single-flighted, retried on capacity) |
 *
 * The three no-model actions are what make the button useful while the gateway is
 * busy: they answer in microseconds and never occupy the admission slot.
 *
 * @module dsh-prompt-polish/host/routes
 */

import { isTrustedCaller, trustedAuthorities } from "./access.js";
import { logFailure } from "./diagnostics.js";
import { lintDraft } from "./lint.js";
import { MODES, resolveMode } from "./modes.js";
import { PRESETS, renderPreset } from "./presets.js";
import { costControlStats, polishDraft, resolveRoute } from "./polish.js";
import { diffText } from "./diff.js";

/** Route prefix, also the client half's `ROUTE` constant. */
export const ROUTE = "/prompt-polish";

/** Request-body cap. The configured input cap is far below this; the headroom is for JSON escaping of CJK text. */
const BODY_MAX_BYTES = 256 * 1024;

/** JSON response headers. */
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer"
};

/**
 * Write one JSON response.
 * @param {import("node:http").ServerResponse} res - response.
 * @param {number} status - HTTP status.
 * @param {object} body - JSON-serializable body.
 */
function writeJson(res, status, body) {
  res.writeHead(status, JSON_HEADERS);
  res.end(JSON.stringify(body));
}

/** Sentinel returned when a body exceeds {@link BODY_MAX_BYTES}. */
const BODY_TOO_LARGE = Symbol("body-too-large");

/**
 * Read a bounded JSON object body.
 *
 * An oversized body is *drained* rather than destroyed: destroying the request
 * mid-body resets the connection, so the caller would see a network failure
 * instead of the 413 the handler is about to write.
 *
 * @param {import("node:http").IncomingMessage} req - request.
 * @returns {Promise<object|null|typeof BODY_TOO_LARGE>} the parsed object, null when absent/invalid, or the overflow sentinel.
 */
async function readJsonBody(req) {
  const chunks = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of req) {
    if (overflow) continue;
    size += chunk.length;
    if (size > BODY_MAX_BYTES) {
      overflow = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (overflow) return BODY_TOO_LARGE;
  const text = Buffer.concat(chunks).toString("utf8");
  if (text === "") return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Describe whether a polish can run right now.
 *
 * @param {object} ctx - host context.
 * @param {object} live - resolved config.
 * @returns {{enabled: boolean, ready: boolean, route: object|null, reason: string|null, timeoutMs: number, maxVariants: number, cacheTtlMs: number}} the status value.
 */
function statusOf(ctx, live) {
  // The client reads this before it aborts a slow call: a client cap below the
  // Host's own deadline would cut off work the Host was still waiting on.
  const base = {
    timeoutMs: live.timeoutMs,
    maxVariants: live.maxVariants,
    cacheTtlMs: live.cacheTtlMs,
    cost: costControlStats()
  };
  if (!live.enabled) return { ...base, enabled: false, ready: false, route: null, reason: "disabled" };
  // The same test `polishDraft` applies, so the status endpoint never claims a
  // readiness the polish route would refuse.
  const llm = ctx.get?.("llm");
  if (llm === undefined || llm === null) {
    return { ...base, enabled: true, ready: false, route: null, reason: "no-llm-service" };
  }
  const route = resolveRoute(ctx, live);
  if (route === undefined) return { ...base, enabled: true, ready: false, route: null, reason: "no-model-route" };
  return { ...base, enabled: true, ready: true, route, reason: null };
}

/**
 * The static catalogues, so the panel never duplicates the Host's own lists.
 *
 * Sent with every field the client needs to render a picker: the id it sends
 * back, and nothing that only the Host should decide.
 *
 * @param {object} live - resolved config.
 * @returns {object} the catalogue payload.
 */
function metaOf(live) {
  return {
    modes: MODES.map((mode) => ({ id: mode.id, default: mode.default === true })),
    presets: PRESETS.map((preset) => ({ id: preset.id, category: preset.category })),
    maxVariants: live.maxVariants,
    maxInputChars: live.maxInputChars,
    // The client bounds its own undo history by this number rather than by a
    // constant of its own, so one config key governs both sides.
    historySize: live.historySize
  };
}

/**
 * Register the `/prompt-polish` route.
 *
 * @param {object} ctx - host context carrying `webServer`.
 * @param {object} options - wiring.
 * @param {() => object} options.config - live config thunk.
 * @returns {() => void} the route disposer.
 */
export function registerPolishRoutes(ctx, { config }) {
  const handler = async (req, res) => {
    const live = config();
    // A polish of a long draft can hold the model for a minute or two. If the human
    // closes the panel in the meantime the client aborts its `fetch`, the socket
    // closes, and `res` emits `close` with no response written yet. That is the
    // Host's only sign that the answer it is paying for is unwanted, so it is wired
    // up before any model work starts.
    const caller = new AbortController();
    let responded = false;
    let loggedDraft = "";
    const reply = (status, body) => {
      responded = true;
      writeJson(res, status, body);
    };
    res.on("close", () => {
      if (!responded) caller.abort();
    });
    if (!isTrustedCaller(req, trustedAuthorities(ctx, live.trustedHosts))) {
      reply(403, { ok: false, code: "forbidden", message: "仅允许本机或受信任的主机调用" });
      return;
    }
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    const action = url.pathname.replace(/^\/prompt-polish\/?/, "").replace(/\/+$/, "");

    if (method !== "GET" && method !== "POST") {
      reply(405, { ok: false, code: "method-not-allowed", message: `${method} is not supported` });
      return;
    }
    if (method === "GET" && action !== "" && action !== "status" && action !== "meta") {
      reply(405, { ok: false, code: "method-not-allowed", message: `${action} requires POST` });
      return;
    }

    try {
      if (method === "GET") {
        reply(200, { ok: true, value: action === "meta" ? metaOf(live) : statusOf(ctx, live) });
        return;
      }

      const body = await readJsonBody(req);
      if (body === BODY_TOO_LARGE) {
        reply(413, { ok: false, code: "body-too-large", message: `请求体超过 ${String(BODY_MAX_BYTES)} 字节` });
        return;
      }
      const payload = body ?? {};

      // The three no-model actions answer before any route or credential is
      // resolved: they work on a deployment with no model at all, which is
      // exactly when a human still wants to know why the draft is unclear.
      if (action === "lint") {
        reply(200, { ok: true, value: lintDraft(payload.text) });
        return;
      }
      if (action === "preset") {
        const rendered = renderPreset(payload.preset, payload.text);
        if (!rendered.ok) {
          reply(400, { ok: false, code: rendered.code, message: rendered.message });
          return;
        }
        reply(200, { ok: true, value: rendered.value });
        return;
      }
      if (action === "diff") {
        reply(200, { ok: true, value: diffText(payload.before, payload.after) });
        return;
      }
      if (action !== "polish") {
        reply(404, { ok: false, code: "unknown-action", message: `unknown action ${JSON.stringify(action)}` });
        return;
      }

      // Kept out of the try block so the failure path below can fingerprint the
      // draft. Only ever hashed, never logged verbatim.
      loggedDraft = typeof payload.text === "string" ? payload.text : "";
      const result = await polishDraft(ctx, {
        text: payload.text,
        locale: typeof payload.locale === "string" ? payload.locale : undefined,
        sessionId: typeof payload.sessionId === "string" ? payload.sessionId : undefined,
        mode: typeof payload.mode === "string" ? payload.mode : undefined,
        variants: typeof payload.variants === "number" ? payload.variants : undefined,
        force: payload.force === true,
        config: live,
        signal: caller.signal
      });
      // The socket may already be gone; writing to it would only raise.
      if (caller.signal.aborted) return;
      if (!result.ok) {
        reply(result.status, { ok: false, code: result.code, message: result.message });
        return;
      }
      reply(200, { ok: true, value: result.value });
    } catch (error) {
      if (caller.signal.aborted) return;
      logFailure(ctx.logger, `route ${method} /${action}`, error, { draft: loggedDraft });
      reply(500, { ok: false, code: "internal", message: String(error?.message ?? error) });
    }
  };

  return ctx.webServer.register({ kind: "prefix", path: ROUTE, handler });
}

export { resolveMode };
