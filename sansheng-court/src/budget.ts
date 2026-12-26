/**
 * Sansheng-Coding — 机器工时计量（§9）
 *
 * 只算机器，不算人：`ask()` 在 EAC 0.1.1 里是无限期阻塞（没有超时参数），
 * 按挂钟计时会惩罚"人认真审"，而认真审正是本项目的立身之本。
 *
 * 打点唯一来源：`agent/status`（`AgentStatus = 'idle' | 'running'`）。
 * 累计值落进 journal（`meter` / `active_ms` 事件），所以崩溃恢复后不会清零。
 *
 * @module sansheng-court/budget
 */

import type { Context } from '@deepseek-ai/cordis';

/** 一段时间区间的现场快照，用于熔断时解释"为什么"（B8） */
export interface ClockSnapshot {
  /** 参与计时的 agent id（舞台 agent） */
  readonly agents: readonly string[];
  /** 本区间实际时长 */
  readonly deltaMs: number;
  /** 本区间结束时的累计值（含本次） */
  readonly totalMs: number;
}

export interface ActiveClockOptions {
  readonly runId: string;
  /** 已从 journal 恢复的累计值（B8：重载后不清零） */
  readonly restoredMs?: number;
  /** 一次计时区间结束时回调；调用方负责落 journal */
  readonly onDelta: (deltaMs: number, snapshot: ClockSnapshot) => void;
}

/**
 * 累计"本 run 的舞台 agent 在跑"的时间。
 *
 * 只统计 id 以 `court-<runId>-` 开头的 agent —— 话筒 agent（`court-gate-*`）
 * 永远 idle，天然不计；人的审阅时间也不计。
 */
export class ActiveClock {
  readonly #ctx: Context;
  readonly #opts: ActiveClockOptions;
  readonly #running = new Set<string>();
  #since = 0;
  #total = 0;
  #stop: (() => void) | undefined;

  constructor(ctx: Context, opts: ActiveClockOptions) {
    this.#ctx = ctx;
    this.#opts = opts;
    this.#total = opts.restoredMs ?? 0;
  }

  /** 从 journal 恢复的累计值（± 未结算区间） */
  get totalMs(): number {
    return this.#total + (this.#since === 0 ? 0 : Date.now() - this.#since);
  }

  /**
   * 开始监听；插件卸载时记得 `stop()`。
   *
   * 幂等：重复调用不会重复注册（否则一次重载会挂出好几份计时，预算被成倍消耗）。
   */
  start(): void {
    if (this.#stop !== undefined) return;
    const prefix = `court-${this.#opts.runId}-`;
    this.#stop = this.#ctx.on(
      'agent/status',
      ({ agent, status }) => {
        const id = String(agent.id);
        if (!id.startsWith(prefix)) return;
        if (status === 'running') {
          if (this.#running.size === 0) this.#since = Date.now();
          this.#running.add(id);
          return;
        }
        if (!this.#running.delete(id)) return;
        if (this.#running.size === 0) this.flush();
      },
      { global: true },
    );
  }

  /**
   * 把当前未结算的区间结算掉。
   *
   * 调用时机：最后一个 agent 停下、阶段切换、`/court halt`、插件卸载。
   * 有多个舞台 agent 同时跑时，区间是"并集"而不是"求和"（§9.2 的机器工时口径）。
   */
  flush(): void {
    if (this.#since === 0) return;
    const delta = Date.now() - this.#since;
    this.#since = this.#running.size === 0 ? 0 : Date.now();
    if (delta <= 0) return;
    this.#total += delta;
    this.#opts.onDelta(delta, { agents: [...this.#running], deltaMs: delta, totalMs: this.#total });
  }

  /** 停止监听并结算 */
  stop(): void {
    this.flush();
    this.#stop?.();
    this.#stop = undefined;
    this.#running.clear();
  }
}
