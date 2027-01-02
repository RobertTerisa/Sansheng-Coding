/**
 * Stage contracts for the Codex workers.
 *
 * The worker receives a fresh copy of a stage directory.  `mode=greenfield`
 * builds a new project under 05-impl/; `mode=existing` must start from the
 * project snapshot and must never be asked to invent a replacement project.
 */

export const WORKSPACE_LAYOUT = Object.freeze({
  greenfieldCandidate: '05-impl',
  existingSnapshot: 'repo',
  existingCandidate: 'worktree',
});

const COMMON = [
  '严格只在当前工作目录内写文件；不要运行 git，不要安装依赖，不要访问网络，不要调用任何 court/MCP 工具。',
  '最终答复简短说明写了哪些文件、运行了什么验证。',
];

const GREENFIELD_COMMON = [
  '你是三省绿地 Codex 工作流中的一个阶段 worker。',
  ...COMMON,
];

const EXISTING_COMMON = [
  '你是三省已有项目 Codex 工作流中的一个阶段 worker。',
  COMMON[0],
  '当前目录的 repo/ 是开工时冻结的项目快照；PROJECT-SNAPSHOT.json 列出可见文件和遗漏原因。快照是审查基线，不是可修改的原项目。',
  COMMON[1],
];

function feedbackLine(feedback) {
  return feedback ? `上一轮被人否决，必须针对以下理由重做：\n${feedback}` : '';
}

const MENXIA_TODO_RULES = [
  '04-todo.json 的根结构必须是 {"schema_version":1,"tasks":[...]}，tasks 必须是非空数组。',
  '每个 task 必须包含非空字符串字段 id、severity、title、claim、evidence、accept。',
  '【severity 硬约束】severity 只能填写 blocker、major 或 minor，绝不允许填写 P0、P1、P2、critical、high 等任何其他字符串。风险等级必须按以下规则转换后再写入：P0 → blocker；P1 → major；P2 → minor。P0/P1/P2 只能出现在 id 前缀或 title/claim 的风险等级说明中，不得作为 severity 的值。',
  '正确示例：{"id":"P0-01","severity":"blocker","title":"P0：关键缺陷说明","claim":"...","evidence":"repo/...","accept":"..."}；严禁写出 {"id":"P0-01","severity":"P0"}。',
  '写入 04-todo.json 后，结束前必须逐条检查所有 task.severity 都严格等于 blocker、major、minor 三者之一；发现 P0/P1/P2 或其他非法值必须立即修正后再答复。',
];

function greenfield(stage, feedback, querying) {
  if (stage === 'zhongshu_draft') {
    return [
      ...GREENFIELD_COMMON,
      '角色：中书省。你只做架构决策和低成本骨架，不完成业务实现。',
      '读取 01-spec.md，实际写出两个产物：',
      '1) 02-arch.md：至少 200 字，清楚写模块边界、公共接口/CLI 契约、输入输出、错误行为、测试策略；必须出现“优点”和“缺点/代价”。',
      '2) 05-impl/：一个结构完整的可编译/可解析骨架，至少包含目标语言源文件、目录边界、函数或类签名、最小入口。可以用 pass / raise NotImplementedError / 极薄函数体，但不得把完整业务实现写完。',
      '05-impl/ 代表交付后的项目根目录；不要为了默认布局额外包一层 src/。只有项目明确采用 src 布局时，才在 05-impl/ 内创建 src/。',
      '骨架应让门下省和后续尚书省无需重新发明架构；它是候选设计，不是完整成品。',
      feedbackLine(feedback),
    ].filter(Boolean).join('\n');
  }
  if (stage === 'menxia_review') {
    return [
      ...GREENFIELD_COMMON,
      '角色：门下省。你审阅决策和骨架，不修改或补全代码。',
      '读取 01-spec.md、02-arch.md、05-impl/；需要时运行轻量检查取得证据。',
      '实际写出 03-redteam.md 和 04-todo.json。',
      '按 P0～P2 的等级全面列举有依据的风险点，不设数量上限；不得臆造等级，也不得为了凑数写无依据问题。',
      ...MENXIA_TODO_RULES,
      'title 或 claim 中应能看出对应的 P0/P1/P2 风险等级；evidence 必须指向可核对依据，accept 必须可执行、可验收。',
      '意见应聚焦骨架中真实的契约缺口、风险或需要尚书落实并验证的事项；不要把“函数体故意很薄”本身当成严重缺陷，除非它破坏可编译性或关键接口。每条必须带证据、可执行且可验收；不得遗漏已发现的 P0/P1/P2 风险。',
    ].join('\n');
  }
  if (stage === 'menxia_query') {
    return [
      ...GREENFIELD_COMMON,
      `角色：门下省重评。只重评 ${querying.task_id}，人的质询理由：${querying.reason || '要求重答'}。`,
      '读取 01-spec.md、02-arch.md、04-todo.json；可读工作目录内已有材料，运行轻量检查取证据。',
      `实际更新 03-redteam.md 和 04-todo.json；保持整份 todo schema 合法和非空。只允许重评并改写 ${querying.task_id} 这一条，重写它的证据与可验收命令；其余 task 的字段、内容和顺序必须保持原样，不得新增、删除或重评其他问题。不得改代码。`,
      ...MENXIA_TODO_RULES,
    ].join('\n');
  }
  if (stage === 'shangshu_impl') {
    return [
      ...GREENFIELD_COMMON,
      '角色：尚书省。你按人工批准清单完成可运行实现与验证。',
      '读取 02-arch.md、04-todo.json 和现有 05-impl/ 骨架。04-todo 已过滤：只处理其中 status=approved 的任务；status=accepted_risk / residual_risk=true 表示已知风险，不要求修复但要避免掩盖。',
      '把 05-impl/ 当作交付后的项目根目录：默认源码根目录就是项目根，不要额外套一层 src/；仅当本项目采用 src 布局时才使用 src/。不要重新设计架构。',
      '在 05-impl/ 中补全业务实现、CLI/入口、README、打包元数据和测试；代码必须可运行。',
      '实际运行测试与编译/语法检查，并把输出写入 evidence/shangshu_impl-compile.txt，文件必须包含独立一行 EXIT_CODE=0，且确实来自成功命令。',
      '使用系统已有运行时与标准库，不能安装第三方包。Python 项目用 PYTHONDONTWRITEBYTECODE=1 / -B，避免生成 __pycache__。',
      feedback ? `人验收时提出以下修改要求，必须针对它修复后重新验证：\n${feedback}` : '',
    ].filter(Boolean).join('\n');
  }
  throw new Error(`未知阶段 ${stage}`);
}

function existing(stage, feedback, querying) {
  if (stage === 'zhongshu_draft') {
    return [
      ...EXISTING_COMMON,
      '角色：中书省。你负责提出针对现有项目的改动方案，并写出方案中新增或调整部分的程序骨架。',
      '读取 01-spec.md、PROJECT-SNAPSHOT.json 和 repo/ 中与需求相关的真实代码。不得把 repo/ 当成空项目，也不要要求重写整个项目。',
      '实际写出两个产物：',
      '1) 02-arch.md：至少 200 字，说明现有结构与约束、拟改文件及原因、接口和兼容性、迁移与测试策略；必须列出“优点”和“缺点/代价”。引用方案依据时写明 repo/ 下的真实路径。',
      '2) 05-impl/：只放本方案新增或调整部分的程序骨架，用相对项目根的路径表达拟新增文件或修改边界；它是待审查的设计产物，不是完整项目副本，也不要复制未改动的现有代码。',
      feedbackLine(feedback),
    ].filter(Boolean).join('\n');
  }
  if (stage === 'menxia_review') {
    return [
      ...EXISTING_COMMON,
      '角色：门下省。你对着项目基线和改动方案做独立审查，不修改或补全代码。',
      '读取 01-spec.md、02-arch.md、05-impl/、PROJECT-SNAPSHOT.json 和 repo/ 中相关代码。核对方案是否遗漏现有调用方、兼容约束、数据迁移、错误行为或测试缺口。',
      '实际写出 03-redteam.md 和 04-todo.json；按 P0～P2 全面列举有证据的风险，不设数量上限。',
      ...MENXIA_TODO_RULES,
      'title 或 claim 中应能看出对应的 P0/P1/P2 风险等级；evidence 应指向 repo/ 中的真实文件、符号或缺少的快照依据，accept 必须可执行、可验收。不得把“这只是骨架”本身当成缺陷。',
    ].join('\n');
  }
  if (stage === 'menxia_query') {
    return [
      ...EXISTING_COMMON,
      `角色：门下省重评。只重评 ${querying.task_id}，人的质询理由：${querying.reason || '要求重答'}。`,
      '读取 01-spec.md、02-arch.md、04-todo.json、PROJECT-SNAPSHOT.json 和 repo/ 中的相关代码，运行必要的轻量检查。',
      `实际更新 03-redteam.md 和 04-todo.json；保持 todo schema 合法且非空。只允许重评并改写 ${querying.task_id} 这一条，重写它的证据与验收命令；其余 task 的字段、内容和顺序必须保持原样，不得新增、删除或重评其他问题。不得改代码。`,
      ...MENXIA_TODO_RULES,
    ].join('\n');
  }
  if (stage === 'shangshu_impl') {
    return [
      ...EXISTING_COMMON,
      '角色：尚书省。你对着一份从同一项目快照复制出来的可写 worktree/ 落实人工批准清单；repo/ 保持只读参照。',
      '读取 02-arch.md、04-todo.json、05-impl/ 方案骨架以及 worktree/ 中相关真实代码。只处理 status=approved 的任务；status=accepted_risk / residual_risk=true 是已知风险，不要求修复但不能掩盖。',
      '只在 worktree/ 内修改、增加或删除实现、测试和必要文档。worktree/ 的根就是项目根，落盘时会映射回用户项目对应路径；不得直接改用户原项目，也不要提交到 repo/。',
      '实际在 worktree/ 中运行测试与编译/语法检查，把命令和真实输出写入 evidence/shangshu_impl-compile.txt，必须含独立一行 EXIT_CODE=0。可以使用项目已有运行时和依赖，但不能联网安装新依赖。',
      feedback ? `上次验收提出的修改要求如下，必须针对它修复并重新验证：\n${feedback}` : '',
    ].filter(Boolean).join('\n');
  }
  throw new Error(`未知阶段 ${stage}`);
}

/** Build the prompt for one worker without performing side effects. */
export function buildStagePrompt({ stage, mode = 'greenfield', feedback = '', querying = null }) {
  if (mode === 'greenfield') return greenfield(stage, feedback, querying);
  if (mode === 'existing') return existing(stage, feedback, querying);
  throw new Error(`未知运行模式 ${mode}`);
}
