/**
 * mic-smoke-a —— 方案 A 的一次性试验（dev 用，不属于产品源文件）
 *
 * 命题：把 `userQuestions.ask()` 的持有者换成**人正在看的那个 session 的 agent**，
 * 卡片会不会落在人眼前？
 *
 * 挑人规则（按优先级）：
 *   1) config.holderId 命中（钉死某个 session）
 *   2) cwd 命中 config.preferredCwd 的 live root 里，**createdAt 最新**的那个
 *   3) 实在没有，就退到"最新的非 court-* root"
 * 并且会**等**：每 2s 轮询一次，直到 config.waitMs 到期或者出现候选。
 * （人可能正在切会话，agent 是切过去才活的。）
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const name = 'court-mic-smoke-a';

export const inject = ['agents', 'userQuestions'];

export function apply(ctx, config) {
  const sink = (line) => {
    ctx.logger.info(`[mic-smoke-a] ${line}`);
    if (typeof config.resultFile === 'string' && config.resultFile !== '') {
      try {
        mkdirSync(dirname(config.resultFile), { recursive: true });
        appendFileSync(config.resultFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
      } catch {
        /* 落盘失败不影响试验 */
      }
    }
  };

  const waitMs = Number.isSafeInteger(config.waitMs) ? config.waitMs : 90_000;
  const deadline = Date.now() + waitMs;
  let lastSeen = '';
  let done = false;

  const pick = () => {
    const roots = ctx.agents.roots().filter((a) => !String(a.id).startsWith('court-'));
    const created = (a) => Number(a.session?.header?.createdAt ?? 0);
    if (typeof config.holderId === 'string' && config.holderId !== '') {
      return roots.find((a) => String(a.id) === config.holderId);
    }
    const wanted = typeof config.preferredCwd === 'string' ? config.preferredCwd.toLowerCase() : '';
    const inCwd = roots.filter((a) => String(a.session?.header?.cwd ?? '').toLowerCase() === wanted);
    if (inCwd.length > 0) return inCwd.sort((x, y) => created(y) - created(x))[0];
    return roots.sort((x, y) => created(y) - created(x))[0];
  };

  const tick = async () => {
    if (done) return;
    try {
      const roots = ctx.agents.roots().filter((a) => !String(a.id).startsWith('court-'));
      const snapshot = roots.map((a) => `${String(a.id)}@${String(a.session?.header?.cwd ?? '-')}`).sort().join(' | ');
      if (snapshot !== lastSeen) {
        lastSeen = snapshot;
        sink(`候选人变更（${roots.length}）：${snapshot || '(无)'}`);
      }
      const holder = pick();
      if (holder === undefined) {
        if (Date.now() > deadline) { sink('等不到任何 live root：方案 A 无法验证'); done = true; return; }
        setTimeout(tick, 2000);
        return;
      }
      done = true;
      const { planReviewQuestion, readDecision, ZHONGSHU_APPROVE } = await import(config.courtSrc);
      sink(`holder = ${String(holder.id)} cwd=${String(holder.session?.header?.cwd ?? '-')}`);
      sink(`  get(id)===holder → ${ctx.agents.get(holder.id) === holder} | roots().includes → ${ctx.agents.roots().includes(holder)}`);

      const question = planReviewQuestion(
        'zhongshu-approve',
        '[方案A试验] 这张卡如果出现在你眼前，就说明"用人的 session agent 当代问者"成立',
        '这是方案 A 的可行性试验，不是真产物。\n点「同意，进入门下省」即可；不想点可以直接取消。',
        '0'.repeat(64),
        ZHONGSHU_APPROVE,
      );
      sink('asking…');
      const answer = await ctx.userQuestions.ask({ questions: [question], agent: holder, signal: new AbortController().signal });
      const decision = readDecision(answer.answers[0], ZHONGSHU_APPROVE);
      sink(`answered ✅ answers=${JSON.stringify(answer.answers[0])} → 裁决=${JSON.stringify(decision)}`);
      sink('方案 A：成立 ✅');
    } catch (cause) {
      const text = cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
      sink(`failed ❌ ${text}`);
    }
  };

  const timer = setTimeout(tick, config.delayMs ?? 15_000);
  ctx.effect(() => () => clearTimeout(timer));
}
