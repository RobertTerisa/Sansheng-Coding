import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assert, summary, test } from './harness.mjs';
import { buildStagePrompt } from '../codex/prompts.mjs';
import {
  collectCandidateChanges, createProjectSnapshot, materializeCandidate, ProjectSnapshotError,
} from '../codex/project-snapshot.mjs';
import {
  ARCHIVE_RUNTIME_ENTRIES,
  ARCHIVE_TRANSIENT_ENTRIES,
  DeliveryError, DeliverySession, DELIVERY_PHASE, applyCandidateChanges, assertCleanForLanding,
} from '../codex/delivery.mjs';

const roots = [];
const here = dirname(fileURLToPath(import.meta.url));
const tempBase = join(here, '.tmp');
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function git(cwd, args) {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

function tempRoot() {
  mkdirSync(tempBase, { recursive: true });
  const root = mkdtempSync(join(tempBase, 'flow-'));
  roots.push(root);
  return root;
}

function write(root, rel, value) {
  const full = join(root, ...rel.split('/'));
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, value, 'utf8');
  return full;
}

function repoFixture() {
  const root = join(tempRoot(), 'project');
  mkdirSync(root, { recursive: true });
  git(root, ['init', '-q', '-b', 'delivery-test']);
  git(root, ['config', 'user.name', 'Flow Test']);
  git(root, ['config', 'user.email', 'flow@example.invalid']);
  write(root, 'src/app.txt', 'version 0\n');
  write(root, 'README.md', '# fixture\n');
  write(root, 'user-staged.txt', 'user base\n');
  git(root, ['add', '--', 'src/app.txt', 'README.md', 'user-staged.txt']);
  git(root, ['commit', '-q', '-m', 'initial']);
  return { root, court: join(root, '.sansheng') };
}

await test('尚书提示词把项目根目录当源码根，不额外包 src', () => {
  const prompt = buildStagePrompt({ stage: 'shangshu_impl', mode: 'greenfield' });
  assert.match(prompt, /05-impl\/.*项目根目录/u);
  assert.match(prompt, /不要额外套一层 src/u);
});

await test('已有项目三阶段分别拿到快照审查、同基线审查和可写 worktree 职责', () => {
  const zs = buildStagePrompt({ stage: 'zhongshu_draft', mode: 'existing' });
  const mx = buildStagePrompt({ stage: 'menxia_review', mode: 'existing' });
  const query = buildStagePrompt({ stage: 'menxia_query', mode: 'existing', querying: { task_id: 'P1-1', reason: '请核对调用方' } });
  const ss = buildStagePrompt({ stage: 'shangshu_impl', mode: 'existing' });
  assert.match(zs, /改动方案.*程序骨架/u);
  assert.match(zs, /不是完整项目副本/u);
  assert.match(mx, /repo\/.*相关代码/u);
  assert.match(mx, /不修改或补全代码/u);
  assert.match(query, /只重评 P1-1/u);
  assert.match(ss, /worktree\//u);
  assert.match(ss, /实际在 worktree\/ 中运行测试/u);
});

await test('白名单默认拒绝：Git 追踪但未列入的文件不进入快照', async () => {
  const { root, court } = repoFixture();
  write(root, 'secret.env', 'TOKEN=do-not-copy\n');
  write(root, '.gitignore', '*.ignored\n');
  write(root, 'design.ignored', 'explicitly visible ignored doc\n');
  git(root, ['add', '--', 'secret.env', '.gitignore']);
  git(root, ['commit', '-q', '-m', 'add secret and ignore rule']);
  const snap = createProjectSnapshot({ projectDir: root, courtDir: court, whitelist: ['src/**', 'README.md', 'design.ignored'] });
  const paths = snap.manifest.files.map((file) => file.path);
  assert.deepEqual(paths, ['README.md', 'design.ignored', 'src/app.txt']);
  assert.equal(existsSync(join(snap.repoDir, 'secret.env')), false);
  assert.equal(readFileSync(join(snap.repoDir, 'design.ignored'), 'utf8'), 'explicitly visible ignored doc\n');
  assert.equal(snap.manifest.skipped.length, 0);
});

await test('空白名单或越界白名单直接拒绝快照', async () => {
  const { root, court } = repoFixture();
  assert.throws(() => createProjectSnapshot({ projectDir: root, courtDir: court, whitelist: [] }), ProjectSnapshotError);
  assert.throws(() => createProjectSnapshot({ projectDir: root, courtDir: court, whitelist: ['../outside'] }), /越出项目根目录/u);
});

await test('快照冻结内容，尚书候选的新增修改删除能与同一基线比较', async () => {
  const { root, court } = repoFixture();
  const snap = createProjectSnapshot({ projectDir: root, courtDir: court, whitelist: ['src/', 'README.md'] });
  write(root, 'src/app.txt', 'user moved on\n');
  assert.equal(readFileSync(join(snap.repoDir, 'src/app.txt'), 'utf8'), 'version 0\n', '快照不随工作区变化');
  const candidate = join(court, '.runs', 'r1', 'worktree');
  materializeCandidate(snap.snapshotDir, candidate);
  write(candidate, 'src/app.txt', 'version 1\n');
  write(candidate, 'src/new.txt', 'new module\n');
  rmSync(join(candidate, 'README.md'));
  const changes = collectCandidateChanges(snap.snapshotDir, candidate);
  assert.deepEqual(changes.map((change) => [change.path, change.kind]), [
    ['README.md', 'delete'], ['src/app.txt', 'modify'], ['src/new.txt', 'add'],
  ]);
  assert.equal(changes.find((change) => change.kind === 'modify').beforeSha, sha256('version 0\n'));
  assert.equal(readFileSync(join(root, 'src/app.txt'), 'utf8'), 'user moved on\n', '候选计算不改真实工作区');
});

const RUNTIME_RECORD_FILES = [
  '01-spec.md', '02-arch.md', '03-redteam.md', '04-todo.json', 'DECISIONS.md',
  'journal.jsonl', 'state.json', 'run-config.json', 'delivery.json',
  'evidence/shangshu_impl-compile.txt', 'logs/progress.jsonl', 'snapshots/blob-1',
];

function seedRuntimeRecords(court, tag = 'v1') {
  write(court, '01-spec.md', `# spec ${tag}\n`);
  write(court, '02-arch.md', `# arch ${tag}\n`);
  write(court, '03-redteam.md', `# redteam ${tag}\n`);
  write(court, '04-todo.json', `{"schema_version":1,"tasks":[],"tag":"${tag}"}\n`);
  write(court, 'DECISIONS.md', `# decisions ${tag}\n`);
  write(court, 'journal.jsonl', `{"v":1,"seq":1,"tag":"${tag}"}\n`);
  write(court, 'state.json', `{"schema_version":1,"stage":"shangshu_gate","tag":"${tag}"}\n`);
  write(court, 'run-config.json', `{"schema_version":1,"mode":"existing","tag":"${tag}"}\n`);
  write(court, 'delivery.json', `${JSON.stringify({ schema_version: 1, phase: 'landed_pending_acceptance', archive_dir: null, tag }, null, 2)}\n`);
  write(court, 'evidence/shangshu_impl-compile.txt', `EXIT_CODE=0 ${tag}\n`);
  write(court, 'logs/worker-shangshu_impl-1.jsonl', `{"tag":"${tag}"}\n`);
  write(court, 'logs/progress.jsonl', `{"message":"state","tag":"${tag}"}\n`);
  write(court, 'snapshots/blob-1', `snapshot blob ${tag}\n`);
  // Derived working copies contain repo bytes and must neither be archived nor
  // remain in .sansheng after a successful archive.
  write(court, '05-impl/skeleton.txt', `skeleton ${tag}\n`);
  write(court, 'delivery-candidates/run/candidate/app.txt', `candidate ${tag}\n`);
  write(court, 'candidates/run/shangshu-1/src/app.txt', `candidate ${tag}\n`);
  write(court, 'project-snapshots/abc123/repo/README.md', `# baseline ${tag}\n`);
  write(court, '.runs/run/shangshu_impl/worktree/src/app.txt', `worker ${tag}\n`);
}

function deliveryFixture() {
  const { root, court } = repoFixture();
  const candidate = join(court, 'delivery-candidates', 'fixture');
  write(candidate, 'src/app.txt', 'version 1\n');
  write(candidate, 'new.txt', 'new delivery file\n');
  seedRuntimeRecords(court);
  const changes = [
    { path: 'src/app.txt', kind: 'modify', beforeSha: sha256('version 0\n'), afterSha: sha256('version 1\n') },
    { path: 'new.txt', kind: 'add', beforeSha: null, afterSha: sha256('new delivery file\n') },
  ];
  const session = new DeliverySession({
    projectDir: root, courtDir: court, runId: `run-${randomUUID()}`, artifactSha: 'a'.repeat(64), candidateDir: candidate, changes,
  });
  return { root, court, candidate, changes, session };
}

await test('确定落盘只覆盖工作区：HEAD 不动，不创建留档', async () => {
  const { root, court, session } = deliveryFixture();
  const head = git(root, ['rev-parse', 'HEAD']);
  // User has unrelated staged work; delivery must not absorb or destroy it.
  write(root, 'user-staged.txt', 'user staged change\n');
  git(root, ['add', '--', 'user-staged.txt']);
  const landed = session.confirmLanding();
  assert.equal(landed.committed, false);
  assert.equal(session.phase, DELIVERY_PHASE.landedPendingAcceptance);
  assert.equal(git(root, ['rev-parse', 'HEAD']), head);
  assert.equal(readFileSync(join(root, 'src/app.txt'), 'utf8'), 'version 1\n');
  assert.equal(readFileSync(join(root, 'new.txt'), 'utf8'), 'new delivery file\n');
  assert.equal(git(root, ['show', 'HEAD:src/app.txt']), 'version 0');
  assert.equal(existsSync(join(court, head.slice(0, 7))), false);
});

await test('确定验收创建一个本地 commit，并只把运行时独有记录移入前七位留档目录', async () => {
  const { root, court, session } = deliveryFixture();
  const base = git(root, ['rev-parse', 'HEAD']);
  write(root, 'user-staged.txt', 'user staged change\n');
  git(root, ['add', '--', 'user-staged.txt']);
  session.confirmLanding();
  const result = session.confirmAcceptance();
  assert.equal(session.phase, DELIVERY_PHASE.delivered);
  assert.equal(result.pushed, false);
  const commits = git(root, ['log', '--format=%H', `${base}..HEAD`]).split(/\r?\n/u);
  assert.equal(commits.length, 1);
  const commit = commits[0];
  assert.equal(result.commit, commit);
  assert.equal(git(root, ['rev-parse', 'HEAD']), commit);
  assert.equal(git(root, ['symbolic-ref', '--short', 'HEAD']), 'delivery-test');
  assert.equal(git(root, ['show', `HEAD:user-staged.txt`]), 'user base', '无关暂存内容不夹带进交付 commit');
  assert.match(git(root, ['status', '--short']), /^M  user-staged\.txt$/mu, '用户原暂存仍保留');
  assert.equal(result.archive_dir, join(court, commit.slice(0, 7)));
  const short = commit.slice(0, 7);
  const manifest = JSON.parse(readFileSync(join(result.archive_dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.schema_version, 3);
  assert.equal(manifest.commit, commit);
  assert.equal(manifest.parent, base);
  assert.equal(manifest.branch, 'delivery-test');
  assert.equal(manifest.short_commit, short);
  assert.deepEqual(manifest.changes.map((change) => [change.path, change.kind]), [['new.txt', 'add'], ['src/app.txt', 'modify']]);
  assert.deepEqual([...manifest.records.entries].sort(), [...ARCHIVE_RUNTIME_ENTRIES].sort());
  for (const rel of RUNTIME_RECORD_FILES) {
    assert.equal(existsSync(join(result.archive_dir, ...rel.split('/'))), true, `运行时记录应进入留档：${rel}`);
  }
  assert.equal(readFileSync(join(result.archive_dir, 'journal.jsonl'), 'utf8'), '{"v":1,"seq":1,"tag":"v1"}\n');
  assert.equal(readFileSync(join(result.archive_dir, 'evidence', 'shangshu_impl-compile.txt'), 'utf8'), 'EXIT_CODE=0 v1\n');
  assert.equal(readFileSync(join(result.archive_dir, 'logs', 'worker-shangshu_impl-1.jsonl'), 'utf8'), '{"tag":"v1"}\n');
  assert.equal(readFileSync(join(result.archive_dir, 'snapshots', 'blob-1'), 'utf8'), 'snapshot blob v1\n');
  const archivedDelivery = JSON.parse(readFileSync(join(result.archive_dir, 'delivery.json'), 'utf8'));
  assert.equal(archivedDelivery.phase, 'delivered');
  assert.equal(archivedDelivery.archive_dir, result.archive_dir);
  assert.equal(archivedDelivery.last_error, null);
  for (const absent of ['snapshot', 'before', 'after', 'README.md', 'src', 'user-staged.txt', '.git', '.gitignore', '05-impl', 'delivery-candidates', 'candidates', 'project-snapshots', '.runs']) {
    assert.equal(existsSync(join(result.archive_dir, absent)), false, `仓库文件或工作副本不应进入留档：${absent}`);
  }
  const archived = new Map(manifest.records.files.map((file) => [file.path, file]));
  assert.equal(archived.get('journal.jsonl')?.sha256, sha256('{"v":1,"seq":1,"tag":"v1"}\n'));
  assert.equal(archived.get('evidence/shangshu_impl-compile.txt')?.bytes, Buffer.byteLength('EXIT_CODE=0 v1\n'));
  assert.equal(archived.get('delivery.json')?.sha256, sha256(readFileSync(join(result.archive_dir, 'delivery.json'))));
  assert.equal(manifest.records.included_count, manifest.records.files.length);
  assert.equal(manifest.records.included_bytes, manifest.records.files.reduce((sum, file) => sum + (file.bytes ?? 0), 0));
  assert.equal(manifest.records.files.some((file) => file.path.startsWith(`.sansheng/${short}/`)), false, '留档不能递归包含自己');
  assert.equal(manifest.records.files.some((file) => file.path.startsWith('src/') || file.path === 'README.md'), false, '清单只登记运行时记录');
  for (const name of [...ARCHIVE_RUNTIME_ENTRIES, ...ARCHIVE_TRANSIENT_ENTRIES]) {
    assert.equal(existsSync(join(court, name)), false, `.sansheng 中已归档或临时的记录应删除：${name}`);
  }
  assert.deepEqual(readdirSync(court), [short], '.sansheng 只保留留档目录');
});

await test('连续交付各自归档当次运行记录，旧存档保持不变且不嵌套项目文件', async () => {
  const { root, court, session: first } = deliveryFixture();
  write(court, 'deadbee/old.txt', 'legacy archive that must be skipped\n');
  first.confirmLanding();
  const delivered1 = first.confirmAcceptance();
  const short1 = delivered1.commit.slice(0, 7);
  const archive1 = first.archive.archiveDir;

  seedRuntimeRecords(court, 'v2');
  const candidate2 = join(court, 'delivery-candidates', 'second');
  write(candidate2, 'src/second.txt', 'second delivery\n');
  write(root, 'local.ignored', 'untracked and ignored content\n');
  write(root, '.gitignore', '*.ignored\n');
  const second = new DeliverySession({
    projectDir: root, courtDir: court, runId: `run-${randomUUID()}`, artifactSha: 'b'.repeat(64), candidateDir: candidate2,
    changes: [{ path: 'src/second.txt', kind: 'add', beforeSha: null, afterSha: sha256('second delivery\n') }],
  });
  second.confirmLanding();
  const delivered2 = second.confirmAcceptance();
  const short2 = delivered2.commit.slice(0, 7);
  assert.notEqual(short1, short2);
  const manifest2 = JSON.parse(readFileSync(join(second.archive.archiveDir, 'manifest.json'), 'utf8'));

  assert.equal(readFileSync(join(second.archive.archiveDir, 'journal.jsonl'), 'utf8'), '{"v":1,"seq":1,"tag":"v2"}\n');
  for (const absent of ['README.md', 'src', 'new.txt', 'local.ignored', '.git', '.gitignore', 'snapshot', 'before', 'after', short1, 'deadbee', short2]) {
    assert.equal(existsSync(join(second.archive.archiveDir, absent)), false, `第二次留档不应包含仓库内容或旧存档：${absent}`);
  }
  for (const prefix of [`${short1}/`, 'deadbee/', `${short2}/`, '.archive-']) {
    assert.equal(manifest2.records.files.some((file) => file.path.startsWith(prefix)), false, `清单不应登记 ${prefix}`);
  }
  const firstManifest = JSON.parse(readFileSync(join(archive1, 'manifest.json'), 'utf8'));
  assert.equal(firstManifest.commit, delivered1.commit, '旧存档保持独立且未被改写');
  assert.equal(readFileSync(join(archive1, 'journal.jsonl'), 'utf8'), '{"v":1,"seq":1,"tag":"v1"}\n');
  assert.equal(JSON.parse(readFileSync(join(archive1, 'delivery.json'), 'utf8')).tag, 'v1');
  assert.deepEqual(manifest2.changes.map((change) => [change.path, change.kind]), [['src/second.txt', 'add']]);
  assert.equal(manifest2.records.files.find((file) => file.path === 'src/second.txt'), undefined);
  for (const name of [...ARCHIVE_RUNTIME_ENTRIES, ...ARCHIVE_TRANSIENT_ENTRIES]) {
    assert.equal(existsSync(join(court, name)), false, `第二次归档后应清理：${name}`);
  }
  assert.deepEqual(readdirSync(court).sort(), [short1, 'deadbee', second.archive.archiveDir.split(/[\\/]/u).at(-1)].sort());
});

await test('落盘后拒绝验收：改动留在工作区但 Git 不新增 commit', async () => {
  const { root, session } = deliveryFixture();
  const head = git(root, ['rev-parse', 'HEAD']);
  session.confirmLanding();
  const rejected = session.rejectAcceptance('还需要修改');
  assert.equal(rejected.committed, false);
  assert.equal(session.phase, DELIVERY_PHASE.landedRejected);
  assert.equal(git(root, ['rev-parse', 'HEAD']), head);
  assert.equal(readFileSync(join(root, 'src/app.txt'), 'utf8'), 'version 1\n');
  assert.throws(() => session.confirmAcceptance(), /不能确定验收/u);
});

await test('目标文件开工前已脏时拒绝落盘，不覆盖用户内容', async () => {
  const { root, candidate, changes } = deliveryFixture();
  write(root, 'src/app.txt', 'user unsaved work\n');
  assert.throws(() => assertCleanForLanding(root, changes), (error) => error instanceof DeliveryError && error.code === 'DIRTY_TARGET');
  assert.throws(() => applyCandidateChanges({ projectDir: root, candidateDir: candidate, changes }), (error) => error.code === 'DELIVERY_CONFLICT');
  assert.equal(readFileSync(join(root, 'src/app.txt'), 'utf8'), 'user unsaved work\n');
});

await test('commit 失败不建最终留档，修复后只提交一次', async () => {
  const { root, court, session } = deliveryFixture();
  const realCommit = session.adapters.commit;
  let fail = true;
  session.adapters.commit = (args) => {
    if (fail) throw new DeliveryError('COMMIT_FAILED', 'simulated hook rejection');
    return realCommit(args);
  };
  const base = git(root, ['rev-parse', 'HEAD']);
  session.confirmLanding();
  assert.throws(() => session.confirmAcceptance(), /simulated hook rejection/u);
  assert.equal(session.phase, DELIVERY_PHASE.commitFailed);
  assert.equal(git(root, ['rev-parse', 'HEAD']), base);
  assert.equal(existsSync(court), true);
  fail = false;
  const result = session.retryCommit();
  assert.equal(result.phase, DELIVERY_PHASE.delivered);
  assert.equal(git(root, ['rev-list', '--count', `${base}..HEAD`]), '1');
});

await test('commit 成功而留档失败时重试留档，不重复创建 commit', async () => {
  const { root, court, session } = deliveryFixture();
  const realArchive = session.adapters.archive;
  let fail = true;
  session.adapters.archive = (args) => {
    if (fail) throw new DeliveryError('ARCHIVE_FAILED', 'simulated disk error');
    return realArchive(args);
  };
  const base = git(root, ['rev-parse', 'HEAD']);
  session.confirmLanding();
  assert.throws(() => session.confirmAcceptance(), /simulated disk error/u);
  assert.equal(session.phase, DELIVERY_PHASE.archivePending);
  const committed = session.commit.commit;
  assert.equal(git(root, ['rev-parse', 'HEAD']), committed);
  assert.equal(existsSync(join(court, 'journal.jsonl')), true, '留档失败时不能删除运行时记录');
  assert.equal(existsSync(join(court, 'evidence', 'shangshu_impl-compile.txt')), true);
  assert.deepEqual(readdirSync(court).filter((name) => name.startsWith('.archive-')), [], '失败后不留下暂存目录');
  fail = false;
  const result = session.confirmAcceptance();
  assert.equal(result.phase, DELIVERY_PHASE.delivered);
  assert.equal(result.commit, committed);
  assert.equal(git(root, ['rev-list', '--count', `${base}..HEAD`]), '1');
  assert.equal(result.archive_dir, join(court, committed.slice(0, 7)));
  assert.equal(existsSync(join(court, 'journal.jsonl')), false, '重试成功后清理已归档记录');
  assert.equal(existsSync(join(result.archive_dir, 'journal.jsonl')), true);
});

// Cleanup is best-effort on Windows, where a just-closed child process can
// briefly keep a directory handle alive.
for (const root of roots) {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
}
try { rmSync(tempBase, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
summary('Flow skeleton');
