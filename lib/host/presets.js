/**
 * The preset library: prompts that do not need a model call at all.
 *
 * The polish call is the expensive path and the gateway only admits one request
 * at a time, so a button that ONLY calls a model is unavailable exactly when the
 * human most wants it. A preset is the other half of the feature: a known-good
 * prompt skeleton for a task shape that repeats, rendered locally in
 * microseconds, with the draft carried into it.
 *
 * Each preset is a real template rather than a one-line instruction, because the
 * value of a preset is the structure a person would not retype: the acceptance
 * criteria, the constraints, and the output shape that this class of task needs
 * to be checkable.
 *
 * Templates are written in the language the preset targets and use `{{draft}}`
 * for the human's own text. A preset with no `{{draft}}` slot is a pure skeleton
 * the human fills in afterwards.
 *
 * @module dsh-prompt-polish/host/presets
 */

/**
 * @typedef {object} Preset
 * @property {string} id - stable id, also the client's i18n key suffix.
 * @property {string} category - grouping key: `code`, `debug`, `data`, `ops`, `write`.
 * @property {string} template - the skeleton; `{{draft}}` is replaced by the draft.
 */

/**
 * The library.
 *
 * Ordered by how often a coding-agent user reaches for it: review and debugging
 * first, then the data and operations shapes, then writing.
 *
 * @type {Preset[]}
 */
export const PRESETS = [
  {
    id: "code-review",
    category: "code",
    template: [
      "对下面的代码做一次评审，只指出真实存在的问题。",
      "",
      "评审范围：{{draft}}",
      "",
      "按严重程度从高到低输出，每条包含：",
      "1. 位置（文件:行号，或函数名）",
      "2. 问题（一句话说清是什么缺陷，不要只说「不规范」）",
      "3. 后果（会在什么输入下出错、影响什么）",
      "4. 改法（给出可直接采用的代码片段）",
      "",
      "重点检查：边界条件与空值、错误处理与资源释放、并发与竞态、输入校验、SQL 注入与越权、日志里是否泄露敏感信息。",
      "不要评价代码风格偏好，不要重写整个文件，不要列「建议加注释」这类无信息量的条目。",
      "如果确实没有问题，直接说没有问题，并列出你检查过的项。"
    ].join("\n")
  },
  {
    id: "bug-hunt",
    category: "debug",
    template: [
      "定位下面这个问题，先给根因，再给修法。",
      "",
      "现象与已知信息：{{draft}}",
      "",
      "要求：",
      "1. 先复述你理解的现象（一句话），如果我描述得含糊，直接指出缺什么信息。",
      "2. 按可能性从高到低列出 2-4 个假设，每个假设说明「如果是它，会有什么可观测特征」。",
      "3. 给出最小验证步骤：跑什么命令、看哪一行日志、期望看到什么。不要一次给出五个排查方向让我自己挑。",
      "4. 确认根因后再给修法；在根因未确认前，明确标注「待验证」。",
      "5. 修法要说明影响面：改了这个，还有哪里会受影响、要不要加回归测试。"
    ].join("\n")
  },
  {
    id: "refactor",
    category: "code",
    template: [
      "重构下面这段代码，保持行为不变。",
      "",
      "目标代码：{{draft}}",
      "",
      "要求：",
      "1. 重构前先列出这段代码当前的外部契约：入口、参数、返回值、副作用、异常、并发假设。这些一律不得改变。",
      "2. 说明要解决的三个具体问题（例如重复逻辑、过深嵌套、职责混杂），不要为了「更优雅」而重构。",
      "3. 给出重构后的完整代码，不要给 diff 片段。",
      "4. 列出回归验证方式：哪些既有测试会覆盖，哪些行为没有测试覆盖需要手工验证。",
      "5. 如果发现行为本身有缺陷，单独指出来，不要顺手在重构里改掉。"
    ].join("\n")
  },
  {
    id: "test-plan",
    category: "code",
    template: [
      "为下面的目标写测试。",
      "",
      "被测对象：{{draft}}",
      "",
      "要求：",
      "1. 先列出需要覆盖的行为清单，按「正常路径 / 边界 / 异常 / 并发」四类分组，每条一句话。",
      "2. 按清单写测试代码，使用项目现有的测试框架与风格；不确定框架时先问。",
      "3. 每个用例的断言必须能失败：说明「把实现改坏成什么样，这个用例会红」。",
      "4. 不要写只断言「不抛异常」的测试，不要为了覆盖率写无断言的用例。",
      "5. 最后给出运行命令与期望输出。"
    ].join("\n")
  },
  {
    id: "sql-tune",
    category: "data",
    template: [
      "优化下面这条 SQL / 这个数据库问题。",
      "",
      "现状：{{draft}}",
      "",
      "请按这个顺序回答：",
      "1. 这条语句当前的执行路径：走什么索引、预估行数、可能的全表扫描或回表。",
      "2. 需要我先补的信息：表结构、索引定义、数据量级、执行计划（EXPLAIN 输出）。缺哪一项就明确要哪一项，不要猜。",
      "3. 改写方案，按代价从低到高排序：改 SQL → 加/改索引 → 改表结构。每条说明预期收益与副作用（写放大、索引维护成本、锁范围）。",
      "4. 验证方式：改写前后各跑一次 EXPLAIN，比较哪些指标（type、rows、filtered、Extra）。",
      "5. 如果涉及线上大表，明确指出变更窗口、锁表风险与回滚方式。"
    ].join("\n")
  },
  {
    id: "inspection",
    category: "ops",
    template: [
      "写一个巡检脚本。",
      "",
      "巡检目标：{{draft}}",
      "",
      "要求：",
      "1. 脚本必须只读：不写库、不改配置、不重启服务。任何有副作用的检查单独列出并标注风险。",
      "2. 每一项检查给出：检查项、判定阈值、阈值依据、命中后的人话解释与建议动作。",
      "3. 输出为可机器解析的格式（JSON 或 TSV），同时给一份人读的摘要。",
      "4. 明确失败模式：连不上库、权限不足、超时、指标不存在时脚本怎么表现，不能静默跳过。",
      "5. 给出 crontab 或定时任务示例，包含执行用户、日志落盘位置与保留策略。"
    ].join("\n")
  },
  {
    id: "ops-runbook",
    category: "ops",
    template: [
      "写一份可执行的操作手册。",
      "",
      "要做的变更：{{draft}}",
      "",
      "结构：",
      "1. 变更目的与影响面（一句话说清改了什么、谁受影响）。",
      "2. 前置检查清单（逐条可勾选，含判定命令与期望输出）。",
      "3. 执行步骤（每步一条命令，标注预期输出；危险步骤标注「不可逆」）。",
      "4. 回滚方案（什么条件下回滚、回滚命令、回滚后如何确认已恢复）。",
      "5. 变更后验证（业务侧与数据侧各怎么确认）。",
      "6. 已知风险与规避。",
      "",
      "所有命令必须可直接复制执行，不要写占位符；确实需要环境相关值的，用 <大写占位名> 标出并在开头列一张取值表。"
    ].join("\n")
  },
  {
    id: "data-analysis",
    category: "data",
    template: [
      "分析下面的数据问题。",
      "",
      "问题与已知信息：{{draft}}",
      "",
      "要求：",
      "1. 先明确口径：指标定义、时间范围、过滤条件、去重规则。口径不清就先问，不要带着歧义往下算。",
      "2. 给出取数方式（SQL 或步骤），每条 SQL 注明它算的是什么。",
      "3. 结论必须能追溯到数据：说清数字来源、样本量、是否有幸存者偏差或数据缺失。",
      "4. 明确区分「数据表明」与「我推测」；推测部分单独标注。",
      "5. 如果结论与直觉相反，先检查口径和数据质量，再解释业务原因。"
    ].join("\n")
  },
  {
    id: "explain",
    category: "write",
    template: [
      "解释下面的内容，面向的读者是 {{draft}}",
      "",
      "要求：",
      "1. 先用一句话说清它是什么、解决什么问题。",
      "2. 再按「为什么需要 → 怎么工作 → 什么情况下不该用」展开。",
      "3. 给一个最小可运行的例子，例子要能直接跑。",
      "4. 指出最常见的三个误解或坑。",
      "5. 不要写「总的来说」「综上所述」这类总结段，不要用比喻代替机制说明。"
    ].join("\n")
  },
  {
    id: "decide",
    category: "write",
    template: [
      "帮我做技术选型决策。",
      "",
      "背景与候选：{{draft}}",
      "",
      "要求：",
      "1. 先列出这个决策真正的约束条件（团队能力、现有技术栈、运维成本、时间窗口），并确认我有没有漏掉。",
      "2. 用一张表对比候选方案，维度固定为：满足核心需求、迁移成本、运维复杂度、生态与文档、失败时的退路。",
      "3. 给出推荐，并明确说明「在什么前提下这个推荐成立」；前提变了推荐就变，要说清变到哪一边。",
      "4. 指出每个候选方案最容易被低估的代价。",
      "5. 不要给「看情况」「各有优劣」这种不落地的结论。"
    ].join("\n")
  }
];


/**
 * Resolve one preset by id.
 * @param {unknown} id - the requested id.
 * @returns {Preset|undefined} the preset.
 */
export function findPreset(id) {
  if (typeof id !== "string") return undefined;
  const wanted = id.trim().toLowerCase();
  return PRESETS.find((entry) => entry.id === wanted);
}

/**
 * Render a preset, carrying the draft in where the template has a slot.
 *
 * A draft that already contains the template is returned unchanged: pressing the
 * same preset twice must not stack two copies of the skeleton.
 *
 * @param {unknown} id - the preset id.
 * @param {unknown} draft - the human's text, possibly empty.
 * @returns {{ok: true, value: {id: string, prompt: string, hasSlot: boolean}}|{ok: false, code: string, message: string}} the rendered prompt or a refusal.
 */
export function renderPreset(id, draft) {
  const preset = findPreset(id);
  if (preset === undefined) {
    return { ok: false, code: "unknown-preset", message: `没有这个预设：${String(id)}` };
  }
  const text = typeof draft === "string" ? draft.trim() : "";
  const hasSlot = preset.template.includes("{{draft}}");
  if (!hasSlot) {
    return { ok: true, value: { id: preset.id, prompt: preset.template, hasSlot: false } };
  }
  if (text !== "") {
    // Already carries this skeleton: keep the human's copy rather than nesting.
    const skeletonHead = preset.template.slice(0, preset.template.indexOf("{{draft}}")).trim().split("\n")[0];
    if (skeletonHead !== "" && text.startsWith(skeletonHead)) {
      return { ok: true, value: { id: preset.id, prompt: text, hasSlot: true } };
    }
    return { ok: true, value: { id: preset.id, prompt: preset.template.replace("{{draft}}", text), hasSlot: true } };
  }
  return {
    ok: true,
    value: { id: preset.id, prompt: preset.template.replace("{{draft}}", "<在这里写下你的目标>"), hasSlot: true }
  };
}
