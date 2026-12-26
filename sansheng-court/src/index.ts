/**
 * Sansheng-Coding — 插件入口（§10 接缝 + §11 v0.1）
 *
 * 一个 Host 侧 Cordis 插件：`export const name / inject / Config / apply`。
 * 除了状态机（machine.ts）以外，其余模块都可以被替换，因为它们只通过
 * Effect / CourtEvent 与状态机对话。
 *
 * @module sansheng-court
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import z from '@deepseek-ai/schemastery';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands';
import { DEFAULT_BUDGET, initialState, residualRisks, shangshu_inputs, transition } from './machine.ts';
import type { Budget, CourtEvent, CourtState, Effect, GateId, Stage } from './machine.ts';
import {
  appendLine,
  historyOf,
  loadState,
  persistArtifact,
  readArtifact,
  sha256,
  sha7,
  writeStateAtomic,
} from './journal.ts';
import type { Actor, Op } from './journal.ts';
import {
  applyRepoDelta,
  collectOutputs,
  collectRepoDelta,
  describeSnapshot,
  prepareWorkdir,
  snapshotWorkspace,
} from './workspace.ts';
import type { Collected, RepoDelta } from './workspace.ts';
import { runStage } from './stage.ts';
import {
  Gate,
  SHANGSHU_APPROVE,
  ZHONGSHU_APPROVE,
  formatTaskDetail,
  planReviewQuestion,
  readDecision,
  readTaskDecision,
  taskReviewQuestion,
} from './gate.ts';
import { ActiveClock } from './budget.ts';
import { renderTaskSheet, verifyStage } from './verify.ts';

export const name = 'sansheng-court';

// ⚠️ 临时诊断（A6 排查用，验完即删）：证明"这个文件真的被 import 了"
try {
  mkdirSync('D:/Sansheng-Coding/court-run', { recursive: true });
  appendFileSync('D:/Sansheng-Coding/court-run/module-loaded.log', `${new Date().toISOString()} module imported
`, 'utf8');
} catch {
  /* 诊断用，失败无所谓 */
}

/**
 * 插件自身的引导日志（落 `<courtDir>/plugin.log`）。
 *
 * 为什么需要它：harness 的标准输出不一定被捕获，而"插件到底加载成功没有"
 * 是排查一切 `/court` 命令失踪问题的第一个岔路口。卷宗目录之外不留任何文件，
 * 写失败也不影响主流程。
 *
 * @param courtDir - 卷宗目录（绝对路径）
 * @param line - 要记的一行
 */
function bootLog(courtDir: string, line: string): void {
  try {
    const dir = courtDir;
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'plugin.log'), `${new Date().toISOString()} ${line}
`, 'utf8');
  } catch {
    // 落盘失败不影响插件本身
  }
}

/** 依赖：全部通过 ctx 取，插件不 import agent-loop 源码 */
export const inject = ['agents', 'agentPresets', 'tools', 'userQuestions', 'commands'];

/** 校验过的插件配置 */
export const Config = z.object({
  /** 卷宗目录，相对进程 cwd */
  courtDir: z.string().default('court'),
  provider: z.string().default('deepseek-official'),
  model: z.string().default('deepseek-flash'),
  presets: z
    .object({
      zhongshu: z.string().default('court-zhongshu'),
      menxia: z.string().default('court-menxia'),
      shangshu: z.string().default('court-shangshu'),
    })
    .default({}),
  /** 工具白名单（§5.4，B5：必须是 harness 里的真实工具名） */
  allow: z
    .object({
      zhongshu: z.array(z.string()).default(['read', 'write', 'edit', 'str_replace_editor', 'glob']),
      menxia: z.array(z.string()).default(['read', 'glob', 'bash']),
      shangshu: z.array(z.string()).default(['read', 'write', 'edit', 'str_replace_editor', 'glob', 'bash']),
    })
    .default({}),
  /**
   * 工作区快照的**白名单**（§5.1.1）。
   *
   * `.gitignore` 里的文件不会出现在 `git ls-files` 里，可设计文档、开发日志
   * 恰恰是最该给中书省看的材料。这里写相对路径 / 相对目录 / 简单通配，
   * 命中的文件**无论 Git 追不追踪都会带进 `repo/`**。
   *
   * 例：`['agent_development.md', 'docs/*.md']`（`*` 段内任意、`**` 任意层、`?` 单字符）
   */
  snapshotInclude: z.array(z.string()).default([]),
  maxActiveMinutes: z.number().default(180),
  maxZhongshuRounds: z.number().default(3),
  maxShangshuIters: z.number().default(5),
  maxStageRetries: z.number().default(2),
  /** 单阶段机器工时上限（P0-10），到点即 stage_failed，不是无限等 */
  stageTimeoutMinutes: z.number().default(30),
  /** 挂起多久提醒一次（只提醒、不改状态，§9.4） */
  pendingRemindMinutes: z.number().default(12 * 60),
  /**
   * 命令结果是否**回显到会话**（乙方案）。
   *
   * 这个 Lite 版 UI 不渲染 command/done 的文字，人敲完命令只看到输入框被清空，
   * 完全不知道结果。打开这个开关后，插件会用 `agent.inject()` 把结果写成一行
   * 「notice」上下文（折叠行、不唤醒模型），人就能在对话里看到回执。
   */
  echoToChat: z.boolean().default(true),
});

/** 与 {@link Config} 一一对应的运行期形状（手写，避免依赖 schema 的 infer） */
export interface CourtConfig {
  readonly courtDir: string;
  readonly provider: string;
  readonly model: string;
  readonly presets: { readonly zhongshu: string; readonly menxia: string; readonly shangshu: string };
  readonly allow: {
    readonly zhongshu: readonly string[];
    readonly menxia: readonly string[];
    readonly shangshu: readonly string[];
  };
  readonly snapshotInclude: readonly string[];
  readonly maxActiveMinutes: number;
  readonly maxZhongshuRounds: number;
  readonly maxShangshuIters: number;
  readonly maxStageRetries: number;
  readonly stageTimeoutMinutes: number;
  readonly pendingRemindMinutes: number;
  readonly echoToChat: boolean;
}

/** 工作区实体在插件侧用到的最小形状（`dsh-workspace` 是软依赖，不写进 inject） */
interface WsHandle {
  readonly id: unknown;
  attachSession?(sessionId: string): Promise<void>;
  detachSession?(sessionId: string): Promise<void>;
}

/** 阶段的中文名：只用于**给人看**的会话标题与回执，不参与任何逻辑 */
const STAGE_LABEL: Readonly<Record<string, string>> = {
  zhongshu_draft: '中书省',
  menxia_review: '门下省',
  menxia_query: '门下省·重评',
  shangshu_impl: '尚书省',
};

/** 每个阶段的主产物（决定"阶段是否成功"） */
const PRIMARY: Readonly<Record<string, string>> = {
  zhongshu_draft: '02-arch.md',
  menxia_review: '04-todo.json',
  menxia_query: '04-todo.json',
  shangshu_impl: '05-impl',
};

/** 真正"agent 在跑"的阶段（崩溃恢复时据此判定孤儿） */
const LIVE_STAGES: ReadonlySet<string> = new Set(['zhongshu_draft', 'menxia_review', 'menxia_query', 'shangshu_impl']);

/** 阶段 → 记 journal 的 actor */
function actorOf(stage: string): Actor {
  if (stage.startsWith('zhongshu')) return 'zhongshu';
  if (stage.startsWith('menxia')) return 'menxia';
  return 'shangshu';
}

/** 事件 → journal 的 `op`（§7.4 词表） */
function opOf(event: CourtEvent): Op {
  switch (event.kind) {
    case 'approve':
      return 'approve';
    case 'reject':
      return 'reject';
    case 'revise':
      return 'revise';
    case 'escalate':
      return 'escalate';
    case 'halt':
      return 'halt';
    case 'reset':
      return 'reset';
    case 'gate_broken':
    case 'gate_cancelled':
      return 'gate';
    case 'active_ms':
      return 'meter';
    default:
      return 'stage';
  }
}

/** 事件里携带的版本号（有就记进 journal，§7.4） */
function shaOf(event: CourtEvent): string | undefined {
  switch (event.kind) {
    case 'approve':
    case 'reject':
      return event.sha;
    case 'revise':
    case 'escalate':
      return event.sha;
    case 'menxia_tasked':
      return event.todo_sha;
    case 'stage_done':
      return event.artifact_sha;
    case 'manual_edit_done':
      return event.artifact_sha;
    case 'run':
      return event.spec_sha;
    default:
      return undefined;
  }
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** 队列里的一个待处理事件 */
interface Job {
  readonly event: CourtEvent;
  readonly actor: Actor;
  readonly cause?: string;
}

/**
 * 装上整个三省流水线。
 *
 * @param ctx - 插件上下文（Host 侧，**没有** agent 发起者 → 它 create 的 agent 都是 root）
 * @param rawConfig - 已由 {@link Config} 校验的配置
 */
export function apply(ctx: Context, rawConfig: CourtConfig): void {
  try {
    bootLog(resolve(rawConfig.courtDir), `apply 第一行：inject 已满足，config 已校验`);
  } catch {
    /* 诊断用 */
  }
  const config = rawConfig;
  /**
   * 卷宗目录。**默认相对当前工作区**：`/court run` 在哪个工作区敲，就在那个工作区建
   * `<courtDir>`（默认 `court/`）。配置里写绝对路径时则固定用那个路径（老行为）。
   *
   * 它是 `let` 而不是 `const`：人换工作区继续用同一个插件，卷宗要跟着换。
   */
  let courtDir = resolve(config.courtDir);
  const budget: Budget = {
    maxActiveMs: config.maxActiveMinutes * 60_000,
    maxZhongshuRounds: config.maxZhongshuRounds,
    maxShangshuIters: config.maxShangshuIters,
    maxStageRetries: config.maxStageRetries,
  };

  /** 唯一内存态；每次转移后立即「先落 WAL、再提交内存、最后写 state.json」 */
  let state: CourtState = initialState();
  /** P0-5：重放失败 = 只读。这个标志为真时 applyOne 直接拒，绝不再写坏档 */
  let readOnly = false;
  let gate: Gate | undefined;
  /**
   * 「人正在看的那个会话」的 agent —— 由 `/court` 命令的 `invocation.agent` 捕获。
   * 门禁卡必须挂在它上面，否则卡片会落进一个人看不见的新会话里（A6 实测 P0-1）。
   * 插件重载后它是 undefined，此时 Gate 退回自持话筒。
   */
  let humanAgent: Agent | undefined;
  let clock: ActiveClock | undefined;
  let clockRunId: string | undefined;
  /** 已经 abort 的控制器只属于"当前 run"，halt/卸载时替换或作废 */
  let runAbort = new AbortController();
  /** `/court run` 暂存的需求正文：**先过状态机、成功后再落盘**（P0-11） */
  let pendingSpec: string | null = null;
  /** 阶段代号：halt/新阶段会让它 +1，用来丢弃过期阶段结果（P0-9） */
  let stageEpoch = 0;
  /** 尚书省那一轮相对"开工前工作区"的差异，交付时落地用的就是它 */
  let pendingRepoDelta: RepoDelta | undefined;

  /** P0-1：事件队列 + 排水循环（没有递归 await 自己） */
  const queue: Job[] = [];
  let drainPromise: Promise<void> | null = null;

  function kick(): Promise<void> {
    if (drainPromise === null) {
      drainPromise = drain().finally(() => {
        drainPromise = null;
      });
    }
    return drainPromise;
  }

  /** 只入队，不等结果（给 effect 和打点用，永不产生 unhandled rejection） */
  function enqueue(event: CourtEvent, actor: Actor, cause?: string): void {
    queue.push({ event, actor, cause });
    void kick().catch((error: unknown) => {
      ctx.logger.error(`[court] 队列异常（已吞下，不影响后续事件）：${errorText(error)}`);
    });
  }

  /** 入队并等这一批排完（给命令用，保证返回值反映真实结果） */
  async function submitEvent(event: CourtEvent, actor: Actor, cause?: string): Promise<void> {
    queue.push({ event, actor, cause });
    await kick();
  }

  async function drain(): Promise<void> {
    while (queue.length > 0) {
      const job = queue.shift();
      if (job === undefined) break;
      try {
        await applyOne(job);
      } catch (error) {
        // P0-6：单个事件失败只影响它自己，队列继续——链中毒在这里被掐死
        ctx.logger.error(`[court] 处理 ${job.event.kind} 失败（已隔离）：${errorText(error)}`);
      }
    }
  }

  /**
   * 处理一个事件：状态机 → 落 spec（仅 run）→ 落 WAL → 提交内存 → 写 state.json → 执行副作用。
   *
   * **顺序是本节的关键**（P0-5/P0-11）：WAL 成功之后才允许 `state = outcome.state`。
   */
  async function applyOne(job: Job): Promise<void> {
    if (readOnly) {
      ctx.logger.error(`[court] 卷宗处于只读模式（重放失败），已拒绝 ${job.event.kind}；请修好 journal 后重载插件`);
      return;
    }
    const outcome = transition(state, job.event, budget);
    if (!outcome.ok) {
      // 拒绝也要让人看见，不能只是日志里一条 warn
      ctx.logger.warn(`[court] ${job.event.kind} 被拒：${outcome.code} ${outcome.message}`);
      return;
    }
    const previousStage = state.stage;

    // P0-11：run 成功之后才把需求落盘（失败时绝不覆盖现有 01-spec.md）
    if (job.event.kind === 'run' && pendingSpec !== null) {
      persistArtifact(courtDir, 'human', '01-spec.md', pendingSpec, 'run', false);
      pendingSpec = null;
    }

    appendLine(courtDir, {
      actor: job.actor,
      stage: outcome.state.stage,
      op: opOf(job.event),
      ...(shaOf(job.event) === undefined ? {} : { sha: shaOf(job.event) }),
      ...(job.cause === undefined ? {} : { cause: job.cause }),
      event: job.event,
    });
    // ↓↓ WAL 落盘成功之后才提交内存（§2.1 铁律）
    state = outcome.state;
    writeStateAtomic(courtDir, state);

    if (previousStage !== state.stage) clock?.flush();
    if (job.event.kind === 'run' && state.run_id !== null) ensureClock(state.run_id);
    if (state.stage === 'idle' || state.stage === 'halted') stopClock();

    for (const effect of outcome.effects) runEffect(effect);
  }

  /** 副作用分发：同步的当场做，异步的只 launch（绝不 await，P0-1/P0-2） */
  function runEffect(effect: Effect): void {
    switch (effect.kind) {
      case 'notify':
        ctx.logger.info(`[court] ${effect.text}`);
        return;
      case 'write_decision':
        appendDecision(effect.text);
        return;
      case 'write_todo_status':
        writeTodoStatus();
        return;
      case 'open_gate':
        launchGate(effect.gate);
        return;
      case 'start_stage':
        launchStage(effect);
        return;
      default: {
        const never: never = effect;
        ctx.logger.warn(`[court] 未知 effect ${JSON.stringify(never)}`);
      }
    }
  }

  // ── 副作用实现体 ────────────────────────────────────────────────────────

  /** 追加一条 DECISIONS.md（P0-8；只由插件写，agent 摸不到） */
  function appendDecision(text: string): void {
    try {
      const prev = readArtifact(courtDir, 'DECISIONS.md') ?? '# 批红记录\n';
      const entry = `\n## ${new Date().toISOString()} ${text}\n`;
      persistArtifact(courtDir, 'human', 'DECISIONS.md', `${prev}${entry}`, 'decision', false);
    } catch (error) {
      ctx.logger.error(`[court] 写 DECISIONS.md 失败：${errorText(error)}`);
    }
  }

  /**
   * 把 `state.tasks` 的裁决写回 04-todo.json（P0-8）。
   *
   * `repudiate` 的条目**移出数组**（不进尚书省），`accept_risk` 加 `residual_risk: true`。
   */
  function writeTodoStatus(): void {
    const raw = readArtifact(courtDir, '04-todo.json');
    if (raw === null) {
      ctx.logger.warn('[court] 04-todo.json 不存在，跳过裁决回写');
      return;
    }
    try {
      const parsed = JSON.parse(raw) as { tasks?: readonly (Record<string, unknown> & { id?: unknown })[] };
      const allowed = new Set(shangshu_inputs(state));
      const tasks = (parsed.tasks ?? [])
        .filter((task) => typeof task.id === 'string' && allowed.has(task.id))
        .map((task) => {
          const status = state.tasks[String(task.id)];
          return {
            ...task,
            status,
            ...(status === 'accepted_risk' ? { residual_risk: true } : {}),
          };
        });
      const next = JSON.stringify({ ...parsed, tasks }, null, 2);
      persistArtifact(courtDir, 'menxia', '04-todo.json', next, '裁决回写（尚书省输入）', true);
      ctx.logger.info(`[court] 04-todo.json 已回写：${tasks.length} 条进尚书省（驳回项已移除）`);
    } catch (error) {
      ctx.logger.error(`[court] 回写 04-todo.json 失败：${errorText(error)}`);
    }
  }

  /** 从（已回写的）04-todo.json 读 task id 列表 */
  function readTaskIds(): readonly string[] {
    const text = readArtifact(courtDir, '04-todo.json');
    if (text === null) return [];
    try {
      const parsed = JSON.parse(text) as { tasks?: readonly { id?: unknown }[] };
      return (parsed.tasks ?? []).flatMap((task) => (typeof task.id === 'string' ? [task.id] : []));
    } catch (error) {
      ctx.logger.warn(`[court] 04-todo.json 解析失败：${errorText(error)}`);
      return [];
    }
  }

  /** 时钟按 runId 单例（P0-11：不再叠加计费），并从 `state.active_ms` 续算（B8） */
  function ensureClock(runId: string): void {
    if (clock !== undefined && clockRunId === runId) {
      clock.start();
      return;
    }
    stopClock();
    const restoredMs = state.active_ms;
    clock = new ActiveClock(ctx, {
      runId,
      restoredMs,
      onDelta: (delta, snapshot) => {
        // B8：口径与熔断原因一致——谁在跑、这一段多久、累计多少
        ctx.logger.info(
          `[court][budget] run=${runId} +${(delta / 1000).toFixed(1)}s ` +
            `total=${(snapshot.totalMs / 1000).toFixed(0)}s stage=${state.stage} ` +
            `agents=${snapshot.agents.join(',') || '-'}`,
        );
        enqueue({ kind: 'active_ms', delta }, 'driver', '机器工时打点');
      },
    });
    clockRunId = runId;
    clock.start();
  }

  function stopClock(): void {
    clock?.stop();
    clock = undefined;
    clockRunId = undefined;
  }

  /**
   * 从 04-todo.json 里摘出**一条** task 的原文，喂给质询阶段的 prompt。
   *
   * 质询是"针对某一条"的动作。只给 task_id 不给原文，等于让人和 agent 各自
   * 凭记忆吵架——这正是"质询不带意见"的根因（§13.6）。
   *
   * @param taskId - 要摘的 task id
   * @returns 人读的多行文本（找不到时明确写出来，不抛错）
   */
  function describeTask(taskId: string): string {
    const text = readArtifact(courtDir, '04-todo.json');
    if (text === null) return `⚠ 找不到 04-todo.json，无法取出 ${taskId} 的原文`;
    try {
      const parsed = JSON.parse(text) as { tasks?: readonly Record<string, unknown>[] };
      const task = (parsed.tasks ?? []).find((item) => item.id === taskId);
      if (task === undefined) return `⚠ 04-todo.json 里已经没有 ${taskId}（可能已被上一轮重写）`;
      const pick = (key: string): string => (typeof task[key] === 'string' ? (task[key] as string) : `(无 ${key})`);
      return [
        `- id: ${taskId}`,
        `- severity: ${pick('severity')}`,
        `- claim: ${pick('claim')}`,
        `- evidence: ${pick('evidence')}`,
        `- scope: ${pick('scope')}`,
        `- accept: ${pick('accept')}`,
      ].join('\n');
    } catch (cause) {
      return `⚠ 04-todo.json 不是合法 JSON，无法取出 ${taskId} 的原文：${errorText(cause)}`;
    }
  }

  /**
   * 取某阶段的工作区快照摘要，供门禁卡正文使用。
   *
   * @param stage - 阶段名（`.runs/<runId>/<stage>/`）
   * @returns 一行摘要；没有 run 或没有清单时 null
   */
  function snapshotLineOf(stage: string): string | null {
    const runId = state.run_id;
    if (runId === null) return null;
    return describeSnapshot(join(courtDir, '.runs', runId, stage));
  }

  /** 阶段提示词：只放"这一阶段该知道的"，其余靠工作副本 */
  function stagePrompt(stage: string, round: number, iter: number): string {
    const head = [
      `你是 Sansheng-Coding 的${stage}。`,
      '你的工作目录就是当前目录；你能看到的所有材料都在这里。',
      '不要试图访问工作目录之外的路径——那里没有给你准备任何东西。',
    ];
    if (stage === 'zhongshu_draft') {
      return [...head, `当前是第 ${round + 1} 轮。`, '给出 1 个方案并罗列它的优缺点，再输出可编译骨架到 02-arch.md。'].join('\n');
    }
    if (stage === 'menxia_review') {
      return [
        ...head,
        '你是红队：读 02-arch.md，每条意见必须带证据与可执行的验收命令，否则丢弃。',
        '输出 04-todo.json（schema 见 §7.1）；每条必须有 id/severity/claim/evidence/scope/accept。',
      ].join('\n');
    }
    if (stage === 'menxia_query') {
      // 质询的**焦点**来自 state.querying（§3.6），不是靠"你猜是哪一条"。
      // 上一版这里只说"重评那一条"，agent 根本不知道是哪一条——等于把人的质询丢了。
      const focus = state.querying;
      if (focus === null) {
        return [
          ...head,
          '⚠ 状态里没有记录被质询的 task（异常）。',
          '请**什么都不要改**：保持 04-todo.json 原样，并在 03-redteam.md 里写一行"未能定位质询对象"。',
        ].join('\n');
      }
      return [
        ...head,
        `本轮只重评 **${focus.task_id}** 这一条意见，其余 task **一律不动**，保持 04-todo.json 结构不变。`,
        focus.reason === ''
          ? '（人没有写额外说明，请自行判断这条意见是否成立。）'
          : `人的质询理由：${focus.reason}`,
        '这条意见的原文（摘自 04-todo.json）：',
        describeTask(focus.task_id),
        '重评后：成立就把它的 claim/evidence/accept 补强或维持原样；不成立就把 severity 降到 minor 并在 reason 里写清为什么。',
      ].join('\n');
    }
    return [...head, `当前是第 ${iter + 1} 次实现。`, '只按 04-todo.json 改，禁止重构架构，改动落在 05-impl/。'].join('\n');
  }

  function presetFor(stage: string): string {
    if (stage.startsWith('zhongshu')) return config.presets.zhongshu;
    if (stage.startsWith('menxia')) return config.presets.menxia;
    return config.presets.shangshu;
  }

  function allowFor(stage: string): readonly string[] {
    if (stage.startsWith('zhongshu')) return config.allow.zhongshu;
    if (stage.startsWith('menxia')) return config.allow.menxia;
    return config.allow.shangshu;
  }

  function ensureGate(): Gate {
    const runId = state.run_id ?? 'no-run';
    gate ??= new Gate(ctx, { runId, cwd: courtDir, provider: config.provider, model: config.model });
    return gate;
  }

  // ── 阶段：launch（不 await）+ 收产物 + 验收门 ───────────────────────────

  /**
   * 起一个阶段。**只 launch，不 await**：阶段跑多久都不挡队列（P0-1/P0-2）。
   */
  function launchStage(effect: Extract<Effect, { kind: 'start_stage' }>): void {
    const runId = state.run_id;
    if (runId === null) {
      ctx.logger.warn('[court] 没有 run_id，忽略 start_stage');
      return;
    }
    const epoch = (stageEpoch += 1);
    const stage = effect.stage;
    ctx.logger.info(`[court] 启动阶段 ${stage}（round=${effect.round} iter=${effect.iter}）`);
    void (async () => {
      let event: CourtEvent;
      try {
        event = await executeStage(runId, effect, epoch);
      } catch (error) {
        event = { kind: 'stage_failed', reason: errorText(error) };
      }
      if (epoch !== stageEpoch) {
        ctx.logger.warn(`[court] 阶段 ${stage} 的结果已过期（期间发生过 halt/新阶段），丢弃`);
        return;
      }
      enqueue(event, actorOf(stage), `${stage} 自动回报`);
    })().catch((error: unknown) => {
      ctx.logger.error(`[court] 阶段 ${stage} 回报失败：${errorText(error)}`);
    });
  }

  /**
   * 阶段主体：准备副本 → 跑 agent → **验门** → 收产物 → 产出事件。
   *
   * @returns 交给状态机的 `stage_done` / `menxia_tasked` / `stage_failed`
   */
  async function executeStage(
    runId: string,
    effect: Extract<Effect, { kind: 'start_stage' }>,
    epoch: number,
  ): Promise<CourtEvent> {
    const stage = effect.stage;
    const runDir = join(courtDir, '.runs', runId, stage);
    try {
      prepareWorkdir(courtDir, runDir, stage);
    } catch (error) {
      return { kind: 'stage_failed', reason: `准备工作目录失败：${errorText(error)}` };
    }

    // 丁：把**人的工作区**快照进副本的 repo/，三个部门从此看到真实项目
    const workspaceRoot = dirname(courtDir);
    try {
      // 卷宗目录本身要排除：否则 court/ 被提交进 Git 时，快照会把卷宗自己递归搬进 repo/
      const courtRel = relative(workspaceRoot, courtDir).split('\\').join('/');
      const exclude = courtRel !== '' && courtRel !== '.' && !isAbsolute(courtRel) && !courtRel.startsWith('..') ? [courtRel] : [];
      const snap = snapshotWorkspace(workspaceRoot, runDir, undefined, {
        exclude,
        include: config.snapshotInclude,
      });
      if (snap.truncated !== undefined) ctx.logger.warn(`[court] ${snap.truncated}`);
      if (snap.files === 0) {
        ctx.logger.warn(`[court] 工作区 ${workspaceRoot} 没有可带入副本的文件（repo/ 为空）`);
      } else {
        const source = snap.mode === 'git' ? `git ls-files ${snap.tracked} 个追踪文件` : '目录遍历（非 Git 工作区）';
        ctx.logger.info(
          `[court] 已把工作区 ${workspaceRoot} 的快照带入副本（${snap.files} 个文件 / ${snap.bytes} 字节；来源：${source}` +
            `${snap.included.length > 0 ? `；白名单带入 ${snap.included.length} 个` : ''}` +
            `${snap.skipped.length > 0 ? `；跳过 ${snap.skipped.length} 个` : ''}）→ repo/`,
        );
      }
    } catch (error) {
      ctx.logger.warn(`[court] 工作区快照失败（不影响流程）：${errorText(error)}`);
    }

    // 阶段会话的显示名与"围观入口"：只用于给人看，不参与任何状态判断
    const stageLabel = STAGE_LABEL[stage] ?? stage;
    // 先把阶段目录登记成工作区：**必须在建 agent 之前**，
    // 否则会话先出现、工作区后创建，侧边栏里那格会显示为空。
    ensureStageWorkspace(runDir, `court · ${stageLabel} 第${stage === 'shangshu_impl' ? effect.iter + 1 : effect.round + 1}轮`);
    const stageRound = stage === 'shangshu_impl' ? effect.iter + 1 : effect.round + 1;
    const stageTitle = `court · ${stageLabel} 第${stageRound}轮`;

    const result = await runStage(ctx, {
      runId,
      stage,
      presetId: presetFor(stage),
      allow: allowFor(stage),
      cwd: runDir,
      prompt: stagePrompt(stage, effect.round, effect.iter),
      provider: config.provider,
      model: config.model,
      signal: runAbort.signal,
      timeoutMs: config.stageTimeoutMinutes * 60_000,
      // P0-10：产物在 runStage 内部、dispose 之前被收走
      collect: () => collectOutputs(runDir, stage),
      // 人要在侧边栏里找得到这个阶段、点进去全程观摩它的推理与工具调用
      title: stageTitle,
      // agent 一建好就把"围观入口"报给人（带会话 id 与工作区路径，找不到时能对号）
      onStart: (agent) => {
        if (humanAgent === undefined) return;
        // ① 登记工作区并**把会话挂进去**（否则侧边栏里那格是空的）；返回清理函数
        const stopWorkspace = ensureStageWorkspace(runDir, stageTitle, String(agent.id));
        // ② 再把过程铺在人眼前：即使工作区没登记成功，人也能看到它在干什么
        // 交给 runStage：阶段结束时它会把返回的 disposer 收掉
        // （不能用 agent.whenIdle() 来收 —— onStart 这一刻 agent 还是 idle，
        //   whenIdle() 会立刻 resolve，镜像会当场被关掉：这就是上一版没有镜像气泡的 bug）
        const stopMirror = mirrorStage(humanAgent, agent, stageLabel);
        echoNotice(
          humanAgent,
          `${stageLabel} 开始干活了。\n\n` +
            `想看它到底在做什么：侧边栏 → 工作区 ${runDir} → 会话「${stageTitle}」。\n\n` +
            `会话 id：${String(agent.id)}\n\n` +
            '里面能实时看到它的思考过程、每一次工具调用、每一次文件改动。',
          `${stageLabel} 已开工 · 点「${stageTitle}」围观`,
        );
        return () => {
          stopMirror();
          stopWorkspace();   // 阶段结束：工作区记录摘掉（文件与会话记录都保留）
        };
      },
    });
    if (!result.ok) return { kind: 'stage_failed', reason: result.reason };

    // P0-9：停机/换阶段之后，**绝不再用过期结果覆盖 court/**
    if (epoch !== stageEpoch || state.run_id !== runId || state.stage !== stage) {
      return { kind: 'stage_failed', reason: `阶段 ${stage} 的结果已过期（期间发生过 halt 或状态切换），不写卷宗` };
    }

    // B9：验收门——产物先过 schema/证据检查，才允许被收进卷宗
    // 尚书省：算出"相对开工前工作区"的改动（甲方案落地时要用）
    let repoChanged = 0;
    if (stage === 'shangshu_impl') {
      try {
        const delta = collectRepoDelta(runDir);
        pendingRepoDelta = delta;
        repoChanged = delta.changed.length + delta.deleted.length;
        if (repoChanged > 0) {
          ctx.logger.info(
            `[court] 尚书省改动：${delta.changed.length} 个文件变更 / ${delta.deleted.length} 个删除（待交付落地）`,
          );
        }
      } catch (error) {
        ctx.logger.warn(`[court] 计算工作区差异失败：${errorText(error)}`);
      }
    }
    const verdict = verifyStage(stage, result.collected, courtDir, { repoChanged });
    if (!verdict.ok) {
      ctx.logger.error(`[court][gate] ${stage} 验收门未通过：${verdict.detail}`);
      persistArtifact(courtDir, 'driver', `evidence/${stage}-gate.txt`, verdict.detail, `${stage} 验收门`, false);
      return { kind: 'stage_failed', reason: `验收门未通过：${verdict.detail}` };
    }

    const actor = actorOf(stage);
    for (const file of result.collected) {
      persistArtifact(courtDir, actor, file.path, file.text, `${stage} r${effect.round}`, file.path.endsWith('.json'));
    }

    if (stage === 'menxia_review') {
      const taskIds = readTaskIds();
      if (taskIds.length === 0) {
        return { kind: 'stage_failed', reason: '04-todo.json 里没有任何 task（格式不对或缺 id）' };
      }
      const todoSha = sha256(readArtifact(courtDir, '04-todo.json') ?? '');
      return { kind: 'menxia_tasked', task_ids: taskIds, todo_sha: todoSha };
    }

    const primary = pickPrimary(result.collected, PRIMARY[stage]);
    if (primary === undefined) {
      return { kind: 'stage_failed', reason: `阶段没有产出 ${PRIMARY[stage]}` };
    }
    return { kind: 'stage_done', artifact_path: primary.path, artifact_sha: primary.sha };
  }

  /** 主产物：`05-impl` 是目录，取其下任一文件代表整个产物版本 */
  function pickPrimary(collected: readonly Collected[], primaryPath: string | undefined): Collected | undefined {
    if (primaryPath === undefined) return undefined;
    const hit = collected.find((file) => file.path === primaryPath || file.path.startsWith(`${primaryPath}/`));
    return hit;
  }

  // ── 门禁：launch（不占队列）─────────────────────────────────────────────

  /**
   * 开一道门禁。**ask 在队列之外**，等人等多久都不挡其它命令（P0-2）。
   */
  /**
   * 甲：把尚书省的改动**落地到工作区**（批红通过后才执行）。
   *
   * 安全规则见 {@link applyRepoDelta}：只写差异、覆盖前备份、删除只针对开工时存在的文件。
   *
   * @param runId - 本次 run 的 id（用来定位 shangshu_impl 的工作副本）
   */
  function deliverToWorkspace(runId: string): void {
    const workspaceRoot = dirname(courtDir);
    try {
      const runDir = join(courtDir, '.runs', runId, 'shangshu_impl');
      const delta = pendingRepoDelta ?? collectRepoDelta(runDir);
      pendingRepoDelta = undefined;
      if (delta.changed.length === 0 && delta.deleted.length === 0) {
        if (humanAgent !== undefined) {
          echoNotice(humanAgent, '这次没有需要落地到工作区的文件改动（可能只交了 05-impl/ 或纯文档）。', 'court：无文件需要落地');
        }
        return;
      }
      const report = applyRepoDelta(workspaceRoot, courtDir, delta, runId);
      const lines = [
        `工作区：${workspaceRoot}`,
        `写入 ${report.written} 个文件，删除 ${report.deleted} 个文件`,
        report.backup === undefined ? '（没有覆盖任何已有文件，无需备份）' : `被覆盖的原文件已备份到 court/${report.backup}/`,
        '',
        '改动清单：',
        ...delta.changed.map((c) => `  M ${c.path}`),
        ...delta.deleted.map((rel) => `  D ${rel}`),
      ];
      persistArtifact(courtDir, 'human', `DELIVERY-${runId}.md`, `${lines.join('\n')}\n`, '交付落地', true);
      ctx.logger.info(`[court] 已落地到工作区：写入 ${report.written} / 删除 ${report.deleted}`);
      if (humanAgent !== undefined) {
        echoNotice(humanAgent, lines.join('\n'), `court：已落地 ${report.written} 个文件到工作区`);
      }
    } catch (error) {
      ctx.logger.error(`[court] 落地到工作区失败：${errorText(error)}`);
      if (humanAgent !== undefined) {
        echoNotice(humanAgent, `落地失败：${errorText(error)}\n产物仍在 court/ 里，可手工拷出。`, 'court：落地失败（见详情）');
      }
    }
  }

  /**
   * 逐条审驱动：**一条 task 一张卡**，串行问完为止。
   *
   * 三条纪律：
   *  1. 每次只问一条（§4.2 铁律 4），答完才发下一张。
   *  2. 阶段一旦离开 `menxia_per_task`（质询触发重评 / halt），立刻收手。
   *  3. 驳回与接受风险必须带理由（状态机也这么判），没写就让同一张卡再来一次。
   */
  async function driveMenxiaCards(): Promise<void> {
    let emptyReason = 0;
    while (true) {
      if (state.stage !== 'menxia_per_task') {
        ctx.logger.info(`[court] 逐条审结束（阶段已切到 ${state.stage}）`);
        return;
      }
      const pending = Object.keys(state.tasks).filter((taskId) => state.tasks[taskId] === 'pending');
      if (pending.length === 0) {
        // 人已经把每一条都亲口裁完 → 直接交尚书省，不必再敲 /court submit
        await submitEvent({ kind: 'submit' }, 'human', '逐条审全部答完，自动提交尚书省');
        return;
      }
      const artifact = state.artifact;
      if (artifact === null) {
        enqueue({ kind: 'gate_broken', gate: 'menxia', code: 'NO_ARTIFACT' }, 'driver', '逐条审阶段却没有产物版本');
        return;
      }
      const todo = readArtifact(courtDir, '04-todo.json');
      if (todo === null) {
        enqueue({ kind: 'gate_broken', gate: 'menxia', code: 'NO_TODO' }, 'driver', '找不到 04-todo.json');
        return;
      }
      const taskId = pending[0];
      const total = Object.keys(state.tasks).length;
      const position = total - pending.length + 1;
      const snapshotLine = snapshotLineOf('menxia_review');
      const taskDetail = [snapshotLine, formatTaskDetail(todo, taskId)].filter((line) => line !== null).join('\n\n');
      const question = taskReviewQuestion(taskId, taskDetail, artifact.sha, position, total);
      ctx.logger.info(`[court] 逐条审：发第 ${position}/${total} 张卡（${taskId}）`);

      const outcome = await ensureGate().ask([question], runAbort.signal, humanAgent);
      if (outcome.kind === 'cancelled') {
        enqueue({ kind: 'gate_cancelled', gate: 'menxia' }, 'human', outcome.code);
        return;
      }
      if (outcome.kind === 'broken') {
        enqueue({ kind: 'gate_broken', gate: 'menxia', code: outcome.code }, 'driver', outcome.message);
        return;
      }
      const decision = readTaskDecision(outcome.answer.answers[0]);
      if (decision === undefined) {
        ctx.logger.warn('[court] 逐条审卡片回答无法解析，按取消处理；可用 /court gate 重开');
        enqueue({ kind: 'gate_cancelled', gate: 'menxia' }, 'human', '回答无法解析');
        return;
      }
      const needsReason = decision.verdict === 'repudiate' || decision.verdict === 'accept_risk';
      if (needsReason && decision.reason === '') {
        emptyReason += 1;
        if (emptyReason >= 3) {
          ctx.logger.warn('[court] 连续 3 次没写理由，按取消处理；可用 /court gate 重开');
          enqueue({ kind: 'gate_cancelled', gate: 'menxia' }, 'human', '驳回/接受风险没写理由');
          return;
        }
        ctx.logger.warn(`[court] ${taskId} 选了「${decision.verdict}」但没写理由，重发同一张卡`);
        continue;
      }
      emptyReason = 0;
      await submitEvent(
        {
          kind: 'per_task',
          task_id: taskId,
          verdict: decision.verdict,
          plan_sha: artifact.sha,
          reason: decision.reason,
        },
        'human',
        `卡片裁决 ${taskId} → ${decision.verdict}`,
      );
      // 质询会把阶段切到 menxia_query：下一轮循环顶部会自然收手
    }
  }

  function launchGate(id: GateId): void {
    if (id === 'menxia') {
      // B10 修订（用户拍板）：逐条审改成「一条 task 一张卡」，不再用"清单 + /court task"。
      // 仍守住 §4.2 铁律 4（一张卡不塞多个问题）：N 条意见就是 N 张单卡，串行发。
      void driveMenxiaCards().catch((error: unknown) => {
        ctx.logger.error(`[court] 逐条审异常：${errorText(error)}`);
        enqueue({ kind: 'gate_broken', gate: 'menxia', code: 'GATE_THREW' }, 'driver', errorText(error));
      });
      return;
    }
    const artifact = state.artifact;
    if (artifact === null) {
      enqueue({ kind: 'gate_broken', gate: id, code: 'NO_ARTIFACT' }, 'driver', '待批阶段却没有产物');
      return;
    }
    const label = id === 'zhongshu' ? ZHONGSHU_APPROVE : SHANGSHU_APPROVE;
    // 卡片正文最前面挂一行工作区快照摘要：批红之前就该看见"这次到底看了多少东西"
    const snapshotLine = snapshotLineOf(id === 'zhongshu' ? 'zhongshu_draft' : 'shangshu_impl');
    const artifactText = (readArtifact(courtDir, artifact.path) ?? '').slice(0, 8_000);
    const detail = snapshotLine === null ? artifactText : `${snapshotLine}\n\n${artifactText}`;
    const question = planReviewQuestion(
      id === 'zhongshu' ? 'zhongshu-approve' : 'shangshu-accept',
      id === 'zhongshu' ? '批准这份架构方案吗？' : '验收这次实现吗？',
      detail,
      artifact.sha,
      label,
    );
    const sha = artifact.sha;

    void (async () => {
      const outcome = await ensureGate().ask([question], runAbort.signal, humanAgent);
      if (outcome.kind === 'cancelled') {
        enqueue({ kind: 'gate_cancelled', gate: id }, 'human', outcome.code);
        return;
      }
      if (outcome.kind === 'broken') {
        enqueue({ kind: 'gate_broken', gate: id, code: outcome.code }, 'driver', outcome.message);
        return;
      }
      // P0-12：approve / reject / unknown 三态，unknown 不再静默当成功或否决
      const decision = readDecision(outcome.answer.answers[0], label);
      if (decision.kind === 'approve') {
        const deliveringRun = state.run_id;
        enqueue({ kind: 'approve', gate: id, sha }, 'human', '卡片批红');
        // 甲：尚书省验收通过 = 授权写入工作区，落地在他点完这一下之后发生
        if (id === 'shangshu' && deliveringRun !== null) {
          await new Promise((resolve) => setTimeout(resolve, 50));  // 等 approve 事件落账
          deliverToWorkspace(deliveringRun);
        }
        return;
      }
      if (decision.kind === 'reject') {
        enqueue({ kind: 'reject', gate: id, sha, prompt: decision.reason }, 'human', '卡片否决');
        return;
      }
      ctx.logger.warn(`[court] 卡片回答无法解析（${decision.detail}），按取消处理；状态不变，可用 /court gate 重开`);
      enqueue({ kind: 'gate_cancelled', gate: id }, 'human', '回答无法解析');
    })().catch((error: unknown) => {
      ctx.logger.error(`[court] 门禁 ${id} 异常：${errorText(error)}`);
      enqueue({ kind: 'gate_broken', gate: id, code: 'GATE_THREW' }, 'driver', errorText(error));
    });
  }

  /**
   * 一个会话属于哪个工作区 → 该用哪个卷宗目录。
   *
   * @param sessionCwd - 会话的 cwd（= 人打开的那个工作区）
   * @returns 卷宗目录的绝对路径
   */
  function courtDirFor(sessionCwd: string | undefined): string {
    if (isAbsolute(config.courtDir)) return resolve(config.courtDir);
    return resolve(sessionCwd ?? process.cwd(), config.courtDir);
  }

  /**
   * 把当前卷宗切到另一个工作区（只在没有 run 在跑时允许）。
   *
   * 规矩很简单：**一次只服务一个卷宗**。已经有一个 run 在某个工作区跑着，
   * 就不许在别的工作区开新的 —— 否则两个 run 会共用一个状态机，账本必乱。
   *
   * @param next - 目标卷宗目录（绝对路径）
   * @returns 是否切换成功（同一个目录也算成功）
   */
  function switchCourtDir(next: string): boolean {
    if (next === courtDir) return true;
    // 只有"真的有阶段在跑"才算忙；停在门禁上等人不算（卡片可以留在那个会话里）
    const LIVE_STAGES = new Set(['zhongshu_draft', 'menxia_review', 'menxia_query', 'shangshu_impl']);
    if (LIVE_STAGES.has(state.stage)) return false;
    // 旧卷宗的在途句柄一律收掉：取消等待中的卡片、停表、让过期结果作废
    runAbort.abort();
    runAbort = new AbortController();
    stageEpoch += 1;
    void gate?.dispose();
    gate = undefined;
    stopClock();
    courtDir = next;
    readOnly = false;
    try {
      const loaded = loadState(courtDir, budget);
      state = loaded.state;
      if (loaded.repaired) ctx.logger.warn('[court] journal 末行撕裂，已截断到最后一条完整记录');
      if (loaded.rewritten) ctx.logger.info('[court] state.json 已按 journal 重建');
    } catch (error) {
      readOnly = true;
      state = initialState();
      ctx.logger.error(`[court] 卷宗 ${courtDir} 重放失败，进入只读：${errorText(error)}`);
    }
    bootLog(courtDir, `卷宗切到 ${courtDir}`);
    return true;
  }

  // ── 启动：以 journal 为准恢复（P0-5 只读降级 / §8 重发卡片）───────────
  try {
    const loaded = loadState(courtDir, budget);
    state = loaded.state;
    if (loaded.repaired) ctx.logger.warn('[court] journal 末行撕裂，已截断到最后一条完整记录');
    if (loaded.rewritten) ctx.logger.info('[court] state.json 已按 journal 重建');
  } catch (error) {
    readOnly = true;
    state = initialState();
    ctx.logger.error(
      `[court] 卷宗重放失败，插件进入**只读**（不会再写 journal）：${errorText(error)}\n` +
        '修复方式：人工核对 court/journal.jsonl（断号/非法事件行），或用 snapshots/<sha> 回滚文书后重载插件。',
    );
  }

  if (!readOnly) {
    if (state.stage === 'halted') {
      ctx.logger.warn(`[court] 上次停在 halted：${state.halt_reason ?? '-'}`);
    }
    // 孤儿阶段（进程死在 agent 里）：上一条 turn 已经没了，按失败重试，别假装它还在跑
    if (LIVE_STAGES.has(state.stage)) {
      enqueue(
        { kind: 'stage_failed', reason: '插件重载：上一轮阶段 agent 已随进程结束（孤儿 session 丢弃）' },
        'driver',
        '重载恢复',
      );
    }
    // 挂在 *_gate：重建话筒并重发**同一张卡**（同一 sha，§8）
    if (state.pending_questions.length > 0 && state.stage.endsWith('_gate')) {
      const gateId: GateId = state.stage === 'shangshu_gate' ? 'shangshu' : 'zhongshu';
      launchGate(gateId);
    } else if (state.pending_questions.length > 0 && state.stage === 'menxia_per_task') {
      launchGate('menxia');
    }
    // B8：重载后计时必须续上，否则预算静默清零
    if (state.run_id !== null && LIVE_STAGES.has(state.stage) === false && state.stage !== 'idle' && state.stage !== 'halted') {
      ensureClock(state.run_id);
    }
  }

  bootLog(courtDir, `apply 进入：courtDir=${courtDir} commands=${typeof ctx.commands}`);

  /** 执行一条 /court 命令（真正的业务逻辑）。 */
  async function runCommand(invocation: CommandInvocation): Promise<CommandResult> {
          // 记住"人正在看的那个会话"：门禁卡要画在他眼前（A6 实测 P0-1）。
          // 每条命令都会刷新它，所以人换会话后再敲 /court 就会跟着换。
          humanAgent = invocation.agent;

          // 卷宗跟着工作区走：在哪个工作区敲，就用哪个工作区的 court/
          const wantedCourt = courtDirFor(invocation.agent.session.header?.cwd);
          if (!switchCourtDir(wantedCourt)) {
            return {
              kind: 'error' as const,
              text:
                `另一个工作区（${courtDir}）还有阶段正在跑（stage=${state.stage}）。
` +
                '先回那个工作区 /court halt 停掉，再回来开新卷。',
            };
          }
          const raw = invocation.rawInput.trim();
          const [verb = 'status', ...rest] = raw.split(/\s+/u);
          const tail = rest.join(' ');

          if (verb === 'status') {
            const lines = [
              `stage=${state.stage}`,
              `run=${state.run_id ?? '-'}`,
              `round=${state.round}/${budget.maxZhongshuRounds} iter=${state.counters.shangshu_iter}/${budget.maxShangshuIters} retries=${state.counters.stage_retries}/${budget.maxStageRetries}`,
              `artifact=${state.artifact === null ? '-' : `${state.artifact.path}@${sha7(state.artifact.sha)}`}`,
              `active=${Math.round(state.active_ms / 1000)}s/${budget.maxActiveMs / 1000}s`,
              `tasks=${Object.keys(state.tasks).length}（已决 ${Object.keys(state.tasks).filter((id) => state.tasks[id] !== 'pending').length}）`,
              `open=${Object.keys(state.tasks).filter((id) => state.tasks[id] === 'pending').join(',') || '-'}`,
              `querying=${state.querying === null ? '-' : `${state.querying.task_id}${state.querying.reason === '' ? '' : `（${state.querying.reason}）`}`}`,
              `pending=${state.pending_questions.join(',') || '-'}`,
              state.halt_reason === null ? '' : `halt=${state.halt_reason}`,
              readOnly ? 'MODE=只读（卷宗重放失败，需人工修复）' : '',
            ];
            return { kind: 'success' as const, text: lines.filter((line) => line !== '').join('\n') };
          }

          if (verb === 'run') {
            if (tail === '') return { kind: 'error' as const, text: '用法：/court run <需求描述>' };
            if (readOnly) return { kind: 'error' as const, text: '卷宗处于只读模式，先修好 journal' };
            // P0-11：**不在这里写文件**。先过状态机，成功了才落 01-spec.md
            pendingSpec = `# 需求\n\n${tail}\n`;
            const runId = `r-${new Date().toISOString().replace(/[:.]/gu, '-')}`;
            await submitEvent({ kind: 'run', run_id: runId, spec_sha: sha256(pendingSpec) }, 'human', '人工开卷');
            return state.run_id === runId
              ? { kind: 'success' as const, text: `已开卷：${runId}\n${state.stage}` }
              : { kind: 'error' as const, text: `未能开卷：当前 stage=${state.stage}（已有 run 在进行？）` };
          }

          if (verb === 'log') {
            const name = tail;
            if (name === '') return { kind: 'error' as const, text: '用法：/court log <文件名>' };
            // B3：历代版本直接来自 journal（§7.4 的 path/sha/cause）
            const rows = historyOf(courtDir, name).filter((line) => line.op === 'write');
            if (rows.length === 0) return { kind: 'error' as const, text: `卷宗里没有 ${name} 的写入历史` };
            const currentText = readArtifact(courtDir, name);
            const currentSha = currentText === null ? null : sha256(currentText);
            const text = rows
              .map((row) => `#${row.seq} ${row.ts} ${row.actor} ${sha7(row.sha ?? '')} ${row.bytes ?? 0}B ${row.cause ?? ''}`)
              .join('\n');
            const tailLine =
              currentSha === null
                ? '当前文件已不存在'
                : currentSha === rows[rows.length - 1].sha
                  ? '当前文件 = 最新记录（内容未被外部改动）'
                  : `⚠ 当前文件 sha=${sha7(currentSha)} 与最新记录 sha=${sha7(rows[rows.length - 1].sha ?? '')} 不一致：被外部改过`;
            return { kind: 'success' as const, text: `${text}\n\n${tailLine}` };
          }

          if (verb === 'halt') {
            // P0-9：立刻停——abort 掉在跑的阶段/门禁，停表，释放话筒，再落 halt 事件
            runAbort.abort();
            runAbort = new AbortController();
            stageEpoch += 1;
            stopClock();
            await gate?.dispose();
            gate = undefined;
            await submitEvent({ kind: 'halt', reason: tail === '' ? '人工叫停' : tail }, 'human', '人工叫停');
            return { kind: 'success' as const, text: `已停机（在跑的阶段已被取消）：${state.halt_reason ?? '-'}` };
          }

          if (verb === 'reset') {
            // P0-3 方案 A：halted 的唯一出口。**必须带放弃原因**——它要进 DECISIONS.md。
            if (tail === '') return { kind: 'error' as const, text: '用法：/court reset <放弃本次 run 的原因>' };
            if (state.stage !== 'halted') {
              return { kind: 'error' as const, text: `只有 halted 才需要 reset（当前 stage=${state.stage}）` };
            }
            const abandoned = state.run_id ?? '-';
            const why = state.halt_reason ?? '-';
            runAbort.abort();
            runAbort = new AbortController();
            stageEpoch += 1;
            stopClock();
            await gate?.dispose();
            gate = undefined;
            await submitEvent({ kind: 'reset', reason: tail }, 'human', '放弃本次 run');
            if (state.stage !== 'idle') {
              return { kind: 'error' as const, text: `reset 未被接受（stage 仍为 ${state.stage}），见日志` };
            }
            return {
              kind: 'success' as const,
              text: `已放弃 run ${abandoned}（原停机原因：${why}）｜现为 ${state.stage}，可以 /court run 开新卷`,
            };
          }

          if (verb === 'resume') {
            if (readOnly) return { kind: 'error' as const, text: '卷宗处于只读模式，先修好 journal' };
            if (state.halt_reason !== 'MANUAL_EDIT_REQUIRED') {
              return { kind: 'error' as const, text: '当前不是"强制人工编辑"停机状态' };
            }
            const text = readArtifact(courtDir, '02-arch.md');
            if (text === null) return { kind: 'error' as const, text: 'court/02-arch.md 不存在' };
            await submitEvent({ kind: 'manual_edit_done', artifact_sha: sha256(text) }, 'human', '人工编辑后重开批');
            return { kind: 'success' as const, text: `已按人工编辑版本 ${sha7(sha256(text))} 重新开批` };
          }

          if (verb === 'gate') {
            // P0-4：ASK_CANCELLED 之后唯一的重开入口
            if (readOnly) return { kind: 'error' as const, text: '卷宗处于只读模式，先修好 journal' };
            if (state.stage === 'zhongshu_gate') {
              launchGate('zhongshu');
              return { kind: 'success' as const, text: '已重发中书省批红卡' };
            }
            if (state.stage === 'shangshu_gate') {
              launchGate('shangshu');
              return { kind: 'success' as const, text: '已重发尚书省验收卡' };
            }
            if (state.stage === 'menxia_per_task') {
              // 逐条审也走卡片：重发「下一条未决」的那张（人误关了卡就用这个）
              launchGate('menxia');
              return { kind: 'success' as const, text: '已重发门下省逐条审的卡片（从下一条未决开始）' };
            }
            return { kind: 'error' as const, text: `当前 stage=${state.stage} 没有可重开的门禁` };
          }

          if (verb === 'reject') {
            // P0-12 ④：卡片上写不清理由时的带外否决（同样校验版本 sha）
            if (tail === '') return { kind: 'error' as const, text: '用法：/court reject <理由>' };
            const gateId: GateId | null =
              state.stage === 'zhongshu_gate' ? 'zhongshu' : state.stage === 'shangshu_gate' ? 'shangshu' : null;
            if (gateId === null) return { kind: 'error' as const, text: `当前 stage=${state.stage} 不接受否决` };
            if (state.artifact === null) return { kind: 'error' as const, text: '没有可否决的版本' };
            const before = state.stage;
            await submitEvent({ kind: 'reject', gate: gateId, sha: state.artifact.sha, prompt: tail }, 'human', '带外否决');
            return state.stage === before
              ? { kind: 'error' as const, text: `否决未被接受（stage 仍为 ${state.stage}），见日志` }
              : { kind: 'success' as const, text: `已否决 → ${state.stage}` };
          }

          if (verb === 'task') {
            const [taskId, verdict, ...reasonParts] = rest;
            if (taskId === undefined || verdict === undefined) {
              return {
                kind: 'error' as const,
                text: '用法：/court task <taskId> <approve|question|repudiate|accept_risk> [理由]',
              };
            }
            if (verdict !== 'approve' && verdict !== 'question' && verdict !== 'repudiate' && verdict !== 'accept_risk') {
              return { kind: 'error' as const, text: `未知 verdict ${verdict}` };
            }
            if (state.artifact === null) return { kind: 'error' as const, text: '还没有可裁决的架构版本' };
            const before = state.stage;
            const beforeStatus = state.tasks[taskId];
            await submitEvent(
              {
                kind: 'per_task',
                task_id: taskId,
                verdict,
                // P0-7：把当前架构版本钉进事件，过期卡片拿不到通过
                plan_sha: state.artifact.sha,
                reason: reasonParts.join(' '),
              },
              'human',
              `逐条裁决 ${taskId}`,
            );
            const after = state.tasks[taskId];
            if (after === beforeStatus && state.stage === before) {
              return { kind: 'error' as const, text: `${taskId} 未被接受（仍是 ${String(after)}），见日志` };
            }
            return { kind: 'success' as const, text: `${taskId} → ${verdict}（status=${String(after)}）` };
          }

          if (verb === 'submit') {
            const before = state.stage;
            await submitEvent({ kind: 'submit' }, 'human', '全部决完，交尚书省');
            return state.stage === before
              ? { kind: 'error' as const, text: 'submit 被拒（还有 task 未决，见 /court status）' }
              : { kind: 'success' as const, text: `已交尚书省：${state.stage}` };
          }

          if (verb === 'escalate') {
            if (tail === '') return { kind: 'error' as const, text: '用法：/court escalate <架构缺陷说明>' };
            if (state.stage !== 'shangshu_gate') return { kind: 'error' as const, text: 'escalate 只能在 shangshu_gate' };
            if (state.artifact === null) return { kind: 'error' as const, text: '没有可上报的版本' };
            await submitEvent({ kind: 'escalate', sha: state.artifact.sha, reason: tail }, 'human', '架构缺陷上报');
            return { kind: 'success' as const, text: `已上报 → ${state.stage}` };
          }

          return { kind: 'error' as const, text: `未知子命令 ${verb}` };
  }

  /**
   * 把命令结果回显到会话里（乙方案）。
   *
   * 为什么是 `inject()` 而不是 `followup()`：inject 只把一条 **notice 上下文**
   * 追加进会话（折叠行、可见），**不唤醒 driver**；followup 会真的启动一轮模型调用。
   */
  function echoToHuman(agent: Agent, result: CommandResult): void {
    if (!config.echoToChat) return;
    echoNotice(agent, result.text ?? '', result.kind === 'success' ? 'court：已完成' : 'court：未完成（见下）');
  }

  /**
   * 往人的会话里写一条**可见的折叠回执**（`form: 'notice'`）。
   *
   * @param agent - 人正在看的会话 agent
   * @param text - 展开后看到的完整文字
   * @param summary - 折叠状态下的那一行摘要
   */
  function echoNotice(agent: Agent, text: string, summary: string): void {
    if (!config.echoToChat) return;
    const body = text.trim();
    if (body === '') return;
    try {
      // 为什么直接 append 而不是 inject()：inject 只塞进 next-step 收件箱
      // （实测只产生 agent/inbox/spliced，人不打开下一轮永远看不到）。
      //
      // 为什么 source.kind 用 'user' 而不是 'plugin'：
      // 客户端只有 source.kind === 'user' 才会把这条渲染成**正常消息气泡**；
      // 其它来源（plugin/notice 等）会变成 `kind:'context'` 节点，在这个 Lite 版
      // 界面里是**看不见**的（实测：日志里有、屏幕上没有）。
      // 代价是这条会进入模型下一轮的上下文——所以正文加了「【court】」前缀自我说明。
      agent.session.append(
        'user/message',
        createUserMessage({
          content: [{ type: 'text', text: `【court】${summary}\n${body}` }],
          source: { kind: 'user' },
        }),
        { surfaceOp: 'append' },
      );
    } catch (error) {
      ctx.logger.warn(`[court] 命令回执写入会话失败：${errorText(error)}`);
    }
  }

  /**
   * 把阶段工作目录登记成一个**工作区**（软依赖，没有就跳过）。
   *
   * 为什么需要：侧边栏的工作区是**持久化表里的记录**，不是按会话 cwd 自动生成的。
   * 阶段会话跑在 `.runs/<run>/<stage>` 这种从没登记过的目录里，所以侧边栏里
   * 根本不会出现它 —— 这就是"找不到围观会话"的根因。
   *
   * @param dir - 阶段工作目录（= 阶段会话的 cwd）
   * @param title - 工作区显示名
   */
  function ensureStageWorkspace(dir: string, title: string, sessionId: string): () => void {
    const registry = (ctx as unknown as { get?: (name: string) => unknown }).get?.('workspaceRegistry') as
      | {
          resolveByPath?: (path: string) => Promise<WsHandle | undefined>;
          create?: (path: string, title?: string) => Promise<WsHandle>;
          get?: (id: unknown) => WsHandle | undefined;
          delete?: (id: unknown) => Promise<boolean>;
        }
      | undefined;
    if (registry?.create === undefined) return () => {};
    let workspaceId: unknown;
    void (async () => {
      try {
        const ws = (await registry.resolveByPath?.(dir)) ?? (await registry.create?.(dir, title));
        if (ws === undefined) return;
        workspaceId = ws.id;
        // ★ 关键一步：工作区记录建出来时 sessionIds 是空的，必须**显式挂**上会话，
        //   否则侧边栏里就是"有工作区、没会话"（dsh-workspace 只在启动 bootstrap
        //   时按 cwd 归组历史会话，运行期新会话不会被自动认领）。
        await ws.attachSession?.(sessionId);
      } catch (error) {
        ctx.logger.warn(`[court] 登记阶段工作区失败（不影响流程）：${errorText(error)}`);
      }
    })();
    // 收尾：阶段结束后把工作区记录摘掉（不删任何文件，会话记录仍在磁盘上）
    return () => {
      if (workspaceId === undefined) return;
      void (async () => {
        try {
          const ws = registry.get?.(workspaceId);
          await ws?.detachSession?.(sessionId);
          await registry.delete?.(workspaceId);
        } catch (error) {
          ctx.logger.warn(`[court] 清理阶段工作区失败（不影响流程）：${errorText(error)}`);
        }
      })();
    };
  }

  /**
   * 把阶段 agent 的动静**节流转述**到人的会话里（保证"看得见"）。
   *
   * 为什么需要：阶段会话在 `.runs/<run>/<stage>` 这个**没登记过的工作区**下，
   * 侧边栏里找不到（workspace 是持久化表，不是按 cwd 自动生成的）。
   * 与其和 UI 较劲，不如把过程直接铺在人眼前：每 `MIRROR_INTERVAL_MS` 最多一条，
   * 内容是"第几步、调了哪些工具、写了什么文件"。
   *
   * @param human - 人正在看的会话 agent
   * @param stage - 阶段 agent（已发布、正在跑）
   * @param label - 中文阶段名，如「中书省」
   * @returns 停止镜像的 disposer
   */
  function mirrorStage(human: Agent, stage: Agent, label: string): () => void {
    if (!config.echoToChat) return () => {};
    const MIRROR_INTERVAL_MS = 4_000;
    let seen = stage.session.events.length;
    let pending: string[] = [];
    let lastSent = 0;
    const timer = setInterval(() => {
      try {
        const events = stage.session.events;
        for (; seen < events.length; seen += 1) {
          const event = events[seen] as { type?: string; data?: Record<string, unknown> };
          const data = event.data ?? {};
          if (event.type === 'tool/call') {
            const name = String(data.name ?? '?');
            const args = String(data.arguments ?? '');
            // 只取第一个字符串参数值（通常是 path / command），够人看懂在干嘛
            const brief = /"(?:path|command|file_path|pattern)"\s*:\s*"([^"]{0,80})"/u.exec(args)?.[1];
            pending.push(brief === undefined ? name : `${name}(${brief})`);
          } else if (event.type === 'assistant/message') {
            const text = String((data.message as { content?: { text?: string }[] } | undefined)?.content?.[0]?.text ?? '').trim();
            if (text !== '') pending.push(`说：${text.slice(0, 60).replace(/\s+/gu, ' ')}`);
          }
        }
        if (pending.length === 0) return;
        const now = Date.now();
        if (now - lastSent < MIRROR_INTERVAL_MS) return;
        lastSent = now;
        const line = pending.join(' → ').slice(0, 300);
        pending = [];
        echoNotice(human, `${label} 正在干活：${line}`, `${label} · ${line.slice(0, 60)}`);
      } catch (error) {
        ctx.logger.warn(`[court] 阶段镜像失败（不影响流程）：${errorText(error)}`);
      }
    }, 1_500);
    return () => clearInterval(timer);
  }

  /**
   * 给"只跑过命令"的会话补一个标题（可选的软依赖）。
   *
   * 为什么需要：会话标题是由"第一轮模型对话"触发的；一个只用 `/court` 的会话
   * 永远没有那一轮，于是侧边栏里是个**没有名字的会话**，换一个对话回来就找不到了。
   * 这里在第一次 `/court run` 时给它钉一个名字，人就能在列表里认出来。
   *
   * `sessionTitle` 用可选查表（`ctx.get`）而不是写进 inject：
   * 它不是本插件的必需依赖，缺了也不能让整个插件起不来。
   */
  function ensureSessionTitle(agent: Agent, wanted?: string): void {
    try {
      const svc = (ctx as unknown as { get?: (name: string) => unknown }).get?.('sessionTitle') as
        | { get?: (session: unknown) => { title?: string } | undefined; rename?: (session: unknown, title: string) => unknown }
        | undefined;
      if (svc?.rename === undefined) return;
      const existing = svc.get?.(agent.session)?.title;
      if (existing !== undefined && existing !== '') return;   // 已经有名字就不动它
      const title = (wanted ?? 'court 会话').trim().slice(0, 60);
      if (title === '') return;
      svc.rename(agent.session, title);
    } catch (error) {
      ctx.logger.warn(`[court] 会话改名失败（不影响流程）：${errorText(error)}`);
    }
  }

  // ── 命令入口：/court run|status|log|halt|resume|gate|reject|task|submit|escalate ──
  ctx.effect(
    () =>
      ctx.commands.register({
        name: 'court',
        description:
          '三省流水线：/court run <需求> | status | log <文件> | halt [理由] | reset <放弃原因> | resume | gate | reject <理由> | task <id> <verdict> [理由] | submit | escalate <说明>',
        input: { hint: 'run|status|log|halt|reset|resume|gate|reject|task|submit|escalate' },
        handler: async (invocation) => {
          const result = await runCommand(invocation);
          // 开卷成功就钉一个会话标题：否则这个"只用命令"的会话在侧边栏里没有名字，
          // 换一个对话回来就找不到了。
          if (result.kind === 'success' && invocation.rawInput.trim().startsWith('run')) {
            const spec = invocation.rawInput.trim().slice(3).trim().replace(/\s+/gu, ' ');
            ensureSessionTitle(invocation.agent, `court · ${spec.slice(0, 24)}`);
          } else {
            ensureSessionTitle(invocation.agent);
          }
          echoToHuman(invocation.agent, result);
          return result;
        },
      }),
    'court.commands()',
  );
  bootLog(courtDir, '命令 /court 已注册（court.commands() 生效）');

  // ── 卸载：停表、取消在跑的阶段、释放话筒 ────────────────────────────────
  ctx.effect(
    () => () => {
      runAbort.abort();
      stageEpoch += 1;
      stopClock();
      void gate?.dispose();
      gate = undefined;
    },
    'court.lifecycle()',
  );
  bootLog(courtDir, 'apply 完成（命令与生命周期都已挂上）');
}

/** 残余风险清单（交付时提示用，§3.5 硬规则 3） */
export function deliveryRisks(state: CourtState): readonly string[] {
  return residualRisks(state);
}

/** 供测试/其它插件读的默认预算（避免魔法数字散落） */
export const BUDGET_DEFAULTS: Budget = DEFAULT_BUDGET;
