import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assert, summary, test } from './harness.mjs';
import { GreenfieldCourt } from '../codex/controller.mjs';
import { loadState, readJournal } from '../src/journal.ts';
import { DEFAULT_BUDGET } from '../src/machine.ts';

const here = dirname(fileURLToPath(import.meta.url));
const courtRoot = dirname(here);
const tempBase = join(here, '.tmp');
mkdirSync(tempBase, { recursive: true });
const root = mkdtempSync(join(tempBase, 'menxia-cancel-'));

const ARCH = `# 门下取消回归方案\n\n${'该方案用于验证逐条人工卡片取消与再次调用恢复。'.repeat(12)}\n\n优点：取消立即返回。\n缺点：需要显式恢复。\n`;
const TODO = JSON.stringify({
  schema_version: 1,
  tasks: [
    {
      id: 'T-001', severity: 'major', title: '第一条待审', claim: '检查取消不自动重开',
      evidence: 'controller.mjs', accept: '取消后本轮立即返回',
    },
    {
      id: 'T-002', severity: 'minor', title: '第二条待审', claim: '检查恢复推进剩余任务',
      evidence: 'controller.mjs', accept: '再次调用可完成剩余裁决',
    },
  ],
}, null, 2);

function write(cwd, rel, value) {
  const full = join(cwd, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, value, 'utf8');
}

function queueElicit() {
  const answers = [];
  const cards = [];
  const elicit = async (params) => {
    cards.push(params);
    if (answers.length === 0) throw new Error(`unexpected review card: ${params.message}`);
    return answers.shift();
  };
  elicit.answers = answers;
  elicit.cards = cards;
  return elicit;
}

function fakeWorker() {
  return async ({ stage, cwd }) => {
    if (stage === 'zhongshu_draft') {
      write(cwd, '02-arch.md', ARCH);
      write(cwd, '05-impl/skeleton.txt', 'skeleton\n');
    } else if (stage === 'menxia_review') {
      write(cwd, '03-redteam.md', '# red team\n');
      write(cwd, '04-todo.json', TODO);
    } else {
      throw new Error(`unexpected stage ${stage}`);
    }
    return { stage, lastMessage: `${stage} fake completed`, stdoutPath: '', stderrPath: '' };
  };
}

async function prepareProject(name) {
  const project = join(root, name);
  const elicit = queueElicit();
  const make = () => new GreenfieldCourt({
    projectDir: project,
    spec: '验证门下逐条卡取消立即返回，并允许用户再次明确调用后恢复全部待决任务。',
    model: 'fake',
    timeoutMs: 1000,
    elicit,
    workerRunner: fakeWorker(),
  });
  const draft = await make().startDraft();
  assert.equal(draft.phase, 'zhongshu_draft_ready');
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const approved = await make().reviewZhongshu();
  assert.equal(approved.phase, 'zhongshu_approved');
  elicit.cards.length = 0;
  return { project, elicit, make };
}

function startServer(cwd) {
  const child = spawn(process.execPath, [join(courtRoot, 'codex', 'server.mjs')], {
    cwd,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderr = '';
  const messages = [];
  const waiters = [];
  const take = (predicate, label, timeoutMs) => new Promise((resolve, reject) => {
    const index = messages.findIndex(predicate);
    if (index >= 0) {
      const [message] = messages.splice(index, 1);
      resolve(message);
      return;
    }
    const waiter = { predicate, label, resolve, reject };
    waiter.timer = setTimeout(() => {
      const at = waiters.indexOf(waiter);
      if (at >= 0) waiters.splice(at, 1);
      reject(new Error(`${label} 超时；stderr=${stderr}`));
    }, timeoutMs);
    waiters.push(waiter);
  });
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    for (;;) {
      const at = buffer.indexOf('\n');
      if (at < 0) break;
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const waiterIndex = waiters.findIndex((waiter) => waiter.predicate(message));
      if (waiterIndex >= 0) {
        const [waiter] = waiters.splice(waiterIndex, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(message);
      } else {
        messages.push(message);
      }
    }
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
  return {
    send,
    waitFor: (predicate, label, timeoutMs = 8000) => take(predicate, label, timeoutMs),
    stderr: () => stderr,
    async close() {
      child.stdin.end();
      await Promise.race([
        once(child, 'exit'),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      if (child.exitCode === null) child.kill();
    },
  };
}

try {
  await test('逐条卡取消立即返回、保留 pending，显式重入后缺理由留在本条并显示原因', async () => {
    const { project, elicit, make } = await prepareProject('controller');
    elicit.answers.push({ action: 'cancel' });
    const cancelled = await make().runMenxia();
    assert.equal(cancelled.ok, false);
    assert.equal(cancelled.phase, 'menxia_review_cancelled');
    assert.equal(cancelled.stage, 'menxia_per_task');
    assert.equal(cancelled.task_id, 'T-001');
    assert.deepEqual(cancelled.pending_tasks, ['T-001', 'T-002']);
    assert.equal(typeof cancelled.next_action, 'string');
    assert.equal(elicit.cards.length, 1, '取消后不得为同一任务再次发卡');
    assert.match(elicit.cards[0].message, /T-001/u);

    const courtDir = join(project, '.sansheng');
    const journal = readJournal(courtDir).lines;
    const cancelEvent = journal.at(-1);
    assert.equal(cancelEvent.event.kind, 'gate_cancelled');
    assert.match(cancelEvent.cause, /T-001/u);
    let state = loadState(courtDir, DEFAULT_BUDGET).state;
    assert.equal(state.stage, 'menxia_per_task');
    assert.deepEqual(state.tasks, { 'T-001': 'pending', 'T-002': 'pending' });
    assert.equal(journal.some((line) => line.event?.kind === 'per_task'), false);

    const resumed = queueElicit();
    resumed.answers.push(
      { action: 'accept', content: { decision: '驳回，这条不成立', reason: '   ' } },
      { action: 'accept', content: { decision: '照改，交给尚书省' } },
      { action: 'accept', content: { decision: '接受风险，这次不改', reason: '' } },
      { action: 'accept', content: { decision: '接受风险，这次不改', reason: '已确认接口兼容风险可控' } },
    );
    const nextCourt = new GreenfieldCourt({
      projectDir: project,
      spec: '恢复执行剩余门下任务',
      model: 'fake',
      timeoutMs: 1000,
      elicit: resumed,
      workerRunner: fakeWorker(),
    });
    const completed = await nextCourt.runMenxia();
    assert.equal(completed.ok, true);
    assert.equal(completed.phase, 'menxia_approved');
    assert.equal(completed.stage, 'menxia_per_task');
    assert.deepEqual(completed.task_decisions, { 'T-001': 'approved', 'T-002': 'accepted_risk' });
    assert.equal(resumed.cards.length, 4);
    assert.match(resumed.cards[0].message, /T-001/u);
    assert.match(resumed.cards[1].message, /T-001/u);
    assert.match(resumed.cards[1].message, /必须填写理由/u);
    assert.match(resumed.cards[2].message, /T-002/u);
    assert.match(resumed.cards[3].message, /T-002/u);
    assert.match(resumed.cards[3].message, /必须填写理由/u);
    state = loadState(courtDir, DEFAULT_BUDGET).state;
    assert.deepEqual(state.tasks, { 'T-001': 'approved', 'T-002': 'accepted_risk' });
  });

  await test('MCP court_run_menxia 取消后立即 tools/call 返回，再次调用可恢复并完成', async () => {
    const { project, elicit, make } = await prepareProject('mcp');
    elicit.answers.push({ action: 'cancel' });
    const prepared = await make().runMenxia();
    assert.equal(prepared.phase, 'menxia_review_cancelled');
    assert.equal(elicit.cards.length, 1);

    const server = startServer(courtRoot);
    try {
      server.send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'menxia-cancel-test', version: '1' } },
      });
      await server.waitFor((message) => message.id === 1, 'initialize');

      server.send({
        jsonrpc: '2.0', id: 10, method: 'tools/call',
        params: { name: 'court_run_menxia', arguments: { project_dir: project } },
      });
      const firstQuestion = await server.waitFor(
        (message) => typeof message.id === 'string' && message.method === 'elicitation/create',
        '首次逐条审卡片',
      );
      assert.match(firstQuestion.params.message, /T-001/u);
      server.send({ jsonrpc: '2.0', id: firstQuestion.id, result: { action: 'cancel' } });

      const firstResponse = await server.waitFor((message) => message.id === 10, '取消后的 tools/call 返回');
      const cancelled = JSON.parse(firstResponse.result.content[0].text);
      assert.equal(firstResponse.result.isError, undefined);
      assert.equal(cancelled.ok, false);
      assert.equal(cancelled.phase, 'menxia_review_cancelled');
      assert.equal(cancelled.stage, 'menxia_per_task');
      assert.equal(cancelled.task_id, 'T-001');
      assert.deepEqual(cancelled.pending_tasks, ['T-001', 'T-002']);
      assert.equal(typeof cancelled.next_action, 'string');

      const extra = await server.waitFor(
        (message) => typeof message.id === 'string' && message.method === 'elicitation/create',
        '错误地自动重开第二张卡',
        200,
      ).then(() => true, () => false);
      assert.equal(extra, false, '取消后同一调用不得继续弹出同一任务的卡片');

      const courtDir = join(project, '.sansheng');
      const cancelEvent = readJournal(courtDir).lines.at(-1);
      assert.equal(cancelEvent.event.kind, 'gate_cancelled');
      assert.match(cancelEvent.cause, /T-001/u);
      const afterCancel = loadState(courtDir, DEFAULT_BUDGET).state;
      assert.deepEqual(afterCancel.tasks, { 'T-001': 'pending', 'T-002': 'pending' });

      server.send({
        jsonrpc: '2.0', id: 11, method: 'tools/call',
        params: { name: 'court_run_menxia', arguments: { project_dir: project } },
      });
      const resumedT1 = await server.waitFor(
        (message) => typeof message.id === 'string' && message.method === 'elicitation/create',
        '恢复后的 T-001 卡片',
      );
      assert.match(resumedT1.params.message, /T-001/u);
      server.send({ jsonrpc: '2.0', id: resumedT1.id, result: { action: 'accept', content: { decision: '照改，交给尚书省' } } });
      const resumedT2 = await server.waitFor(
        (message) => typeof message.id === 'string' && message.method === 'elicitation/create',
        '恢复后的 T-002 卡片',
      );
      assert.match(resumedT2.params.message, /T-002/u);
      server.send({
        jsonrpc: '2.0', id: resumedT2.id,
        result: { action: 'accept', content: { decision: '接受风险，这次不改', reason: '已知风险可接受' } },
      });
      const secondResponse = await server.waitFor((message) => message.id === 11, '恢复后的 tools/call 返回');
      const completed = JSON.parse(secondResponse.result.content[0].text);
      assert.equal(completed.ok, true);
      assert.equal(completed.phase, 'menxia_approved');
      assert.deepEqual(completed.task_decisions, { 'T-001': 'approved', 'T-002': 'accepted_risk' });

      const finalState = loadState(courtDir, DEFAULT_BUDGET).state;
      assert.deepEqual(finalState.tasks, { 'T-001': 'approved', 'T-002': 'accepted_risk' });
    } finally {
      await server.close();
    }
  });
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
  try {
    if (existsSync(tempBase) && readdirSync(tempBase).length === 0) rmSync(tempBase, { recursive: true, force: true });
  } catch { /* temp only */ }
}

summary('Codex Menxia cancellation');
