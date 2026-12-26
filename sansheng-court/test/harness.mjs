/**
 * A1 的最小断言骨架：不依赖任何测试框架。
 * 计数口径与 §14.4 一致 —— 一个 test() 算一条，内部可含多条 assert。
 */
import assert from 'node:assert/strict';

let passed = 0;
const failures = [];

export { assert };

/**
 * 跑一条断言用例。
 * @param {string} name 用例名（会打印）
 * @param {() => void | Promise<void>} fn 用例体
 */
export async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ✔ ${name}`);
  } catch (cause) {
    failures.push({ name, cause });
    console.log(`  ✘ ${name}\n      ${cause instanceof Error ? cause.message : String(cause)}`);
    if (process.env.SANSHENG_TEST_TRACE === '1' && cause instanceof Error) console.error(cause.stack);
  }
}

/** 打印小结；有失败则以非 0 退出，方便当成闸门用 */
export function summary(label) {
  console.log(`\n${label}: ${passed} 通过 / ${failures.length} 失败（共 ${passed + failures.length} 条）`);
  if (failures.length > 0) {
    for (const f of failures) console.error(`FAIL ${f.name}: ${f.cause?.message ?? f.cause}`);
    process.exit(1);
  }
}

/** 64 位十六进制的假 sha，用于区分版本 */
export const sha = (n) => String(n).padStart(2, '0').repeat(32);
