/**
 * A1 / journal.ts —— 8 条断言（对应 §14.4 第二行）
 *
 * 覆盖：P0-5（WAL 顺序 / 撕裂末行可修复 / 损坏不静默）、B12（快照名 64 位）、
 * B2（行形状）、state.json 可重建且不反复重写。
 */
import { assert, test, summary, sha } from './harness.mjs';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_BUDGET, initialState } from '../src/machine.ts';
import {
  appendLine,
  loadState,
  persistArtifact,
  readJournal,
  replay,
  sha256,
  sha7,
  writeStateAtomic,
} from '../src/journal.ts';

const mk = () => mkdtempSync(join(tmpdir(), 'court-a1-'));
const jpath = (dir) => join(dir, 'journal.jsonl');
const push = (dir, event, actor = 'driver', stage = null, op = 'stage') =>
  appendLine(dir, { actor, stage, op, event });

console.log('journal.ts');

await test('P0-5 撕裂末行默认抛错（不静默丢事件）', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  // 模拟掉电：写半行
  appendFileSync(jpath(dir), '{"v":1,"seq":2,"ts":"x","actor":"driver"');
  assert.throws(() => readJournal(dir), /末行不完整/u);
});

await test('P0-5 repair 截断到最后一条完整行，并报 repaired=true', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  appendFileSync(jpath(dir), '{"v":1,"seq":2,"ts":"x","actor":"driver"');
  const read = readJournal(dir, { repair: true });
  assert.equal(read.repaired, true);
  assert.equal(read.lines.length, 1);
  // 截断后能继续追加，seq 接着 2
  const next = push(dir, { kind: 'halt', reason: 'x' });
  assert.equal(next.seq, 2);
});

await test('中间行损坏一律抛错（真损坏，交给人）', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  // 坏行 + 一个合法末行：坏行不在末位 → 真损坏，必须抛错
  appendFileSync(jpath(dir), 'not-json\n');
  const lastGood = { v: 1, seq: 2, ts: 'x', actor: 'driver', stage: null, op: 'gate', event: { kind: 'halt', reason: 'x' } };
  appendFileSync(jpath(dir), `${JSON.stringify(lastGood)}\n`);
  assert.throws(() => readJournal(dir), /非末行/u);
});

await test('seq 断号抛错（断号即丢记录）', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  appendFileSync(jpath(dir), `${JSON.stringify({ v: 1, seq: 9, ts: 'x', actor: 'driver', stage: null, op: 'stage', event: { kind: 'halt', reason: 'x' } })}\n`);
  assert.throws(() => readJournal(dir), /断号/u);
});

await test('B12 快照名是完整 64 位 sha256，sha7 只是它的前 7 位', () => {
  const dir = mk();
  const body = '# 架构方案\n\n'.repeat(400); // > INLINE_LIMIT，强制走 blob
  const line = persistArtifact(dir, 'zhongshu', '02-arch.md', body, 'r0', false);
  const full = sha256(body);
  assert.equal(full.length, 64);
  assert.equal(sha7(body), full.slice(0, 7));
  assert.equal(line.blob, `snapshots/${full}`);
  assert.equal(line.sha, full);
  assert.ok(existsSync(join(dir, 'snapshots', full)), 'snapshot 必须按完整 sha 落盘');
  assert.deepEqual(readdirSync(join(dir, 'snapshots')), [full]);
});

await test('write 行只记账、不参与回放；replay 拒绝非法事件', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  persistArtifact(dir, 'zhongshu', '02-arch.md', '# a\n', 'r0', false); // write 行
  push(dir, { kind: 'stage_done', artifact_path: '02-arch.md', artifact_sha: sha(2) }, 'zhongshu');
  const { lines } = readJournal(dir);
  const state = replay(lines, DEFAULT_BUDGET);
  assert.equal(state.stage, 'zhongshu_gate');
  assert.equal(lines.filter((l) => l.op === 'write').length, 1);
  // 直接塞一个非法事件（gate 不匹配）必须被 replay 拒绝
  assert.throws(
    () => replay([{ v: 1, seq: 1, ts: 'x', actor: 'driver', stage: null, op: 'stage', event: { kind: 'submit' } }], DEFAULT_BUDGET),
    /被状态机拒绝/u,
  );
});

await test('state.json 删除后可由 journal 全量重建（等于原状态）', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  push(dir, { kind: 'stage_done', artifact_path: '02-arch.md', artifact_sha: sha(2) }, 'zhongshu');
  const first = loadState(dir, DEFAULT_BUDGET);
  assert.equal(first.rewritten, true);
  rmSync(join(dir, 'state.json'));
  const second = loadState(dir, DEFAULT_BUDGET);
  assert.equal(second.rewritten, true);
  assert.deepEqual(second.state, first.state);
});

await test('B7 第二次 loadState 不再重写（无反复 drift）', () => {
  const dir = mk();
  push(dir, { kind: 'run', run_id: 'r1', spec_sha: sha(1) }, 'human', null, 'run');
  const first = loadState(dir, DEFAULT_BUDGET);
  const before = readFileSync(join(dir, 'state.json'), 'utf8');
  const second = loadState(dir, DEFAULT_BUDGET);
  assert.equal(first.rewritten, true);
  assert.equal(second.rewritten, false, 'state.json 一致时不得再追加 driver 事件');
  assert.equal(readFileSync(join(dir, 'state.json'), 'utf8'), before);
  assert.equal(readJournal(dir).lines.filter((l) => l.op === 'meter').length, 1, '只允许第一次那条重建留痕');
  // 直接写一份权威状态也不应引入 drift
  writeStateAtomic(dir, initialState());
  assert.equal(loadState(dir, DEFAULT_BUDGET).rewritten, true);
});

summary('journal.ts');
