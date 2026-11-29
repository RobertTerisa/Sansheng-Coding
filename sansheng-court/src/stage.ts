/**
 * Sansheng-Coding — StageRunner（§6.3）
 *
 * 要点（全部按 EAC 0.1.1-rc.2 的实测 API）：
 *  - `AgentHandle` 只有 `{ agent, dispose() }`，**没有 `run()`**
 *  - preset 不在 `agentOptions` 里，走 `meta.agentPreset` + `setup` 里的 `agentPresets.mount()`
 *  - 工具白名单只能通过 agent 作用域的 `tools.restrict()` 限制
 *  - 驱动方式：`agent.followup(createUserMessage(...))` → 等 running → 等 idle
 *  - **产物必须在 `dispose()` 之前收走**（P0-10）
 *
 * @module sansheng-court/stage
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import type { Collected } from './workspace.ts';

/** 一个阶段的运行请求 */
export interface StageRequest {
  readonly runId: string;
  /** 阶段名（§3.1），同时决定工作目录名 */
  readonly stage: string;
  /** preset 目录名，如 `court-zhongshu` */
  readonly presetId: string;
  /** 工具白名单（§5.4）；**不放 `ask_user_question`** */
  readonly allow: readonly string[];
  /** 工作副本目录 = 写围栏根 */
  readonly cwd: string;
  readonly prompt: string;
  readonly provider: string;
  readonly model: string;
  /** 外部取消（`/court halt` / 插件卸载） */
  readonly signal: AbortSignal;
  /** 等待 turn 进入 running 的宽限（默认 3s）；超时视为"已同步启动"，继续等 idle */
  readonly startGraceMs?: number;
  /** 单轮机器工时上限（默认 30min）；超时即 `stage_failed`，不是无限等 */
  readonly timeoutMs?: number;
  /** 收产物：**由本 runner 在 dispose 之前调用**，顺序由这里保证 */
  readonly collect: () => readonly Collected[];
  /**
   * 给这个阶段 agent 的会话钉一个标题（人要在侧边栏里找到它、全程围观）。
   *
   * 阶段 agent 跑在**自己的会话**里（§5 隔离），人在 UI 里默认看不到；
   * 有名字之后它就像一个普通对话一样挂在侧边栏，点进去能看完整的
   * 推理流 / 工具调用 / 文件改动 —— 这是"人可观摩"的唯一现实途径。
   */
  readonly title?: string;
  /**
   * agent 建好、还没开跑时回调一次（给调用方留"围观入口"用）。
   *
   * 返回值若是一个函数，会在阶段结束（dispose 之前）被调用，用来收掉订阅。
   *
   * @param agent - 刚发布、即将被驱动的阶段 agent
   */
  readonly onStart?: (agent: Agent) => void | (() => void);
}

export type StageResult =
  | { readonly ok: true; readonly agentId: SessionId; readonly collected: readonly Collected[] }
  | { readonly ok: false; readonly reason: string; readonly timedOut: boolean };

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_GRACE_MS = 3_000;

/**
 * 尽量拿到 agent 作用域下**可见的工具名**（B5 的自检探针）。
 *
 * 这里刻意不做"猜 API"式硬依赖：探测不到就返回 `null`，由调用方降级为告警。
 * 因为"探测失败"和"白名单配错"是两种完全不同的故障，不能混成一个。
 *
 * @param tools - `agentCtx.tools`
 * @param scope - 观察作用域（= 该 agent）。**必须传**：不传拿到的是全局视图，
 *   不含 `restrict()` 的结果，会把"已被限制掉的工具"误报成可见。
 * @returns 可见工具名列表；拿不到返回 null
 */
function visibleToolNames(tools: unknown, scope: unknown): readonly string[] | null {
  const box = tools as {
    /** EAC 0.1.1-rc.2 的真实 API：`ToolRuntime.schemas(scope?: ScopeKey): ToolSchema[]` */
    schemas?: (scope?: unknown) => unknown;
    list?: () => unknown;
    available?: () => unknown;
    names?: () => unknown;
  };
  const probes: readonly (() => unknown)[] = [
    () => box.schemas?.(scope),
    () => box.schemas?.(),
    () => box.list?.(),
    () => box.available?.(),
    () => box.names?.(),
  ];
  for (const probe of probes) {
    try {
      const value = probe();
      if (!Array.isArray(value)) continue;
      return value.map((item) =>
        typeof item === 'string' ? item : String((item as { name?: unknown }).name ?? item),
      );
    } catch {
      // 探测失败不是错误，换下一个探针
    }
  }
  return null;
}

/** 超时专用错误，便于上层分辨"卡住"和"报错" */
export class StageTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StageTimeoutError';
  }
}

/**
 * 跑一个阶段：建 agent → 挂 preset → 限工具 → 发 prompt → 等它闲下来 → 收产物 → dispose。
 *
 * @param ctx - 插件上下文
 * @param req - 阶段请求
 * @returns 成功（带产物）或失败原因
 */
export async function runStage(ctx: Context, req: StageRequest): Promise<StageResult> {
  const sessionId = SessionId(`court-${req.runId}-${req.stage}-${Date.now()}`);
  let handle: AgentHandle;
  try {
    handle = await ctx.agents.create({
      sessionId,
      // preset 是 meta 字段，不是 agentOptions 字段
      meta: { cwd: req.cwd, agentPreset: req.presetId },
      agentOptions: { provider: req.provider, model: req.model },
      signal: req.signal,
      setup: async (agentCtx) => {
        // 官方文档：preset 只能在 setup 里 mount，且必须在 agent 发布前完成
        await ctx.agentPresets.mount(agentCtx, req.presetId);
        // 白名单只能作用在 agent 作用域；全局 restrict 会抛错（A3 实测：错误文案见下）
        try {
          agentCtx.tools.restrict({ allow: [...req.allow] });
        } catch (cause) {
          // EAC 0.1.1-rc.2 的 restrict() 自己就会拒绝未知名字，并列出 known global tools。
          // 这里把"该 agent 此刻实际可见的清单"也带上（A5 闸门要求的形状），
          // 因为"配错名字"和"preset 没挂这个工具"是两种不同的错法。
          const seen = visibleToolNames(agentCtx.tools, agentCtx.agent);
          throw new Error(
            `工具白名单被 harness 拒绝：${errorText(cause)}` +
              `（该 agent 实际可见：${seen === null ? '(拿不到清单)' : seen.join(', ') || '(空)'}）——` +
              '请按 harness 的真实注册名修 Config.allow（§5.4：只能写全局工具名，且不能写 run_code）',
          );
        }
        // B5 自检：核对限制之后的可见清单，命中不了就直接失败（放在 agent 发布之前）。
        // **必须传 agent 作用域**：不传拿到的是全局视图，会把刚被 restrict 掉的工具
        // 又算成"可见"，等于白查（A3 实测：schemas() 与 schemas(agent) 结果不同）。
        const visible = visibleToolNames(agentCtx.tools, agentCtx.agent);
        if (visible === null) {
          // 探测不到可见清单时只告警：宁可少一层自检，也不能因为探测失败把阶段卡死
          ctx.logger.warn(
            `[court] 无法核对工具白名单（拿不到可见工具清单），已按配置放行：${req.allow.join(', ')}`,
          );
          return;
        }
        const missed = req.allow.filter((name) => !visible.includes(name));
        if (missed.length > 0) {
          throw new Error(
            `白名单名字未命中任何已注册工具：${missed.join(', ')}` +
              `（该 agent 实际可见：${visible.join(', ') || '(空)'}）——` +
              '请按 harness 的真实注册名修 Config.allow（§5.4）',
          );
        }
      },
    });
  } catch (cause) {
    return { ok: false, reason: `创建阶段 agent 失败：${errorText(cause)}`, timedOut: false };
  }

  const agent: Agent = handle.agent;
  // 先把"围观入口"准备好：给会话钉标题，人就能在侧边栏点进来看着它跑。
  titleStageSession(ctx, agent, req.title);
  let stopOnStart: (() => void) | undefined;
  try {
    const returned = req.onStart?.(agent);
    if (typeof returned === 'function') stopOnStart = returned;
  } catch (cause) {
    ctx.logger.warn(`[court] 阶段启动回调失败（不影响流程）：${errorText(cause)}`);
  }
  try {
    await agent.whenIdle();                                                          // 0) 就绪
    agent.followup(
      createUserMessage({ content: [{ type: 'text', text: req.prompt }], source: { kind: 'user' } }),
    );
    await waitRunning(ctx, agent, req.startGraceMs ?? DEFAULT_GRACE_MS, req.signal);  // 1) 确认真的开跑
    await waitIdle(agent, req.timeoutMs ?? DEFAULT_TIMEOUT_MS, req.signal);           // 2) 等到真的结束
    const collected = req.collect();                                                  // 3) **先收产物**
    return { ok: true, agentId: agent.id, collected };                                // 4) 再由 finally 释放
  } catch (cause) {
    return { ok: false, reason: errorText(cause), timedOut: cause instanceof StageTimeoutError };
  } finally {
    // 先收掉 onStart 返回的订阅（阶段镜像），再释放 agent
    try {
      stopOnStart?.();
    } catch {
      // 收订阅失败不影响释放
    }
    // 每阶段一个 session，用完即释放；dispose 会停 loop、注销 agent、拆作用域
    await handle.dispose();
  }
}

/**
 * 等 agent 进入 running（P0-10 ①）。
 *
 * 用 `agent/status` 确认"turn 真的开跑了"；宽限期到点还没收到 running，就当
 * "同步启动、事件已错过"，直接放行——这样两种实现都不会被误判。
 */
async function waitRunning(ctx: Context, agent: Agent, graceMs: number, signal: AbortSignal): Promise<void> {
  const want = String(agent.id);
  let off: (() => void) | undefined;
  const seen = new Promise<void>((resolve) => {
    off = ctx.on(
      'agent/status',
      ({ agent: who, status }) => {
        if (status === 'running' && String(who.id) === want) resolve();
      },
      { global: true },
    );
  });
  try {
    await Promise.race([seen, delay(graceMs, signal)]);
  } finally {
    off?.();
  }
}

/** 等 agent 回到 idle，并带超时（P0-10 ②） */
async function waitIdle(agent: Agent, timeoutMs: number, signal: AbortSignal): Promise<void> {
  await Promise.race([
    agent.whenIdle(),
    delay(timeoutMs, signal).then(() => {
      throw new StageTimeoutError(`阶段超时：${Math.round(timeoutMs / 60_000)}min 内没有回到 idle（机器工时计入预算）`);
    }),
  ]);
}

/** 可被 signal 提前打断的定时器 */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new Error('阶段被取消（signal aborted）'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 给阶段 agent 的会话钉标题（`sessionTitle` 是**软依赖**，没有就不钉）。
 *
 * @param ctx - 插件上下文
 * @param agent - 刚建好、还没跑起来的阶段 agent
 * @param title - 想要的会话名，如 `court · 中书省 第1轮`
 */
export function titleStageSession(ctx: Context, agent: Agent, title: string | undefined): void {
  if (title === undefined || title.trim() === '') return;
  try {
    const svc = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessionTitle') as
      | { rename?: (session: unknown, title: string) => unknown }
      | undefined;
    svc?.rename?.(agent.session, title.slice(0, 60));
  } catch (cause) {
    ctx.logger.warn(`[court] 阶段会话改名失败（不影响流程）：${errorText(cause)}`);
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);
}
