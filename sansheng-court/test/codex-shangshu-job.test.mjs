import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readJournal } from '../src/journal.ts';
import { GreenfieldCourt } from '../codex/controller.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const courtRoot = dirname(here);
const tempBase = join(here, '.tmp');
mkdirSync(tempBase, { recursive: true });
const root = mkdtempSync(join(tempBase, 'shangshu-job-'));

const ARCH = `# 后台尚书回归方案\n\n${'该测试验证尚书后台作业与独立轮询。'.repeat(12)}\n\n优点：长任务不绑定单个 MCP 调用。\n缺点：需要轮询作业状态。\n`;
const TODO = JSON.stringify({
  schema_version: 1,
  tasks: [{
    id: 'T-001', severity: 'major', title: '后台作业',
    claim: '验证尚书后台执行与轮询', evidence: 'controller.mjs', accept: '轮询返回 acceptance_message',
  }],
}, null, 2);

function write(cwd, rel, value) {
  const full = join(cwd, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, value, 'utf8');
}

function queueElicit() {
  const answers = [];
  const elicit = async () => {
    if (answers.length === 0) throw new Error('unexpected review card');
    return answers.shift();
  };
  elicit.answers = answers;
  return elicit;
}

function setupWorker() {
  return async ({ stage, cwd }) => {
    if (stage === 'zhongshu_draft') {
      write(cwd, '02-arch.md', ARCH);
      write(cwd, '05-impl/skeleton.txt', 'skeleton\n');
    } else if (stage === 'menxia_review') {
      write(cwd, '03-redteam.md', '# red team\n');
      write(cwd, '04-todo.json', TODO);
    } else {
      throw new Error(`unexpected setup stage ${stage}`);
    }
    return { stage, lastMessage: `${stage} setup done`, stdoutPath: '', stderrPath: '' };
  };
}

async function prepareProject(name) {
  const project = join(root, name);
  mkdirSync(project, { recursive: true });
  const elicit = queueElicit();
  const make = () => new GreenfieldCourt({
    projectDir: project,
    spec: '验证尚书后台作业可立即返回 job_id，并由独立轮询工具带回最终验收报告。',
    model: 'fake', timeoutMs: 0, elicit, workerRunner: setupWorker(),
  });
  assert.equal((await make().startDraft()).phase, 'zhongshu_draft_ready');
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  assert.equal((await make().reviewZhongshu()).phase, 'zhongshu_approved');
  elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
  assert.equal((await make().runMenxia()).phase, 'menxia_approved');
  return project;
}

function createFakeCodex() {
  const script = join(root, 'fake-codex.mjs');
  writeFileSync(script, `
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const cwd = process.cwd();
if (process.env.FAKE_STARTED_FILE) writeFileSync(process.env.FAKE_STARTED_FILE, String(Date.now()), 'utf8');
if (process.env.FAKE_FAIL_CODE) {
  process.stderr.write('simulated shangshu worker failure\\n');
  process.exit(Number(process.env.FAKE_FAIL_CODE));
}
process.stdout.write(JSON.stringify({ type: 'turn.started' }) + '\\n');
const release = process.env.FAKE_RELEASE_FILE;
if (release) {
  while (!existsSync(release)) await new Promise((resolve) => setTimeout(resolve, 25));
}
if (process.env.SANSHENG_WORKER_STAGE === 'shangshu_impl') {
  mkdirSync(join(cwd, '05-impl', 'tests'), { recursive: true });
  writeFileSync(join(cwd, '05-impl', 'app.py'), 'def main():\\n    return "ok"\\n', 'utf8');
  writeFileSync(join(cwd, '05-impl', 'tests', 'test_app.py'), 'from app import main\\nassert main() == "ok"\\n', 'utf8');
  mkdirSync(join(cwd, 'evidence'), { recursive: true });
  writeFileSync(join(cwd, 'evidence', 'shangshu_impl-compile.txt'), 'fake tests passed\\nEXIT_CODE=0\\n', 'utf8');
}
process.stdout.write(JSON.stringify({
  type: 'item.completed',
  item: { type: 'agent_message', phase: 'final_answer', text: '后台尚书已完成实现与测试。' },
}) + '\\n');
process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n');
`, 'utf8');

  const wrapper = join(root, 'fake-codex.cmd');
  writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}"\r\n`, 'utf8');
  return wrapper;
}

function startServer(env) {
  const child = spawn(process.execPath, [join(courtRoot, 'codex', 'server.mjs')], {
    cwd: courtRoot,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let buffer = '';
  let stderr = '';
  const messages = [];
  const waiters = [];

  const take = (predicate, label, timeoutMs) => new Promise((resolve, reject) => {
    const waiter = { predicate, resolve, reject };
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
    waitFor(predicate, label, timeoutMs = 8000) {
      const at = messages.findIndex(predicate);
      if (at >= 0) return Promise.resolve(messages.splice(at, 1)[0]);
      return take(predicate, label, timeoutMs);
    },
    async close() {
      child.stdin.end();
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), new Promise((resolve) => setTimeout(resolve, 1000))]);
      if (child.exitCode === null) child.kill();
    },
  };
}

function resultOf(message) {
  assert.equal(message.result?.isError, undefined, message.result?.content?.[0]?.text ?? 'unexpected MCP error');
  return JSON.parse(message.result.content[0].text);
}

function call(server, id, name, args) {
  server.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
}

try {
  const fakeCodex = createFakeCodex();

  await (async () => {
    const project = await prepareProject('async-success');
    const release = join(root, 'release-success');
    const started = join(root, 'started-success');
    const server = startServer({
      CODEX_BIN: fakeCodex,
      FAKE_RELEASE_FILE: release,
      FAKE_STARTED_FILE: started,
      SANSHENG_STAGE_TIMEOUT_MS: '',
    });
    try {
      server.send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shangshu-job-test', version: '1' } },
      });
      await server.waitFor((message) => message.id === 1, 'initialize');

      const launchedAt = Date.now();
      call(server, 10, 'court_run_shangshu', { project_dir: project });
      const startedResponse = resultOf(await server.waitFor((message) => message.id === 10, '后台作业启动返回', 5000));
      assert.ok(Date.now() - launchedAt < 4000, 'court_run_shangshu 必须先返回，不能等待被阻塞的 worker');
      assert.equal(startedResponse.ok, true);
      assert.equal(startedResponse.phase, 'shangshu_running');
      assert.equal(startedResponse.status, 'running');
      assert.match(startedResponse.job_id, /^shangshu-/u);
      assert.equal(startedResponse.next_action.tool, 'court_poll_shangshu');
      assert.equal(startedResponse.next_action.arguments.job_id, startedResponse.job_id);

      for (let attempt = 0; attempt < 40 && !existsSync(started); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(existsSync(started), true, '后台 worker 应在 court_run_shangshu 返回后独立启动');

      call(server, 11, 'court_poll_shangshu', {
        project_dir: project, job_id: startedResponse.job_id, wait_seconds: 0,
      });
      const running = resultOf(await server.waitFor((message) => message.id === 11, '运行中轮询返回'));
      assert.equal(running.ok, true);
      assert.equal(running.phase, 'shangshu_running');
      assert.equal(running.job_id, startedResponse.job_id);
      assert.ok(Array.isArray(running.recent_progress) && running.recent_progress.length > 0);
      assert.equal(running.next_action.tool, 'court_poll_shangshu');

      call(server, 12, 'court_run_shangshu', { project_dir: project });
      const reused = resultOf(await server.waitFor((message) => message.id === 12, '重复启动复用返回'));
      assert.equal(reused.phase, 'shangshu_running');
      assert.equal(reused.job_id, startedResponse.job_id);
      assert.equal(reused.reused, true, '同一项目运行中不得启动第二个尚书作业');

      writeFileSync(release, 'go\n', 'utf8');
      call(server, 13, 'court_poll_shangshu', {
        project_dir: project, job_id: startedResponse.job_id, wait_seconds: 5,
      });
      const finished = resultOf(await server.waitFor((message) => message.id === 13, '作业完成轮询返回', 10000));
      assert.equal(finished.ok, true);
      assert.equal(finished.phase, 'shangshu_acceptance_ready');
      assert.match(finished.acceptance_message, /EXIT_CODE=0/u);
      assert.equal(finished.next_action.tool, 'court_review_shangshu');

      call(server, 14, 'court_status', { project_dir: project });
      const status = resultOf(await server.waitFor((message) => message.id === 14, 'court_status 返回'));
      assert.equal(status.state.stage, 'shangshu_gate');
      assert.equal(status.shangshu_job.status, 'completed');
      assert.equal(status.shangshu_job.job_id, startedResponse.job_id);
    } finally {
      await server.close();
    }
  })();

  await (async () => {
    const project = await prepareProject('async-failure');
    const server = startServer({ CODEX_BIN: fakeCodex, FAKE_FAIL_CODE: '23', SANSHENG_STAGE_TIMEOUT_MS: '' });
    try {
      server.send({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'shangshu-job-failure-test', version: '1' } },
      });
      await server.waitFor((message) => message.id === 1, 'initialize');
      call(server, 20, 'court_run_shangshu', { project_dir: project });
      const started = resultOf(await server.waitFor((message) => message.id === 20, '失败作业启动返回'));
      assert.equal(started.phase, 'shangshu_running');

      call(server, 21, 'court_poll_shangshu', {
        project_dir: project, job_id: started.job_id, wait_seconds: 5,
      });
      const failed = resultOf(await server.waitFor((message) => message.id === 21, '失败作业轮询返回', 10000));
      assert.equal(failed.ok, false);
      assert.equal(failed.phase, 'shangshu_failed');
      assert.match(failed.reason, /退出码 23/u);
      assert.equal(failed.job_id, started.job_id);
      assert.equal(typeof failed.next_action, 'string');

      const journal = readJournal(join(project, '.sansheng')).lines;
      assert.equal(journal.at(-1).event.kind, 'stage_failed');
      assert.match(journal.at(-1).cause, /退出码 23/u);
    } finally {
      await server.close();
    }
  })();

  console.log('  ✔ court_run_shangshu 立即返回后台 job，独立轮询可取到最终验收报告');
  console.log('  ✔ 运行中重复启动复用同一 job，失败作业落账为 shangshu_failed');
  console.log('Codex Shangshu background job: 2/2 passed');
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
  try {
    if (existsSync(tempBase) && readdirSync(tempBase).length === 0) rmSync(tempBase, { recursive: true, force: true });
  } catch { /* temp only */ }
}
