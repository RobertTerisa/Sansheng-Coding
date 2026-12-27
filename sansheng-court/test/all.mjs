/**
 * A1 总闸门：跑完 4 个套件，汇总断言数。
 *
 * 用法：node test/all.mjs
 * 退出码非 0 = 有套件失败（可直接当 CI/闸门用）。
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const suites = [
  ['machine.ts', 'machine.test.mjs', 35],
  ['journal.ts', 'journal.test.mjs', 8],
  ['workspace.ts', 'workspace.test.mjs', 10],
  ['verify.ts', 'verify.test.mjs', 19],
  ['flow-skeleton.mjs', 'flow-skeleton.test.mjs', 12],
  ['workflow-integration.mjs', 'workflow-integration.test.mjs', 3],
];

let total = 0;
let expected = 0;
let failed = 0;

for (const [label, file, want] of suites) {
  const r = spawnSync(process.execPath, [join(here, file)], { encoding: 'utf8' });
  process.stdout.write(r.stdout ?? '');
  if (r.stderr) process.stderr.write(r.stderr);
  expected += want;
  const m = /(\d+) 通过 \/ (\d+) 失败（共 (\d+) 条）/u.exec(r.stdout ?? '');
  const got = m === null ? 0 : Number(m[1]);
  total += got;
  if (r.status !== 0 || got !== want) failed += 1;
}

console.log(`\nA1 总闸门：${total} / ${expected} 条断言通过；失败套件 ${failed} 个`);
if (failed > 0 || total !== expected) {
  console.error('A1 未通过：先修断言，不要往下走（§开发动作 A1 是硬闸）');
  process.exit(1);
}
console.log('A1 通过：可以进入 A2');
