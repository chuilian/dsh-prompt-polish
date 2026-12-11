/**
 * The local pre-flight check: everything that can be said about a draft without
 * spending a model call.
 *
 * Why this exists at all. A polish is the expensive path: it waits on a route
 * that admits one request at a time, it costs quota, and when the gateway is
 * busy it costs nothing but a wait before it fails. A large share of the defects
 * a rewrite would fix are visible to a rule engine in microseconds — a vague
 * verb, a missing acceptance criterion, a run-on sentence, an unclosed code
 * fence. Reporting those immediately does three things a model call cannot:
 *
 * 1. It works while the model is busy, which is exactly when the polish button
 *    is least likely to succeed.
 * 2. It tells the human *what* to fix before paying for the rewrite, so a draft
 *    that is 90% there can be finished by hand.
 * 3. It gives the panel a score to move: the same rules run on the rewrite, so
 *    "did this actually get better" stops being a matter of taste.
 *
 * Everything here is pure — no context, no clock, no I/O — so every rule is
 * exercisable without a Harness, and the client can run the same rules on a
 * keystroke by calling the route.
 *
 * @module dsh-prompt-polish/host/lint
 */

/** Severity of a finding. `warn` is a defect, `info` is a suggestion. */
export const SEVERITIES = Object.freeze({ warn: "warn", info: "info" });

/** Longest draft the checker will scan; beyond this the report is dominated by noise. */
export const MAX_SCAN_CHARS = 200_000;

/**
 * Wording that names no observable outcome.
 *
 * Deliberately a closed list of *phrases* rather than single characters: a lone
 * `看` or `改` is a normal verb ("看看这个报错" is a legitimate question), while
 * `看一下` as the whole instruction is the defect. Matching only the phrases
 * keeps the report trusted — a checker that flags ordinary prose gets ignored.
 */
const VAGUE_PHRASES = [
  "优化一下",
  "优化下",
  "搞一下",
  "搞下",
  "弄一下",
  "弄下",
  "处理一下",
  "处理下",
  "改一下",
  "改下",
  "看一下",
  "看下",
  "调整一下",
  "完善一下",
  "美化一下",
  "梳理一下",
  "随便",
  "差不多",
  "大概",
  "尽量",
  "适当",
  "必要时",
  "稍微",
  "大致",
  "之类",
  "等等",
  "什么的",
  "类似的东西",
  "相关的东西",
  "somehow",
  "kind of",
  "sort of",
  "a bit",
  "something like",
  "and so on",
  "etc.",
  "as needed",
  "if necessary",
  "make it better",
  "optimize it"
];

/** Hedges that turn a requirement into a preference. */
const HEDGES = ["可能", "也许", "似乎", "应该", "或许", "说不定", "probably", "maybe", "perhaps", "might"];

/** Wording that claims a scope the draft never bounds. */
const UNBOUNDED = ["全部", "所有", "一切", "任何", "永远", "绝对", "完美", "彻底", "完全", "every", "all of", "always", "never", "perfect"];

/** Words that make a request checkable. Their absence is the finding. */
const ACCEPTANCE = /(?:验收|验证|测试|检查|确认|断言|覆盖|回归|自测|acceptance|verify|validate|test|check|assert|coverage)/iu;

/** Words that name the artifact a request produces. */
const DELIVERABLE = /(?:输出|返回|给出|生成|产出|交付|提交|写一份|列一份|deliver|output|return|produce|generate|report)/iu;

/** Placeholders a draft should not still be carrying. */
const PLACEHOLDERS = ["TODO", "FIXME", "XXX", "TBD", "待补充", "待确认", "???", "？？？"];

/** Fillers that make a request sound casual in a way that costs clarity. */
const FILLERS = ["啊", "吧", "呢", "哈", "嘛", "呀"];

/**
 * Sentence separators, used to find run-on text.
 *
 * Newlines count: a list item that ends without punctuation is a line, not a
 * run-on, and flagging it would make every bulleted draft look broken.
 */
const SENTENCE_BREAK = /[。！？；.!?;\n]/u;

/** A fence marker, matched at the start of a line the way Markdown reads it. */
const FENCE = /^\s*```/gmu;

/**
 * Find every non-overlapping occurrence of a literal phrase.
 *
 * @param {string} text - the draft.
 * @param {string} phrase - the phrase to look for.
 * @returns {number} how many times it occurs.
 */
function countPhrase(text, phrase) {
  if (phrase === "") return 0;
  let count = 0;
  let index = text.indexOf(phrase);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(phrase, index + phrase.length);
  }
  return count;
}

/**
 * The longest stretch of text with no sentence break, in characters.
 *
 * @param {string} text - the draft.
 * @returns {{length: number, sample: string}} the run and a short excerpt of it.
 */
function longestRun(text) {
  let best = { length: 0, sample: "" };
  let start = 0;
  for (let i = 0; i <= text.length; i += 1) {
    const atEnd = i === text.length;
    if (!atEnd && !SENTENCE_BREAK.test(text[i])) continue;
    const length = i - start;
    if (length > best.length) {
      const sample = text.slice(start, i).trim();
      best = { length, sample: sample.length > 40 ? `${sample.slice(0, 40)}…` : sample };
    }
    start = i + 1;
  }
  return best;
}

/**
 * Structural counts the panel shows next to the score.
 *
 * @param {string} text - the draft.
 * @returns {{chars: number, lines: number, sentences: number, codeBlocks: number, bullets: number, words: number}} the counts.
 */
export function draftStats(text) {
  const source = typeof text === "string" ? text : "";
  const fences = (source.match(FENCE) ?? []).length;
  return {
    chars: source.length,
    lines: source === "" ? 0 : source.split("\n").length,
    sentences: source.split(/[。！？.!?]+/u).filter((part) => part.trim() !== "").length,
    // Two fence markers delimit one block; a stray marker is a defect the
    // unclosed-code rule reports, and is not counted as a block here.
    codeBlocks: Math.floor(fences / 2),
    bullets: (source.match(/^\s*(?:[-*+]|\d+[.)])\s+/gmu) ?? []).length,
    words: source.trim() === "" ? 0 : source.trim().split(/\s+/u).length
  };
}

/**
 * One finding.
 *
 * @typedef {object} Finding
 * @property {string} id - stable rule id, also the i18n key suffix on the client.
 * @property {"warn"|"info"} severity - whether this is a defect or a suggestion.
 * @property {string} title - what is wrong, in one line.
 * @property {string} hint - what to do about it.
 * @property {number} count - how many occurrences were found.
 * @property {string[]} [samples] - up to three offending excerpts.
 */

/**
 * The rule table.
 *
 * Each rule returns a finding or undefined, and carries its own weight so the
 * score is a property of the rule set rather than of a hard-coded formula in
 * three places. `weight` is the cost of the FIRST occurrence; repeats cost less,
 * because three vague verbs in one draft are one habit, not three defects.
 *
 * @type {Array<{id: string, severity: string, weight: number, check: (text: string, stats: object) => Omit<Finding, "id"|"severity">|undefined}>}
 */
const RULES = [
  {
    id: "vague-wording",
    severity: SEVERITIES.warn,
    weight: 10,
    check: (text) => {
      const hits = [];
      for (const phrase of VAGUE_PHRASES) {
        const count = countPhrase(text, phrase);
        if (count > 0) hits.push({ phrase, count });
      }
      if (hits.length === 0) return undefined;
      const total = hits.reduce((sum, hit) => sum + hit.count, 0);
      return {
        count: total,
        samples: hits.slice(0, 3).map((hit) => hit.phrase),
        title: "存在无法验收的空泛说法",
        hint: "把「优化一下」「随便」「差不多」换成可观测的目标，例如「把查询耗时降到 200ms 内」。"
      };
    }
  },
  {
    id: "missing-acceptance",
    severity: SEVERITIES.warn,
    weight: 12,
    check: (text, stats) => {
      // Only long drafts are held to this bar: a one-line question has nothing to
      // accept, and demanding criteria from it would make the checker unusable.
      if (stats.chars < 180) return undefined;
      if (ACCEPTANCE.test(text)) return undefined;
      return {
        count: 1,
        title: "没有说清怎么算做完",
        hint: "补一句验收方式：跑什么命令、看什么输出、通过的标准是什么。没有验收标准的要求，交付方只能自己猜。"
      };
    }
  },
  {
    id: "missing-deliverable",
    severity: SEVERITIES.info,
    weight: 6,
    check: (text, stats) => {
      if (stats.chars < 240) return undefined;
      if (DELIVERABLE.test(text)) return undefined;
      return {
        count: 1,
        title: "没有说清要交付什么",
        hint: "明确产出形态：改哪几个文件、给一段命令、写一份报告，还是只回答问题。"
      };
    }
  },
  {
    id: "run-on",
    severity: SEVERITIES.warn,
    weight: 8,
    check: (text, stats) => {
      if (stats.chars < 120) return undefined;
      const run = longestRun(text);
      if (run.length < 100) return undefined;
      return {
        count: 1,
        samples: [run.sample],
        title: "有一整段没有断句",
        hint: `最长 ${String(run.length)} 个字符没有标点或换行，读的人（和模型）都要自己猜在哪里断开。`
      };
    }
  },
  {
    id: "unclosed-code",
    severity: SEVERITIES.warn,
    weight: 14,
    check: (text) => {
      const fences = (text.match(FENCE) ?? []).length;
      if (fences === 0 || fences % 2 === 0) return undefined;
      return {
        count: 1,
        title: "代码块没有闭合",
        hint: "``` 的数量是奇数，后面整段都会被当成代码。补上结尾的 ``` 再提交。"
      };
    }
  },
  {
    id: "placeholder",
    severity: SEVERITIES.warn,
    weight: 9,
    check: (text) => {
      const hits = PLACEHOLDERS.filter((mark) => countPhrase(text, mark) > 0);
      if (hits.length === 0) return undefined;
      return {
        count: hits.length,
        samples: hits.slice(0, 3),
        title: "草稿里还留着占位符",
        hint: "TODO / 待补充 这类标记会让执行方停下来问，或者自己编一个填上。要么现在就写清，要么明确写成待确认项。"
      };
    }
  },
  {
    id: "unbounded-scope",
    severity: SEVERITIES.info,
    weight: 5,
    check: (text) => {
      const hits = UNBOUNDED.filter((word) => countPhrase(text, word) > 0);
      // "全部" alone is a bounded instruction when the object is named
      // ("全部 12 张表"), so the finding is only raised when a scope word is used
      // without any digit in the same draft to anchor it.
      if (hits.length === 0) return undefined;
      if (/\d/u.test(text)) return undefined;
      return {
        count: hits.length,
        samples: hits.slice(0, 3),
        title: "范围没有边界",
        hint: "「全部」「所有」「彻底」没有说清覆盖到哪里。给一个数量、一张清单或一个目录，执行方才知道什么时候停。"
      };
    }
  },
  {
    id: "hedging",
    severity: SEVERITIES.info,
    weight: 4,
    check: (text) => {
      const hits = HEDGES.filter((word) => countPhrase(text, word) > 0);
      if (hits.length === 0) return undefined;
      return {
        count: hits.length,
        samples: hits.slice(0, 3),
        title: "措辞带着不确定",
        hint: "「可能」「应该」「也许」会让执行方自己决定做不做。要就写成要求，不要就删掉。"
      };
    }
  },
  {
    id: "vague-reference",
    severity: SEVERITIES.info,
    weight: 4,
    check: (text) => {
      const hits = ["这个", "那个", "它", "该功能", "上面", "前面", "刚才", "this one", "that one", "the above"].filter(
        (word) => countPhrase(text, word) > 0
      );
      // A single pronoun in a long draft is ordinary prose; three of them is a
      // draft that assumes the reader was in the room.
      if (hits.length < 2) return undefined;
      return {
        count: hits.length,
        samples: hits.slice(0, 3),
        title: "指代依赖上下文",
        hint: "「这个」「那个」「它」指向不明。把被指代的对象写出来，换一个会话也能读懂。"
      };
    }
  },
  {
    id: "filler",
    severity: SEVERITIES.info,
    weight: 3,
    check: (text) => {
      let total = 0;
      for (const word of FILLERS) total += countPhrase(text, word);
      if (total < 3) return undefined;
      return {
        count: total,
        title: "语气词偏多",
        hint: "「啊」「吧」「呢」不影响意思，但会让指令读起来像商量。要执行的要求直接陈述。"
      };
    }
  },
  {
    id: "no-structure",
    severity: SEVERITIES.info,
    weight: 3,
    check: (text, stats) => {
      if (stats.chars < 400) return undefined;
      if (stats.bullets > 0) return undefined;
      return {
        count: 1,
        title: "长草稿没有分点",
        hint: "超过 400 字的整段文字很难逐条核对。把并列的要求拆成条目，每条一行。"
      };
    }
  }
];

/**
 * Score a draft from 100 down.
 *
 * The first occurrence of a rule costs its full weight and repeats cost a third,
 * capped at two extra occurrences: a draft is judged by how many *kinds* of
 * defect it has, not by how long it is. A long well-written draft must be able
 * to score 100.
 *
 * @param {Finding[]} findings - the findings.
 * @returns {number} a score in `[0, 100]`.
 */
function scoreOf(findings) {
  let penalty = 0;
  for (const finding of findings) {
    const rule = RULES.find((entry) => entry.id === finding.id);
    const weight = rule === undefined ? 5 : rule.weight;
    const repeats = Math.min(Math.max(finding.count - 1, 0), 2);
    penalty += weight + Math.round((weight / 3) * repeats);
  }
  return Math.max(0, Math.min(100, 100 - penalty));
}

/**
 * Run every rule over a draft.
 *
 * @param {unknown} value - the draft.
 * @returns {{score: number, findings: Finding[], stats: object, ok: boolean}} the report; `ok` is true when nothing is wrong.
 */
export function lintDraft(value) {
  const text = typeof value === "string" ? value.slice(0, MAX_SCAN_CHARS) : "";
  const stats = draftStats(text);
  if (text.trim() === "") {
    return { score: 0, findings: [], stats, ok: false };
  }
  const findings = [];
  for (const rule of RULES) {
    const found = rule.check(text, stats);
    if (found === undefined) continue;
    findings.push({ id: rule.id, severity: rule.severity, ...found });
  }
  // Warnings first: the panel shows a capped list, and the defects that cost the
  // most must not be pushed out by suggestions.
  findings.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === SEVERITIES.warn ? -1 : 1;
    const weightOf = (id) => RULES.find((entry) => entry.id === id)?.weight ?? 0;
    return weightOf(b.id) - weightOf(a.id);
  });
  return { score: scoreOf(findings), findings, stats, ok: findings.length === 0 };
}

/**
 * Compare two reports, for the panel's "what the rewrite fixed" line.
 *
 * @param {{score: number, findings: Finding[]}} before - the draft's report.
 * @param {{score: number, findings: Finding[]}} after - the rewrite's report.
 * @returns {{scoreDelta: number, fixed: string[], introduced: string[]}} the movement and the rule ids on each side.
 */
export function compareReports(before, after) {
  const beforeIds = new Set((before?.findings ?? []).map((entry) => entry.id));
  const afterIds = new Set((after?.findings ?? []).map((entry) => entry.id));
  return {
    scoreDelta: (after?.score ?? 0) - (before?.score ?? 0),
    fixed: [...beforeIds].filter((id) => !afterIds.has(id)),
    introduced: [...afterIds].filter((id) => !beforeIds.has(id))
  };
}
