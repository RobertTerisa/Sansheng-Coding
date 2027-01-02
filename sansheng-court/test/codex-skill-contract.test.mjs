import { spawn } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assert, summary, test } from './harness.mjs';
import { GreenfieldCourt } from '../codex/controller.mjs';
import { DELIVERY_PHASE, DeliveryError, DeliverySession } from '../codex/delivery.mjs';
import { CODEX_SKILL_RELATIVE_PATH } from '../codex/skill-install.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const courtRoot = dirname(here);
const tempBase = join(here, '.tmp');
mkdirSync(tempBase, { recursive: true });
const root = mkdtempSync(join(tempBase, 'skill-contract-'));
const skillText = readFileSync(join(courtRoot, CODEX_SKILL_RELATIVE_PATH), 'utf8');

const ARCH = `# 技能契约回归方案\n\n${'该测试用真实控制器返回形状检查失败停止边界。'.repeat(12)}\n\n优点：边界清楚。\n缺点：需要长期保持文档一致。\n`;
const TODO = JSON.stringify({
  schema_version: 1,
  tasks: [{
    id: 'T-001', severity: 'major', title: '合同测试', claim: '验证技能停止条件',
    evidence: 'controller.mjs', accept: '失败不自动重试',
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

function fakeWorker() {
  return async ({ stage, cwd }) => {
    if (stage === 'zhongshu_draft') {
      write(cwd, '02-arch.md', ARCH);
      write(cwd, '05-impl/change-boundary.md', '# proposed interfaces\n');
    } else if (stage === 'menxia_review') {
      write(cwd, '03-redteam.md', '# red team\n');
      write(cwd, '04-todo.json', TODO);
    } else if (stage === 'shangshu_impl') {
      rmSync(join(cwd, '05-impl', 'change-boundary.md'), { force: true });
      write(cwd, '05-impl/app.py', 'def main():\n    return "ok"\n');
      write(cwd, '05-impl/tests/test_app.py', 'from app import main\nassert main() == "ok"\n');
      write(cwd, '05-impl/README.md', '# contract fixture\n');
      write(cwd, 'evidence/shangshu_impl-compile.txt', 'contract fake test\nEXIT_CODE=0\n');
    } else {
      throw new Error(`unexpected stage ${stage}`);
    }
    return { stage, lastMessage: `${stage} fake completed`, stdoutPath: '', stderrPath: '' };
  };
}

function section(start, end) {
  const from = skillText.indexOf(start);
  assert.ok(from >= 0, `技能缺少章节：${start}`);
  const to = end ? skillText.indexOf(end, from + start.length) : -1;
  assert.ok(!end || to > from, `技能章节缺少结束标记：${end}`);
  return skillText.slice(from, to < 0 ? undefined : to);
}

function tableRows(text, firstCellPattern) {
  return text.split(/\r?\n/u)
    .filter((line) => firstCellPattern.test(line))
    .map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim()));
}

function listTools() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(courtRoot, 'codex', 'server.mjs')], {
      cwd: courtRoot, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`tools/list 超时：${stderr}`));
    }, 8000);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        }
        if (message.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          child.kill();
          resolve(message.result.tools);
        }
      }
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-contract-test', version: '1' } },
    })}\n`);
  });
}

function skillDecision(result) {
  if (result?.isError === true) return 'stop';
  if (result?.ok !== true) return 'stop';
  if (['landing_failed', 'commit_failed', 'commit_needs_review', 'archive_pending'].includes(result.phase)
    || /_(?:failed|cancelled)$/u.test(result.phase ?? '')) return 'stop';
  if (typeof result.next_action === 'string' || result.next_action === null || typeof result.next_action !== 'object') return 'stop';
  return typeof result.next_action.tool === 'string' ? 'continue' : 'stop';
}

try {
  await test('失败停止规则覆盖控制器真实 landing/commit/archive 返回，正常对象动作仍可继续', async () => {
    for (const token of ['isError: true', 'ok: false', 'shangshu_failed', 'landing_failed', 'commit_failed', 'commit_needs_review', 'archive_pending', 'committed', 'commit', 'landed_files', '不自动重试']) {
      assert.ok(skillText.includes(token), `技能必须明确处理 ${token}`);
    }

    const project = join(root, 'failure-shapes');
    const elicit = queueElicit();
    const make = () => new GreenfieldCourt({
      projectDir: project, spec: '用真实控制器返回形状验证技能遇到失败时不执行对象型 next_action 并报告事实。',
      model: 'fake', timeoutMs: 1000, elicit, workerRunner: fakeWorker(),
    });
    const draft = await make().startDraft();
    assert.equal(draft.phase, 'zhongshu_draft_ready');
    elicit.answers.push({ action: 'accept', content: { agree: true } });
    assert.equal((await make().reviewZhongshu()).phase, 'zhongshu_approved');
    elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
    assert.equal((await make().runMenxia()).phase, 'menxia_approved');
    const ready = await make().runShangshu();
    assert.equal(ready.ok, true);
    assert.equal(ready.phase, 'shangshu_acceptance_ready');
    assert.equal(skillDecision(ready), 'continue', '正常 ok:true 对象动作必须可继续');

    const landingCourt = make();
    landingCourt.elicit = async () => ({ action: 'accept', content: { agree: true } });
    landingCourt.prepareDeliverySession = () => ({
      confirmLanding() { throw new Error('模拟落盘失败：磁盘空间不足'); },
    });
    const landingFailed = await landingCourt.reviewShangshu();
    assert.equal(landingFailed.ok, false);
    assert.equal(landingFailed.phase, 'landing_failed');
    assert.equal(typeof landingFailed.next_action, 'object');
    assert.equal(skillDecision(landingFailed), 'stop');

    const newSession = (court, adapters) => {
      const session = new DeliverySession({
        projectDir: project,
        courtDir: court.courtDir,
        runId: court.runId,
        artifactSha: court.state.artifact.sha,
        candidateDir: join(court.courtDir, 'delivery-candidates', 'fake'),
        changes: [{ kind: 'add', path: 'app.txt' }],
        commitPaths: ['app.txt'],
        initializeRepository: true,
        adapters,
      });
      session.phase = DELIVERY_PHASE.landedPendingAcceptance;
      return session;
    };

    const commitCourt = make();
    commitCourt.loadExisting();
    const commitFailed = commitCourt.finishAcceptance(newSession(commitCourt, {
      commit() { throw new Error('模拟 Git 用户身份缺失'); },
    }));
    assert.equal(commitFailed.ok, false);
    assert.equal(commitFailed.phase, 'commit_failed');
    assert.equal(commitFailed.committed, false);
    assert.equal(typeof commitFailed.next_action, 'object');
    assert.equal(skillDecision(commitFailed), 'stop');

    const archiveCourt = make();
    archiveCourt.loadExisting();
    const commit = 'a'.repeat(40);
    const archivePending = archiveCourt.finishAcceptance(newSession(archiveCourt, {
      commit() { return { commit, branch: 'main' }; },
      archive() { throw new Error('模拟留档目录不可写'); },
    }));
    assert.equal(archivePending.ok, false);
    assert.equal(archivePending.phase, 'archive_pending');
    assert.equal(archivePending.committed, true);
    assert.equal(archivePending.commit, commit);
    assert.equal(typeof archivePending.next_action, 'object');
    assert.equal(skillDecision(archivePending), 'stop');

    const reviewCourt = make();
    reviewCourt.loadExisting();
    const reviewCommit = 'b'.repeat(40);
    const commitNeedsReview = reviewCourt.finishAcceptance(newSession(reviewCourt, {
      commit() {
        throw new DeliveryError('COMMIT_REVIEW_FAILED', '模拟 commit 后内容校验不一致', {
          commit: reviewCommit, branch: 'main',
        });
      },
    }));
    assert.equal(commitNeedsReview.ok, false);
    assert.equal(commitNeedsReview.phase, 'commit_needs_review');
    assert.equal(commitNeedsReview.committed, true);
    assert.equal(commitNeedsReview.commit, reviewCommit);
    assert.equal(typeof commitNeedsReview.next_action, 'string');
    assert.equal(skillDecision(commitNeedsReview), 'stop');
  });

  await test('状态恢复表覆盖八个状态，绿地与 Git 根契约覆盖六类目标', () => {
    const statusText = section('## 只读状态与恢复动作', '## 用成功结果推进');
    assert.match(statusText, /未获得恢复指令不调用工具/u);
    const rows = tableRows(statusText, /^\| `(?:state\.stage|delivery\.phase)=/u);
    const byState = new Map(rows.map((cells) => {
      const state = cells[0].match(/`(?:state\.stage|delivery\.phase)=([^`]+)`/u)?.[1];
      assert.ok(state);
      return [state, cells];
    }));
    const expected = {
      zhongshu_gate: ['否', 'court_review_zhongshu'],
      menxia_per_task: ['否', 'court_run_menxia'],
      shangshu_impl: ['否', 'court_run_shangshu'],
      shangshu_gate: ['否', 'court_review_shangshu'],
      landed_pending_acceptance: ['否', 'court_confirm_acceptance'],
      commit_failed: ['否', 'court_confirm_acceptance'],
      archive_pending: ['否', 'court_confirm_acceptance'],
      delivered: ['是', '无 Court 恢复动作'],
    };
    assert.deepEqual([...byState.keys()].sort(), Object.keys(expected).sort());
    for (const [state, [ended, action]] of Object.entries(expected)) {
      const cells = byState.get(state);
      assert.equal(cells.length, 4, `${state} 必须有事实、是否结束、动作、前置条件四列`);
      assert.ok(cells[0].length > 0);
      assert.ok(cells[1].includes(ended), `${state} 是否结束字段错误`);
      assert.ok(cells[2].includes(action), `${state} 恢复动作错误`);
      assert.ok(cells[3].length > 0, `${state} 缺少前置条件`);
    }
    assert.match(statusText, /commit_needs_review/u);

    const fixtureRoot = join(root, 'target-cases');
    mkdirSync(join(fixtureRoot, 'empty'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'only-git', '.git'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'only-court', '.sansheng'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'non-git'), { recursive: true });
    writeFileSync(join(fixtureRoot, 'non-git', 'README.md'), '# not git\n');
    mkdirSync(join(fixtureRoot, 'repo', '.git'), { recursive: true });
    mkdirSync(join(fixtureRoot, 'repo', 'packages', 'child'), { recursive: true });
    assert.equal(existsSync(join(fixtureRoot, 'missing')), false);
    assert.deepEqual(readdirSync(join(fixtureRoot, 'empty')), []);
    assert.deepEqual(readdirSync(join(fixtureRoot, 'only-git')), ['.git']);
    assert.deepEqual(readdirSync(join(fixtureRoot, 'only-court')), ['.sansheng']);
    assert.deepEqual(readdirSync(join(fixtureRoot, 'non-git')), ['README.md']);
    assert.ok(existsSync(join(fixtureRoot, 'repo', '.git')));
    assert.ok(existsSync(join(fixtureRoot, 'repo', 'packages', 'child')));

    const openingText = section('## 开卷前确定目标与参数', '## 只读状态与恢复动作');
    for (const fact of [
      '目录不存在', '普通空目录', '只有 `.git`', '只有 `.sansheng`',
      '非 Git 且含其他文件', '目标位于 Git 仓库子目录', '非空 Git 仓库根且无卷宗',
    ]) {
      assert.ok(openingText.includes(`| ${fact}`), `绿地/Git 根契约缺少：${fact}`);
    }
    assert.match(openingText, /取得包含它的 Git 工作树根作为候选 `project_dir`/u);
    assert.match(openingText, /确认前不调用草稿工具/u);
    assert.match(openingText, /说明修改已有项目要求 Git 仓库根，并停下/u);
    assert.match(openingText, /除 `\.git`\/`\.sansheng` 外没有条目/u);
  });

  await test('模型整次交付偏好与九个真实工具 schema 的参数白名单一致', async () => {
    assert.match(skillText, /整次交付偏好/u);
    assert.match(skillText, /同一个原始值/u);
    assert.match(skillText, /轮询 `court_poll_shangshu`、最终验收 `court_confirm_acceptance` 和只读 `court_status` 永远不带 `model`/u);

    const modelText = section('## 模型偏好与逐工具参数', '## 人工门禁与交付边界');
    const rows = tableRows(modelText, /^\| `court_/u);
    const documented = new Map(rows.map((cells) => [
      cells[0].match(/`([^`]+)`/u)[1],
      [...cells[1].matchAll(/`([^`]+)`/g)].map((match) => match[1]),
    ]));
    const expected = {
      court_draft_greenfield: ['project_dir', 'spec', 'model'],
      court_draft_existing: ['project_dir', 'spec', 'whitelist', 'model'],
      court_review_zhongshu: ['project_dir', 'model'],
      court_run_menxia: ['project_dir', 'model'],
      court_run_shangshu: ['project_dir', 'feedback', 'model'],
      court_poll_shangshu: ['project_dir', 'job_id', 'wait_seconds'],
      court_review_shangshu: ['project_dir', 'model'],
      court_confirm_acceptance: ['project_dir'],
      court_status: ['project_dir'],
    };
    assert.deepEqual([...documented.keys()].sort(), Object.keys(expected).sort());

    const tools = await listTools();
    const schemas = new Map(tools.map((tool) => [tool.name, tool.inputSchema]));
    for (const [name, properties] of Object.entries(expected)) {
      assert.deepEqual([...documented.get(name)].sort(), [...properties].sort(), `${name} 文档参数与预期不一致`);
      const schema = schemas.get(name);
      assert.ok(schema, `真实工具清单缺少 ${name}`);
      assert.deepEqual(Object.keys(schema.properties).sort(), [...properties].sort(), `${name} 文档参数与 schema 不一致`);
      assert.equal(schema.additionalProperties, false);
    }

    const buildArgs = (tool, nextArguments, explicitModel) => {
      const allowed = new Set(documented.get(tool));
      const args = { ...nextArguments };
      if (explicitModel !== undefined && allowed.has('model')) args.model = explicitModel;
      return args;
    };
    const validate = (tool, args) => {
      const schema = schemas.get(tool);
      for (const key of Object.keys(args)) assert.ok(key in schema.properties, `${tool} 不得发送 ${key}`);
      for (const key of schema.required) assert.ok(key in args, `${tool} 缺少 ${key}`);
    };

    const projectDir = 'D:\\work\\sample';
    const successfulPath = [
      ['court_review_zhongshu', { project_dir: projectDir }],
      ['court_run_menxia', { project_dir: projectDir }],
      ['court_run_shangshu', { project_dir: projectDir }],
      ['court_run_shangshu', { project_dir: projectDir, feedback: '按验收意见返工' }],
      ['court_poll_shangshu', { project_dir: projectDir, job_id: 'shangshu-job-1' }],
      ['court_poll_shangshu', { project_dir: projectDir, job_id: 'shangshu-job-1', wait_seconds: 15 }],
      ['court_review_shangshu', { project_dir: projectDir }],
      ['court_confirm_acceptance', { project_dir: projectDir }],
      ['court_status', { project_dir: projectDir }],
    ];
    for (const explicitModel of [undefined, 'gpt-5-codex']) {
      for (const [tool, nextArguments] of successfulPath) {
        const args = buildArgs(tool, nextArguments, explicitModel);
        validate(tool, args);
        if (tool === 'court_poll_shangshu' || tool === 'court_confirm_acceptance' || tool === 'court_status') {
          assert.equal('model' in args, false, `${tool} 永远不带 model`);
        } else if (explicitModel === undefined) {
          assert.equal('model' in args, false, `${tool} 未指定时省略 model`);
        } else {
          assert.equal(args.model, explicitModel, `${tool} 应沿用同一个明确模型`);
        }
      }
    }
  });
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
  try {
    if (existsSync(tempBase) && readdirSync(tempBase).length === 0) rmSync(tempBase, { recursive: true, force: true });
  } catch { /* temp only */ }
}

summary('Codex skill contract');
