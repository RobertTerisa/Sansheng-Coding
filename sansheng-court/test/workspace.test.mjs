/**
 * A1 / workspace.ts —— 10 条断言（对应 §14.4 第三行）
 *
 * 覆盖：STAGE_IO 的 key 是英文阶段名、只复制登记输入、幂等重建、
 * 只收登记产物、目录产物递归，以及工作区快照（git ls-files / 目录遍历兜底 / 单文件容错）。
 */
import { assert, test, summary } from './harness.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/journal.ts';
import {
  STAGE_IO,
  collectOutputs,
  describeSnapshot,
  gitTrackedFiles,
  prepareWorkdir,
  snapshotWorkspace,
} from '../src/workspace.ts';

const STAGES = [
  'idle',
  'zhongshu_draft',
  'zhongshu_gate',
  'menxia_review',
  'menxia_per_task',
  'menxia_query',
  'shangshu_impl',
  'shangshu_gate',
  'halted',
];
const mk = () => mkdtempSync(join(tmpdir(), 'court-ws-'));
// Keep real Git fixtures inside the workspace: on Windows, Git may fail to lock
// the system temp directory even though Node can create the parent there.
const testTmp = join(dirname(fileURLToPath(import.meta.url)), '.tmp');
mkdirSync(testTmp, { recursive: true });
const gitTmpRoots = [];
const runDirOf = (court, stage) => join(court, '.runs', 'r1', stage);
/** 造一个真 Git 仓库（只要 index，不用 commit） */
const gitRepo = () => {
  const dir = mkdtempSync(join(testTmp, 'court-ws-'));
  gitTmpRoots.push(dir);
  const r = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git init 失败：${r.stderr}`);
  return dir;
};

console.log('workspace.ts');

await test('STAGE_IO 的 key 都是英文阶段名（B4）', () => {
  const keys = Object.keys(STAGE_IO);
  assert.deepEqual(keys.sort(), ['menxia_query', 'menxia_review', 'shangshu_impl', 'zhongshu_draft']);
  for (const key of keys) assert.ok(STAGES.includes(key), `${key} 不在 §3.1 的 9 态里`);
});

await test('只复制登记输入：中书省看不到 02-arch.md', () => {
  const court = mk();
  writeFileSync(join(court, '01-spec.md'), '# spec\n');
  writeFileSync(join(court, '02-arch.md'), '# arch\n'); // 下游产物，不该出现在中书省工作目录
  const runDir = prepareWorkdir(court, runDirOf(court, 'zhongshu_draft'), 'zhongshu_draft');
  assert.ok(existsSync(join(runDir, '01-spec.md')));
  assert.equal(existsSync(join(runDir, '02-arch.md')), false, '未登记的输入不得被复制进来');
});

await test('prepareWorkdir 幂等重建（清掉上一轮半成品）', () => {
  const court = mk();
  writeFileSync(join(court, '01-spec.md'), '# spec\n');
  const runDir = runDirOf(court, 'zhongshu_draft');
  prepareWorkdir(court, runDir, 'zhongshu_draft');
  writeFileSync(join(runDir, 'leftover.md'), '半成品');
  prepareWorkdir(court, runDir, 'zhongshu_draft');
  assert.equal(existsSync(join(runDir, 'leftover.md')), false);
  assert.ok(existsSync(join(runDir, '01-spec.md')));
});

await test('collectOutputs 只收登记产物，sha 为完整 64 位', () => {
  const court = mk();
  writeFileSync(join(court, '01-spec.md'), '# spec\n');
  const runDir = prepareWorkdir(court, runDirOf(court, 'zhongshu_draft'), 'zhongshu_draft');
  writeFileSync(join(runDir, '02-arch.md'), '# arch v1\n');
  writeFileSync(join(runDir, 'sneaky.md'), '未登记'); // 必须被丢掉
  const out = collectOutputs(runDir, 'zhongshu_draft');
  assert.deepEqual(out.map((f) => f.path), ['02-arch.md']);
  assert.equal(out[0].sha, sha256('# arch v1\n'));
  assert.equal(out[0].sha.length, 64);
});

await test('目录产物递归收齐；未知阶段直接抛错', () => {
  const court = mk();
  writeFileSync(join(court, '02-arch.md'), '# arch\n');
  writeFileSync(join(court, '04-todo.json'), '{"schema_version":1,"tasks":[]}');
  const runDir = prepareWorkdir(court, runDirOf(court, 'shangshu_impl'), 'shangshu_impl');
  mkdirSync(join(runDir, '05-impl', 'src'), { recursive: true });
  mkdirSync(join(runDir, 'evidence'), { recursive: true });
  writeFileSync(join(runDir, '05-impl', 'src', 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(runDir, 'evidence', 'shangshu_impl-compile.txt'), 'EXIT_CODE=0\n');
  const out = collectOutputs(runDir, 'shangshu_impl');
  assert.deepEqual(out.map((f) => f.path).sort(), [
    '05-impl/src/a.ts',
    'evidence/shangshu_impl-compile.txt',
  ]);
  assert.throws(() => prepareWorkdir(court, join(court, '.runs', 'x'), 'no_such_stage'), /未知阶段/u);
  assert.throws(() => collectOutputs(runDir, 'no_such_stage'), /未知阶段/u);
});

await test('快照走 git ls-files：追踪的全带、.gitignore 的不带、清单落盘', () => {
  const ws = gitRepo();
  writeFileSync(join(ws, '.gitignore'), 'node_modules/\n*.exe\nsecrets.txt\n');
  writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(ws, 'src'), { recursive: true });
  writeFileSync(join(ws, 'src', 'b.py'), 'b = 1\n');
  writeFileSync(join(ws, 'secrets.txt'), '不该进副本\n');
  // 未追踪（.gitignore 命中）+ 一个没被 add 的文件，都不该出现在 repo/
  mkdirSync(join(ws, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(ws, 'node_modules', 'x', 'index.js'), '1\n');
  writeFileSync(join(ws, 'untracked.md'), '# 没 add\n');
  const add = spawnSync('git', ['add', '.gitignore', 'a.ts', 'src/b.py'], { cwd: ws, encoding: 'utf8' });
  assert.equal(add.status, 0, `git add 失败：${add.stderr}`);
  assert.deepEqual([...gitTrackedFiles(ws)].sort(), ['.gitignore', 'a.ts', 'src/b.py']);

  const runDir = join(ws, 'court', '.runs', 'r1', 'zhongshu_draft');
  const snap = snapshotWorkspace(ws, runDir, undefined, { exclude: ['court'] });
  assert.equal(snap.mode, 'git');
  assert.equal(snap.tracked, 3);
  assert.equal(snap.files, 3);
  assert.deepEqual([...snap.skipped], []);
  assert.ok(existsSync(join(runDir, 'repo', 'src', 'b.py')));
  assert.equal(existsSync(join(runDir, 'repo', 'secrets.txt')), false, '.gitignore 里的文件不该进副本');
  assert.equal(existsSync(join(runDir, 'repo', 'node_modules')), false);
  assert.equal(existsSync(join(runDir, 'repo', 'untracked.md')), false, '未追踪的文件不该进副本');
  const manifest = JSON.parse(readFileSync(join(runDir, '.repo-manifest.json'), 'utf8'));
  assert.equal(manifest.mode, 'git');
  assert.equal(manifest.files, 3);
  assert.equal(manifest.skipped_count, 0);
});

await test('非 Git 工作区回落到目录遍历（排除 node_modules 等）', () => {
  const ws = mk();
  writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(ws, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(ws, 'node_modules', 'x', 'index.js'), '1\n');
  const runDir = join(ws, '.runs', 'r1', 'zhongshu_draft');
  assert.equal(gitTrackedFiles(ws), null, '非 Git 目录必须返回 null');
  const snap = snapshotWorkspace(ws, runDir);
  assert.equal(snap.mode, 'walk');
  assert.equal(snap.files, 1);
  assert.ok(existsSync(join(runDir, 'repo', 'a.ts')));
  assert.equal(existsSync(join(runDir, 'repo', 'node_modules')), false);
});

await test('单个文件超上限只跳过它自己，遍历继续（老的"整棵树中断"回归）', () => {
  const ws = gitRepo();
  writeFileSync(join(ws, 'a.ts'), 'aaa');
  writeFileSync(join(ws, 'b.ts'), 'x'.repeat(20)); // 20 字节，塞不进去
  writeFileSync(join(ws, 'c.ts'), 'ccc');          // 排在 b 之后，仍必须被收录
  const add = spawnSync('git', ['add', '-A'], { cwd: ws, encoding: 'utf8' });
  assert.equal(add.status, 0, `git add 失败：${add.stderr}`);
  const runDir = join(ws, '.runs', 'r1', 'zhongshu_draft');
  const snap = snapshotWorkspace(ws, runDir, { maxFiles: 100, maxBytes: 10 });
  assert.equal(snap.files, 2, 'b 被跳过之后 c 必须还在');
  assert.deepEqual(snap.skipped.map((s) => s.path), ['b.ts']);
  assert.match(snap.skipped[0].reason, /体积上限/u);
  assert.ok(existsSync(join(runDir, 'repo', 'c.ts')), '遍历不得因为一个文件停摆');
  assert.ok(existsSync(join(runDir, '.repo-baseline.json')));
  assert.match(String(snap.truncated), /快照不全/u);
});

await test('describeSnapshot：批红卡用的那行摘要（全带 / 跳过 / 无清单）', () => {
  // ① 没有清单 → null（老卷宗或快照没跑，卡片就不加这行）
  assert.equal(describeSnapshot(mk()), null);

  // ② 全部带入 → 肯定句，且带上文件数
  const ws = gitRepo();
  writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(ws, 'b.ts'), 'export const b = 2;\n');
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: ws, encoding: 'utf8' }).status, 0);
  const runDir = join(ws, '.runs', 'r1', 'zhongshu_draft');
  snapshotWorkspace(ws, runDir);
  const ok = describeSnapshot(runDir);
  assert.match(String(ok), /已全部带入 repo\//u);
  assert.match(String(ok), /2 个文件/u);

  // ③ 有跳过 → 警示句，并且点名是哪个文件、为什么
  const runDir2 = join(ws, '.runs', 'r2', 'zhongshu_draft');
  snapshotWorkspace(ws, runDir2, { maxFiles: 1, maxBytes: 1024 * 1024 });
  const bad = describeSnapshot(runDir2);
  assert.match(String(bad), /快照不全/u);
  assert.match(String(bad), /超过文件数上限/u);
  assert.match(String(bad), /\.repo-manifest\.json/u);
});

await test('白名单：.gitignore 里的文件也能强制带进 repo/（agent_development.md 场景）', () => {
  const ws = gitRepo();
  writeFileSync(join(ws, '.gitignore'), 'agent_development.md\n');
  writeFileSync(join(ws, 'agent_development.md'), '# 设计文档\n');
  writeFileSync(join(ws, 'a.ts'), 'export const a = 1;\n');
  mkdirSync(join(ws, 'docs'), { recursive: true });
  writeFileSync(join(ws, 'docs', 'note.md'), '# 笔记\n');
  assert.equal(spawnSync('git', ['add', '.gitignore', 'a.ts'], { cwd: ws, encoding: 'utf8' }).status, 0);

  // ① 不开白名单 → Git 没追踪就看不到
  const r1 = join(ws, '.runs', 'r1', 'zhongshu_draft');
  const s1 = snapshotWorkspace(ws, r1);
  assert.equal(existsSync(join(r1, 'repo', 'agent_development.md')), false);
  assert.deepEqual([...s1.included], []);

  // ② 文件 + 目录 + 通配都能命中，且记账进 manifest / baseline（否则交付算不出差异）
  const r2 = join(ws, '.runs', 'r2', 'zhongshu_draft');
  const s2 = snapshotWorkspace(ws, r2, undefined, { include: ['agent_development.md', 'docs'] });
  assert.deepEqual([...s2.included].sort(), ['agent_development.md', 'docs/note.md']);
  assert.ok(existsSync(join(r2, 'repo', 'agent_development.md')));
  assert.ok(existsSync(join(r2, 'repo', 'docs', 'note.md')));
  const manifest = JSON.parse(readFileSync(join(r2, '.repo-manifest.json'), 'utf8'));
  assert.equal(manifest.included_count, 2);
  const base = JSON.parse(readFileSync(join(r2, '.repo-baseline.json'), 'utf8'));
  assert.ok('agent_development.md' in base.files, '白名单文件必须进 baseline');
  assert.match(String(describeSnapshot(r2)), /含白名单带入 2 个/u);

  // ③ 通配写法
  const r3 = join(ws, '.runs', 'r3', 'zhongshu_draft');
  const s3 = snapshotWorkspace(ws, r3, undefined, { include: ['**/*.md'] });
  assert.ok(s3.included.includes('agent_development.md'));
  assert.ok(s3.included.includes('docs/note.md'));

  // ④ 白名单里的东西不存在 → 静默跳过，不报错
  const r4 = join(ws, '.runs', 'r4', 'zhongshu_draft');
  const s4 = snapshotWorkspace(ws, r4, undefined, { include: ['no_such_file.md'] });
  assert.deepEqual([...s4.included], []);
});

for (const dir of gitTmpRoots) {
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
}
try { rmSync(testTmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
summary('workspace.ts');
