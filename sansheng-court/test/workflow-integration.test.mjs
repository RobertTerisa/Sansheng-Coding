import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assert, summary, test } from './harness.mjs';
import { GreenfieldCourt } from '../codex/controller.mjs';
import { ARCHIVE_RUNTIME_ENTRIES, ARCHIVE_TRANSIENT_ENTRIES, DeliveryError } from '../codex/delivery.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const tempBase = join(here, '.tmp');
const roots = [];

function tempProject(name) {
  mkdirSync(tempBase, { recursive: true });
  const root = join(mkdtempSync(join(tempBase, 'workflow-')), name);
  roots.push(dirname(root));
  mkdirSync(root, { recursive: true });
  return root;
}

function write(root, rel, value) {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, value, 'utf8');
}

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${(result.stderr || result.stdout || '').trim()}`);
  return result.stdout.trim();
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

const ARCH = `# 改动方案\n\n${'现有项目边界、兼容性与验证策略说明。'.repeat(15)}\n\n优点：改动集中。\n缺点：需要回归调用方。\n`;
const TODO = JSON.stringify({
  schema_version: 1,
  tasks: [{ id: 'P1-change', severity: 'major', title: 'P1 落实改动', claim: '按方案修改并验证', evidence: 'repo/src/app.txt', accept: '运行测试并返回 0' }],
}, null, 2);

function fakeWorker({ existing, onStage, onShangshu }) {
  return async ({ stage, cwd, feedback }) => {
    onStage?.(stage, cwd, feedback);
    if (stage === 'zhongshu_draft') {
      if (existing) {
        assert.ok(existsSync(join(cwd, 'repo', 'src', 'app.txt')));
        assert.ok(existsSync(join(cwd, 'PROJECT-SNAPSHOT.json')));
        assert.equal(existsSync(join(cwd, 'repo', 'secret.env')), false);
      }
      write(cwd, '02-arch.md', ARCH);
      write(cwd, '05-impl/change-boundary.md', '# proposed interfaces\n');
    } else if (stage === 'menxia_review') {
      if (existing) assert.ok(existsSync(join(cwd, 'repo', 'src', 'app.txt')));
      write(cwd, '03-redteam.md', '# red team\n');
      write(cwd, '04-todo.json', TODO);
    } else if (stage === 'shangshu_impl') {
      onShangshu?.(cwd, feedback);
      write(cwd, 'evidence/shangshu_impl-compile.txt', 'tests 1 passed\nEXIT_CODE=0\n');
    } else {
      throw new Error(`unexpected stage ${stage}`);
    }
    return { stage, lastMessage: `${stage} fake completed`, stdoutPath: '', stderrPath: '' };
  };
}

function assertRuntimeOnlyArchive(project, delivered, expectedChanges) {
  const short = delivered.commit.slice(0, 7);
  const archiveDir = join(project, '.sansheng', short);
  assert.equal(delivered.archive_dir, archiveDir);
  const manifest = JSON.parse(readFileSync(join(archiveDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema_version, 3);
  assert.equal(manifest.commit, delivered.commit);
  assert.equal(manifest.short_commit, short);
  assert.deepEqual(manifest.changes.map((change) => [change.path, change.kind]), expectedChanges);
  assert.deepEqual([...manifest.records.entries].sort(), [...ARCHIVE_RUNTIME_ENTRIES].sort());
  for (const rel of [
    '01-spec.md', '02-arch.md', '03-redteam.md', '04-todo.json', 'DECISIONS.md',
    'journal.jsonl', 'state.json', 'run-config.json', 'delivery.json',
    'evidence/shangshu_impl-compile.txt', 'logs/progress.jsonl',
  ]) {
    assert.equal(existsSync(join(archiveDir, ...rel.split('/'))), true, `运行时记录应移入留档：${rel}`);
  }
  assert.ok(readdirSync(join(archiveDir, 'snapshots')).length > 0, 'WAL 快照应随运行时记录留档');
  const archivedState = JSON.parse(readFileSync(join(archiveDir, 'state.json'), 'utf8'));
  assert.equal(archivedState.stage, 'idle');
  const archivedDelivery = JSON.parse(readFileSync(join(archiveDir, 'delivery.json'), 'utf8'));
  assert.equal(archivedDelivery.phase, 'delivered');
  assert.equal(archivedDelivery.archive_dir, archiveDir);
  const journalLines = readFileSync(join(archiveDir, 'journal.jsonl'), 'utf8').trim().split(/\r?\n/u).map((line) => JSON.parse(line));
  assert.equal(journalLines.filter((line) => line.event).at(-1).event.kind, 'approve');
  assert.match(readFileSync(join(archiveDir, 'DECISIONS.md'), 'utf8'), /最终验收通过|交付 ✅/u);
  assert.equal(delivered.audit.architecture, join(archiveDir, '02-arch.md'));
  assert.equal(delivered.audit.journal, join(archiveDir, 'journal.jsonl'));
  assert.equal(delivered.audit.evidence, join(archiveDir, 'evidence'));
  assert.equal(delivered.audit.archive_manifest, join(archiveDir, 'manifest.json'));
  for (const rel of ['snapshot', 'before', 'after', '.git', 'src', 'tests', 'app.py', 'README.md', 'secret.env', 'user-staged.txt', 'project-snapshots', 'candidates', 'delivery-candidates', '.runs', '05-impl']) {
    assert.equal(existsSync(join(archiveDir, rel)), false, `仓库文件或工作副本不应进入留档：${rel}`);
  }
  assert.equal(manifest.records.included_count, manifest.records.files.length);
  assert.equal(manifest.records.included_bytes, manifest.records.files.reduce((sum, file) => sum + (file.bytes ?? 0), 0));
  assert.equal(manifest.records.files.some((file) => /^(?:src|tests|app\.py|README\.md|secret\.env|user-staged\.txt|\.git)(?:\/|$)/u.test(file.path) || file.path.startsWith('snapshot/')), false, '清单只登记运行时记录');
  for (const name of [...ARCHIVE_RUNTIME_ENTRIES, ...ARCHIVE_TRANSIENT_ENTRIES]) {
    assert.equal(existsSync(join(project, '.sansheng', name)), false, `.sansheng 中已归档或临时的记录应删除：${name}`);
  }
  assert.deepEqual(readdirSync(join(project, '.sansheng')).sort(), [short], '.sansheng 只保留留档目录');
  return manifest;
}

await test('已有项目完整流程：快照→三省→确定落盘不提交→最终验收提交并留档', async () => {
  const project = tempProject('existing');
  git(project, ['init', '-q', '-b', 'feature-flow']);
  git(project, ['config', 'user.name', 'Flow Test']);
  git(project, ['config', 'user.email', 'flow@example.invalid']);
  write(project, 'src/app.txt', 'version 0\n');
  write(project, 'README.md', '# existing\n');
  write(project, 'secret.env', 'TOKEN=hidden\n');
  write(project, 'user-staged.txt', 'base\n');
  git(project, ['add', '--', 'src/app.txt', 'README.md', 'secret.env', 'user-staged.txt']);
  git(project, ['commit', '-q', '-m', 'initial existing project']);
  const base = git(project, ['rev-parse', 'HEAD']);
  const elicit = queueElicit();
  const stages = [];
  const runner = fakeWorker({
    existing: true,
    onStage: (stage, cwd, feedback) => stages.push({ stage, cwd, feedback }),
    onShangshu: (cwd, feedback) => {
      assert.ok(existsSync(join(cwd, 'repo', 'src', 'app.txt')), '尚书同时看到只读基线');
      assert.ok(existsSync(join(cwd, 'worktree', 'src', 'app.txt')), '尚书拿到可写候选');
      if (feedback) assert.ok(existsSync(join(cwd, 'revision-feedback.md')));
      write(cwd, 'worktree/src/app.txt', 'version 1\n');
      write(cwd, 'worktree/src/added.js', 'export const added = true;\n');
      rmSync(join(cwd, 'worktree', 'README.md'));
    },
  });
  const make = (elicitFn = elicit) => new GreenfieldCourt({
    projectDir: project, spec: '为已有项目增加一项经过完整测试与校验的功能改动，并保持现有调用方兼容', model: 'fake', timeoutMs: 1000,
    elicit: elicitFn, workerRunner: runner,
  });

  const draft = await make().startExisting(['src/**', 'README.md']);
  assert.equal(draft.phase, 'zhongshu_draft_ready');
  assert.equal(draft.mode, 'existing');
  assert.equal(existsSync(join(project, '.sansheng', 'project-snapshots')), true);
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const zs = await make().reviewZhongshu();
  assert.equal(zs.phase, 'zhongshu_approved');

  elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
  const mx = await make().runMenxia();
  assert.equal(mx.phase, 'menxia_approved');

  const ss = await make().runShangshu();
  assert.equal(ss.phase, 'shangshu_acceptance_ready');
  assert.deepEqual(ss.acceptance.changes.map((change) => [change.path, change.kind]), [
    ['README.md', 'delete'], ['src/added.js', 'add'], ['src/app.txt', 'modify'],
  ]);
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'version 0\n', '候选阶段不写原项目');
  assert.equal(stages.filter((entry) => entry.stage === 'menxia_review').length, 1);

  // Unrelated staged work must survive both landing and delivery commit.
  write(project, 'user-staged.txt', 'user staged edit\n');
  git(project, ['add', '--', 'user-staged.txt']);
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const landed = await make().reviewShangshu();
  assert.equal(landed.phase, 'landed_pending_acceptance');
  assert.equal(landed.committed, false);
  assert.equal(git(project, ['rev-parse', 'HEAD']), base, '确定落盘不创建 commit');
  assert.equal(existsSync(join(project, '.git')) && existsSync(join(project, '.sansheng', base.slice(0, 7))), false);
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'version 1\n');
  assert.equal(readFileSync(join(project, 'src', 'added.js'), 'utf8'), 'export const added = true;\n');
  assert.equal(existsSync(join(project, 'README.md')), false);
  assert.equal(git(project, ['show', 'HEAD:src/app.txt']), 'version 0');

  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const delivered = await make().confirmAcceptance();
  assert.equal(delivered.phase, 'delivered');
  assert.equal(delivered.is_final, true);
  assert.equal(delivered.pushed, false);
  assert.equal(delivered.branch, 'feature-flow');
  assert.equal(git(project, ['rev-list', '--count', `${base}..HEAD`]), '1');
  assert.equal(git(project, ['rev-parse', 'HEAD']), delivered.commit);
  assert.equal(git(project, ['show', 'HEAD:user-staged.txt']), 'base', '用户暂存没有进入交付 commit');
  assert.match(git(project, ['status', '--short']), /^M  user-staged\.txt$/mu);
  const manifest = assertRuntimeOnlyArchive(project, delivered, [
    ['README.md', 'delete'], ['src/added.js', 'add'], ['src/app.txt', 'modify'],
  ]);
  assert.equal(manifest.parent, base);
  assert.equal(manifest.branch, 'feature-flow');
  // Archive completion clears the runtime records, so the old gate is closed
  // and a later request starts from a fresh dossier.
  assert.equal(existsSync(join(project, '.sansheng', 'journal.jsonl')), false);
  await assert.rejects(() => make().confirmAcceptance(), /尚未开始三省流程/u);
  assert.equal(git(project, ['rev-list', '--count', `${base}..HEAD`]), '1');
});

await test('绿地完整流程：默认项目根、确定落盘不建仓不提交、最终验收初始化并提交留档', async () => {
  const project = tempProject('greenfield');
  const elicit = queueElicit();
  const prompts = [];
  const runner = fakeWorker({
    existing: false,
    onStage: (stage, cwd) => {
      if (stage === 'shangshu_impl') {
        const promptText = readFileSync(join(cwd, '02-arch.md'), 'utf8');
        assert.match(promptText, /优点/u);
      }
    },
    onShangshu: (cwd) => {
      rmSync(join(cwd, '05-impl', 'change-boundary.md'));
      write(cwd, '05-impl/app.py', 'def main():\n    return "ok"\n');
      write(cwd, '05-impl/tests/test_app.py', 'from app import main\nassert main() == "ok"\n');
      write(cwd, '05-impl/README.md', '# tiny app\n');
      write(cwd, '05-impl/__pycache__/ignored.pyc', 'cache');
    },
  });
  const oldAuthor = process.env.GIT_AUTHOR_NAME;
  const oldEmail = process.env.GIT_AUTHOR_EMAIL;
  process.env.GIT_AUTHOR_NAME = 'Flow Test';
  process.env.GIT_AUTHOR_EMAIL = 'flow@example.invalid';
  try {
    const make = () => new GreenfieldCourt({
      projectDir: project, spec: '创建一个可以从项目根直接运行的极简 Python 应用', model: 'fake', timeoutMs: 1000,
      elicit, workerRunner: runner,
    });
    const draft = await make().startDraft();
    assert.equal(draft.phase, 'zhongshu_draft_ready');
    elicit.answers.push({ action: 'accept', content: { agree: true } });
    await make().reviewZhongshu();
    elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
    await make().runMenxia();
    const ss = await make().runShangshu();
    assert.equal(ss.phase, 'shangshu_acceptance_ready');
    assert.equal(prompts.length, 0);

    elicit.answers.push({ action: 'accept', content: { agree: true } });
    const landed = await make().reviewShangshu();
    assert.equal(landed.phase, 'landed_pending_acceptance');
    assert.equal(readFileSync(join(project, 'app.py'), 'utf8'), 'def main():\n    return "ok"\n');
    assert.ok(existsSync(join(project, 'tests', 'test_app.py')));
    assert.equal(existsSync(join(project, 'src')), false, '流程不额外生成 src 包装');
    assert.equal(existsSync(join(project, '__pycache__')), false, '缓存不进入交付');
    assert.equal(existsSync(join(project, '.git')), false, '确定落盘不初始化 Git');

    elicit.answers.push({ action: 'accept', content: { agree: true } });
    const delivered = await make().confirmAcceptance();
    assert.equal(delivered.phase, 'delivered', delivered.reason || 'final delivery should complete');
    assert.equal(delivered.initialized_repository, true);
    assert.equal(delivered.branch, 'main');
    assert.equal(delivered.parent_commit, null);
    assert.equal(git(project, ['rev-parse', 'HEAD']), delivered.commit);
    assert.deepEqual(git(project, ['ls-tree', '-r', '--name-only', 'HEAD']).split(/\r?\n/u).sort(), ['README.md', 'app.py', 'tests/test_app.py']);
    const manifest = assertRuntimeOnlyArchive(project, delivered, [
      ['README.md', 'add'], ['app.py', 'add'], ['tests/test_app.py', 'add'],
    ]);
    assert.equal(manifest.parent, null);
    assert.equal(manifest.branch, 'main');
  } finally {
    if (oldAuthor === undefined) delete process.env.GIT_AUTHOR_NAME; else process.env.GIT_AUTHOR_NAME = oldAuthor;
    if (oldEmail === undefined) delete process.env.GIT_AUTHOR_EMAIL; else process.env.GIT_AUTHOR_EMAIL = oldEmail;
  }
});

await test('最终验收拒绝后不提交；返工从上一候选继续，再落盘不会冲突且只产生一个交付 commit', async () => {
  const project = tempProject('rework');
  git(project, ['init', '-q', '-b', 'rework-flow']);
  git(project, ['config', 'user.name', 'Flow Test']);
  git(project, ['config', 'user.email', 'flow@example.invalid']);
  write(project, 'src/app.txt', 'v0\n');
  git(project, ['add', '--', 'src/app.txt']);
  git(project, ['commit', '-q', '-m', 'base']);
  const base = git(project, ['rev-parse', 'HEAD']);
  const elicit = queueElicit();
  const shangshuStarts = [];
  const runner = fakeWorker({
    existing: true,
    onShangshu: (cwd, feedback) => {
      shangshuStarts.push(feedback);
      const current = readFileSync(join(cwd, 'worktree', 'src', 'app.txt'), 'utf8');
      if (feedback) {
        assert.equal(current, 'v1\n', '返工从上一轮候选继续，而不是丢掉它');
        write(cwd, 'worktree/src/app.txt', 'v2\n');
      } else {
        assert.equal(current, 'v0\n', `first start history=${JSON.stringify(shangshuStarts)}`);
        write(cwd, 'worktree/src/app.txt', 'v1\n');
      }
    },
  });
  const make = () => new GreenfieldCourt({
    projectDir: project, spec: '根据最终验收意见迭代修改已有功能，并保证返工后的落盘与提交安全', model: 'fake', timeoutMs: 1000,
    elicit, workerRunner: runner,
  });
  await make().startExisting(['src/app.txt']);
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  await make().reviewZhongshu();
  elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
  await make().runMenxia();
  await make().runShangshu();

  elicit.answers.push({ action: 'accept', content: { agree: true } });
  await make().reviewShangshu();
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'v1\n');
  elicit.answers.push({ action: 'accept', content: { reject: true, reason: '请改为 v2' } });
  const rejected = await make().confirmAcceptance();
  assert.equal(rejected.phase, 'shangshu_revision_requested');
  assert.equal(rejected.committed, false);
  assert.equal(git(project, ['rev-parse', 'HEAD']), base);
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'v1\n', '拒绝不自动回滚工作区');

  const revised = await make().runShangshu('请改为 v2');
  assert.equal(revised.phase, 'shangshu_acceptance_ready');
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'v1\n', '尚书返工只改候选副本');
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const relanded = await make().reviewShangshu();
  assert.equal(relanded.phase, 'landed_pending_acceptance');
  assert.equal(readFileSync(join(project, 'src', 'app.txt'), 'utf8'), 'v2\n');
  assert.equal(git(project, ['rev-parse', 'HEAD']), base);

  elicit.answers.push({ action: 'accept', content: { agree: true } });
  const delivered = await make().confirmAcceptance();
  assert.equal(delivered.phase, 'delivered');
  assert.equal(shangshuStarts.length, 2);
  assert.equal(git(project, ['rev-list', '--count', `${base}..HEAD`]), '1', '两轮落盘只产生最终一个提交');
  assert.equal(git(project, ['show', 'HEAD:src/app.txt']), 'v2');
  const manifest = assertRuntimeOnlyArchive(project, delivered, [['src/app.txt', 'modify']]);
  assert.equal(manifest.parent, base);
  assert.equal(manifest.branch, 'rework-flow');
});

await test('留档失败保留运行时记录，重试只补留档并清理 .sansheng', async () => {
  const project = tempProject('archive-retry');
  git(project, ['init', '-q', '-b', 'archive-retry-flow']);
  git(project, ['config', 'user.name', 'Flow Test']);
  git(project, ['config', 'user.email', 'flow@example.invalid']);
  write(project, 'src/app.txt', 'v0\n');
  git(project, ['add', '--', 'src/app.txt']);
  git(project, ['commit', '-q', '-m', 'base']);
  const base = git(project, ['rev-parse', 'HEAD']);
  const elicit = queueElicit();
  const runner = fakeWorker({
    existing: true,
    onShangshu: (cwd) => write(cwd, 'worktree/src/app.txt', 'v1\n'),
  });
  const make = () => new GreenfieldCourt({
    projectDir: project, spec: '验证留档失败后先完成状态收尾并保留运行时记录，重试只补留档不重复提交', model: 'fake', timeoutMs: 1000,
    elicit, workerRunner: runner,
  });
  await make().startExisting(['src/app.txt']);
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  await make().reviewZhongshu();
  elicit.answers.push({ action: 'accept', content: { decision: '照改，交给尚书省' } });
  await make().runMenxia();
  await make().runShangshu();
  elicit.answers.push({ action: 'accept', content: { agree: true } });
  await make().reviewShangshu();

  const court = make();
  court.loadExisting();
  const session = court.restoreDeliverySession();
  const realArchive = session.adapters.archive;
  let fail = true;
  session.adapters.archive = (args) => {
    if (fail) throw new DeliveryError('ARCHIVE_FAILED', '模拟留档失败');
    return realArchive(args);
  };
  const failed = court.finishAcceptance(session);
  assert.equal(failed.ok, false);
  assert.equal(failed.phase, 'archive_pending');
  assert.equal(failed.committed, true);
  const courtDir = join(project, '.sansheng');
  assert.equal(JSON.parse(readFileSync(join(courtDir, 'state.json'), 'utf8')).stage, 'idle', 'commit 后先完成最终状态收尾');
  assert.equal(JSON.parse(readFileSync(join(courtDir, 'delivery.json'), 'utf8')).phase, 'archive_pending');
  assert.equal(existsSync(join(courtDir, 'journal.jsonl')), true, '留档失败时运行时记录保持原位');
  assert.equal(existsSync(join(courtDir, 'evidence', 'shangshu_impl-compile.txt')), true);
  assert.deepEqual(readdirSync(courtDir).filter((name) => name.startsWith('.archive-') || /^[0-9a-f]{7,40}$/u.test(name)), [], '失败后不留下留档目录或暂存目录');

  fail = false;
  const retried = await make().confirmAcceptance();
  assert.equal(retried.ok, true);
  assert.equal(retried.phase, 'delivered');
  assert.equal(retried.commit, failed.commit);
  assert.equal(git(project, ['rev-list', '--count', `${base}..HEAD`]), '1', '重试不重复创建 commit');
  const manifest = assertRuntimeOnlyArchive(project, retried, [['src/app.txt', 'modify']]);
  assert.equal(manifest.parent, base);
  assert.equal(manifest.branch, 'archive-retry-flow');
});

for (const root of roots) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
}
try { rmSync(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
summary('Workflow integration');
