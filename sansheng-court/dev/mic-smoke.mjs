/**
 * court-mic-smoke —— A6 闸门④的**一次性冒烟插件**（dev 用，不属于产品 8 个源文件）
 *
 * 它只做一件事：在真实 harness 里走一遍
 *     Gate.#ensureMic()  →  ctx.userQuestions.ask({ agent: mic, … })
 * 然后把人点的结果打到日志里。
 *
 * 为什么单独做这个：A6 要证伪的是 P0-1 ——「零 turn 的 session 会不会渲染出卡片」。
 * 走 /court run 要先把中书省真跑一遍（几十分钟 + 真模型调用）才到门禁；
 * 这个插件把"弹卡"这一步单独拎出来，5 秒就能试。
 *
 * 挂法（§14.3 的同一套）：
 *   - insert:
 *       - id: court-mic-smoke
 *         name: './mic-smoke/mic-smoke.mjs'
 *         config:
 *           courtSrc: 'file:///D:/Sansheng-Coding/sansheng-court/src/gate.ts'
 *           cwd: 'D:/Sansheng-Coding/sansheng-court/tmp-smoke'
 *           resultFile: 'D:/Sansheng-Coding/sansheng-court/tmp-smoke/mic-smoke.jsonl'
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const name = 'court-mic-smoke';

/** 只需要这三个服务；不需要 agents 之外的任何门禁相关服务 */
export const inject = ['agents', 'userQuestions'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文
 * @param {{courtSrc: string, cwd?: string, provider?: string, model?: string, delayMs?: number, resultFile?: string}} config
 */
export function apply(ctx, config) {
  // 结论同时落盘：app 的标准输出不一定被捕获，重载后也要能读到结果
  const sink = (line) => {
    ctx.logger.info(`[mic-smoke] ${line}`);
    if (typeof config.resultFile === 'string' && config.resultFile !== '') {
      try {
        mkdirSync(dirname(config.resultFile), { recursive: true });
        appendFileSync(config.resultFile, `${new Date().toISOString()} ${line}\n`, 'utf8');
      } catch {
        // 落盘失败不影响冒烟本身
      }
    }
  };

  // 等 UI 与插件树都稳定下来再弹卡，否则卡片可能在订阅建立之前发出去
  const timer = setTimeout(async () => {
    try {
      const gate = await import(config.courtSrc);
      const { Gate, planReviewQuestion, readDecision, ZHONGSHU_APPROVE } = gate;

      const instance = new Gate(ctx, {
        runId: `smoke-${Date.now()}`,
        cwd: config.cwd ?? process.cwd(),
        provider: config.provider ?? 'deepseek-official',
        model: config.model ?? 'deepseek-flash',
      });

      const question = planReviewQuestion(
        'zhongshu-approve',
        '[mic-smoke] 这是一张 A6 冒烟卡：人在 UI 里点一下，证明零 turn 的 agent 也能弹卡',
        '如果你能看到这段 detail 并且选项里有「同意，进入门下省」，说明 P0-1 得证。\n' +
          '版本号只是占位，不代表任何真实产物。',
        '0'.repeat(64),
        ZHONGSHU_APPROVE,
      );

      sink('asking…');
      const outcome = await instance.ask([question], new AbortController().signal);
      if (outcome.kind === 'answered') {
        const decision = readDecision(outcome.answer.answers[0], ZHONGSHU_APPROVE);
        sink(`answered ✅ 选了什么=${JSON.stringify(outcome.answer.answers[0])} → 裁决=${JSON.stringify(decision)}`);
        sink('P0-1：卡片送达且能收回答案 ✅');
      } else if (outcome.kind === 'cancelled') {
        sink(`cancelled（人/信号取消了这张卡）code=${outcome.code}`);
        sink('P0-1：ask() 通道正常，但这次没有拿到答案');
      } else {
        sink(`broken ❌ code=${outcome.code} message=${outcome.message}`);
        sink('P0-1：没拿到答案（通道故障或 agent 被释放）');
      }
      await instance.dispose();
    } catch (cause) {
      ctx.logger.error(`[mic-smoke] 失败：${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`);
    }
  }, config.delayMs ?? 8_000);

  ctx.effect(() => () => clearTimeout(timer));
}
