import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { DEFAULT_BUDGET, initialState, shangshu_inputs, transition } from '../src/machine.ts';
import {
  appendLine, loadState, persistArtifact, readArtifact, readJournal, sha256, sha7, writeStateAtomic,
} from '../src/journal.ts';
import {
  collectOutputs, prepareWorkdir,
} from '../src/workspace.ts';
import { verifyStage } from '../src/verify.ts';
import { runCodexWorker } from './workers.mjs';

const TASK_APPROVE = '照改，交给尚书省';
const TASK_REPUDIATE = '驳回，这条不成立';
const TASK_ACCEPT_RISK = '接受风险，这次不改';
const TASK_QUESTION = '质询，让门下省重评';

function actorOf(stage) {
  if (stage.startsWith('zhongshu')) return 'zhongshu';
  if (stage.startsWith('menxia')) return 'menxia';
  return 'shangshu';
}

function taskDetail(todoJson, taskId) {
  const parsed = JSON.parse(todoJson);
  const task = parsed.tasks.find((x) => x.id === taskId);
  return [
    `[${task.severity}] ${task.id} ${task.title ?? ''}`,
    `问题/任务：${task.claim}`,
    `证据：${task.evidence}`,
    `验收：${task.accept}`,
  ].join('\n');
}

function appendFileLine(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const old = existsSync(path) ? readFileSync(path, 'utf8') : '';
  writeFileSync(path, `${old}${JSON.stringify(value)}\n`, 'utf8');
}

/**
 * Zhongshu review is a multi-select choice modelled with two independent
 * booleans because this Codex client renders primitive elicitation fields.
 * Reject wins whenever it is selected, including the both-selected case.
 */
export function classifyGateReview(content = {}) {
  const truthy = (value) => value === true || value === 'true';
  const agree = truthy(content.agree);
  const reject = truthy(content.reject);
  const reason = String(content.reason ?? '').trim();
  if (!agree && !reject) return { kind: 'invalid', error: '请至少选择“同意”或“拒绝”。' };
  if (reject) {
    if (!reason) return { kind: 'invalid', error: '已选择“拒绝”（含同时选择同意与拒绝），必须填写拒绝理由。' };
    return { kind: 'reject', bothSelected: agree, reason };
  }
  return { kind: 'approve', bothSelected: false, reason: '' };
}

// Backward-compatible name used by the first Zhongshu review tests.
export const classifyZhongshuReview = classifyGateReview;

export class GreenfieldCourt {
  constructor({ projectDir, spec, model, timeoutMs, elicit, progress }) {
    this.projectDir = resolve(projectDir);
    this.spec = String(spec ?? '').trim();
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.elicit = elicit;
    this.progress = progress || (() => {});
    this.courtDir = join(this.projectDir, '.sansheng');
    this.runId = null;
    this.state = initialState();
    this.journal = [];
    this.lastWorkerMessage = {};
  }

  log(message, data) {
    const entry = { at: new Date().toISOString(), message, ...(data ? { data } : {}) };
    appendFileLine(join(this.courtDir, 'logs', 'progress.jsonl'), entry);
    this.progress(message, data);
  }

  validateGreenfield() {
    if (this.spec.length < 20) throw new Error('spec 太短，至少 20 个字符');
    if (existsSync(this.projectDir)) {
      const userEntries = readdirSync(this.projectDir).filter((name) => name !== '.sansheng');
      if (userEntries.length > 0) throw new Error('第一步只允许从零项目：目标目录已有文件，拒绝覆盖');
      if (existsSync(join(this.courtDir, 'journal.jsonl'))) {
        throw new Error('目标目录已有 Court 记录；第一步是一次全新绿地运行，请在新的空目录启动');
      }
    }
    mkdirSync(join(this.courtDir, 'evidence'), { recursive: true });
    mkdirSync(join(this.courtDir, 'logs'), { recursive: true });
    mkdirSync(join(this.courtDir, 'snapshots'), { recursive: true });
    mkdirSync(join(this.courtDir, '.runs'), { recursive: true });
  }

  apply(event, { actor, op, cause, sha, decision = true }) {
    const outcome = transition(this.state, event, DEFAULT_BUDGET);
    if (!outcome.ok) throw new Error(`${event.kind} 被状态机拒绝：${outcome.code} ${outcome.message}`);
    const line = appendLine(this.courtDir, {
      actor, op, stage: outcome.state.stage,
      cause,
      ...(sha ? { sha } : {}),
      event,
    });
    this.journal.push(line);
    this.state = outcome.state;
    writeStateAtomic(this.courtDir, this.state);
    for (const effect of outcome.effects) {
      if (effect.kind === 'write_decision' && decision) this.appendDecision(effect.text);
      if (effect.kind === 'write_todo_status') this.writeTodoStatus();
    }
    this.log('state', { event: event.kind, seq: line.seq, stage: this.state.stage });
    return outcome;
  }

  appendDecision(text) {
    const prev = readArtifact(this.courtDir, 'DECISIONS.md') ?? '# 批红与交付记录\n';
    persistArtifact(this.courtDir, 'human', 'DECISIONS.md', `${prev}\n## ${new Date().toISOString()} ${text}\n`, '人工决定', false);
  }

  writeTodoStatus() {
    const raw = readArtifact(this.courtDir, '04-todo.json');
    if (raw === null) throw new Error('缺少 04-todo.json，无法回写批准清单');
    const parsed = JSON.parse(raw);
    const allowed = new Set(shangshu_inputs(this.state));
    const tasks = (parsed.tasks ?? []).filter((x) => allowed.has(x.id)).map((task) => {
      const status = this.state.tasks[task.id];
      return { ...task, status, ...(status === 'accepted_risk' ? { residual_risk: true } : {}) };
    });
    persistArtifact(this.courtDir, 'menxia', '04-todo.json', JSON.stringify({ ...parsed, tasks }, null, 2), '人工裁决回写（尚书省唯一输入）', true);
  }

  async worker(stage, feedback = '') {
    const workdir = join(this.courtDir, '.runs', this.runId, stage);
    prepareWorkdir(this.courtDir, workdir, stage);
    if (feedback) writeFileSync(join(workdir, 'revision-feedback.md'), `# 人工反馈\n\n${feedback}\n`, 'utf8');
    const logBase = join(this.courtDir, 'logs', `worker-${stage}-${this.journal.length}`);
    const prompt = this.promptFor(stage, feedback);
    this.log(`${stage} worker 启动`, { workdir, log: logBase });
    const result = await runCodexWorker({
      stage, cwd: workdir, prompt, logBase, model: this.model, timeoutMs: this.timeoutMs,
      onProgress: (message) => this.progress(`${stage} worker`, { detail: message }),
    });
    this.lastWorkerMessage[stage] = result.lastMessage;
    this.log(`${stage} worker 完成`, { lastMessage: result.lastMessage.slice(0, 500) });
    return { workdir, result };
  }

  promptFor(stage, feedback) {
    const common = [
      '你是 Sansheng-Coding 绿地 Codex 工作流中的一个阶段 worker。',
      '严格只在当前工作目录内写文件；不要运行 git，不要安装依赖，不要访问网络，不要调用任何 court/MCP 工具。',
      '最终答复简短说明写了哪些文件、运行了什么验证。',
    ];
    if (stage === 'zhongshu_draft') {
      return [...common,
        '角色：中书省。你只做架构决策和低成本骨架，不完成业务实现。',
        '读取 01-spec.md，实际写出两个产物：',
        '1) 02-arch.md：至少 200 字，清楚写模块边界、公共接口/CLI 契约、输入输出、错误行为、测试策略；必须出现“优点”和“缺点/代价”。',
        '2) 05-impl/：一个结构完整的可编译/可解析骨架，至少包含目标语言源文件、目录边界、函数或类签名、最小入口。可以用 pass / raise NotImplementedError / 极薄函数体，但不得把完整业务实现写完。',
        '骨架应让门下省和后续尚书省无需重新发明架构；它是候选设计，不是完整成品。',
        feedback ? `上一轮被人否决，必须针对以下理由重做：\n${feedback}` : '',
      ].filter(Boolean).join('\n');
    }
    if (stage === 'menxia_review') {
      return [...common,
        '角色：门下省。你审阅决策和骨架，不修改或补全代码。',
        '读取 01-spec.md、02-arch.md、05-impl/；需要时运行轻量检查取得证据。',
        '实际写出 03-redteam.md 和 04-todo.json。',
        '04-todo.json 必须是 {"schema_version":1,"tasks":[...]}；按 P0～P2 的等级全面列举有依据的风险点，不设数量上限。P0 对应 severity=blocker，P1 对应 major，P2 对应 minor；不得臆造等级，也不得为了凑数写无依据问题。',
        '每条必须有非空字符串字段 id/severity/title/claim/evidence/accept；severity 只能用 blocker|major|minor，title 或 claim 中应能看出对应的 P0/P1/P2 风险等级。',
        '意见应聚焦骨架中真实的契约缺口、风险或需要尚书落实并验证的事项；不要把“函数体故意很薄”本身当成严重缺陷，除非它破坏可编译性或关键接口。每条必须带证据、可执行且可验收；不得遗漏已发现的 P0/P1/P2 风险。',
      ].join('\n');
    }
    if (stage === 'menxia_query') {
      const focus = this.state.querying;
      return [...common,
        `角色：门下省重评。只重评 ${focus.task_id}，人的质询理由：${focus.reason || '要求重答'}。`,
        '读取 01-spec.md、02-arch.md、04-todo.json；可读工作目录内已有材料，运行轻量检查取证据。',
        '实际更新 03-redteam.md 和 04-todo.json；保持整份 todo schema 合法和非空，重写该 task 的证据与可验收命令。不得改代码。',
      ].join('\n');
    }
    if (stage === 'shangshu_impl') {
      return [...common,
        '角色：尚书省。你按人工批准清单完成可运行实现与验证。',
        '读取 02-arch.md、04-todo.json 和现有 05-impl/ 骨架。04-todo 已过滤：只处理其中 status=approved 的任务；status=accepted_risk / residual_risk=true 表示已知风险，不要求修复但要避免掩盖。',
        '不要重新设计架构。在 05-impl/ 中补全业务实现、CLI/入口、README、打包元数据和测试；代码必须可运行。',
        '实际运行测试与编译/语法检查，并把输出写入 evidence/shangshu_impl-compile.txt，文件必须包含独立一行 EXIT_CODE=0，且确实来自成功命令。',
        '使用系统已有运行时与标准库，不能安装第三方包。Python 项目用 PYTHONDONTWRITEBYTECODE=1 / -B，避免生成 __pycache__。',
        feedback ? `人验收时提出以下修改要求，必须针对它修复后重新验证：\n${feedback}` : '',
      ].filter(Boolean).join('\n');
    }
    throw new Error(`未知阶段 ${stage}`);
  }

  async runStage(stage, feedback = '') {
    const { workdir } = await this.worker(stage, feedback);
    let collected;
    try {
      collected = collectOutputs(workdir, stage);
    } catch (error) {
      return this.fail(stage, `产物收集失败：${error.message}`);
    }
    const verdict = verifyStage(stage, collected, this.courtDir);
    if (!verdict.ok) {
      persistArtifact(this.courtDir, 'driver', `evidence/${stage}-gate.txt`, verdict.detail, `${stage} 验收门未通过`, false);
      return this.fail(stage, verdict.detail);
    }
    for (const file of collected) {
      persistArtifact(this.courtDir, actorOf(stage), file.path, file.text, `${stage} r${this.state.round}`, file.path.endsWith('.json'));
    }
    this.log(`${stage} 产物已过验收门`, { files: collected.map((x) => x.path) });
    if (stage === 'menxia_review') {
      const todo = readArtifact(this.courtDir, '04-todo.json');
      if (todo === null) return this.fail(stage, '缺少 04-todo.json');
      const ids = JSON.parse(todo).tasks.map((x) => x.id);
      this.apply({ kind: 'menxia_tasked', task_ids: ids, todo_sha: sha256(todo) }, {
        actor: 'driver', op: 'stage', cause: `${stage} 产出待审清单`, sha: sha256(todo),
      });
      return { ok: true };
    }
    if (stage === 'menxia_query') {
      const todo = readArtifact(this.courtDir, '04-todo.json');
      if (todo === null) return this.fail(stage, '重评后缺少 04-todo.json');
      const todoSha = sha256(todo);
      this.apply({ kind: 'stage_done', artifact_path: '04-todo.json', artifact_sha: todoSha }, {
        actor: 'menxia', op: 'stage', cause: '门下重评完成，回到逐条审', sha: todoSha,
      });
      return { ok: true };
    }
    const primary = collected.find((x) => x.path === '02-arch.md' || x.path.startsWith('05-impl/'));
    if (!primary) return this.fail(stage, `${stage} 没有主产物`);
    this.apply({ kind: 'stage_done', artifact_path: primary.path, artifact_sha: primary.sha }, {
      actor: actorOf(stage), op: 'stage', cause: `${stage} 自动回报`, sha: primary.sha,
    });
    return { ok: true };
  }

  fail(stage, reason) {
    this.log(`${stage} 失败`, { reason });
    const before = this.state.stage;
    this.apply({ kind: 'stage_failed', reason }, { actor: 'driver', op: 'stage', cause: reason });
    return { ok: false, reason, before, stage: this.state.stage };
  }

  async askDecision({ title, detail, approveLabel, rejectLabel = '否决，我写修改指令', extraApprovals = [] }) {
    let prefix = '';
    for (;;) {
      const answer = await this.elicit({
        message: `${prefix}${title}\n\n${detail}`,
        requestedSchema: {
          type: 'object',
          properties: {
            decision: { type: 'string', title: '决定', enum: [approveLabel, rejectLabel, ...extraApprovals] },
            reason: { type: 'string', title: '理由 / 修改指令', description: '同意或照改可留空；否决、驳回、接受风险必须填写。' },
          },
          required: ['decision'],
        },
      });
      if (answer?.action !== 'accept') return { action: 'cancel', decision: null, reason: '' };
      return { action: 'accept', decision: answer.content?.decision ?? '', reason: String(answer.content?.reason ?? '').trim() };
    }
  }

  loadExisting() {
    if (!existsSync(join(this.courtDir, 'journal.jsonl'))) throw new Error('该项目尚未开始绿地流程，请先调用 court_draft_greenfield');
    this.state = loadState(this.courtDir, DEFAULT_BUDGET).state;
    this.runId = this.state.run_id;
    this.journal = readJournal(this.courtDir).lines;
  }

  async generateZhongshuDraft(feedback = '') {
    for (;;) {
      const result = await this.runStage('zhongshu_draft', feedback);
      if (result.ok) return result;
      if (this.state.stage !== 'zhongshu_draft') return result;
    }
  }

  draftForConversation(revision = false, rejectedReason = '') {
    const arch = readArtifact(this.courtDir, '02-arch.md') ?? '';
    const skeleton = this.listCourtFiles('05-impl');
    const artifactSha = this.state.artifact?.sha ?? '';
    const title = revision ? '中书省草拟（按否决理由修订）' : '中书省草拟';
    const draftMessage = [
      `## ${title} @ ${sha7(artifactSha)}`,
      '',
      arch.trim(),
      '',
      '### 交付骨架文件',
      ...skeleton.map((file) => `- \`${file}\``),
      '',
      '请总 agent 审阅并在对话中向用户展示此草拟；随后调用 `court_review_zhongshu` 打开短批红卡。',
    ].join('\n');
    return {
      ok: true,
      is_final: false,
      phase: revision ? 'zhongshu_revised_draft_ready' : 'zhongshu_draft_ready',
      run_id: this.runId,
      project_dir: this.projectDir,
      stage: this.state.stage,
      draft: {
        artifact_sha: artifactSha,
        short_sha: sha7(artifactSha),
        decision_markdown: arch,
        skeleton_files: skeleton,
      },
      draft_message: draftMessage,
      ...(revision ? { rejected_reason: rejectedReason } : {}),
      next_action: {
        tool: 'court_review_zhongshu',
        arguments: { project_dir: this.projectDir },
        instruction: '先把 draft_message 完整发送到当前对话区，再调用 court_review_zhongshu。不要调用其他工具，也不要自己替用户选择批红结果。',
      },
    };
  }

  async startDraft() {
    this.validateGreenfield();
    this.runId = `greenfield-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const specText = `# 01-spec.md\n\n${this.spec}\n`;
    const specSha = sha256(specText);
    this.apply({ kind: 'run', run_id: this.runId, spec_sha: specSha }, { actor: 'human', op: 'stage', cause: 'Codex 绿地需求入卷', sha: specSha });
    persistArtifact(this.courtDir, 'human', '01-spec.md', specText, 'run', false);
    const result = await this.generateZhongshuDraft();
    if (!result.ok) return { ok: false, phase: 'zhongshu_failed', stage: this.state.stage, reason: result.reason, project_dir: this.projectDir };
    return this.draftForConversation();
  }

  async reviewZhongshu() {
    this.loadExisting();
    if (this.state.stage !== 'zhongshu_gate' || !this.state.artifact) {
      throw new Error(`当前状态为 ${this.state.stage}，只有 zhongshu_gate 可以打开中书批红卡`);
    }
    let correction = '';
    for (;;) {
      const answer = await this.elicit({
        message: [
          `中书省批红卡 @ ${sha7(this.state.artifact.sha)}`,
          '',
          '草稿已由总 agent 展示在对话区。请分别选择“同意”和“拒绝”。',
          '此项为多选：同时选择同意与拒绝时自动按拒绝处理；拒绝必须填写理由。',
          correction,
        ].filter((line, index) => line !== '' || index > 0).join('\n').trim(),
        requestedSchema: {
          type: 'object',
          properties: {
            agree: { type: 'boolean', title: '同意', description: '同意中书决策与骨架。若同时选择拒绝，以拒绝为准。' },
            reject: { type: 'boolean', title: '拒绝', description: '拒绝时必须填写理由；同时选择同意和拒绝也按拒绝处理。' },
            reason: { type: 'string', title: '拒绝理由', description: '选择拒绝时必须填写；仅同意时可留空。' },
          },
          // Both booleans are optional like checkboxes; absent/false means not
          // selected. Cross-field rules (at least one, reject requires reason)
          // are enforced by classifyZhongshuReview after the form returns.
        },
      });
      if (answer?.action !== 'accept') {
        this.apply({ kind: 'gate_cancelled', gate: 'zhongshu' }, { actor: 'human', op: 'gate', cause: 'ASK_CANCELLED 保留卡片' });
        return { ok: false, is_final: false, phase: 'zhongshu_review_cancelled', stage: this.state.stage, next_action: '草稿仍待批。可再次调用 court_review_zhongshu 重开同一版本的短卡。' };
      }
      const choice = classifyZhongshuReview(answer.content);
      if (choice.kind === 'invalid') { correction = `上次未提交：${choice.error}`; continue; }
      if (choice.kind === 'reject') {
        this.apply({ kind: 'reject', gate: 'zhongshu', sha: this.state.artifact.sha, prompt: choice.reason }, {
          actor: 'human', op: 'reject', cause: choice.bothSelected ? `同意与拒绝同时选择，自动拒绝｜${choice.reason}` : choice.reason, sha: this.state.artifact.sha,
        });
        if (this.state.stage !== 'zhongshu_draft') throw new Error(`中书省否决后状态异常：${this.state.stage}`);
        const revised = await this.generateZhongshuDraft(choice.reason);
        if (!revised.ok) return { ok: false, phase: 'zhongshu_failed', stage: this.state.stage, reason: revised.reason };
        return this.draftForConversation(true, choice.reason);
      }
      this.apply({ kind: 'approve', gate: 'zhongshu', sha: this.state.artifact.sha }, {
        actor: 'human', op: 'approve', cause: '原生多选表单批准中书决策与骨架', sha: this.state.artifact.sha,
      });
      return {
        ok: true,
        is_final: false,
        phase: 'zhongshu_approved',
        run_id: this.runId,
        project_dir: this.projectDir,
        stage: this.state.stage,
        approved_sha: this.state.artifact?.sha ?? null,
        next_action: {
          tool: 'court_run_menxia',
          arguments: { project_dir: this.projectDir },
          instruction: '中书批准已落账。立即调用 court_run_menxia 启动门下审阅；不要把本结果当最终完成。',
        },
      };
    }
  }

  async runMenxia() {
    this.loadExisting();
    if (this.state.stage === 'menxia_review') {
      const review = await this.runStage('menxia_review');
      if (!review.ok) throw new Error(`门下省失败：${review.reason}`);
    } else if (this.state.stage !== 'menxia_per_task' && this.state.stage !== 'menxia_query') {
      throw new Error(`当前状态为 ${this.state.stage}，不能运行门下阶段`);
    }
    // 逐条审流程保持原样。
    while (this.state.stage === 'menxia_per_task' || this.state.stage === 'menxia_query') {
      if (this.state.stage === 'menxia_query') {
        const q = await this.runStage('menxia_query');
        if (!q.ok) throw new Error(`门下重评失败：${q.reason}`);
        continue;
      }
      const pending = Object.keys(this.state.tasks).filter((id) => this.state.tasks[id] === 'pending');
      if (pending.length === 0) break;
      const id = pending[0];
      const taskId = id;
      const todo = readArtifact(this.courtDir, '04-todo.json') ?? '{}';
      let reason = '';
      let decision = '';
      for (;;) {
        const card = await this.elicit({
          message: `门下省逐条审 · ${taskId} @ ${sha7(this.state.artifact.sha)}\n\n${taskDetail(todo, taskId)}\n\n一张卡只问这一条。`,
          requestedSchema: {
            type: 'object',
            properties: {
              decision: { type: 'string', title: `${taskId} 怎么处理`, enum: [TASK_APPROVE, TASK_REPUDIATE, TASK_ACCEPT_RISK, TASK_QUESTION] },
              reason: { type: 'string', title: '理由 / 质询问题', description: '照改可留空；驳回或接受风险必须写理由。' },
            },
            required: ['decision'],
          },
        });
        if (card?.action !== 'accept') {
          this.apply({ kind: 'gate_cancelled', gate: 'menxia' }, { actor: 'human', op: 'gate', cause: '逐条审卡片取消，任务保留 pending' });
          continue;
        }
        decision = String(card.content?.decision ?? '');
        reason = String(card.content?.reason ?? '').trim();
        if ((decision === TASK_REPUDIATE || decision === TASK_ACCEPT_RISK) && !reason) continue;
        break;
      }
      const verdict = decision === TASK_APPROVE ? 'approve' : decision === TASK_REPUDIATE ? 'repudiate' : decision === TASK_ACCEPT_RISK ? 'accept_risk' : 'question';
      this.apply({ kind: 'per_task', task_id: taskId, verdict, plan_sha: this.state.artifact.sha, ...(reason ? { reason } : {}) }, {
        actor: 'human', op: verdict === 'repudiate' ? 'reject' : verdict === 'question' ? 'gate' : 'approve', cause: reason || decision, sha: this.state.artifact.sha,
      });
      const verdictZh = verdict === 'approve' ? '照改' : verdict === 'repudiate' ? '驳回' : verdict === 'accept_risk' ? '接受风险' : '质询';
      this.appendDecision(`门下省逐条审 ${taskId}：${verdictZh}${reason ? `｜${reason}` : ''}`);
    }
    if (this.state.stage !== 'menxia_per_task') throw new Error(`逐条审结束在意外阶段 ${this.state.stage}`);
    if (Object.values(this.state.tasks).some((status) => status === 'pending')) {
      throw new Error('逐条审返回后仍有 pending 任务');
    }
    return {
      ok: true,
      is_final: false,
      phase: 'menxia_approved',
      run_id: this.runId,
      project_dir: this.projectDir,
      stage: this.state.stage,
      task_decisions: this.state.tasks,
      next_action: {
        tool: 'court_run_shangshu',
        arguments: { project_dir: this.projectDir },
        instruction: '门下逐条裁决已全部落账。立即调用 court_run_shangshu 交尚书施工。',
      },
    };
  }

  async runShangshu(feedback = '') {
    this.loadExisting();
    if (this.state.stage === 'menxia_per_task') {
      if (Object.values(this.state.tasks).some((status) => status === 'pending')) {
        throw new Error('门下仍有未决任务，不能进入尚书');
      }
      this.apply({ kind: 'submit' }, { actor: 'human', op: 'stage', cause: '所有意见已由人裁决，交尚书省' });
    } else if (this.state.stage !== 'shangshu_impl') {
      throw new Error(`当前状态为 ${this.state.stage}，不能运行尚书阶段`);
    }
    return await this.runShangshuToAcceptance(feedback);
  }

  async runShangshuToAcceptance(feedback = '') {
    for (;;) {
      const result = await this.runStage('shangshu_impl', feedback);
      if (result.ok) break;
      if (this.state.stage !== 'shangshu_impl') {
        return { ok: false, is_final: false, phase: 'shangshu_failed', stage: this.state.stage, reason: result.reason, project_dir: this.projectDir };
      }
    }
    if (this.state.stage !== 'shangshu_gate' || !this.state.artifact) {
      throw new Error(`尚书实现完成后应停在 shangshu_gate，实际 ${this.state.stage}`);
    }
    return this.acceptanceForConversation();
  }

  acceptanceForConversation(revision = false, rejectedReason = '') {
    const artifactSha = this.state.artifact?.sha ?? '';
    const implFiles = this.listCourtFiles('05-impl');
    const evidence = readArtifact(this.courtDir, 'evidence/shangshu_impl-compile.txt') ?? '';
    const workerSummary = this.lastWorkerMessage.shangshu_impl || '尚书已完成实现并产出编译/测试证据。';
    const title = revision ? '尚书省交付候选（按验收意见修订）' : '尚书省交付候选';
    const acceptanceMessage = [
      `## ${title} @ ${sha7(artifactSha)}`,
      '',
      '### 实现与验证摘要',
      workerSummary.trim(),
      '',
      '### 最终交付文件',
      ...implFiles.map((file) => `- \`${file.replace(/^05-impl\//u, '')}\``),
      '',
      '### 完整验证证据',
      '```text',
      evidence.trim(),
      '```',
      '',
      '请总 agent 审阅并在对话中向用户展示此候选报告；随后调用 `court_review_shangshu` 打开短验收卡。',
    ].join('\n');
    return {
      ok: true,
      is_final: false,
      phase: revision ? 'shangshu_revised_acceptance_ready' : 'shangshu_acceptance_ready',
      run_id: this.runId,
      project_dir: this.projectDir,
      stage: this.state.stage,
      acceptance: {
        artifact_sha: artifactSha,
        short_sha: sha7(artifactSha),
        implementation_files: implFiles.map((file) => file.replace(/^05-impl\//u, '')),
        evidence,
        acceptance_message: acceptanceMessage,
      },
      acceptance_message: acceptanceMessage,
      ...(revision ? { rejected_reason: rejectedReason } : {}),
      next_action: {
        tool: 'court_review_shangshu',
        arguments: { project_dir: this.projectDir },
        instruction: '先把 acceptance_message 完整发送到当前对话区，再调用 court_review_shangshu。不要自己替用户验收，也不要提前声称已交付。',
      },
    };
  }

  async reviewShangshu() {
    this.loadExisting();
    if (this.state.stage !== 'shangshu_gate' || !this.state.artifact) {
      throw new Error(`当前状态为 ${this.state.stage}，只有 shangshu_gate 可以打开尚书验收卡`);
    }
    let correction = '';
    for (;;) {
      const answer = await this.elicit({
        message: [
          `尚书省交付验收卡 @ ${sha7(this.state.artifact.sha)}`,
          '',
          '实现摘要、最终文件和完整验证证据已由总 agent 展示在对话区。',
          '请分别选择“同意”和“拒绝”。此项为多选：同时选择时自动按拒绝处理；拒绝必须填写修改理由。',
          correction,
        ].join('\n').trim(),
        requestedSchema: {
          type: 'object',
          properties: {
            agree: { type: 'boolean', title: '同意', description: '验收通过并授权交付。若同时选择拒绝，以拒绝为准。' },
            reason: { type: 'string', title: '拒绝理由 / 修改指令', description: '选择拒绝时必须填写；仅同意时可留空。' },
            reject: { type: 'boolean', title: '拒绝', description: '退回尚书修改；同时选择同意和拒绝也按拒绝处理。' },
          },
        },
      });
      if (answer?.action !== 'accept') {
        this.apply({ kind: 'gate_cancelled', gate: 'shangshu' }, { actor: 'human', op: 'gate', cause: '验收卡取消，交付不落地' });
        return { ok: false, is_final: false, phase: 'shangshu_review_cancelled', stage: this.state.stage, next_action: '候选实现仍待验收。可再次调用 court_review_shangshu 重开同一版本的短卡。' };
      }
      const choice = classifyGateReview(answer.content);
      if (choice.kind === 'invalid') { correction = `上次未提交：${choice.error}`; continue; }
      if (choice.kind === 'reject') {
        this.apply({ kind: 'reject', gate: 'shangshu', sha: this.state.artifact.sha, prompt: choice.reason }, {
          actor: 'human', op: 'reject', cause: choice.bothSelected ? `同意与拒绝同时选择，自动拒绝｜${choice.reason}` : choice.reason, sha: this.state.artifact.sha,
        });
        if (this.state.stage !== 'shangshu_impl') throw new Error(`尚书验收否决后状态异常：${this.state.stage}`);
        return {
          ok: true,
          is_final: false,
          phase: 'shangshu_revision_requested',
          run_id: this.runId,
          project_dir: this.projectDir,
          stage: this.state.stage,
          rejected_reason: choice.reason,
          next_action: {
            tool: 'court_run_shangshu',
            arguments: { project_dir: this.projectDir, feedback: choice.reason },
            instruction: '退回修改已落账。立即调用 court_run_shangshu 并传入该修改指令，不要把本结果当最终完成。',
          },
        };
      }
      this.apply({ kind: 'approve', gate: 'shangshu', sha: this.state.artifact.sha }, {
        actor: 'human', op: 'approve', cause: '原生多选验收表单通过，授权宿主落盘', sha: this.state.artifact.sha,
      });
      return this.finalDeliveryResult();
    }
  }

  finalDeliveryResult() {
    if (this.state.stage !== 'idle') throw new Error(`验收后状态应为 idle，实际 ${this.state.stage}`);
    const delivered = this.deliverGreenfield();
    return {
      ok: true,
      is_final: true,
      phase: 'delivered',
      run_id: this.runId,
      project_dir: this.projectDir,
      stage: this.state.stage,
      delivered_files: delivered,
      journal_seq: this.journal.at(-1)?.seq,
      court_dir: this.courtDir,
      audit: {
        architecture: join(this.courtDir, '02-arch.md'),
        review: join(this.courtDir, '03-redteam.md'),
        approved_todo: join(this.courtDir, '04-todo.json'),
        evidence: join(this.courtDir, 'evidence'),
        decisions: join(this.courtDir, 'DECISIONS.md'),
        journal: join(this.courtDir, 'journal.jsonl'),
      },
    };
  }

  listCourtFiles(rel) {
    const root = join(this.courtDir, rel);
    if (!existsSync(root)) return [];
    const out = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else out.push(relative(this.courtDir, full).replaceAll('\\', '/'));
      }
    };
    walk(root);
    return out.sort();
  }

  deliverGreenfield() {
    const src = join(this.courtDir, '05-impl');
    if (!existsSync(src)) throw new Error('缺少最终 05-impl，无法交付');
    for (const entry of readdirSync(src, { withFileTypes: true })) {
      if (entry.name === '__pycache__' || entry.name === '.pytest_cache') continue;
      cpSync(join(src, entry.name), join(this.projectDir, entry.name), {
        recursive: true, force: true,
        filter: (path) => !path.split(/[\\/]/u).some((part) => part === '__pycache__' || part === '.pytest_cache'),
      });
    }
    const files = this.listCourtFiles('05-impl').map((rel) => {
      const outputPath = rel.replace(/^05-impl\//u, '');
      const expected = sha256(readFileSync(join(this.courtDir, rel), 'utf8'));
      const actual = sha256(readFileSync(join(this.projectDir, outputPath), 'utf8'));
      if (expected !== actual) throw new Error(`交付校验失败 ${outputPath}`);
      return { path: outputPath, sha256: actual };
    });
    const lines = [
      `# 绿地交付记录`, ``, `run_id: ${this.runId}`, `目标: ${this.projectDir}`, ``,
      ...files.map((f) => `- ${f.path} @ ${f.sha256}`), ``, '最终验收通过后由宿主复制；阶段 agent 未直接写项目根目录。',
    ];
    persistArtifact(this.courtDir, 'human', `DELIVERY-${this.runId}.md`, `${lines.join('\n')}\n`, '最终验收通过后的绿地交付', false);
    const receipt = { delivered_at: new Date().toISOString(), run_id: this.runId, files };
    persistArtifact(this.courtDir, 'driver', 'evidence/delivery.json', JSON.stringify(receipt, null, 2), '绿地交付回执', true);
    return files;
  }
}
