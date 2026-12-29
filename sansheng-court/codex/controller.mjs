import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve } from 'node:path';

import { DEFAULT_BUDGET, initialState, shangshu_inputs, transition } from '../src/machine.ts';
import {
  appendLine, loadState, persistArtifact, readArtifact, readJournal, sha256, sha7, writeStateAtomic,
} from '../src/journal.ts';
import {
  collectOutputs, prepareWorkdir,
} from '../src/workspace.ts';
import { verifyStage } from '../src/verify.ts';
import {
  DeliveryError, DeliverySession, DELIVERY_PHASE,
} from './delivery.mjs';
import {
  collectCandidateAdditions, collectCandidateChanges, collectDirectoryChanges,
  createProjectSnapshot, materializeCandidate,
} from './project-snapshot.mjs';
import { buildStagePrompt } from './prompts.mjs';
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
  constructor({ projectDir, spec, model, timeoutMs, elicit, progress, workerRunner = runCodexWorker }) {
    this.projectDir = resolve(projectDir);
    this.spec = String(spec ?? '').trim();
    this.model = model;
    this.timeoutMs = timeoutMs;
    this.elicit = elicit;
    this.progress = progress || (() => {});
    this.courtDir = join(this.projectDir, '.sansheng');
    this.mode = 'greenfield';
    this.runId = null;
    this.state = initialState();
    this.journal = [];
    this.lastWorkerMessage = {};
    this.workerRunner = workerRunner;
    this.runConfig = null;
    this.delivery = null;
  }

  log(message, data) {
    const entry = { at: new Date().toISOString(), message, ...(data ? { data } : {}) };
    appendFileLine(join(this.courtDir, 'logs', 'progress.jsonl'), entry);
    this.progress(message, data);
  }

  configPath() { return join(this.courtDir, 'run-config.json'); }

  deliveryPath() { return join(this.courtDir, 'delivery.json'); }

  saveRunConfig() {
    writeFileSync(this.configPath(), JSON.stringify(this.runConfig, null, 2), 'utf8');
  }

  saveDelivery() {
    if (this.delivery === null) return;
    writeFileSync(this.deliveryPath(), JSON.stringify(this.delivery, null, 2), 'utf8');
  }

  loadRunConfig() {
    if (existsSync(this.configPath())) {
      this.runConfig = JSON.parse(readFileSync(this.configPath(), 'utf8'));
      this.mode = this.runConfig.mode ?? 'greenfield';
    } else {
      this.mode = 'greenfield';
      this.runConfig = { schema_version: 1, mode: 'greenfield', run_id: this.runId };
    }
  }

  loadDelivery() {
    this.delivery = existsSync(this.deliveryPath()) ? JSON.parse(readFileSync(this.deliveryPath(), 'utf8')) : null;
  }

  validateGreenfield() {
    if (this.spec.length < 20) throw new Error('spec 太短，至少 20 个字符');
    if (existsSync(this.projectDir)) {
      const userEntries = readdirSync(this.projectDir).filter((name) => name !== '.sansheng' && name !== '.git');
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
    if (this.mode === 'existing') {
      const snapshotDir = this.runConfig.snapshotDir;
      cpSync(join(snapshotDir, 'repo'), join(workdir, 'repo'), { recursive: true });
      cpSync(join(snapshotDir, 'manifest.json'), join(workdir, 'PROJECT-SNAPSHOT.json'), { force: true });
      if (stage === 'shangshu_impl') {
        const worktree = join(workdir, 'worktree');
        if (this.runConfig.candidateDir && existsSync(this.runConfig.candidateDir)) {
          cpSync(this.runConfig.candidateDir, worktree, { recursive: true });
        } else {
          materializeCandidate(snapshotDir, worktree);
        }
      }
    }
    if (feedback) writeFileSync(join(workdir, 'revision-feedback.md'), `# 人工反馈\n\n${feedback}\n`, 'utf8');
    const logBase = join(this.courtDir, 'logs', `worker-${stage}-${this.journal.length}`);
    const prompt = this.promptFor(stage, feedback);
    this.log(`${stage} worker 启动`, { workdir, log: logBase });
    const result = await this.workerRunner({
      stage, cwd: workdir, prompt, feedback, logBase, model: this.model, timeoutMs: this.timeoutMs,
      onProgress: (message) => this.progress(`${stage} worker`, { detail: message }),
    });
    this.lastWorkerMessage[stage] = result.lastMessage;
    this.log(`${stage} worker 完成`, { lastMessage: result.lastMessage.slice(0, 500) });
    return { workdir, result };
  }

  promptFor(stage, feedback) {
    return buildStagePrompt({
      stage,
      mode: this.mode ?? 'greenfield',
      feedback,
      querying: this.state.querying,
    });
  }

  async runStage(stage, feedback = '') {
    const { workdir } = await this.worker(stage, feedback);
    let collected;
    let candidateChanges = [];
    let candidateArtifactSha = null;
    try {
      collected = collectOutputs(workdir, stage);
    } catch (error) {
      return this.fail(stage, `产物收集失败：${error.message}`);
    }
    if (this.mode === 'existing' && stage === 'shangshu_impl') {
      try {
        candidateChanges = collectCandidateChanges(this.runConfig.snapshotDir, join(workdir, 'worktree'));
        candidateArtifactSha = sha256(JSON.stringify(candidateChanges));
      } catch (error) {
        return this.fail(stage, `候选目录比较失败：${error.message}`);
      }
    }
    const verdict = verifyStage(stage, collected, this.courtDir, {
      mode: this.mode, repoChanged: candidateChanges.length,
    });
    if (!verdict.ok) {
      persistArtifact(this.courtDir, 'driver', `evidence/${stage}-gate.txt`, verdict.detail, `${stage} 验收门未通过`, false);
      return this.fail(stage, verdict.detail);
    }
    if (stage === 'shangshu_impl' && this.mode === 'greenfield') {
      // The accepted worker copy is authoritative. Do not let skeleton files
      // removed by Shangshu survive in court/05-impl and leak into delivery.
      rmSync(join(this.courtDir, '05-impl'), { recursive: true, force: true });
    }
    for (const file of collected) {
      persistArtifact(this.courtDir, actorOf(stage), file.path, file.text, `${stage} r${this.state.round}`, file.path.endsWith('.json'));
    }
    if (this.mode === 'existing' && stage === 'shangshu_impl') {
      const candidateDir = join(this.courtDir, 'candidates', this.runId, `shangshu-${Date.now()}-${randomUUID().slice(0, 8)}`);
      mkdirSync(dirname(candidateDir), { recursive: true });
      cpSync(join(workdir, 'worktree'), candidateDir, { recursive: true });
      this.runConfig.candidateDir = candidateDir;
      this.runConfig.lastChanges = candidateChanges;
      this.saveRunConfig();
      this.log('尚书候选已保存', { candidate_dir: candidateDir, changes: candidateChanges.map((change) => `${change.kind}:${change.path}`) });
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
    const primary = (this.mode === 'existing' && stage === 'shangshu_impl')
      ? { path: 'worktree', sha: candidateArtifactSha }
      : collected.find((x) => x.path === '02-arch.md' || x.path.startsWith('05-impl/'));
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
    if (!existsSync(join(this.courtDir, 'journal.jsonl'))) throw new Error('该项目尚未开始三省流程，请先调用 court_draft_greenfield 或 court_draft_existing');
    this.state = loadState(this.courtDir, DEFAULT_BUDGET).state;
    this.runId = this.state.run_id;
    this.journal = readJournal(this.courtDir).lines;
    this.loadRunConfig();
    this.loadDelivery();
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
      mode: this.mode,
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
    this.mode = 'greenfield';
    this.runId = `greenfield-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    this.runConfig = { schema_version: 1, mode: 'greenfield', run_id: this.runId };
    this.saveRunConfig();
    const specText = `# 01-spec.md\n\n${this.spec}\n`;
    const specSha = sha256(specText);
    this.apply({ kind: 'run', run_id: this.runId, spec_sha: specSha }, { actor: 'human', op: 'stage', cause: 'Codex 绿地需求入卷', sha: specSha });
    persistArtifact(this.courtDir, 'human', '01-spec.md', specText, 'run', false);
    const result = await this.generateZhongshuDraft();
    if (!result.ok) return { ok: false, phase: 'zhongshu_failed', stage: this.state.stage, reason: result.reason, project_dir: this.projectDir };
    return this.draftForConversation();
  }

  async startExisting(whitelist) {
    if (this.spec.length < 20) throw new Error('spec 太短，至少 20 个字符');
    if (!existsSync(this.projectDir)) throw new Error('已有项目目录不存在');
    if (existsSync(join(this.courtDir, 'journal.jsonl'))) {
      throw new Error('该项目已有 Court 记录；请从已有记录恢复或换一个新的项目');
    }
    this.mode = 'existing';
    // Snapshot first: it must see the user's working tree, not files this run
    // writes into .sansheng while setting up the journal.
    const snapshot = createProjectSnapshot({ projectDir: this.projectDir, courtDir: this.courtDir, whitelist });
    mkdirSync(join(this.courtDir, 'evidence'), { recursive: true });
    mkdirSync(join(this.courtDir, 'logs'), { recursive: true });
    mkdirSync(join(this.courtDir, 'snapshots'), { recursive: true });
    mkdirSync(join(this.courtDir, '.runs'), { recursive: true });
    this.runId = `existing-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    this.runConfig = {
      schema_version: 1, mode: 'existing', run_id: this.runId,
      snapshot_id: snapshot.snapshotId, snapshotDir: snapshot.snapshotDir,
      whitelist: whitelist.map(String), candidateDir: null,
    };
    this.saveRunConfig();
    const specText = `# 01-spec.md\n\n${this.spec}\n`;
    const specSha = sha256(specText);
    this.apply({ kind: 'run', run_id: this.runId, spec_sha: specSha }, { actor: 'human', op: 'stage', cause: 'Codex 已有项目需求入卷', sha: specSha });
    persistArtifact(this.courtDir, 'human', '01-spec.md', specText, 'run', false);
    this.log('已有项目快照完成', {
      snapshot_id: snapshot.snapshotId,
      included: snapshot.manifest.included_count,
      skipped: snapshot.manifest.skipped.length,
    });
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
      let decision = '';
      let reason = '';
      let correction = '';
      for (;;) {
        const card = await this.elicit({
          message: [
            `门下省逐条审 · ${taskId} @ ${sha7(this.state.artifact.sha)}`,
            '',
            taskDetail(todo, taskId),
            '',
            ...(correction ? [correction, ''] : []),
            '一张卡只问这一条。',
          ].join('\n'),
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
          this.apply({ kind: 'gate_cancelled', gate: 'menxia' }, {
            actor: 'human', op: 'gate', cause: `逐条审卡片取消，任务 ${taskId} 保留 pending`,
          });
          return {
            ok: false,
            is_final: false,
            phase: 'menxia_review_cancelled',
            run_id: this.runId,
            project_dir: this.projectDir,
            stage: this.state.stage,
            task_id: taskId,
            pending_tasks: Object.keys(this.state.tasks).filter((task) => this.state.tasks[task] === 'pending'),
            next_action: '逐条审卡片已取消，本次没有裁决任何待决任务。需要继续时，请用户明确要求后再次调用 court_run_menxia 重开剩余待决任务。',
          };
        }
        decision = String(card.content?.decision ?? '');
        reason = String(card.content?.reason ?? '').trim();
        if (![TASK_APPROVE, TASK_REPUDIATE, TASK_ACCEPT_RISK, TASK_QUESTION].includes(decision)) {
          correction = '上次未提交：请选择本条的合法裁决。';
          continue;
        }
        if ((decision === TASK_REPUDIATE || decision === TASK_ACCEPT_RISK) && !reason) {
          correction = `上次未提交：选择“${decision}”必须填写理由，本条仍待决。`;
          continue;
        }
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

  prepareShangshuStart() {
    this.loadExisting();
    if (this.state.stage === 'menxia_per_task') {
      if (Object.values(this.state.tasks).some((status) => status === 'pending')) {
        throw new Error('门下仍有未决任务，不能进入尚书');
      }
      this.apply({ kind: 'submit' }, { actor: 'human', op: 'stage', cause: '所有意见已由人裁决，交尚书省' });
    } else if (this.state.stage !== 'shangshu_impl') {
      throw new Error(`当前状态为 ${this.state.stage}，不能运行尚书阶段`);
    }
  }

  async runShangshu(feedback = '') {
    this.prepareShangshuStart();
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
    const existing = this.mode === 'existing';
    const changes = existing ? (this.runConfig.lastChanges ?? []) : [];
    const implFiles = this.listCourtFiles('05-impl');
    const deliveryFiles = existing
      ? changes.map((change) => `${change.kind}:${change.path}`)
      : implFiles.map((file) => file.replace(/^05-impl\//u, ''));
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
      ...deliveryFiles.map((file) => `- \`${file}\``),
      '',
      '### 完整验证证据',
      '```text',
      evidence.trim(),
      '```',
      '',
      existing
        ? '候选仍在尚书候选副本中，尚未写入用户工作区。请展示候选报告；随后调用 `court_review_shangshu` 由人确认是否落盘。'
        : '候选仍在 .sansheng/05-impl 中，尚未写入项目根目录。请展示候选报告；随后调用 `court_review_shangshu` 由人确认是否落盘。',
    ].join('\n');
    return {
      ok: true,
      is_final: false,
      phase: revision ? 'shangshu_revised_acceptance_ready' : 'shangshu_acceptance_ready',
      run_id: this.runId,
      project_dir: this.projectDir,
      mode: this.mode,
      stage: this.state.stage,
      acceptance: {
        artifact_sha: artifactSha,
        short_sha: sha7(artifactSha),
        implementation_files: deliveryFiles,
        changes,
        evidence,
        acceptance_message: acceptanceMessage,
      },
      acceptance_message: acceptanceMessage,
      ...(revision ? { rejected_reason: rejectedReason } : {}),
      next_action: {
        tool: 'court_review_shangshu',
        arguments: { project_dir: this.projectDir },
        instruction: '先把 acceptance_message 完整发送到当前对话区，再调用 court_review_shangshu 只确认是否落盘。落盘后还必须单独调用 court_confirm_acceptance 完成最终验收；不要提前声称已交付或已提交。',
      },
    };
  }

  snapshotGreenfieldCandidate() {
    const src = join(this.courtDir, '05-impl');
    if (!existsSync(src)) throw new Error('缺少最终 05-impl，无法生成交付候选');
    const candidateDir = join(this.courtDir, 'delivery-candidates', this.runId, `candidate-${Date.now()}-${randomUUID().slice(0, 8)}`);
    mkdirSync(dirname(candidateDir), { recursive: true });
    cpSync(src, candidateDir, {
      recursive: true,
      filter: (path) => !path.split(/[\\/]/u).some((part) => part === '__pycache__' || part === '.pytest_cache'),
    });
    const allChanges = collectCandidateAdditions(candidateDir);
    if (allChanges.length === 0) throw new Error('05-impl 中没有可交付的普通文件');
    return { candidateDir, allChanges };
  }

  prepareDeliverySession() {
    const rejected = this.delivery?.phase === DELIVERY_PHASE.landedRejected;
    const previous = rejected ? this.delivery.candidate_dir : null;
    if (this.mode === 'existing') {
      if (!this.runConfig.candidateDir || !existsSync(this.runConfig.candidateDir)) throw new Error('缺少最近的尚书候选目录');
      const changes = collectCandidateChanges(this.runConfig.snapshotDir, this.runConfig.candidateDir);
      if (changes.length === 0) throw new Error('尚书候选相对项目快照没有任何改动');
      return new DeliverySession({
        projectDir: this.projectDir, courtDir: this.courtDir, runId: this.runId,
        artifactSha: this.state.artifact.sha, candidateDir: this.runConfig.candidateDir,
        changes, previouslyLandedDir: previous,
      });
    }
    const { candidateDir, allChanges } = this.snapshotGreenfieldCandidate();
    const changes = previous && existsSync(previous)
      ? collectDirectoryChanges(previous, candidateDir)
      : allChanges;
    if (changes.length === 0) throw new Error('修订后的候选与上一轮已落盘内容没有差异');
    return new DeliverySession({
      projectDir: this.projectDir, courtDir: this.courtDir, runId: this.runId,
      artifactSha: this.state.artifact.sha, candidateDir, changes,
      commitPaths: allChanges.map((change) => change.path), previouslyLandedDir: previous,
      initializeRepository: true,
    });
  }

  recordDelivery(session) {
    this.delivery = {
      schema_version: 1, run_id: this.runId, mode: this.mode,
      artifact_sha: this.state.artifact?.sha ?? null,
      phase: session.phase, candidate_dir: session.candidateDir,
      previously_landed_dir: session.previouslyLandedDir,
      initialize_repository: session.initializeRepository,
      changes: session.changes, commit_paths: session.commitPaths,
      commit: session.commit, archive_dir: session.archive?.archiveDir ?? null,
      last_error: session.lastError ? { code: session.lastError.code ?? null, message: session.lastError.message } : null,
      updated_at: new Date().toISOString(),
    };
    this.saveDelivery();
  }

  restoreDeliverySession() {
    const d = this.delivery;
    if (!d) return null;
    const session = new DeliverySession({
      projectDir: this.projectDir, courtDir: this.courtDir, runId: this.runId,
      artifactSha: d.artifact_sha, candidateDir: d.candidate_dir, changes: d.changes,
      commitPaths: d.commit_paths, previouslyLandedDir: d.previously_landed_dir,
      initializeRepository: Boolean(d.initialize_repository),
    });
    session.phase = d.phase;
    session.commit = d.commit ?? null;
    session.archive = d.archive_dir ? { archiveDir: d.archive_dir } : null;
    session.lastError = d.last_error ? new DeliveryError(d.last_error.code ?? 'DELIVERY_ERROR', d.last_error.message) : null;
    return session;
  }

  logDeliveryDecision(cause) {
    const line = appendLine(this.courtDir, {
      actor: 'human', op: 'approve', stage: this.state.stage,
      cause, sha: this.state.artifact?.sha,
    });
    this.journal.push(line);
    this.appendDecision(cause);
  }

  async reviewShangshu() {
    this.loadExisting();
    if (this.delivery?.phase === DELIVERY_PHASE.delivered) return this.deliveryResult(this.restoreDeliverySession());
    if (this.state.stage !== 'shangshu_gate' || !this.state.artifact) {
      throw new Error(`当前状态为 ${this.state.stage}，只有 shangshu_gate 可以打开确定落盘卡`);
    }
    if (this.delivery && this.delivery.phase !== DELIVERY_PHASE.landedRejected) {
      return {
        ok: true, is_final: false, phase: this.delivery.phase, stage: this.state.stage,
        next_action: { tool: 'court_confirm_acceptance', arguments: { project_dir: this.projectDir }, instruction: '该候选已经确定落盘，请调用 court_confirm_acceptance 完成最终验收，不要再次落盘。' },
      };
    }
    let correction = '';
    for (;;) {
      const answer = await this.elicit({
        message: [
          `尚书省确定落盘卡 @ ${sha7(this.state.artifact.sha)}`,
          '',
          '实现摘要、待改动文件和验证证据已由总 agent 展示。',
          '同意后只会把候选文本写入项目工作区，不会暂存或提交 Git。落盘后还要单独确定验收。',
          '拒绝或取消不会修改工作区。请分别选择“同意”和“拒绝”；同时选择时按拒绝处理。', correction,
        ].filter(Boolean).join('\n'),
        requestedSchema: {
          type: 'object',
          properties: {
            agree: { type: 'boolean', title: '同意落盘', description: '授权宿主把尚书候选覆盖到项目工作区；不授权 commit。若同时选择拒绝，以拒绝为准。' },
            reject: { type: 'boolean', title: '拒绝落盘', description: '不修改工作区，退回尚书修改；必须填写理由。' },
            reason: { type: 'string', title: '拒绝理由 / 修改指令', description: '选择拒绝时必须填写；仅同意可留空。' },
          },
        },
      });
      if (answer?.action !== 'accept') {
        this.apply({ kind: 'gate_cancelled', gate: 'shangshu' }, { actor: 'human', op: 'gate', cause: '确定落盘卡取消，工作区未改动' });
        return { ok: false, is_final: false, phase: 'shangshu_landing_review_cancelled', stage: this.state.stage, next_action: '候选仍待确定落盘。可再次调用 court_review_shangshu。' };
      }
      const choice = classifyGateReview(answer.content);
      if (choice.kind === 'invalid') { correction = `上次未提交：${choice.error}`; continue; }
      if (choice.kind === 'reject') {
        this.apply({ kind: 'reject', gate: 'shangshu', sha: this.state.artifact.sha, prompt: choice.reason }, {
          actor: 'human', op: 'reject', cause: choice.reason, sha: this.state.artifact.sha,
        });
        if (this.state.stage !== 'shangshu_impl') throw new Error(`尚书拒绝落盘后状态异常：${this.state.stage}`);
        return {
          ok: true, is_final: false, phase: 'shangshu_revision_requested', run_id: this.runId, project_dir: this.projectDir,
          mode: this.mode, stage: this.state.stage, rejected_reason: choice.reason,
          next_action: { tool: 'court_run_shangshu', arguments: { project_dir: this.projectDir, feedback: choice.reason }, instruction: '已退回尚书修改，工作区未改动。立即调用 court_run_shangshu。' },
        };
      }
      let session;
      try {
        session = this.prepareDeliverySession();
        const landed = session.confirmLanding();
        this.recordDelivery(session);
        this.logDeliveryDecision(`确定落盘 ✅ ${sha7(this.state.artifact.sha)}：仅写入工作区，尚未 commit`);
        this.log('尚书候选已落盘', { files: landed.landed.map((file) => `${file.kind}:${file.path}`), committed: false });
        return {
          ok: true, is_final: false, phase: DELIVERY_PHASE.landedPendingAcceptance,
          run_id: this.runId, project_dir: this.projectDir, mode: this.mode,
          stage: this.state.stage, committed: false, landed_files: landed.landed,
          next_action: {
            tool: 'court_confirm_acceptance', arguments: { project_dir: this.projectDir },
            instruction: '文件已落盘但尚未提交。请检查工作区，然后单独调用 court_confirm_acceptance 打开最终验收卡；只有验收通过才会 commit。',
          },
        };
      } catch (error) {
        this.log('确定落盘失败', { error: error.message });
        return {
          ok: false, is_final: false, phase: 'landing_failed', run_id: this.runId, project_dir: this.projectDir, stage: this.state.stage,
          reason: error.message, committed: false,
          next_action: { tool: 'court_review_shangshu', arguments: { project_dir: this.projectDir }, instruction: '落盘未成功，状态仍是待确定落盘。处理原因后可重试；如果已有文件变化，先检查工作区。' },
        };
      }
    }
  }

  async confirmAcceptance() {
    this.loadExisting();
    if (this.delivery?.phase === DELIVERY_PHASE.delivered) return this.deliveryResult(this.restoreDeliverySession());
    if (!this.delivery) throw new Error('尚书候选还没有确定落盘；请先调用 court_review_shangshu');
    if ([DELIVERY_PHASE.commitFailed, DELIVERY_PHASE.archivePending, DELIVERY_PHASE.commitNeedsReview].includes(this.delivery.phase)) {
      return this.finishAcceptance(this.restoreDeliverySession());
    }
    if (this.state.stage !== 'shangshu_gate' || !this.state.artifact) {
      if (this.delivery.phase === DELIVERY_PHASE.landedRejected && this.state.stage === 'shangshu_impl') {
        throw new Error('上次落盘已被最终验收拒绝，尚书需要先返工；请调用 court_run_shangshu');
      }
      throw new Error(`当前状态为 ${this.state.stage}，不能做最终验收`);
    }
    const session = this.restoreDeliverySession();
    if (session.phase !== DELIVERY_PHASE.landedPendingAcceptance) {
      throw new Error(`交付阶段为 ${session.phase}，不能打开最终验收卡`);
    }
    let correction = '';
    for (;;) {
      const answer = await this.elicit({
        message: [
          `尚书省最终验收卡 @ ${sha7(this.state.artifact.sha)}`,
          '',
          '候选已确定落盘到工作区，目前没有为本次交付创建 commit。',
          '同意后宿主会在当前本地分支提交本次改动、取得 commit 哈希并建立留档；不会执行 push。',
          '拒绝后不提交，已落盘文件保留在工作区，可退回尚书继续修改。', correction,
        ].filter(Boolean).join('\n'),
        requestedSchema: {
          type: 'object',
          properties: {
            agree: { type: 'boolean', title: '确定验收', description: '验收通过，授权在当前分支创建本地 commit 并留档；不执行 push。若同时选择拒绝，以拒绝为准。' },
            reject: { type: 'boolean', title: '验收不通过', description: '不创建 commit；已落盘文件留在工作区并退回尚书。必须填写理由。' },
            reason: { type: 'string', title: '修改指令 / 拒绝理由', description: '选择拒绝时必须填写；仅验收通过可留空。' },
          },
        },
      });
      if (answer?.action !== 'accept') {
        return { ok: false, is_final: false, phase: 'shangshu_acceptance_cancelled', stage: this.state.stage, next_action: '候选仍未最终验收、未提交。可再次调用 court_confirm_acceptance。' };
      }
      const choice = classifyGateReview(answer.content);
      if (choice.kind === 'invalid') { correction = `上次未提交：${choice.error}`; continue; }
      if (choice.kind === 'reject') {
        session.rejectAcceptance(choice.reason);
        this.recordDelivery(session);
        this.apply({ kind: 'reject', gate: 'shangshu', sha: this.state.artifact.sha, prompt: choice.reason }, {
          actor: 'human', op: 'reject', cause: `最终验收不通过，不创建 commit｜${choice.reason}`, sha: this.state.artifact.sha,
        });
        return {
          ok: true, is_final: false, phase: 'shangshu_revision_requested', run_id: this.runId, project_dir: this.projectDir,
          mode: this.mode, stage: this.state.stage, committed: false, rejected_reason: choice.reason,
          next_action: { tool: 'court_run_shangshu', arguments: { project_dir: this.projectDir, feedback: choice.reason }, instruction: '已落盘改动仍未提交。立即调用 court_run_shangshu 让尚书在候选副本中继续修改；重新落盘时会核对用户是否动过这些文件。' },
        };
      }
      return this.finishAcceptance(session);
    }
  }

  finishAcceptance(session) {
    try {
      session.confirmAcceptance({
        beforeArchive: (current) => {
          // Persist final state, journal, decisions, and delivery status before
          // the archive moves those runtime records out of .sansheng.
          this.recordDelivery(current);
          this.apply({ kind: 'approve', gate: 'shangshu', sha: this.state.artifact.sha }, {
            actor: 'human', op: 'approve', cause: `最终验收通过：本地 commit ${current.commit.commit.slice(0, 7)}，不 push`, sha: this.state.artifact.sha,
          });
        },
      });
    } catch (error) {
      this.recordDelivery(session);
      this.log('最终验收执行未完成', { phase: session.phase, error: error.message });
      return {
        ok: false, is_final: false, phase: session.phase, run_id: this.runId, project_dir: this.projectDir,
        stage: this.state.stage, reason: error.message,
        commit: session.commit?.commit ?? error.detail?.commit ?? null, committed: Boolean(session.commit?.commit),
        next_action: session.phase === DELIVERY_PHASE.commitNeedsReview
          ? '交付 commit 已产生但内容校验不一致，不能留档；请人工检查 Git 历史与工作区。'
          : { tool: 'court_confirm_acceptance', arguments: { project_dir: this.projectDir }, instruction: session.phase === DELIVERY_PHASE.archivePending ? 'commit 已成功，不要再次验收或提交。修复原因后重试本工具，只补完留档。' : 'commit 尚未成功。修复 Git 身份、钩子或分支问题后重试本工具；已落盘文件不会重复写入。' },
      };
    }
    return this.deliveryResult(session);
  }

  deliveryResult(session) {
    if (this.state.stage !== 'idle' || session?.phase !== DELIVERY_PHASE.delivered) throw new Error('交付尚未完成');
    const archiveDir = session.archive.archiveDir;
    return {
      ok: true, is_final: true, phase: 'delivered', run_id: this.runId, project_dir: this.projectDir,
      mode: this.mode, stage: this.state.stage, delivered_files: session.changes,
      commit: session.commit.commit, parent_commit: session.commit.parent, branch: session.commit.branch,
      archive_dir: archiveDir, pushed: false,
      initialized_repository: Boolean(session.commit.initialized_repository),
      journal_seq: this.journal.at(-1)?.seq, court_dir: this.courtDir,
      audit: {
        architecture: join(archiveDir, '02-arch.md'), review: join(archiveDir, '03-redteam.md'),
        approved_todo: join(archiveDir, '04-todo.json'), evidence: join(archiveDir, 'evidence'),
        decisions: join(archiveDir, 'DECISIONS.md'), journal: join(archiveDir, 'journal.jsonl'),
        archive_manifest: join(archiveDir, 'manifest.json'),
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

}
