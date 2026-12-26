import assert from 'node:assert/strict';
import { classifyZhongshuReview } from '../codex/controller.mjs';

const cases = [
  ['only agree', { agree: true, reject: false }, { kind: 'approve', bothSelected: false, reason: '' }],
  ['only reject with reason', { agree: false, reject: true, reason: '缺持久化方案' }, { kind: 'reject', bothSelected: false, reason: '缺持久化方案' }],
  ['only reject without reason', { agree: false, reject: true, reason: '  ' }, { kind: 'invalid' }],
  ['both select auto reject with reason', { agree: true, reject: true, reason: '接口边界不清' }, { kind: 'reject', bothSelected: true, reason: '接口边界不清' }],
  ['both select but no reason', { agree: true, reject: true, reason: '' }, { kind: 'invalid' }],
  ['neither selected', { agree: false, reject: false, reason: 'x' }, { kind: 'invalid' }],
  ['missing fields', {}, { kind: 'invalid' }],
];

for (const [name, input, expected] of cases) {
  const actual = classifyZhongshuReview(input);
  assert.equal(actual.kind, expected.kind, name);
  if (expected.kind !== 'invalid') {
    assert.equal(actual.bothSelected, expected.bothSelected, name);
    assert.equal(actual.reason, expected.reason, name);
  } else {
    assert.match(actual.error, /至少选择|必须填写/u, name);
  }
}

console.log(`Codex gate review semantics (Zhongshu + Shangshu): ${cases.length}/${cases.length} passed`);
