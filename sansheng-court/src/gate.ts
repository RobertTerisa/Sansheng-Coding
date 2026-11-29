/**
 * Sansheng-Coding — Gate：唯一门禁持有者（§4 / §6.4）
 *
 * 三条硬事实（EAC 0.1.1-rc.2 实测）：
 *  1. `ask()` 必须携带一个 **live runtime-root agent**，否则 Web provider 直接
 *     返回 `ASK_MISSING_AGENT`（agentless 请求拿不到任何回答）。
 *  2. 存活子 agent（被别的 agent 拥有的）会被 `DELEGATED_CALLER` 拒绝。
 *  3. 插件 `ctx.agents.create()` 出来的是 root（owner 取自调用方 ctx 的 `ctx.agent`）。
 *
 * @module sansheng-court/gate
 */

import { SessionId } from '@deepseek-ai/dsh-session';
import { UserQuestionError } from '@deepseek-ai/dsh-user-questions';
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions';
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';

/** 门禁结果：正常回答 / 人主动取消 / 通道故障 —— 三件事必须在状态机里分开接（§4.4） */
export type GateOutcome =
  | { readonly kind: 'answered'; readonly answer: AskUserQuestionAnswer }
  | { readonly kind: 'cancelled'; readonly code: string }
  | { readonly kind: 'broken'; readonly code: string; readonly message: string };

/** 中书省批红卡的固定 label，**逐字**用于 `intent.approve` */
export const ZHONGSHU_APPROVE = '同意，进入门下省';
/** 尚书省验收卡的固定 label（P0-12 ③：不再复用中书省的文案） */
export const SHANGSHU_APPROVE = '验收通过，交付';
/** 否决 label */
export const REJECT_LABEL = '否决，我写修改指令';
/** 自由输入 option（P0-12 ①）：选中它 UI 会开输入框 */
export const CUSTOM_INPUT_LABEL = '否决并补充理由（请在输入框写理由）';

/** 一次裁决的解析结果 */
export type GateDecision =
  | { readonly kind: 'approve' }
  | { readonly kind: 'reject'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly detail: string };

export interface GateOptions {
  readonly runId: string;
  /** 话筒 agent 的会话 cwd；用 court/ 即可，它不需要读任何东西 */
  readonly cwd: string;
  readonly provider: string;
  readonly model: string;
}

/**
 * 门禁话筒：一个**永不 followup** 的 root agent，专职当 `ask()` 的持有者。
 *
 * 为什么不借用阶段 agent：它们会被重启、超轮次、`dispose()`；一旦门禁挂在它们
 * 身上，任何一次阶段失败都会连带打断正在等人（§0 前提 4）。
 */
export class Gate {
  readonly #ctx: Context;
  readonly #opts: GateOptions;
  #handle: AgentHandle | undefined;

  constructor(ctx: Context, opts: GateOptions) {
    this.#ctx = ctx;
    this.#opts = opts;
  }

  /** 懒创建 / 幂等重建话筒 agent */
  async #ensureMic(): Promise<Agent> {
    const id = SessionId(`court-gate-${this.#opts.runId}`);
    const live = this.#ctx.agents.get(id);
    if (live !== undefined && this.#ctx.agents.roots().includes(live)) return live;
    // 重建前先释放自己上一任的 handle，避免句柄泄漏
    await this.#release();
    const handle = await this.#ctx.agents.create({
      sessionId: id,
      meta: { cwd: this.#opts.cwd },
      agentOptions: { provider: this.#opts.provider, model: this.#opts.model },
      // 不 mount preset、不给工具：它只需要"存在"
    });
    this.#handle = handle;
    return handle.agent;
  }

  /**
   * 问人，并把失败翻译成状态机能理解的三分类。
   *
   * @param questions - 问题批次（一次塞完，别 N 次往返，§4.2 铁律 4）
   * @param signal - 本 run 的取消信号
   * @returns 三分类结果
   */
  async ask(
    questions: readonly AskUserQuestionItem[],
    signal: AbortSignal,
    holder?: Agent,
  ): Promise<GateOutcome> {
    // A6 实测（P0-1 修正）：卡片只会渲染在**客户端已加载的会话**里。
    // 客户端对未知 sessionId 的 question/requested 只塞进 pendingBuffers、不画
    // （dsh-client-runtime client.js:8328），所以自持话筒开出来的卡人根本看不见。
    // 因此优先用「人正在看的那个会话」的 agent（= /court 命令的 invocation.agent）
    // 当持有者；它不可用时才退回自持话筒（无人路径 / 会话被关的兜底）。
    let mic: Agent | undefined;
    if (holder !== undefined) {
      const live = this.#ctx.agents.get(holder.id);
      if (live === holder && this.#ctx.agents.roots().includes(holder)) {
        mic = holder;
      } else {
        this.#ctx.logger.warn(
          `[court] 门禁持有者 ${String(holder.id)} 已不是 live root（会话关了或 agent 被换），改用自持话筒`,
        );
      }
    }
    if (mic === undefined) {
      try {
        mic = await this.#ensureMic();
      } catch (cause) {
        return { kind: 'broken', code: 'MIC_CREATE_FAILED', message: errorText(cause) };
      }
    }
    try {
      const answer = await this.#ctx.userQuestions.ask({ questions: [...questions], agent: mic, signal });
      return { kind: 'answered', answer };
    } catch (cause) {
      const code = cause instanceof UserQuestionError ? cause.code : 'UNKNOWN';
      if (code === 'ASK_CANCELLED' || code === 'ASK_ABORTED') return { kind: 'cancelled', code };
      return { kind: 'broken', code, message: errorText(cause) };
    }
  }

  /** run 结束 / halted 时释放话筒 */
  async dispose(): Promise<void> {
    await this.#release();
  }

  async #release(): Promise<void> {
    const handle = this.#handle;
    this.#handle = undefined;
    if (handle !== undefined) await handle.dispose();
  }
}

/**
 * 解析一张卡的答案（P0-12 ②）。
 *
 * @param item - `answer.answers[i]`
 * @param approveLabel - 该卡认的"同意"label（逐字）
 * @returns 三态裁决
 */
export function readDecision(
  item: AskUserQuestionAnswer['answers'][number] | undefined,
  approveLabel: string,
): GateDecision {
  if (item === undefined) return { kind: 'unknown', detail: '没有拿到 answers[0]' };
  const selected = item.selected ?? [];
  const custom = (item.custom ?? '').trim();
  if (selected.length === 1 && selected[0] === approveLabel) return { kind: 'approve' };

  // 理由两路兜底：custom → selected 里的自由文本 → 空
  const freeText = selected.filter(
    (label) => label !== approveLabel && label !== REJECT_LABEL && label !== CUSTOM_INPUT_LABEL,
  );
  const reason = (custom !== '' ? custom : freeText.join(' ')).trim();
  if (reason !== '') return { kind: 'reject', reason };

  return { kind: 'unknown', detail: `selected=${JSON.stringify(selected)} custom=${JSON.stringify(item.custom ?? '')}` };
}

/**
 * 构造「批方案 / 验收实现」问题（`intent` 的正确形状，§4.3）。
 *
 * @param id - 问题 id，会回显在答案里
 * @param reviewLine - 一句话摘要
 * @param detail - 方案全文或摘要（**`intent` 要求必须非空**）
 * @param sha - artifact 版本号（64 位 sha256），批的是版本而不是"当前对话"
 * @param approveLabel - 该卡认的同意文案（中书省 / 尚书省各一）
 * @returns 一个可直接交给 {@link Gate.ask} 的问题项
 */
export function planReviewQuestion(
  id: string,
  reviewLine: string,
  detail: string,
  sha: string,
  approveLabel: string,
): AskUserQuestionItem {
  return {
    id,
    question: reviewLine,
    detail: `${detail}\n\n> 版本：${sha}`,
    options: [
      { label: approveLabel, description: '批红，进入下一阶段' },
      { label: REJECT_LABEL, description: '退回上一阶段（理由写在输入框）' },
      { label: CUSTOM_INPUT_LABEL, description: '退回并补充理由' },
    ],
    // 不是字符串 'plan-review'，而是 { kind, approve }
    intent: { kind: 'plan-review', approve: approveLabel },
  };
}

/** 逐条审的四个裁决选项 label（**逐字**用于解析卡片答案） */
export const TASK_APPROVE_LABEL = '照改，进尚书省';
export const TASK_REPUDIATE_LABEL = '驳回，这条不成立';
export const TASK_ACCEPT_RISK_LABEL = '接受风险，这次不改';
export const TASK_QUESTION_LABEL = '质询，让门下省重答这条';

/** 一条 task 的裁决结果（对应状态机 `per_task` 的四个 verdict，§3.5） */
export interface TaskDecision {
  readonly verdict: 'approve' | 'repudiate' | 'accept_risk' | 'question';
  readonly reason: string;
}

/**
 * 从 `04-todo.json` 里挑出**一条** task，渲染成卡片正文。
 *
 * @param todoJson - `04-todo.json` 原文
 * @param taskId - 要渲染的 task id
 * @returns 多行正文：严重度 / 标题 / claim / 证据 / 验收命令
 */
export function formatTaskDetail(todoJson: string, taskId: string): string {
  let parsed: { tasks?: readonly Record<string, unknown>[] };
  try {
    parsed = JSON.parse(todoJson) as { tasks?: readonly Record<string, unknown>[] };
  } catch {
    return `⚠ 04-todo.json 不是合法 JSON，无法渲染 ${taskId}`;
  }
  const task = (parsed.tasks ?? []).find((item) => item.id === taskId);
  if (task === undefined) return `⚠ 04-todo.json 里找不到 ${taskId}`;
  const text = (key: string): string => (typeof task[key] === 'string' ? String(task[key]) : '-');
  return [
    `严重度：${text('severity')}`,
    `标题：${text('title')}`,
    `claim：${text('claim')}`,
    `证据：${text('evidence')}`,
    `验收：${text('accept')}`,
  ].join('\n');
}

/**
 * 构造**一条 task 一张**的裁决卡（B10 修订：不再用"清单 + /court task"）。
 *
 * 与批方案卡不同：这里**不带 `intent: plan-review`** ——
 * 那是"整份方案批不批"的二元接管式卡片；逐条审要的是四选一普通卡片。
 *
 * @param taskId - task id（同时是问题 id）
 * @param detail - {@link formatTaskDetail} 的结果
 * @param planSha - 架构版本（卡片只对版本负责，P0-7）
 * @param position - 这是第几张（1-based）
 * @param total - 共几张
 * @returns 可直接交给 {@link Gate.ask} 的问题项
 */
export function taskReviewQuestion(
  taskId: string,
  detail: string,
  planSha: string,
  position: number,
  total: number,
): AskUserQuestionItem {
  return {
    id: taskId,
    question: `门下省第 ${position}/${total} 条意见 · ${taskId}：改还是不改？`,
    detail: `${detail}${'\n'}${'\n'}> 架构版本：${planSha}${'\n'}选「驳回」或「接受风险」时，请在输入框写一句理由（与否决理由同等要求）。`,
    options: [
      { label: TASK_APPROVE_LABEL, description: '说得对，交给尚书省去改' },
      { label: TASK_REPUDIATE_LABEL, description: '这条不成立，驳回（须写理由）' },
      { label: TASK_ACCEPT_RISK_LABEL, description: '有道理但这次不改，记入残余风险（须写理由）' },
      { label: TASK_QUESTION_LABEL, description: '没看懂/要重评，让门下省带着你的问题重答这一条' },
    ],
  };
}

/**
 * 解析逐条审卡的答案。
 *
 * @param item - `answer.answers[i]`
 * @returns 四类裁决之一（含理由）；解析不出来返回 undefined
 */
export function readTaskDecision(
  item: AskUserQuestionAnswer['answers'][number] | undefined,
): TaskDecision | undefined {
  if (item === undefined) return undefined;
  const selected = item.selected ?? [];
  const custom = (item.custom ?? '').trim();
  const first = selected[0];
  const verdict =
    first === TASK_APPROVE_LABEL
      ? 'approve'
      : first === TASK_REPUDIATE_LABEL
        ? 'repudiate'
        : first === TASK_ACCEPT_RISK_LABEL
          ? 'accept_risk'
          : first === TASK_QUESTION_LABEL
            ? 'question'
            : undefined;
  if (verdict === undefined) return undefined;
  const freeText = selected.filter(
    (label) =>
      label !== TASK_APPROVE_LABEL &&
      label !== TASK_REPUDIATE_LABEL &&
      label !== TASK_ACCEPT_RISK_LABEL &&
      label !== TASK_QUESTION_LABEL,
  );
  const reason = (custom !== '' ? custom : freeText.join(' ')).trim();
  return { verdict, reason };
}

function errorText(cause: unknown): string {
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  return String(cause);
}
