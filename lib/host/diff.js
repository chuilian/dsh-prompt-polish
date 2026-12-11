/**
 * A word-level diff, so the panel can point at what changed instead of asking
 * the human to compare two paragraphs by eye.
 *
 * The algorithm is a plain LCS over tokens. That is O(n·m) in memory, which is
 * why the input is capped: a polish draft is a prompt, not a source tree, and
 * the cap is far above any real draft while keeping the worst case at a few
 * million cells. Above the cap the diff degrades to "one replaced block", which
 * still renders correctly and still says nothing false.
 *
 * Tokenization is language-aware in the only way that matters here: CJK text has
 * no spaces, so splitting on whitespace alone would make every Chinese draft a
 * single token and produce a useless all-or-nothing diff. A CJK character is its
 * own token; runs of Latin/digit/punctuation text are one token each.
 *
 * @module dsh-prompt-polish/host/diff
 */

/** Largest total token count diffed exactly; beyond it the result degrades. */
export const MAX_DIFF_TOKENS = 4000;

/**
 * Split text into comparable tokens, keeping whitespace so the reconstruction is
 * byte-identical.
 *
 * @param {string} text - the text.
 * @returns {string[]} tokens.
 */
export function tokenize(text) {
  if (typeof text !== "string" || text === "") return [];
  // One CJK ideograph per token; one run of everything else per token; each
  // whitespace run its own token so re-joining is lossless.
  const pattern = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]|[^\s\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+|\s+/gu;
  return text.match(pattern) ?? [];
}

/**
 * The longest common subsequence table, built once and walked once.
 *
 * @param {string[]} a - left tokens.
 * @param {string[]} b - right tokens.
 * @returns {Uint32Array} a flattened (a.length+1)×(b.length+1) table.
 */
function lcsTable(a, b) {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        a[i] === b[j]
          ? table[(i + 1) * width + (j + 1)] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + (j + 1)]);
    }
  }
  return table;
}

/**
 * Diff two strings into ordered, renderable segments.
 *
 * Adjacent segments of the same kind are merged, so the panel renders a handful
 * of spans rather than one per token.
 *
 * @param {string} before - the original text.
 * @param {string} after - the rewrite.
 * @returns {{segments: Array<{kind: "same"|"del"|"add", text: string}>, added: number, removed: number, truncated: boolean}} the diff.
 */
export function diffText(before, after) {
  const left = tokenize(before);
  const right = tokenize(after);
  const truncated = left.length + right.length > MAX_DIFF_TOKENS;
  if (truncated) {
    return {
      segments:
        before === after
          ? [{ kind: "same", text: before }]
          : [
              ...(before === "" ? [] : [{ kind: "del", text: before }]),
              ...(after === "" ? [] : [{ kind: "add", text: after }])
            ],
      added: after === "" ? 0 : right.length,
      removed: before === "" ? 0 : left.length,
      truncated: true
    };
  }

  const table = lcsTable(left, right);
  const width = right.length + 1;
  /** @type {Array<{kind: "same"|"del"|"add", text: string}>} */
  const segments = [];
  const push = (kind, text) => {
    if (text === "") return;
    const last = segments[segments.length - 1];
    if (last !== undefined && last.kind === kind) last.text += text;
    else segments.push({ kind, text });
  };

  let i = 0;
  let j = 0;
  let added = 0;
  let removed = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      push("same", left[i]);
      i += 1;
      j += 1;
      continue;
    }
    if (table[(i + 1) * width + j] >= table[i * width + (j + 1)]) {
      push("del", left[i]);
      removed += 1;
      i += 1;
    } else {
      push("add", right[j]);
      added += 1;
      j += 1;
    }
  }
  while (i < left.length) {
    push("del", left[i]);
    removed += 1;
    i += 1;
  }
  while (j < right.length) {
    push("add", right[j]);
    added += 1;
    j += 1;
  }

  return { segments, added, removed, truncated: false };
}
