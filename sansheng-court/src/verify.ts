/**
 * Sansheng-Coding — 验收门（§3.2 守卫的落地实现，B9）
 *
 * 只读文件、纯函数，不执行任何命令：编译/测试由阶段 agent 自己跑并落
 * `evidence/<stage>-compile.txt`，这里验的是"证据存在且退出码为 0"。
 *
 * @module sansheng-court/verify
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './journal.ts';
import type { Collected } from './workspace.ts';

/** 验收结果 */
export interface VerifyVerdict {
  readonly ok: boolean;
  /** 人读的结论（失败时进 stage_failed，也写 evidence/<stage>-gate.txt） */
  readonly detail: string;
}

const SEVERITIES: ReadonlySet<string> = new Set(['blocker', 'major', 'minor']);

/** 取一份产物（主产物可能是目录，取首个命中） */
function find(collected: readonly Collected[], path: string): Collected | undefined {
  return collected.find((file) => file.path === path || file.path.startsWith(`${path}/`));
}

/** `05-impl/` 下是否真的有可编译的东西（至少一个源文件，且不是空文件） */
function implLooksReal(collected: readonly Collected[]): boolean {
  const files = collected.filter((file) => file.path.startsWith('05-impl/'));
  return files.some((file) => /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|h|cc|cpp)$/u.test(file.path) && file.text.trim() !== '');
}

/**
 * 校验 `04-todo.json` 的 schema（§7.1）。
 *
 * @param text - 文件全文
 * @returns 问题列表；空数组 = 通过
 */
export function checkTodoSchema(text: string): readonly string[] {
  const problems: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (cause) {
    return [`04-todo.json 不是合法 JSON：${cause instanceof Error ? cause.message : String(cause)}`];
  }
  const root = parsed as { schema_version?: unknown; tasks?: unknown };
  if (root.schema_version !== 1) problems.push(`schema_version 必须是 1，实际 ${JSON.stringify(root.schema_version)}`);
  if (!Array.isArray(root.tasks)) return [...problems, 'tasks 必须是数组'];
  if (root.tasks.length === 0) problems.push('tasks 为空：门下省没产出任何意见');
  const seen = new Set<string>();
  root.tasks.forEach((raw, index) => {
    const task = raw as Record<string, unknown>;
    const at = `tasks[${index}]`;
    if (typeof task.id !== 'string' || task.id.trim() === '') problems.push(`${at}.id 缺失`);
    else if (seen.has(task.id)) problems.push(`${at}.id 重复：${task.id}`);
    else seen.add(task.id);
    if (typeof task.severity !== 'string' || !SEVERITIES.has(task.severity)) problems.push(`${at}.severity 非法（blocker|major|minor）`);
    if (typeof task.claim !== 'string' || task.claim.trim() === '') problems.push(`${at}.claim 缺失`);
    // §7.1 铁律：没有 accept 的意见不许进 04-todo.json
    if (typeof task.accept !== 'string' || task.accept.trim() === '') problems.push(`${at}.accept 缺失（不可验收的意见）`);
    if (typeof task.evidence !== 'string' || task.evidence.trim() === '') problems.push(`${at}.evidence 缺失（红队必须带证据）`);
  });
  return problems;
}

/**
 * 校验 `evidence/<stage>-compile.txt`：必须存在，且含 `EXIT_CODE=0`。
 *
 * @param collected - 阶段产物
 * @param stage - 阶段名（决定 evidence 文件名）
 * @returns 问题列表；空数组 = 通过
 */
export function checkEvidence(collected: readonly Collected[], stage: string): readonly string[] {
  const name = `evidence/${stage}-compile.txt`;
  const file = find(collected, name);
  if (file === undefined) return [`缺少编译证据 ${name}（阶段 agent 必须自己跑编译并把输出落在这里）`];
  const exit = /EXIT_CODE=(-?\d+)/u.exec(file.text);
  if (exit === null) return [`${name} 里没有 EXIT_CODE=<n> 行，无法判定编译结果`];
  if (exit[1] !== '0') return [`${name} 显示 EXIT_CODE=${exit[1]}：编译/测试没通过`];
  return [];
}

/**
 * 一个阶段的验收门。
 *
 * @param stage - 阶段名
 * @param collected - 该阶段从工作目录收回的产物
 * @param courtDir - court/ 目录（用于报告落点提示）
 * @returns 结论
 */
export function verifyStage(
  stage: string,
  collected: readonly Collected[],
  courtDir: string,
  extra?: { readonly repoChanged?: number; readonly mode?: 'greenfield' | 'existing' },
): VerifyVerdict {
  const problems: string[] = [];

  if (stage === 'zhongshu_draft') {
    const arch = find(collected, '02-arch.md');
    if (arch === undefined) problems.push('缺少 02-arch.md');
    else {
      if (arch.text.trim().length < 200) problems.push(`02-arch.md 太短（${arch.text.trim().length} 字符），不像方案`);
      // §6.2 要求"给出 1 个方案，罗列优缺点"（原为"2 个方案 + 推荐"，已由人拍板改掉）
      if (!/(优点|优势|好处)/iu.test(arch.text)) problems.push('02-arch.md 没有列出优点（单一方案必须罗列优缺点）');
      if (!/(缺点|劣势|不足|代价)/iu.test(arch.text)) problems.push('02-arch.md 没有列出缺点（单一方案必须罗列优缺点）');
    }
    // 中书省**不查编译证据**（用户拍板）：它交的是纸面方案 + 骨架，不强制它把东西跑通；
    // 真正的"编译证据"由尚书省交（下面 shangshu_impl 分支仍然查）。
    // `checkEvidence()` 本身保留，供尚书省与将来的阶段复用。
  }

  if (stage === 'menxia_review' || stage === 'menxia_query') {
    const todo = find(collected, '04-todo.json');
    if (todo === undefined) problems.push('缺少 04-todo.json');
    else problems.push(...checkTodoSchema(todo.text));
  }

  if (stage === 'shangshu_impl') {
    // 两种交付形态都算数：
    //  · 从零生成 → 05-impl/ 里有真实源文件（老形态）
    //  · 改已有项目 → 副本 repo/ 里相对开工前有改动（甲+丁 之后的形态）
    const repoChanged = extra?.repoChanged ?? 0;
    if (extra?.mode === 'existing') {
      if (repoChanged === 0) problems.push('已有项目模式下，尚书省没有在 worktree 中产生任何文件改动');
    } else if (!implLooksReal(collected) && repoChanged === 0) {
      problems.push('既没有 05-impl/ 下的源文件，工作区也没有任何改动（尚书省什么都没交）');
    }
    problems.push(...checkEvidence(collected, stage));
  }

  const ok = problems.length === 0;
  const detail = ok
    ? `${stage} 验收门通过（产物 ${collected.length} 个；证据目录 ${join(courtDir, 'evidence')}）`
    : `${stage} 验收门未通过：\n- ${problems.join('\n- ')}`;
  return { ok, detail };
}

/** 给调试用的产物版本指纹（一眼看出收的是哪一版） */
export function fingerprint(collected: readonly Collected[]): string {
  return sha256(collected.map((file) => `${file.path}:${file.sha}`).join('\n')).slice(0, 12);
}

/**
 * 把 `04-todo.json` 渲染成给人看的**待审清单**（B10 方案 1）。
 *
 * 方案 1 不做逐条卡片，所以这张清单就是"逐条 UI"在本版本的全部形态：
 * 人靠它拿到 task id，再用 `/court task <id> <verdict> <理由>` 裁决。
 * 因此每行必须同时给出 **id + severity + claim + 验收命令**——缺一个就没法做决定。
 *
 * @param todo - 04-todo.json 全文
 * @returns 可直接显示的多行文本（解析失败时给出明确原因，不抛错）
 */
export function renderTaskSheet(todo: string): string {
  let parsed: { tasks?: readonly Record<string, unknown>[] };
  try {
    parsed = JSON.parse(todo) as { tasks?: readonly Record<string, unknown>[] };
  } catch (cause) {
    return `⚠ 04-todo.json 不是合法 JSON，无法生成待审清单：${cause instanceof Error ? cause.message : String(cause)}`;
  }
  const tasks = parsed.tasks ?? [];
  if (tasks.length === 0) return '⚠ 04-todo.json 里没有任何 task';
  const lines = tasks.map((task, index) => {
    const id = typeof task.id === 'string' ? task.id : `#${index + 1}`;
    const severity = typeof task.severity === 'string' ? task.severity : '?';
    const claim = typeof task.claim === 'string' ? task.claim : '(无 claim)';
    const accept = typeof task.accept === 'string' ? task.accept : '(无 accept)';
    const status = typeof task.status === 'string' ? task.status : 'pending';
    const mark = status === 'pending' ? '' : ` (${status})`;
    return `${String(index + 1).padStart(2, ' ')}. [${severity}] ${id}${mark} ${claim}\n      验收：${accept}`;
  });
  return [`待审 ${tasks.length} 条（证据见 evidence/，评审全文见 03-redteam.md）`, ...lines].join('\n');
}
