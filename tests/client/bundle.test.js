/**
 * Client bundle tests.
 *
 * The bundle is the file DSH actually serves, so it is loaded here exactly the
 * way the browser loads it: a stub `window.__ModuleLoader__` captures the
 * registration, and a stub `require` answers only the specifiers the platform's
 * frozen module table provides. That verifies the things a client plugin can get
 * wrong fatally — requiring a module the platform does not expose, declaring a
 * service it cannot have, registering into a slot that does not exist — as well as
 * the composition and decision logic behind the button and the dialog.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.join(here, "..", "..", "lib", "client.js");

/** The platform module table the shell seeds, from `@deepseek-ai/dsh-client-modules`. */
const PLATFORM_MODULES = [
  "react",
  "react/jsx-runtime",
  "react-dom",
  "react-dom/client",
  "@deepseek-ai/cordis",
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-slots",
  "@deepseek-ai/dsh-client-ui-primitives",
  "@deepseek-ai/dsh-client-ui-dockkit"
];

/** The two slots this plugin claims, and the scope each one lives in. */
const SLOT_SCOPES = {
  "conversation.input.right": "session",
  "conversation.input.overlay": "session",
  "shell.overlay": "root"
};

/** Slots whose kind is `list`, so `register` requires an id. */
const LIST_SLOTS = new Set(Object.keys(SLOT_SCOPES));

const EXPECTED_SLOTS = ["conversation.input.right", "conversation.input.overlay"];

/**
 * A minimal React stand-in.
 *
 * Effects run inline and their cleanups are recorded, which is what makes the
 * composer hand-off observable without a real renderer.
 */
function stubReact() {
  const effects = [];
  /**
   * The hook slots of the component under test.
   *
   * Real React keys these by position within one render pass; this stub does the
   * same, and the caller resets the cursor before each render (see
   * {@link entryProps}). That makes a state change observable across renders —
   * without it, every `useState` would be a constant and any UI that only appears
   * after a click would be untestable.
   */
  const hooks = [];
  let cursor = 0;
  return {
    effects,
    resetHooks: () => {
      cursor = 0;
    },
    Fragment: Symbol("Fragment"),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: (initial) => {
      const index = cursor;
      cursor += 1;
      if (!(index in hooks)) hooks[index] = typeof initial === "function" ? initial() : initial;
      return [
        hooks[index],
        (next) => {
          hooks[index] = typeof next === "function" ? next(hooks[index]) : next;
        }
      ];
    },
    useEffect: (callback) => {
      const cleanup = callback();
      effects.push(cleanup);
      return cleanup;
    },
    useMemo: (factory) => factory(),
    useCallback: (fn) => fn,
    useRef: (initial) => ({ current: initial })
  };
}

/**
 * A stand-in for the component primitives.
 *
 * Every named export resolves to a marker function, so the plugin's own imports
 * are resolved without the package, while the explicit export list is what
 * `bundle: the primitives it imports all exist` checks against real names.
 */
const PRIMITIVE_EXPORTS = [
  "Button",
  "IconCopyOutlineRegular",
  "IconLoadingOutlineRegular",
  "IconRefreshOutlineRegular",
  "IconSparkleRegular",
  "IconWarningOutlineRegular",
  "Modal",
  "Toast",
  "Tooltip",
  "writeClipboard"
];

function stubPrimitives() {
  const table = {};
  for (const name of PRIMITIVE_EXPORTS) {
    table[name] = function Stub() {
      return null;
    };
  }
  table.writeClipboard = async () => true;
  return table;
}

/**
 * A faithful-enough `defineStore` for the parts the bundle uses: initial state,
 * draft-mutating actions, and snapshot/subscribe.
 */
function stubClientStore() {
  return {
    defineStore(decl) {
      return {
        spec: decl,
        create() {
          let state = decl.init();
          const listeners = new Set();
          const actions = {};
          for (const key of Object.keys(decl.actions)) {
            actions[key] = (...params) => {
              const draft = structuredClone(state);
              decl.actions[key](draft, ...params);
              state = draft;
              for (const listener of listeners) listener();
            };
          }
          return {
            actions,
            getSnapshot: () => state,
            subscribe: (listener) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            store: {},
            clearPersisted: () => {}
          };
        }
      };
    }
  };
}

/**
 * Load the bundle the way the browser does.
 *
 * @returns {Promise<{exports: object, id: string, required: string[], react: object}>} the module exports and what it required.
 */
async function loadBundle() {
  const source = await fs.readFile(BUNDLE, "utf8");
  const required = [];
  let registration = null;
  const previousWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load: (entry) => {
        registration = entry;
      }
    }
  };
  try {
    // Run in this realm rather than a fresh context: `deepStrictEqual` compares
    // prototypes, so objects built inside another realm would never match the
    // literals they should equal.
    vm.runInThisContext(source, { filename: BUNDLE });
    assert.ok(registration !== null, "the bundle must call window.__ModuleLoader__.load");
  } finally {
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
  const react = stubReact();
  const modules = {
    react,
    "@deepseek-ai/dsh-client-ui-primitives": stubPrimitives(),
    "@deepseek-ai/dsh-client-store": stubClientStore()
  };
  const require = (specifier) => {
    required.push(specifier);
    if (!PLATFORM_MODULES.includes(specifier)) {
      throw new Error(`client-modules: cannot resolve "${specifier}" — it is not in the platform module table`);
    }
    if (!(specifier in modules)) throw new Error(`no stub for ${specifier}`);
    return modules[specifier];
  };
  return { exports: registration.factory(require), id: registration.id, required, react };
}

/**
 * Build the scope Cordis hands to a `ctx.inject(deps, cb)` callback.
 *
 * Property access on the scope is gated to the declared dependencies, exactly as
 * Cordis gates it on the reading fiber's inject map: reading any other service
 * throws. That is what lets these tests catch a plugin touching a service it never
 * declared — the mistake that fails DSH's whole page boot.
 */
function injectedScope(deps, provided, effect) {
  const allowed = new Set([...deps, "effect", "inject", "get", "slots"]);
  return new Proxy(
    {
      effect,
      get: (name) => provided[name],
      inject: () => () => {}
    },
    {
      get(object, property) {
        if (typeof property === "symbol" || property in object) return object[property];
        if (!allowed.has(property)) throw new Error(`cannot get property "${String(property)}" without inject`);
        return provided[property];
      }
    }
  );
}

/** A fake browser context that records slot registrations. */
function fakeClientCtx(services = {}, omit = []) {
  const registrations = [];
  const effects = [];
  /**
   * The scopes the real registry pins a store handle to, keyed by slot.
   *
   * `SlotCore` refuses one handle mounted under two different scopes ("one
   * handle, one scope"), which is fatal inside a `slots.inject` callback: the
   * registration never lands and the surface silently never renders. Reproducing
   * that rule here is what lets these tests catch the mistake.
   */
  const handleScopes = new Map();
  const effect = (callback) => {
    const dispose = callback();
    effects.push(dispose);
    return () => {
      if (typeof dispose === "function") dispose();
    };
  };
  const scope = {
    effect,
    slots: {
      inject: (name, callback) => {
        // The real seam only runs the callback once the owning declaration
        // exists; an unknown key never fires.
        if (!Object.hasOwn(SLOT_SCOPES, name)) return () => {};
        const returned = callback();
        if (returned !== null && typeof returned === "object" && typeof returned.next === "function") {
          for (const entry of returned) void entry;
        }
        return () => {};
      },
      register: (options, component) => {
        const slotScope = SLOT_SCOPES[options.name];
        if (slotScope === undefined) throw new Error(`unknown slot "${options.name}"`);
        if (LIST_SLOTS.has(options.name) && options.id === undefined) {
          throw new Error(`list slot "${options.name}" requires options.id`);
        }
        if (registrations.some((entry) => entry.options.name === options.name && entry.options.id === options.id)) {
          throw new Error(`list slot "${options.name}" already has an entry with id "${options.id}"`);
        }
        if (options.store !== undefined) {
          const pinned = handleScopes.get(options.store);
          if (pinned !== undefined && pinned !== slotScope) {
            throw new Error(
              `store handle mounted under "${options.name}" (scope "${slotScope}") is already mounted under scope "${pinned}" — one handle, one scope`
            );
          }
          if (pinned === undefined) handleScopes.set(options.store, slotScope);
        }
        registrations.push({ options, component });
        return () => {};
      }
    }
  };
  const provided = {
    slots: scope.slots,
    locale: {
      register: () => () => {},
      bind: () => (key, params) => (params === undefined ? key : `${key}:${JSON.stringify(params)}`),
      getSnapshot: () => ({ active: "zh" }),
      subscribe: () => () => {}
    },
    ...services
  };
  for (const name of omit) delete provided[name];
  const target = {
    registrations,
    effects,
    get: (name) => provided[name],
    effect,
    inject: (deps, callback) => {
      if (!deps.every((dep) => provided[dep] !== undefined)) return () => {};
      callback(injectedScope(deps, provided, effect));
      return () => {};
    }
  };
  return new Proxy(target, {
    get(object, property) {
      if (typeof property === "symbol" || property in object) return object[property];
      throw new Error(`cannot get property "${String(property)}" without inject`);
    }
  });
}

/** Walk a stub-React element tree into a flat list of `{type, props}` and text leaves. */
function walk(node, out = []) {
  if (node === null || node === undefined || typeof node === "boolean") return out;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, out);
    return out;
  }
  if (typeof node === "string" || typeof node === "number") {
    out.push({ text: String(node) });
    return out;
  }
  out.push({ type: node.type, props: node.props });
  for (const child of node.children ?? []) walk(child, out);
  return out;
}

/** Props of every element built with the given tag name. */
function tagsIn(node, tag) {
  return walk(node)
    .filter((entry) => entry.type === tag)
    .map((entry) => entry.props);
}

/** Let the microtask queue drain so an unawaited fetch chain can settle. */
async function settle() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
}

/** Replace `globalThis.fetch` for one test and always restore it. */
async function withFetch(handler, body) {
  const previous = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete globalThis.fetch;
    else globalThis.fetch = previous;
  }
}

/**
 * Build the props DSH supplies to one of this plugin's entries.
 *
 * The store instance comes from the bundle's own `defineStore`, exactly as the
 * renderer would build it, so the tests exercise the real actions.
 *
 * @param {object} loaded - the loaded bundle.
 * @param {object} store - the store instance shared by the entries under test.
 * @param {object} [overrides] - per-test prop overrides.
 * @returns {object} the entry props.
 */
function entryProps(loaded, store, overrides = {}) {
  // Each call stands in for one render pass, so the hook cursor restarts here.
  loaded.react?.resetHooks?.();
  const { draft = "", sessionId = "s-1", inputActions, t } = overrides;
  return {
    useInput: (selector) => selector({ draft }),
    inputActions: inputActions ?? { setDraft: () => {} },
    sessionId,
    useStore: (selector) => selector(store.getSnapshot()),
    actions: store.actions,
    t: t ?? ((key) => key)
  };
}

test("bundle: registers one lazy factory under the package id and requires only platform modules", async () => {
  const loaded = await loadBundle();
  assert.equal(loaded.id, "dsh-prompt-polish");
  assert.equal(typeof loaded.exports.apply, "function");
  assert.deepEqual(loaded.exports.inject, []);
  assert.equal(loaded.exports.NS, "promptPolish");
  assert.equal(loaded.exports.ROUTE, "/prompt-polish");
  assert.deepEqual([...new Set(loaded.required)].sort(), [
    "@deepseek-ai/dsh-client-store",
    "@deepseek-ai/dsh-client-ui-primitives",
    "react"
  ]);
});

test("bundle: every primitive it imports exists, and it imports no other client package", async () => {
  const source = await fs.readFile(BUNDLE, "utf8");
  const marker = source.indexOf("} = primitives;");
  assert.ok(marker > 0, "the bundle should destructure the primitives module");
  const start = source.lastIndexOf("const {", marker);
  const names = source
    .slice(start + "const {".length, marker)
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  assert.deepEqual([...names].sort(), [...PRIMITIVE_EXPORTS].sort());

  const requests = [...source.matchAll(/require\((["'])([^"']+)\1\)/gu)].map((match) => match[2]);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((specifier) => PLATFORM_MODULES.includes(specifier)), `unexpected require: ${requests}`);
});

test("apply: registers the composer button and the overlay seat, and nothing else", async () => {
  const loaded = await loadBundle();
  const ctx = fakeClientCtx();
  loaded.exports.apply(ctx);

  assert.equal(ctx.registrations.length, 2);
  const bySlot = new Map(ctx.registrations.map((entry) => [entry.options.name, entry]));
  assert.deepEqual([...bySlot.keys()].sort(), [...EXPECTED_SLOTS].sort());
  for (const slot of EXPECTED_SLOTS) {
    const registration = bySlot.get(slot);
    assert.equal(typeof registration.component, "function", `${slot} needs a component`);
    assert.equal(registration.options.locale, "promptPolish");
    assert.ok(registration.options.id.startsWith("dsh-prompt-polish"));
    assert.equal(typeof registration.options.order, "number");
  }
  // Both seats hand the registry the SAME handle, unchanged. A per-entry clone or
  // a `create` override would either split the state or trip the registry's
  // one-handle-one-scope rule; DSH resolves the shared per-session instance from
  // the handle identity plus the entries' common scope.
  const handles = new Set(ctx.registrations.map((entry) => entry.options.store));
  assert.equal(handles.size, 1);
  assert.equal([...handles][0], loaded.exports.__test.storeHandle);
  assert.equal(typeof [...handles][0].spec, "object", "the handle must stay a defineStore handle");
});

test("apply: without a locale or slot service the entry stays inactive instead of failing boot", async () => {
  const loaded = await loadBundle();
  for (const missing of ["slots", "locale"]) {
    const ctx = fakeClientCtx({}, [missing]);
    loaded.exports.apply(ctx);
    assert.equal(ctx.registrations.length, 0, `no registration without ${missing}`);
  }
  // With both services present the entry does register, so the test above is not
  // passing for the wrong reason.
  const healthy = fakeClientCtx();
  loaded.exports.apply(healthy);
  assert.equal(healthy.registrations.length, 2);
});

test("styles: injected once, attributed to the plugin, theme-token only, and removed on unload", async () => {
  const loaded = await loadBundle();
  const injected = [];
  const fakeDocument = {
    querySelector: (selector) => injected.find((tag) => selector.includes(tag.dataset.pluginCss)) ?? null,
    createElement: () => {
      const tag = {
        dataset: {},
        textContent: "",
        remove: () => {
          const at = injected.indexOf(tag);
          if (at !== -1) injected.splice(at, 1);
        }
      };
      return tag;
    },
    head: {
      appendChild: (tag) => injected.push(tag)
    }
  };

  const previousDocument = globalThis.document;
  globalThis.document = fakeDocument;
  try {
    const dispose = loaded.exports.__test.installStyles();
    assert.equal(injected.length, 1);
    assert.equal(injected[0].dataset.plugin, "dsh-prompt-polish");
    assert.equal(injected[0].dataset.pluginCss, "dsh-prompt-polish/styles.css");
    assert.ok(injected[0].textContent.includes("var(--dsw-"));
    // No literal colours: a plugin that pins a palette breaks in one of the themes.
    assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(injected[0].textContent), false);

    // A second install while the tag is live is a no-op, and its disposer must
    // not remove the tag the first install owns.
    const second = loaded.exports.__test.installStyles();
    assert.equal(injected.length, 1);
    second();
    assert.equal(injected.length, 1);

    dispose();
    assert.equal(injected.length, 0);
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
});

test("store: the polish lifecycle moves through loading, ready, and closed", async () => {
  const loaded = await loadBundle();
  const store = loaded.exports.__test.createStore();
  assert.equal(store.getSnapshot().phase, "idle");
  assert.equal(store.getSnapshot().open, false);

  store.actions.start({ original: "  raw draft  " });
  assert.equal(store.getSnapshot().phase, "loading");
  assert.equal(store.getSnapshot().original, "  raw draft  ");
  assert.equal(store.getSnapshot().open, true, "the panel opens at once to show progress");

  store.actions.succeed({
    prompt: "A precise instruction.",
    changes: ["clarified the goal"],
    summary: "clearer",
    structured: true,
    unchanged: false,
    route: { provider: "p", model: "m" },
    elapsedMs: 1234
  });
  assert.equal(store.getSnapshot().phase, "ready");
  assert.equal(store.getSnapshot().open, true);
  assert.deepEqual(store.getSnapshot().changes, ["clarified the goal"]);

  store.actions.close();
  assert.equal(store.getSnapshot().open, false);

  store.actions.start({ original: "x" });
  store.actions.fail({ message: "被输出上限截断", code: "output-truncated" });
  assert.equal(store.getSnapshot().phase, "error");
  assert.equal(store.getSnapshot().open, true, "a refusal must stay readable, not fade away as a toast");
  assert.equal(store.getSnapshot().error, "被输出上限截断");
  assert.equal(store.getSnapshot().errorCode, "output-truncated");
});

test("store: a new run clears the previous refusal", async () => {
  const loaded = await loadBundle();
  const store = loaded.exports.__test.createStore();
  store.actions.start({ original: "x" });
  store.actions.fail({ message: "stale reason", code: "timeout" });
  store.actions.start({ original: "y" });
  assert.equal(store.getSnapshot().error, "");
  assert.equal(store.getSnapshot().errorCode, "");
  assert.equal(store.getSnapshot().truncated, false);
});

test("store: every session gets its own instance, so a result cannot leak across sessions", async () => {
  const loaded = await loadBundle();
  const { storeHandle } = loaded.exports.__test;
  const first = storeHandle.create("s-1");
  const second = storeHandle.create("s-1");
  const other = storeHandle.create("s-2");

  first.actions.start({ original: "draft" });
  first.actions.succeed({ prompt: "polished", structured: true });
  assert.equal(first.getSnapshot().open, true);
  // The renderer memoises per session key, so two lookups of one session agree;
  // a different session is a different instance and stays untouched.
  assert.equal(second.getSnapshot().phase, "idle");
  assert.equal(other.getSnapshot().phase, "idle");
  assert.notEqual(first, other);
});

test("store: a malformed success payload cannot put undefined text into the composer", async () => {
  const loaded = await loadBundle();
  const store = loaded.exports.__test.createStore();
  store.actions.start({ original: "x" });
  store.actions.succeed({ prompt: "ok" });
  assert.deepEqual(store.getSnapshot().changes, []);
  assert.equal(store.getSnapshot().summary, "");
  assert.equal(store.getSnapshot().structured, false);
  assert.equal(store.getSnapshot().route, null);
  assert.equal(store.getSnapshot().elapsedMs, 0);
});

test("store: banners are sequenced so a second one restarts the fade", async () => {
  const loaded = await loadBundle();
  const store = loaded.exports.__test.createStore();
  assert.equal(store.getSnapshot().notice, null);
  store.actions.publishNotice({ text: "first" });
  assert.deepEqual(store.getSnapshot().notice, { seq: 1, text: "first", tone: "success" });
  store.actions.publishNotice({ text: "second", tone: "warning" });
  assert.deepEqual(store.getSnapshot().notice, { seq: 2, text: "second", tone: "warning" });
  store.actions.clearNotice();
  assert.equal(store.getSnapshot().notice, null);
});

test("errorText: known refusal codes are localized, unknown ones keep the Host's sentence", async () => {
  const loaded = await loadBundle();
  const { errorText, dictionaries } = loaded.exports.__test;
  const t = (key) => dictionaries.zh[key] ?? key;
  assert.equal(errorText(t, "no-model-route", "server text"), dictionaries.zh["error.no-model-route"]);
  assert.equal(errorText(t, "some-new-code", "server text"), "server text");
  assert.equal(errorText(t, undefined, undefined), dictionaries.zh["error.transport-failure"]);

  const hostCodes = [
    "empty-input",
    "input-too-long",
    "disabled",
    "no-model-route",
    "provider-unavailable",
    "missing-credential",
    "timeout",
    "output-truncated",
    "empty-output",
    "malformed-output",
    "aborted",
    "transport-failure",
    "model-busy",
    "network",
    "internal"
  ];
  for (const code of hostCodes) {
    for (const locale of ["zh", "en"]) {
      assert.ok(Object.hasOwn(dictionaries[locale], `error.${code}`), `${locale} is missing error.${code}`);
    }
  }
  assert.deepEqual(Object.keys(dictionaries.zh).sort(), Object.keys(dictionaries.en).sort());

  // Every mode and every preset the Host advertises needs a label; otherwise the
  // pickers fall back to raw ids, which reads as a broken build rather than a
  // missing translation.
  const { KNOWN_MODES } = loaded.exports.__test;
  const { MODES } = await import("../../lib/host/modes.js");
  const { PRESETS } = await import("../../lib/host/presets.js");
  assert.deepEqual(KNOWN_MODES.slice().sort(), MODES.map((mode) => mode.id).sort(), "the client's fallback mode list matches the Host's catalogue");
  for (const locale of ["zh", "en"]) {
    for (const mode of MODES) assert.ok(Object.hasOwn(dictionaries[locale], `mode.${mode.id}`), `${locale} is missing mode.${mode.id}`);
    for (const preset of PRESETS) assert.ok(Object.hasOwn(dictionaries[locale], `preset.${preset.id}`), `${locale} is missing preset.${preset.id}`);
  }
});

test("button: disabled until there is a draft, and busy while a call is running", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const store = createStore();
  const buttonOf = (draft, inputActions) =>
    walk(PolishButton(entryProps(loaded, store, { draft, inputActions }))).find((entry) => entry.type === "button");

  assert.equal(buttonOf("   ").props.disabled, true);
  assert.equal(buttonOf("refactor this").props.disabled, false);
  assert.equal(buttonOf("refactor this").props["data-prompt-polish"], "button");
  assert.equal(buttonOf("refactor this").props["aria-busy"], "false");

  store.actions.start({ original: "refactor this" });
  const busy = buttonOf("refactor this");
  assert.equal(busy.props.disabled, true);
  assert.equal(busy.props["aria-busy"], "true");
  assert.ok(busy.props.className.includes("dsh-pp-buttonBusy"));

  // Without an input seat the button must not pretend it can write.
  assert.equal(buttonOf("hello", undefined).props.disabled, true);
});

test("button: renders the sparkle and the label, and keeps the composer's caret", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const tree = walk(PolishButton(entryProps(loaded, createStore(), { draft: "hi", t: (key) => key })));
  const button = tree.find((entry) => entry.type === "button");
  assert.equal(button.props.type, "button");
  assert.equal(button.props["aria-label"], "button.tooltip");
  assert.ok(tree.some((entry) => entry.text === "button.label"));
  // The icon is a primitive component, resolved through the stubbed table.
  assert.ok(tree.some((entry) => typeof entry.type === "function" && entry.type.name === "Stub"));

  let prevented = false;
  button.props.onMouseDown({ preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true, "a mousedown must not steal focus from the draft");
});

test("button: a click posts the draft, the locale, and the session to the Host route", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const store = createStore();
  const calls = [];
  // `activeLocale` reads the mounted client context, which `apply` installs.
  loaded.exports.apply(fakeClientCtx());

  await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      return {
        async json() {
          return { ok: true, value: { prompt: "Polished text.", changes: ["c"], summary: "s", structured: true, unchanged: false, route: { provider: "p", model: "m" }, elapsedMs: 5 } };
        }
      };
    },
    async () => {
      const tree = walk(PolishButton(entryProps(loaded, store, { draft: "raw draft" })));
      tree.find((entry) => entry.type === "button").props.onClick();
      assert.equal(store.getSnapshot().phase, "loading");
      await settle();
    }
  );

  // Two calls: the polish itself, then the local diff for the diff view. The diff
  // costs no model call, so it must not be counted as one.
  const polishCalls = calls.filter((entry) => entry.url === "/prompt-polish/polish");
  assert.equal(polishCalls.length, 1);
  assert.equal(polishCalls[0].url, "/prompt-polish/polish");
  assert.equal(polishCalls[0].init.method, "POST");
  assert.equal(polishCalls[0].init.headers["content-type"], "application/json");
  assert.equal(polishCalls[0].init.credentials, "same-origin");
  assert.deepEqual(JSON.parse(polishCalls[0].init.body), {
    text: "raw draft",
    locale: "zh",
    sessionId: "s-1",
    mode: "polish",
    variants: 1
  });

  assert.equal(store.getSnapshot().phase, "ready");
  assert.equal(store.getSnapshot().open, true);
  assert.equal(store.getSnapshot().prompt, "Polished text.");
});

test("requestPolish: a Host timeout above 180s extends the client guard", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const loaded = await loadBundle();
  const { requestPolish } = loaded.exports.__test;
  const calls = [];
  const controller = new AbortController();

  await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      if (url === "/prompt-polish/status") {
        return {
          async json() {
            return { ok: true, value: { timeoutMs: 300_000 } };
          }
        };
      }
      return await new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
    async () => {
      const pending = requestPolish({ text: "x", locale: "zh", sessionId: undefined }, controller.signal);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      assert.equal(calls.length, 1);
      t.mock.timers.tick(180_000);
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      assert.equal(calls.length, 2, "the deadline asks the Host how long it waits");
      assert.equal(calls[1].url, "/prompt-polish/status");
      assert.equal(calls[0].init.signal.aborted, false, "180s must not cut off a longer Host deadline");
      t.mock.timers.tick(150_000);
      const result = await pending;
      assert.equal(calls[0].init.signal.aborted, true, "the Host deadline plus grace ends the wait");
      assert.equal(result.ok, false);
      assert.equal(result.code, "timeout");
    }
  );
});

test("requestPolish: an answered request leaves no deadline timer behind", async (t) => {
  // The deadline extension asks the Host how long it waits. When the answer
  // arrives while that probe is still in flight, the probe used to arm a fresh
  // timer afterwards — minutes later it woke up and asked the Host for a status
  // nobody was waiting for.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const loaded = await loadBundle();
  const { requestPolish } = loaded.exports.__test;
  const calls = [];
  let resolvePolish;
  let releaseProbe;
  const controller = new AbortController();

  await withFetch(
    async (url) => {
      calls.push({ url });
      if (url === "/prompt-polish/status") {
        await new Promise((resolve) => {
          releaseProbe = resolve;
        });
        return {
          async json() {
            return { ok: true, value: { timeoutMs: 300_000 } };
          }
        };
      }
      return await new Promise((resolve) => {
        resolvePolish = resolve;
      });
    },
    async () => {
      const pending = requestPolish({ text: "x", locale: "zh", sessionId: undefined }, controller.signal);
      for (let index = 0; index < 10; index += 1) await Promise.resolve();
      assert.equal(calls.length, 1);

      // The client guard fires and starts the probe.
      t.mock.timers.tick(180_000);
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      assert.equal(calls.length, 2, "the deadline asks the Host how long it waits");
      assert.equal(calls[1].url, "/prompt-polish/status");

      // The Host answers the polish while that probe is still in flight.
      resolvePolish({
        async json() {
          return { ok: true, value: { prompt: "ok" } };
        }
      });
      const result = await pending;
      assert.equal(result.ok, true);

      // The probe answers afterwards: the request is over, so nothing may be armed.
      releaseProbe();
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      t.mock.timers.tick(600_000);
      for (let index = 0; index < 20; index += 1) await Promise.resolve();
      assert.equal(calls.length, 2, "a settled request must not wake up and ask the Host again");
    }
  );
});

test("button: a refusal opens the panel and keeps the reason on screen", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;

  await withFetch(
    async () => ({
      async json() {
        return { ok: false, code: "no-model-route", message: "host text" };
      }
    }),
    async () => {
      const tree = walk(
        PolishButton(entryProps(loaded, store, { draft: "raw draft", t: (key) => zh[key] ?? key }))
      );
      tree.find((entry) => entry.type === "button").props.onClick();
      await settle();
    }
  );

  assert.equal(store.getSnapshot().phase, "error");
  assert.equal(store.getSnapshot().open, true);
  assert.equal(store.getSnapshot().error, zh["error.no-model-route"]);
});

test("button: an unreachable Host opens the panel instead of leaving the button spinning", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;

  await withFetch(
    async () => {
      throw new Error("Failed to fetch");
    },
    async () => {
      const tree = walk(PolishButton(entryProps(loaded, store, { draft: "raw draft", t: (key) => zh[key] ?? key })));
      tree.find((entry) => entry.type === "button").props.onClick();
      await settle();
    }
  );

  assert.equal(store.getSnapshot().phase, "error");
  assert.equal(store.getSnapshot().open, true);
  assert.equal(store.getSnapshot().error, zh["error.network"]);
});

test("dialog: shows both panes, the change list, the summary, and the meta line", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, TextPane, createStore } = loaded.exports.__test;
  const store = createStore();
  const t = (key, vars) => (vars === undefined ? key : `${key}:${JSON.stringify(vars)}`);
  store.actions.start({ original: "帮我看看这个函数" });
  store.actions.succeed({
    prompt: "请审查 src/a.ts 中的 parse()，列出问题与修复建议。",
    changes: ["补充了目标文件", "明确了交付物"],
    summary: "范围与交付物都明确了",
    structured: true,
    unchanged: false,
    route: { provider: "deepseek-official", model: "deepseek-flash" },
    elapsedMs: 2400
  });

  const tree = walk(PolishDialog(entryProps(loaded, store, { t })));
  const panes = tree.filter((entry) => entry.type === TextPane);
  assert.equal(panes.length, 2);
  assert.equal(panes[0].props.text, "帮我看看这个函数");
  assert.equal(panes[0].props.polished, false);
  assert.equal(panes[1].props.text, "请审查 src/a.ts 中的 parse()，列出问题与修复建议。");
  assert.equal(panes[1].props.polished, true);

  const texts = tree.map((entry) => entry.text).filter(Boolean);
  assert.ok(texts.includes("补充了目标文件"));
  assert.ok(texts.includes("明确了交付物"));
  assert.ok(texts.includes("范围与交付物都明确了"));
  assert.ok(texts.some((entry) => entry.startsWith("dialog.metaElapsed")));
  assert.ok(texts.some((entry) => entry.startsWith("dialog.metaChars")));

  const modal = tree.find((entry) => entry.props?.className === "dsh-pp-dialog");
  assert.ok(modal !== undefined, "the dialog widens the shipped modal");
  assert.equal(modal.props.description, t("dialog.desc"));
  assert.ok(modal.props.footer !== undefined, "the dialog carries its own actions");
  assert.equal(modal.props.closeLabel, "dialog.close");
});

test("dialog: unchanged and unstructured results each say something different", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const t = (key) => key;
  const render = () => walk(PolishDialog(entryProps(loaded, store, { t })));

  store.actions.start({ original: "already clear" });
  // A running polish now holds the panel open with a progress state, because a
  // spinner confined to the button read as "nothing happened".
  const running = walk(PolishDialog(entryProps(loaded, store, { t })));
  assert.ok(running.some((entry) => entry.text === "dialog.loading"));

  store.actions.succeed({ prompt: "already clear", structured: false, unchanged: true });
  const unchanged = render();
  assert.ok(unchanged.some((entry) => entry.text === "dialog.unchanged"));
  assert.ok(unchanged.some((entry) => entry.text === "dialog.plain"));

  store.actions.succeed({ prompt: "changed", structured: true, unchanged: false, changes: ["a"] });
  const structured = render();
  assert.equal(structured.some((entry) => entry.text === "dialog.plain"), false);
  assert.equal(structured.some((entry) => entry.text === "dialog.unchanged"), false);
});

test("dialog: a closed store renders nothing at all", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.close();
  assert.equal(PolishDialog(entryProps(loaded, store, { t: (key) => key })), null);
});

test("dialog: closing a running panel cancels the call, and its late reply never reopens it", async () => {
  // The reported bug: a long draft takes a minute, the human closes the panel
  // while it is still working, and the panel pops itself back open when the
  // answer finally lands.
  const loaded = await loadBundle();
  const { PolishButton, PolishDialog, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;
  loaded.exports.apply(fakeClientCtx());

  let release;
  let aborted = false;
  await withFetch(
    async (url, init) => {
      init.signal.addEventListener("abort", () => {
        aborted = true;
      });
      // Hold the answer open, exactly as a slow model route would.
      return await new Promise((resolve) => {
        release = () =>
          resolve({
            async json() {
              return { ok: true, value: { prompt: "late rewrite", structured: true } };
            }
          });
      });
    },
    async () => {
      walk(PolishButton(entryProps(loaded, store, { draft: "raw draft", t: (key) => zh[key] ?? key })))
        .find((entry) => entry.type === "button")
        .props.onClick();
      await settle();
      assert.equal(store.getSnapshot().phase, "loading");

      const panel = walk(PolishDialog(entryProps(loaded, store, { t: (key) => zh[key] ?? key }))).find(
        (entry) => entry.props?.className === "dsh-pp-dialog"
      );
      panel.props.onClose();
      assert.equal(store.getSnapshot().open, false, "the panel is dismissed");

      // The Host answers anyway — a dropped fetch may still settle, and a race
      // with the abort must not resurrect what the human just closed.
      release();
      await settle();
    }
  );

  assert.equal(aborted, true, "closing must cancel the call, not merely hide it");
  assert.equal(store.getSnapshot().open, false, "a dismissed panel must stay dismissed");
  assert.notEqual(store.getSnapshot().phase, "error", "a cancelled call is not a failure to report");
  assert.equal(store.getSnapshot().phase, "idle", "and the button must stop spinning");
});

test("dialog: a cancelled call that rejects with AbortError reports nothing", async () => {
  const loaded = await loadBundle();
  const { PolishButton, PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  loaded.exports.apply(fakeClientCtx());

  await withFetch(
    async (url, init) =>
      await new Promise((resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    async () => {
      walk(PolishButton(entryProps(loaded, store, { draft: "raw draft" })))
        .find((entry) => entry.type === "button")
        .props.onClick();
      await settle();
      walk(PolishDialog(entryProps(loaded, store, { t: (key) => key })))
        .find((entry) => entry.props?.className === "dsh-pp-dialog")
        .props.onClose();
      await settle();
    }
  );

  assert.equal(store.getSnapshot().open, false, "the abort must not raise an error panel");
  assert.equal(store.getSnapshot().error, "");
  assert.equal(store.getSnapshot().phase, "idle");
});

test("dialog: a stale answer cannot overwrite the run that replaced it", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const store = createStore();
  loaded.exports.apply(fakeClientCtx());

  const gates = [];
  await withFetch(
    async (url, init) =>
      await new Promise((resolve, reject) => {
        gates.push(resolve);
        // Abort-aware, so a request the fixed code cancels leaves nothing pending.
        init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    async () => {
      const click = () =>
        walk(PolishButton(entryProps(loaded, store, { draft: "raw draft" })))
          .find((entry) => entry.type === "button")
          .props.onClick();
      click();
      await settle();
      // Close, then start again before the first call has answered.
      store.actions.close();
      click();
      await settle();
      assert.equal(gates.length, 2, "the second run must actually start");
      // The FIRST run answers last, which is the ordering that used to clobber.
      gates[1]({
        async json() {
          return { ok: true, value: { prompt: "second", structured: true } };
        }
      });
      await settle();
      gates[0]({
        async json() {
          return { ok: true, value: { prompt: "first", structured: true } };
        }
      });
      await settle();
    }
  );

  assert.equal(store.getSnapshot().prompt, "second", "the newest run owns the panel");
  assert.equal(store.getSnapshot().open, true);
});

test("dialog: a provider that aborts is still reported, because the panel is still open", async () => {
  // `cancelled` (this human closed the panel) must stay distinct from the Host's own
  // `aborted` refusal (the provider gave up): the first is dropped, the second is
  // something the waiting human needs to read.
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const store = createStore();
  loaded.exports.apply(fakeClientCtx());

  await withFetch(
    async () => ({
      async json() {
        return { ok: false, code: "aborted", message: "美化已取消" };
      }
    }),
    async () => {
      walk(PolishButton(entryProps(loaded, store, { draft: "raw draft" })))
        .find((entry) => entry.type === "button")
        .props.onClick();
      await settle();
    }
  );

  assert.equal(store.getSnapshot().phase, "error", "a provider abort is a refusal, not a dismissal");
  assert.equal(store.getSnapshot().open, true);
  assert.equal(store.getSnapshot().errorCode, "aborted");
});

test("dialog: undo and redo move the composer through the replaced drafts", async () => {
  // Undo restores what the composer held BEFORE the replace; redo restores the
  // rewrite that was applied. Both are local text writes — neither re-runs the model.
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const written = [];
  const calls = [];
  loaded.exports.apply(fakeClientCtx());

  store.actions.start({ original: "my own draft" });
  store.actions.succeed({ prompt: "rewritten draft", structured: true });

  await withFetch(
    async (url) => {
      calls.push(url);
      return { async json() { return { ok: true, value: {} }; } };
    },
    async () => {
      const props = () => entryProps(loaded, store, { inputActions: { setDraft: (text) => written.push(text) }, t: (key) => key });
      const footerOf = (element) => walk(element).find((entry) => entry.props?.className === "dsh-pp-dialog").props.footer;

      // Apply first, so there is something to undo.
      const applyButton = walk(footerOf(PolishDialog(props()))).filter((entry) => entry.props?.variant === "primary").pop();
      applyButton.props.onClick();
      assert.deepEqual(written, ["rewritten draft"]);

      // Now undo it.
      store.actions.start({ original: "my own draft" });
      store.actions.succeed({ prompt: "rewritten draft", structured: true });
      // `walk` keeps only `type`/`props`, so the label is not addressable; the ready
      // footer's ghosts are undo → retry → copy in that order.
      const ghostsOf = (footer) => walk(footer).filter((entry) => entry.props?.variant === "ghost");
      const undoButton = ghostsOf(footerOf(PolishDialog(props())))[0];
      assert.ok(undoButton !== undefined, "the ready footer offers an undo once something was replaced");
      undoButton.props.onClick();
      assert.deepEqual(written, ["rewritten draft", "my own draft"]);

      // And redo it.
      const redoButton = ghostsOf(footerOf(PolishDialog(props())))[0];
      assert.ok(redoButton !== undefined, "an undone replacement can be walked forward again");
      redoButton.props.onClick();
      assert.deepEqual(written, ["rewritten draft", "my own draft", "rewritten draft"]);
    }
  );

  assert.equal(calls.some((url) => url === "/prompt-polish/polish"), false, "undo and redo never call the model");
});

test("dialog: replace-draft writes into the composer of the same session", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const written = [];
  const zh = dictionaries.zh;

  store.actions.start({ original: "raw" });
  store.actions.succeed({ prompt: "polished", structured: true });

  const props = entryProps(loaded, store, {
    inputActions: { setDraft: (text) => written.push(text) },
    t: (key) => zh[key] ?? key
  });
  const footer = walk(PolishDialog(props)).find((entry) => entry.props?.className === "dsh-pp-dialog").props.footer;
  const applyButton = walk(footer).filter((entry) => entry.type && entry.props?.variant === "primary").pop();
  assert.ok(applyButton !== undefined, "the footer carries the primary apply action");

  applyButton.props.onClick();
  assert.deepEqual(written, ["polished"]);
  // The panel stays open so the undo it now offers is actually reachable.
  assert.equal(store.getSnapshot().open, true, "replacing must not close the panel the undo lives in");
  assert.equal(store.getSnapshot().notice.text, zh["notice.applied"]);
});

test("dialog: polish-again re-runs the same original through the Host", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const calls = [];
  loaded.exports.apply(fakeClientCtx());
  store.actions.start({ original: "the original draft" });
  store.actions.succeed({ prompt: "first rewrite", structured: true });

  await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      return { async json() { return { ok: true, value: { prompt: "second rewrite", structured: true } }; } };
    },
    async () => {
      const footer = walk(PolishDialog(entryProps(loaded, store, { t: (key) => key }))).find(
        (entry) => entry.props?.className === "dsh-pp-dialog"
      ).props.footer;
      // The first ghost action is retry, the second is copy.
      const retry = walk(footer).filter((entry) => entry.type && entry.props?.variant === "ghost" && entry.props?.icon !== undefined)[0];
      retry.props.onClick();
      assert.equal(store.getSnapshot().phase, "loading");
      assert.equal(store.getSnapshot().open, true, "the panel stays open showing progress");
      await settle();
    }
  );

  const polishCalls = calls.filter((entry) => entry.url === "/prompt-polish/polish");
  assert.equal(polishCalls.length, 1);
  assert.deepEqual(JSON.parse(polishCalls[0].init.body).text, "the original draft");
  assert.equal(store.getSnapshot().prompt, "second rewrite");
  assert.equal(store.getSnapshot().open, true);
});

test("dialog: copy reports the clipboard outcome through a banner", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;
  store.actions.start({ original: "raw" });
  store.actions.succeed({ prompt: "polished", structured: true });

  const footerOf = () =>
    walk(PolishDialog(entryProps(loaded, store, { t: (key) => zh[key] ?? key }))).find(
      (entry) => entry.props?.className === "dsh-pp-dialog"
    ).props.footer;
  const copyButton = () =>
    walk(footerOf()).filter((entry) => entry.type && entry.props?.variant === "ghost" && entry.props?.icon !== undefined);

  // The bundled primitives stub resolves `writeClipboard` to a successful write.
  copyButton()[1].props.onClick();
  await settle();
  assert.equal(store.getSnapshot().notice.text, zh["notice.copied"]);
});

test("overlay: the panel seat is always mounted, and a banner is transient", async () => {
  const loaded = await loadBundle();
  const { PolishOverlay, PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const toastsIn = (tree) => tree.filter((entry) => entry.props?.text !== undefined && entry.type !== undefined);

  const quiet = walk(PolishOverlay(entryProps(loaded, store, { t: (key) => key })));
  assert.equal(quiet.filter((entry) => entry.type === PolishDialog).length, 1);
  assert.equal(toastsIn(quiet).length, 0, "no banner while there is nothing to report");

  store.actions.publishNotice({ text: "first", tone: "success" });
  const banner = walk(PolishOverlay(entryProps(loaded, store, { t: (key) => key })));
  assert.equal(toastsIn(banner).length, 1);
  assert.equal(toastsIn(banner)[0].props.text, "first");
  assert.equal(toastsIn(banner)[0].props.key, "1", "the banner is keyed by its sequence");
});

test("text pane: renders the exact text with no reformatting", async () => {
  const loaded = await loadBundle();
  const { TextPane } = loaded.exports.__test;
  const text = "line one\n\n  indented\n```js\ncode()\n```";
  const tree = walk(TextPane({ label: "Original", text, polished: false }));
  const pre = tree.find((entry) => entry.type === "pre");
  assert.equal(pre.props.className, "dsh-pp-text");
  assert.equal(pre.props.tabIndex, 0);
  assert.ok(tree.some((entry) => entry.text === text));

  const polished = walk(TextPane({ label: "Polished", text, polished: true }));
  assert.ok(polished.find((entry) => entry.type === "pre").props.className.includes("dsh-pp-textPolished"));
});

test("text pane: names itself for assistive tech, not only for the eye", async () => {
  const loaded = await loadBundle();
  const { TextPane } = loaded.exports.__test;
  for (const [label, polished] of [
    ["Original", false],
    ["Polished", true]
  ]) {
    const pane = walk(TextPane({ label, text: "x", polished })).find((entry) => entry.type === "div");
    // A bare <span> label is invisible to a screen reader, so the pane itself has
    // to carry the name that tells the draft from the rewrite.
    assert.equal(pane.props.role, "group");
    assert.equal(pane.props["aria-label"], label);
  }
});

test("styles: each confirmed measure is present in the stylesheet", async () => {
  const loaded = await loadBundle();
  const injected = [];
  const fakeDocument = {
    querySelector: (selector) => injected.find((tag) => selector.includes(tag.dataset.pluginCss)) ?? null,
    createElement: () => ({ dataset: {}, textContent: "", remove: () => {} }),
    head: { appendChild: (tag) => injected.push(tag) }
  };
  const previousDocument = globalThis.document;
  globalThis.document = fakeDocument;
  let css;
  try {
    loaded.exports.__test.installStyles();
    css = injected[0].textContent;
  } finally {
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  }
  assert.ok(typeof css === "string");

  // 1) compact variant collapses to a true 28px circle
  assert.match(css, /box-sizing: border-box;[\s\S]*?\.dsh-pp-button \{ width: 28px; padding: 0 6px; \}/u);
  // 2) disabled retires the stroke but keeps the label legible
  assert.match(css, /\.dsh-pp-button:disabled \{ cursor: default; border-color: transparent; \}/u);
  assert.equal(css.includes(".dsh-pp-button:disabled { opacity:"), false);
  // Busy is work in progress, so it must not inherit the standby treatment.
  assert.match(
    css,
    /\.dsh-pp-buttonBusy:disabled \{ border-color: var\(--dsw-alias-state-business-primary\); \}/u
  );
  assert.match(css, /\.dsh-pp-buttonBusy:disabled \.dsh-pp-buttonIcon \{ opacity: 1; \}/u);
  // 3) hover/active converge on the accent, with the token fallback declared first
  const hover = /\.dsh-pp-button:hover:not\(:disabled\) \{([^}]*)\}/u.exec(css);
  assert.ok(hover !== null);
  assert.ok(
    hover[1].indexOf("var(--dsw-alias-interactive-bg-hover)") < hover[1].indexOf("color-mix("),
    "the fallback declaration must precede the color-mix one"
  );
  assert.match(css, /color-mix\(in srgb, var\(--dsw-alias-state-business-primary\) 22%, transparent\)/u);
  // 4) panes share the taller height, and the draft recedes behind the rewrite
  assert.match(css, /\.dsh-pp-grid \{[^}]*align-items: stretch; \}/u);
  assert.match(css, /\.dsh-pp-pane \{[^}]*height: 100%; \}/u);
  assert.match(css, /\.dsh-pp-text \{[\s\S]*?color: var\(--dsw-alias-label-tertiary\);/u);
  assert.match(css, /\.dsh-pp-textPolished \{[\s\S]*?color: var\(--dsw-alias-label-primary\);/u);
  // 5) change bullets carry the accent marker
  assert.match(css, /\.dsh-pp-changes li::marker \{ color: var\(--dsw-alias-state-business-primary\); \}/u);
  // 6) meta row is chips, no dot separators
  assert.match(css, /\.dsh-pp-chip \{/u);
  assert.match(css, /\.dsh-pp-chipAccent \{ color: var\(--dsw-alias-state-business-primary\); \}/u);
  assert.equal(css.includes("dsh-pp-metaDot"), false);
  // House rule: no pinned colours survive any of it.
  assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(css), false);
});

test("meta row: three chips, no dot separators, and the size delta carries the accent", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const t = (key) => key;
  store.actions.start({ original: "raw" });
  store.actions.succeed({
    prompt: "polished",
    structured: true,
    route: { provider: "p", model: "m" },
    elapsedMs: 1500
  });

  const tree = walk(PolishDialog(entryProps(loaded, store, { t })));
  const chips = tree.filter((entry) => entry.props?.className?.includes("dsh-pp-chip"));
  assert.equal(chips.length, 3);
  assert.equal(chips[2].props.className, "dsh-pp-chip dsh-pp-chipAccent");
  const texts = tree.map((entry) => entry.text).filter(Boolean);
  assert.equal(texts.includes("·"), false, "the dot separators are gone");
  assert.ok(texts.some((entry) => entry.startsWith("dialog.metaChars")));
});

test("secondsOf: formats the elapsed time the panel shows", async () => {
  const loaded = await loadBundle();
  const { secondsOf } = loaded.exports.__test;
  assert.equal(secondsOf(2400), "2.4");
  assert.equal(secondsOf(0), "0.0");
  assert.equal(secondsOf(undefined), "0.0");
  assert.equal(secondsOf(Number.NaN), "0.0");
});

//#region the modes, alternatives, diff, lint, presets, and undo

test("store: a run carries the chosen mode and alternative count to the Host", async () => {
  const loaded = await loadBundle();
  const { PolishButton, createStore } = loaded.exports.__test;
  const store = createStore();
  loaded.exports.apply(fakeClientCtx());
  const bodies = [];

  store.actions.setMode("structure");
  store.actions.setVariants(3);

  await withFetch(
    async (url, init) => {
      bodies.push({ url, body: JSON.parse(init.body) });
      return { async json() { return { ok: true, value: { prompt: "x", structured: true } }; } };
    },
    async () => {
      walk(PolishButton(entryProps(loaded, store, { draft: "raw" })))
        .find((entry) => entry.type === "button")
        .props.onClick();
      await settle();
    }
  );

  const polish = bodies.find((entry) => entry.url === "/prompt-polish/polish");
  assert.equal(polish.body.mode, "structure");
  assert.equal(polish.body.variants, 3);
});

test("store: an unknown mode is forwarded and then corrected by the Host's answer", async () => {
  // The client must not police the mode list: a Host release can add one, and a
  // client that rejected it would make the new mode unreachable. The Host's own
  // `resolveMode` substitutes the default, and `succeed` writes that back — so the
  // picker ends up showing the mode that actually ran, not the one that was asked
  // for.
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.setMode("polish");
  store.actions.setVariants(1);

  store.actions.setMode("from-a-newer-host");
  assert.equal(store.getSnapshot().mode, "from-a-newer-host");

  store.actions.start({ original: "d" });
  store.actions.succeed({ prompt: "p", structured: true, mode: "polish" });
  assert.equal(store.getSnapshot().mode, "polish", "the mode that actually ran wins");

  store.actions.setVariants(9);
  assert.equal(store.getSnapshot().variants, 3, "the count is clamped to the Host's ceiling");
  store.actions.setVariants(0);
  assert.equal(store.getSnapshot().variants, 3, "zero is not a run");
});

test("store: alternatives are selectable, and the panes follow the selection", async () => {
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.start({ original: "draft" });
  store.actions.succeed({
    original: "draft",
    candidates: [
      { prompt: "first", changes: ["a"], summary: "s1", structured: true },
      { prompt: "second", changes: ["b"], summary: "s2", structured: true }
    ]
  });

  assert.equal(store.getSnapshot().prompt, "first");
  assert.equal(store.getSnapshot().candidates.length, 2);

  store.actions.selectCandidate(1);
  assert.equal(store.getSnapshot().prompt, "second");
  assert.deepEqual(store.getSnapshot().changes, ["b"]);
  assert.equal(store.getSnapshot().summary, "s2");
  assert.equal(store.getSnapshot().activeIndex, 1);

  // Out of range clamps instead of producing an empty pane.
  store.actions.selectCandidate(99);
  assert.equal(store.getSnapshot().activeIndex, 1);
  store.actions.selectCandidate(-5);
  assert.equal(store.getSnapshot().activeIndex, 0);
  assert.equal(store.getSnapshot().prompt, "first");
});

test("store: switching alternatives moves the lint report with the panes", async () => {
  // The Host measures each alternative against the same draft. If the client kept
  // the first answer's report, the panel would score a rewrite that is not on
  // screen — the worst kind of wrong, because it looks authoritative.
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.start({ original: "draft" });
  store.actions.succeed({
    original: "draft",
    candidates: [
      { prompt: "first", lint: { after: { score: 70, findings: [] }, delta: { scoreDelta: 10, fixed: [], introduced: [] } } },
      { prompt: "second", lint: { after: { score: 90, findings: [] }, delta: { scoreDelta: 30, fixed: ["hedging"], introduced: [] } } }
    ],
    lint: { before: { score: 60, findings: [] }, after: { score: 70, findings: [] }, delta: { scoreDelta: 10, fixed: [], introduced: [] } }
  });

  assert.equal(store.getSnapshot().lint.after.score, 70);
  assert.deepEqual(store.getSnapshot().lint.before, { score: 60, findings: [] }, "the draft's own report is shared by every alternative");

  store.actions.selectCandidate(1);
  assert.equal(store.getSnapshot().lint.after.score, 90);
  assert.equal(store.getSnapshot().lint.delta.scoreDelta, 30);
  assert.deepEqual(store.getSnapshot().lint.before, { score: 60, findings: [] });
});

test("store: a single-answer Host still renders, because the client falls back to it", async () => {
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.start({ original: "draft" });
  store.actions.succeed({ prompt: "rewritten", structured: true });
  assert.equal(store.getSnapshot().candidates.length, 1);
  assert.equal(store.getSnapshot().prompt, "rewritten");
});

test("store: a rewrite identical to the draft is reported as unchanged", async () => {
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.start({ original: "same text" });
  store.actions.succeed({ prompt: "same text", structured: true });
  assert.equal(store.getSnapshot().unchanged, true);
});

test("store: the view switches only to a known one", async () => {
  const loaded = await loadBundle();
  const { createStore, VIEWS } = loaded.exports.__test;
  const store = createStore();
  assert.equal(store.getSnapshot().view, "compare");
  store.actions.setView("diff");
  assert.equal(store.getSnapshot().view, "diff");
  store.actions.setView("nonsense");
  assert.equal(store.getSnapshot().view, "diff");
  assert.deepEqual(VIEWS, ["compare", "diff", "original", "polished"]);
});

test("store: pressing replace twice on one answer records one replacement", async () => {
  // The panel stays open after an apply, so a double press is reachable — and two
  // identical entries would make the human press undo twice to get their draft back.
  const loaded = await loadBundle();
  const { createStore } = loaded.exports.__test;
  const store = createStore();
  store.actions.pushHistory({ from: "mine", to: "rewritten" });
  store.actions.pushHistory({ from: "mine", to: "rewritten" });
  assert.equal(store.getSnapshot().history.length, 1);
  store.actions.pushHistory({ from: "rewritten", to: "rewritten again" });
  assert.equal(store.getSnapshot().history.length, 2);
});

test("store: history records an apply, is bounded, and an undo steps back", async () => {
  const loaded = await loadBundle();
  const { createStore, MAX_HISTORY } = loaded.exports.__test;
  const store = createStore();
  store.actions.setMaxHistory(3);
  for (let index = 0; index < 5; index += 1) {
    store.actions.pushHistory({ from: `draft ${String(index)}`, to: `rewrite ${String(index)}` });
  }
  assert.equal(store.getSnapshot().history.length, 3, "the bound is the Host's, not an unbounded list");
  assert.equal(store.getSnapshot().history[0].from, "draft 2", "the oldest entries are dropped first");
  assert.equal(store.getSnapshot().historyIndex, 3);

  store.actions.undo();
  assert.equal(store.getSnapshot().historyIndex, 2);
  store.actions.redo();
  assert.equal(store.getSnapshot().historyIndex, 3);

  // A new branch discards whatever was undone, so "redo" can never resurrect a
  // rewrite the human has since replaced with a different one.
  store.actions.undo();
  store.actions.pushHistory({ from: "fresh", to: "fresh rewrite" });
  assert.equal(store.getSnapshot().history.length, 3);
  assert.equal(store.getSnapshot().history[2].from, "fresh");
  assert.equal(store.getSnapshot().historyIndex, 3);
  assert.ok(MAX_HISTORY >= 3);
});

test("dialog: the toolbar offers the mode picker in every state, and the tabs only when ready", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;
  const t = (key, vars) => {
    const text = zh[key] ?? key;
    return vars === undefined ? text : Object.entries(vars).reduce((acc, [name, value]) => acc.replace(`{${name}}`, String(value)), text);
  };

  // Stub React does not expand function components, so the toolbar is read off the
  // element the dialog built rather than off a flattened tree.
  const toolbarOf = () => {
    const modal = PolishDialog(entryProps(loaded, store, { t }));
    const body = (modal.children ?? []).find((entry) => entry?.props?.className === "dsh-pp-body");
    return (body.children ?? [])[0];
  };

  store.actions.start({ original: "raw" });
  const loading = walk(toolbarOf());
  assert.ok(loading.some((entry) => entry.type?.name === "ModePicker"), "the mode picker survives a running call");
  assert.equal(loading.some((entry) => entry.type?.name === "ViewTabs"), false, "no tabs while there is nothing to compare");
  assert.equal(loading.some((entry) => entry.type?.name === "VariantsPicker"), false, "no count picker mid-run: it would change nothing");

  store.actions.succeed({ prompt: "rewritten", structured: true });
  const ready = walk(toolbarOf());
  const tabs = ready.find((entry) => entry.type?.name === "ViewTabs");
  assert.ok(tabs !== undefined, "the view tabs appear once there is an answer");
  assert.deepEqual(tabs.props.view, "compare");
});

test("dialog: the mode picker lists every mode and reports the choice", async () => {
  const loaded = await loadBundle();
  const { ModePicker, KNOWN_MODES } = loaded.exports.__test;
  const chosen = [];
  const tree = walk(ModePicker({ mode: "polish", modes: KNOWN_MODES, onChange: (value) => chosen.push(value), t: (key) => key }));
  const select = tree.find((entry) => entry.type === "select");
  assert.deepEqual(select.props.value, "polish");
  const options = tree.filter((entry) => entry.type === "option").map((entry) => entry.props.value);
  assert.deepEqual(options, KNOWN_MODES);
  select.props.onChange({ target: { value: "concise" } });
  assert.deepEqual(chosen, ["concise"]);
});

test("dialog: an alternative picker appears only when there is more than one answer", async () => {
  const loaded = await loadBundle();
  const { CandidatePicker } = loaded.exports.__test;
  const t = (key, vars) => (vars === undefined ? key : `${key}:${String(vars.index)}`);

  assert.equal(CandidatePicker({ candidates: [{ prompt: "only" }], activeIndex: 0, onSelect: () => {}, t }), null);

  const picked = [];
  const tree = walk(
    CandidatePicker({
      candidates: [{ prompt: "a", label: "简洁" }, { prompt: "b" }],
      activeIndex: 1,
      onSelect: (index) => picked.push(index),
      t
    })
  );
  const buttons = tree.filter((entry) => entry.type === "button");
  assert.equal(buttons.length, 2);
  assert.equal(tree.some((entry) => entry.text === "简洁"), true, "the model's own name is used when it gave one");
  assert.equal(tree.some((entry) => entry.text === "variants.candidate:2"), true, "otherwise the ordinal");
  assert.equal(buttons[1].props["aria-pressed"], "true");
  buttons[0].props.onClick();
  assert.deepEqual(picked, [0]);
});

test("dialog: the diff view renders the Host's segments with their own classes", async () => {
  const loaded = await loadBundle();
  const { DiffView } = loaded.exports.__test;
  const tree = walk(
    DiffView({
      label: "差异",
      t: (key) => key,
      diff: {
        segments: [
          { kind: "same", text: "keep " },
          { kind: "del", text: "old" },
          { kind: "add", text: "new" }
        ],
        added: 1,
        removed: 1
      }
    })
  );
  const marked = tree.filter((entry) => entry.props?.className?.startsWith("dsh-pp-diff"));
  assert.ok(marked.some((entry) => entry.props.className === "dsh-pp-diffDel"), "a removed run gets the delete class");
  assert.ok(marked.some((entry) => entry.props.className === "dsh-pp-diffAdd"), "an added run gets the insert class");
  const texts = tree.map((entry) => entry.text).filter(Boolean);
  assert.ok(texts.includes("keep "), "unchanged text keeps its own node");
  assert.ok(texts.includes("old"));
  assert.ok(texts.includes("new"));
  assert.ok(texts.includes("+1") && texts.includes("-1"), "the counters match the segments");
});

test("dialog: the lint panel separates what was fixed from what is left", async () => {
  const loaded = await loadBundle();
  const { LintPanel } = loaded.exports.__test;
  const table = {
    "lint.rule.vague-wording": "含糊表述",
    "lint.rule.hedging": "模糊限定词",
    "lint.deltaUp": "清晰度 +{delta}",
    "lint.score": "清晰度 {score}"
  };
  const t = (key, vars) => {
    const text = table[key] ?? key;
    return vars === undefined ? text : Object.entries(vars).reduce((acc, [name, value]) => acc.replace(`{${name}}`, String(value)), text);
  };

  const tree = walk(
    LintPanel({
      lint: {
        before: { score: 62, findings: [{ id: "vague-wording" }, { id: "hedging" }] },
        after: { score: 88, findings: [{ id: "hedging" }] },
        delta: { scoreDelta: 26, fixed: ["vague-wording"], introduced: [] }
      },
      t
    })
  );
  assert.ok(tree.some((entry) => entry.text === "含糊表述"), "a rule that disappeared is named as fixed");
  assert.ok(tree.some((entry) => entry.text === "模糊限定词"), "a rule that survived is named too");
  assert.ok(tree.some((entry) => typeof entry.text === "string" && entry.text.includes("26")), "the score movement is shown");
});

test("dialog: a lint-free pair says so instead of rendering an empty list", async () => {
  const loaded = await loadBundle();
  const { LintPanel } = loaded.exports.__test;
  const tree = walk(
    LintPanel({
      lint: { before: { score: 100, findings: [] }, after: { score: 100, findings: [] }, delta: { scoreDelta: 0, fixed: [], introduced: [] } },
      t: (key) => key
    })
  );
  assert.ok(tree.some((entry) => entry.text === "lint.clean"));
});

test("dialog: a preset press renders locally and writes the result into the composer", async () => {
  const loaded = await loadBundle();
  const { PolishDialog, createStore, dictionaries } = loaded.exports.__test;
  const store = createStore();
  const zh = dictionaries.zh;
  const written = [];
  const calls = [];
  loaded.exports.apply(fakeClientCtx());
  store.actions.start({ original: "the draft" });
  store.actions.succeed({ prompt: "rewritten", structured: true });

  await withFetch(
    async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      if (url === "/prompt-polish/meta") {
        return { async json() { return { ok: true, value: { presets: [{ id: "code-review", category: "code" }], modes: [{ id: "polish" }], historySize: 20 } }; } };
      }
      // The Host answers `{ id, prompt }`; `text` is only a tolerated alias.
      return { async json() { return { ok: true, value: { id: "code-review", prompt: "rendered template" } }; } };
    },
    async () => {
      // One render per call, because `entryProps` is what resets the stub's hook
      // cursor — the same contract React's own render pass provides.
      const render = () =>
        PolishDialog(
          entryProps(loaded, store, {
            inputActions: { setDraft: (text) => written.push(text) },
            t: (key) => zh[key] ?? key
          })
        );
      const toolbarOf = (modal) => {
        const body = (modal.children ?? []).find((entry) => entry?.props?.className === "dsh-pp-body");
        return (body.children ?? [])[0];
      };

      // The template button lives in the toolbar; pressing it loads the catalogue.
      const presetButton = (toolbarOf(render()).children ?? [])
        .filter((entry) => entry?.props?.onClick !== undefined)
        .pop();
      assert.ok(presetButton !== undefined, "the toolbar carries a template button");
      presetButton.props.onClick();
      await settle();

      // The menu is a component of its own, so it is rendered directly: a stub
      // `createElement` records the element and never expands it.
      const menu = walk(render()).find((entry) => entry.type?.name === "PresetPicker");
      assert.ok(menu !== undefined, "the catalogue arrived and the menu is offered");
      const presetTree = walk(menu.type(menu.props));
      const preset = presetTree.find((entry) => entry.props?.["data-prompt-polish"] === "preset-code-review");
      assert.ok(preset !== undefined, "the preset is listed under its group");
      preset.props.onClick();
      await settle();
    }
  );

  const presetCall = calls.find((entry) => entry.url === "/prompt-polish/preset");
  assert.deepEqual(presetCall.body, { preset: "code-review", text: "the draft" });
  assert.deepEqual(written, ["rendered template"]);
});

test("dialog: a preset category the client has never heard of is still offered", async () => {
  // The Host owns the catalogue, so it may grow a category before the client knows
  // its label. Dropping it from the menu would advertise presets `/meta` returns and
  // then make them unreachable.
  const loaded = await loadBundle();
  const { PresetPicker, dictionaries } = loaded.exports.__test;
  const tree = walk(
    PresetPicker({
      presets: [
        { id: "code-review", category: "code" },
        { id: "brand-new", category: "brandnew" }
      ],
      onPick: () => {},
      t: (key) => dictionaries.zh[key] ?? key
    })
  );
  const ids = tree.map((entry) => entry.props?.["data-prompt-polish"]).filter(Boolean);
  assert.deepEqual(ids, ["preset-code-review", "preset-brand-new"]);
});

test("dialog: applying a preset is undoable, like any other replacement", async () => {
  // A template replaces the whole draft — the largest edit the panel makes. Leaving
  // it off the undo list meant 撤销 silently skipped the change most worth undoing.
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const written = [];
  loaded.exports.apply(fakeClientCtx());
  store.actions.start({ original: "我的草稿" });
  store.actions.succeed({ prompt: "我的草稿（改写）", structured: true });

  await withFetch(
    async (url) => {
      if (url === "/prompt-polish/meta") {
        return { async json() { return { ok: true, value: { modes: [{ id: "polish" }], presets: [{ id: "code-review", category: "code" }] } }; } };
      }
      return { async json() { return { ok: true, value: { id: "code-review", prompt: "按模板渲染的内容" } }; } };
    },
    async () => {
      const render = () => PolishDialog(entryProps(loaded, store, { inputActions: { setDraft: (text) => written.push(text) }, t: (key) => key }));
      const body = (render().children ?? []).find((entry) => entry?.props?.className === "dsh-pp-body");
      const toolbar = (body.children ?? [])[0];
      (toolbar.children ?? []).filter((entry) => entry?.props?.onClick !== undefined).pop().props.onClick();
      await settle();

      const menu = walk(render()).find((entry) => entry.type?.name === "PresetPicker");
      const preset = walk(menu.type(menu.props)).find((entry) => entry.props?.["data-prompt-polish"] === "preset-code-review");
      preset.props.onClick();
      await settle();
    }
  );

  assert.deepEqual(written, ["按模板渲染的内容"]);
  const history = store.getSnapshot().history;
  assert.equal(history.length, 1);
  assert.deepEqual({ from: history[0].from, to: history[0].to }, { from: "我的草稿", to: "按模板渲染的内容" });
});

test("dialog: a preset answer shaped like the Host's really is written into the composer", async () => {
  // Regression: the Host names the rendered template `prompt`, and the client once
  // read `text` — so the button worked in the test (whose fake answered `text`)
  // and did nothing at all in the running app.
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const written = [];
  loaded.exports.apply(fakeClientCtx());
  store.actions.start({ original: "draft" });
  store.actions.succeed({ prompt: "rewritten", structured: true });

  await withFetch(
    async (url) => {
      if (url === "/prompt-polish/meta") {
        return { async json() { return { ok: true, value: { presets: [{ id: "code-review", category: "code" }], modes: [{ id: "polish" }] } }; } };
      }
      return { async json() { return { ok: true, value: { id: "code-review", prompt: "从模板渲染出来的内容" } }; } };
    },
    async () => {
      const render = () => PolishDialog(entryProps(loaded, store, { inputActions: { setDraft: (text) => written.push(text) } }));
      const body = (render().children ?? []).find((entry) => entry?.props?.className === "dsh-pp-body");
      const toolbar = (body.children ?? [])[0];
      (toolbar.children ?? []).filter((entry) => entry?.props?.onClick !== undefined).pop().props.onClick();
      await settle();

      const menu = walk(render()).find((entry) => entry.type?.name === "PresetPicker");
      const preset = walk(menu.type(menu.props)).find((entry) => entry.props?.["data-prompt-polish"] === "preset-code-review");
      preset.props.onClick();
      await settle();
    }
  );

  assert.deepEqual(written, ["从模板渲染出来的内容"]);
});

test("dialog: retry bypasses the Host cache, because a retry wants a different answer", async () => {
  // Without `force`, "重新美化" re-sends the identical draft+mode+count and the Host
  // answers from its cache — the human presses retry and gets the same rewrite back.
  const loaded = await loadBundle();
  const { PolishDialog, createStore } = loaded.exports.__test;
  const store = createStore();
  const bodies = [];
  loaded.exports.apply(fakeClientCtx());
  store.actions.start({ original: "raw draft" });
  store.actions.fail({ message: "boom", code: "transport-failure" });

  await withFetch(
    async (url, init) => {
      if (url === "/prompt-polish/polish") bodies.push(JSON.parse(init.body));
      return { async json() { return { ok: true, value: { prompt: "x", structured: true } }; } };
    },
    async () => {
      const props = entryProps(loaded, store, { t: (key) => key });
      const footer = walk(PolishDialog(props)).find((entry) => entry.props?.className === "dsh-pp-dialog").props.footer;
      // Stub `createElement` keeps the label in `children`, not in props.
      // The error footer is retry-then-close, both ghost buttons; `walk` keeps only
      // `type`/`props`, so the label is not reachable from here — the first ghost
      // button is the retry.
      const retry = walk(footer).find((entry) => entry.props?.variant === "ghost" && entry.props?.onClick !== undefined);
      assert.ok(retry !== undefined, "the error state offers a retry");
      retry.props.onClick();
      await settle();
    }
  );

  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].force, true, "a retry must not be answered from the cache");
});

test("requestLocal: a no-model action never touches the model route", async () => {
  const loaded = await loadBundle();
  const { requestLocal } = loaded.exports.__test;
  const calls = [];
  const result = await withFetch(
    async (url, init) => {
      calls.push({ url, init });
      return { async json() { return { ok: true, value: { text: "ok" } }; } };
    },
    () => requestLocal("preset", { preset: "x", text: "y" })
  );
  assert.equal(result.ok, true);
  assert.equal(calls[0].url, "/prompt-polish/preset");
  assert.equal(calls[0].init.method, "POST");
});

test("requestLocal: an unreachable Host is a refusal, not a thrown promise", async () => {
  const loaded = await loadBundle();
  const { requestLocal } = loaded.exports.__test;
  const result = await withFetch(
    async () => {
      throw new Error("offline");
    },
    () => requestLocal("lint", { text: "x" })
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, "network");
});

//#endregion
