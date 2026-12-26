/**
 * A1 / verify.ts —— 18 条断言（对应 §14.4 第四行）
 *
 * 覆盖：B9（04-todo schema / 编译证据 / 阶段产物）与 B10（待审清单）。
 */
import { assert, test, summary } from './harness.mjs';
import { join } from 'node:path';
import { checkEvidence, checkTodoSchema, fingerprint, renderTaskSheet, verifyStage } from '../src/verify.ts';

const court = join('C:', 'tmp', 'court');
const file = (path, text) => ({ path, text, sha: 'f'.repeat(64) });
const todoOf = (tasks) => JSON.stringify({ schema_version: 1, tasks });
const goodTask = {
  id: 'T-001',
  severity: 'blocker',
  claim: 'parse() 未处理空输入',
  evidence: 'evidence/parse-empty.log',
  scope: 'src/parse.ts:42',
  accept: 'npm test -- parse.empty',
  status: 'pending',
};
const arch = (extra = '') =>
  `# 架构方案\n\n${'说明文字。'.repeat(40)}\n\n## 采用的方案\n...\n\n## 优点\n实现简单，不引入新依赖。\n\n## 缺点\n吞吐一般，大文件要多占内存。\n${extra}`;
const compileEvidence = (code = 0) => file('evidence/zhongshu_draft-compile.txt', `npm run build\nEXIT_CODE=${code}\n`);

console.log('verify.ts');

await test('B9 合法 04-todo.json 通过', () => {
  assert.deepEqual([...checkTodoSchema(todoOf([goodTask]))], []);
});

await test('B9 缺 accept 拦下（不可验收的意见）', () => {
  const { accept, ...rest } = goodTask;
  assert.match(checkTodoSchema(todoOf([rest])).join('|'), /accept 缺失/u);
});

await test('B9 severity 非法拦下', () => {
  assert.match(checkTodoSchema(todoOf([{ ...goodTask, severity: 'huge' }])).join('|'), /severity 非法/u);
});

await test('B9 task id 重复拦下', () => {
  assert.match(checkTodoSchema(todoOf([goodTask, goodTask])).join('|'), /id 重复/u);
});

await test('B9 tasks 为空拦下（门下省没产出意见）', () => {
  assert.match(checkTodoSchema(todoOf([])).join('|'), /tasks 为空/u);
});

await test('B9 schema_version 不是 1 拦下', () => {
  assert.match(checkTodoSchema(JSON.stringify({ schema_version: 2, tasks: [goodTask] })).join('|'), /schema_version/u);
});

await test('B9 非 JSON 拦下（不抛错）', () => {
  assert.match(checkTodoSchema('{ nope').join('|'), /不是合法 JSON/u);
});

await test('B9 缺 claim 拦下', () => {
  const { claim, ...rest } = goodTask;
  assert.match(checkTodoSchema(todoOf([rest])).join('|'), /claim 缺失/u);
});

await test('B9 缺 evidence 拦下（红队必须带证据）', () => {
  const { evidence, ...rest } = goodTask;
  assert.match(checkTodoSchema(todoOf([rest])).join('|'), /evidence 缺失/u);
});

await test('B9 缺编译证据文件拦下', () => {
  assert.match(checkEvidence([], 'zhongshu_draft').join('|'), /缺少编译证据/u);
});

await test('B9 编译证据里没有 EXIT_CODE 拦下', () => {
  const problems = checkEvidence([file('evidence/zhongshu_draft-compile.txt', 'build ok\n')], 'zhongshu_draft');
  assert.match(problems.join('|'), /没有 EXIT_CODE/u);
});

await test('B9 编译证据 EXIT_CODE≠0 拦下', () => {
  const problems = checkEvidence([compileEvidence(2)], 'zhongshu_draft');
  assert.match(problems.join('|'), /编译\/测试没通过/u);
});

await test('B9 中书省缺 02-arch.md 拦下', () => {
  const v = verifyStage('zhongshu_draft', [compileEvidence()], court);
  assert.equal(v.ok, false);
  assert.match(v.detail, /缺少 02-arch.md/u);
});

await test('B9 02-arch.md 太短拦下', () => {
  const v = verifyStage('zhongshu_draft', [file('02-arch.md', '# 方案\n短'), compileEvidence()], court);
  assert.match(v.detail, /太短/u);
});

await test('B9 02-arch.md 不列优缺点拦下（§6.2 要求 1 个方案 + 优缺点）', () => {
  const v = verifyStage('zhongshu_draft', [file('02-arch.md', `# 架构\n\n${'说明。'.repeat(80)}\n就用这个方案。\n`), compileEvidence()], court);
  assert.match(v.detail, /优缺点/u);
});

await test('B9 尚书省 既无 05-impl 源码也无工作区改动 → 拦下', () => {
  const v = verifyStage('shangshu_impl', [file('05-impl/README.md', '# 空\n')], court);
  assert.match(v.detail, /尚书省什么都没交/u);
});

await test('B9 尚书省：工作区有改动（repo/ 形态）也算交付', () => {
  const v = verifyStage(
    'shangshu_impl',
    [file('evidence/shangshu_impl-compile.txt', 'EXIT_CODE=0\n')],
    court,
    { repoChanged: 2 },
  );
  assert.equal(v.ok, true, v.detail);
});

await test('B9 中书省合法产物 + 证据 → 通过，且指纹稳定', () => {
  const collected = [file('02-arch.md', arch()), compileEvidence()];
  const v = verifyStage('zhongshu_draft', collected, court);
  assert.equal(v.ok, true, v.detail);
  assert.match(v.detail, /验收门通过/u);
  assert.equal(fingerprint(collected), fingerprint(collected));
  assert.notEqual(fingerprint(collected), fingerprint([...collected].reverse()));
});

await test('B10 renderTaskSheet 列出每条的 id/severity/claim/验收命令', () => {
  const other = { ...goodTask, id: 'T-002', severity: 'minor', claim: '命名不规范' };
  const sheet = renderTaskSheet(todoOf([goodTask, other]));
  assert.match(sheet, /待审 2 条/u);
  assert.match(sheet, /\[blocker\] T-001/u);
  assert.match(sheet, /\[minor\] T-002/u);
  assert.match(sheet, /parse\(\) 未处理空输入/u);
  assert.match(sheet, /验收：npm test -- parse\.empty/u);
  // 已决的标出 status；坏 JSON / 空 tasks 不崩
  assert.match(renderTaskSheet(todoOf([{ ...goodTask, status: 'approved' }])), /\(approved\)/u);
  assert.match(renderTaskSheet('{ nope'), /不是合法 JSON/u);
  assert.match(renderTaskSheet(todoOf([])), /没有任何 task/u);
});

summary('verify.ts');
