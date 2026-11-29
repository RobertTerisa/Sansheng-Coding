/**
 * A1 / workspace.ts —— 5 条断言（对应 §14.4 第三行）
 *
 * 覆盖：STAGE_IO 的 key 是英文阶段名、只复制登记输入、幂等重建、
 * 只收登记产物、目录产物递归。
 */
import { assert, test, summary } from './harness.mjs';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256 } from '../src/journal.ts';
import { STAGE_IO, collectOutputs, prepareWorkdir } from '../src/workspace.ts';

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
const runDirOf = (court, stage) => join(court, '.runs', 'r1', stage);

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

summary('workspace.ts');
