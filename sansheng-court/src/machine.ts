/**
 * Sansheng-Coding — 纯函数状态机
 *
 * 本文件**不 import 任何 @deepseek-ai 包**：它是整个插件里唯一"必须正确"的部分，
 * 也最容易单测。所有副作用（起 agent、问人、写盘）都以 Effect 的形式交给外面执行。
 *
 * @module sansheng-court/machine
 */

/** 状态（§3.1） */
export type Stage =
  | 'idle'
  | 'zhongshu_draft'
  | 'zhongshu_gate'
  | 'menxia_review'
  | 'menxia_per_task'
  | 'menxia_query'
  | 'shangshu_impl'
  | 'shangshu_gate'
  | 'halted';

/** 门禁身份（§4） */
export type GateId = 'zhongshu' | 'menxia' | 'shangshu';

/** 单条 task 的四个 verdict（§3.5） */
export type Verdict = 'approve' | 'question' | 'repudiate' | 'accept_risk';

/** 写回 04-todo.json 的 status（§7.1） */
export type TaskStatus = 'pending' | 'approved' | 'rejected' | 'accepted_risk';

/** 预算（§9）；时间单位一律毫秒（机器工时） */
export interface Budget {
  readonly maxActiveMs: number;
  readonly maxZhongshuRounds: number;
  readonly maxShangshuIters: number;
  readonly maxStageRetries: number;
}

export const DEFAULT_BUDGET: Budget = {
  maxActiveMs: 180 * 60_000,
  maxZhongshuRounds: 3,
  maxShangshuIters: 5,
  maxStageRetries: 2,
};

/** 卷宗指针态 = state.json 的全部内容（§7.3 形状，B1） */
export interface Counters {
  /** 中书省被否决次数；与 `round` 恒等（invariant 断言） */
  readonly zhongshu_reject: number;
  readonly shangshu_iter: number;
  readonly stage_retries: number;
}

export interface CourtState {
  readonly schema_version: 1;
  readonly run_id: string | null;
  readonly stage: Stage;
  /** 展示用轮次；恒等于 `counters.zhongshu_reject` */
  readonly round: number;
  readonly artifact: { readonly path: string; readonly sha: string } | null;
  readonly counters: Counters;
  readonly active_ms: number;
  readonly tasks: Readonly<Record<string, TaskStatus>>;
  /** 每条 task 被质询过几次；**纯观察值，不设上限**（拍板去掉 maxMenxiaAsksPerTask） */
  readonly asks_per_task: Readonly<Record<string, number>>;
  /**
   * 当前 `menxia_query` 正在重评的**那一条**（task id + 人的质询理由）。
   *
   * 为什么必须进 state 而不是只放在 effect 里：插件重载后阶段会按
   * `stage_failed` 重跑，焦点若只在内存里，重评就会退化成"随便重评一条"。
   */
  readonly querying: { readonly task_id: string; readonly reason: string } | null;
  readonly pending_questions: readonly string[];
  readonly halt_reason: string | null;
}

/**
 * 状态机事件：唯一能推进状态的东西（§0 前提 1）。
 *
 * 凡是"人对某个版本做的决定"，都**必须**带 sha（P0-7）：状态机据此拒绝过期卡片，
 * 而不是相信调用方记得传对版本。
 */
export type CourtEvent =
  | { readonly kind: 'run'; readonly run_id: string; readonly spec_sha: string }
  | { readonly kind: 'stage_done'; readonly artifact_path: string; readonly artifact_sha: string }
  | { readonly kind: 'stage_failed'; readonly reason: string }
  | { readonly kind: 'menxia_tasked'; readonly task_ids: readonly string[]; readonly todo_sha: string }
  | { readonly kind: 'approve'; readonly gate: GateId; readonly sha: string; readonly note?: string }
  | { readonly kind: 'reject'; readonly gate: GateId; readonly sha: string; readonly prompt: string }
  | { readonly kind: 'revise'; readonly sha: string; readonly prompt: string }
  | { readonly kind: 'escalate'; readonly sha: string; readonly reason: string }
  | {
      readonly kind: 'per_task';
      readonly task_id: string;
      readonly verdict: Verdict;
      /** 裁决所针对的架构版本；与 state.artifact.sha 不等则作废（P0-7） */
      readonly plan_sha: string;
      readonly reason?: string;
    }
  | { readonly kind: 'submit' }
  | { readonly kind: 'gate_cancelled'; readonly gate: GateId }
  | { readonly kind: 'gate_broken'; readonly gate: GateId; readonly code: string }
  | { readonly kind: 'manual_edit_done'; readonly artifact_sha: string }
  | { readonly kind: 'active_ms'; readonly delta: number }
  | { readonly kind: 'halt'; readonly reason: string }
  /** P0-3 方案 A：halted 的唯一出口，必带放弃原因 */
  | { readonly kind: 'reset'; readonly reason: string };

/** 转移需要外部做的事；状态机只产出意图，不执行 */
export type Effect =
  | { readonly kind: 'start_stage'; readonly stage: Stage; readonly round: number; readonly iter: number }
  | { readonly kind: 'open_gate'; readonly gate: GateId }
  /** 追加 DECISIONS.md 条目（P0-8；取代原 `commit`，B6 不再碰 git） */
  | { readonly kind: 'write_decision'; readonly text: string }
  /** 把 `state.tasks` 的裁决写回 04-todo.json（P0-8） */
  | { readonly kind: 'write_todo_status' }
  | { readonly kind: 'notify'; readonly text: string };

export type RejectCode =
  | 'BUSY'
  | 'BAD_STAGE'
  | 'BAD_EVENT'
  | 'BAD_VERDICT'
  | 'MISSING_REASON'
  | 'UNKNOWN_TASK'
  | 'TASK_DECIDED'
  | 'TASKS_OPEN'
  | 'ROUND_LIMIT'
  | 'ITER_LIMIT'
  /** 卡片过期：人批的版本已经不是当前版本（P0-7） */
  | 'SHA_STALE'
  /** 当前阶段还没有可批的产物 */
  | 'NO_ARTIFACT';

export type Outcome =
  | { readonly ok: true; readonly state: CourtState; readonly effects: readonly Effect[] }
  | { readonly ok: false; readonly code: RejectCode; readonly message: string };

const IDLE: CourtState = {
  schema_version: 1,
  run_id: null,
  stage: 'idle',
  round: 0,
  artifact: null,
  counters: { zhongshu_reject: 0, shangshu_iter: 0, stage_retries: 0 },
  active_ms: 0,
  tasks: {},
  asks_per_task: {},
  querying: null,
  pending_questions: [],
  halt_reason: null,
};

/** 只读初态；回放与 `/court status` 都从这里开始 */
export function initialState(): CourtState {
  return { ...IDLE, counters: { ...IDLE.counters }, tasks: {}, asks_per_task: {}, querying: null, pending_questions: [] };
}

/**
 * 每次产出状态都过一遍不变量，防"两份真相"漂移（B1 的代价是 round 与
 * counters.zhongshu_reject 同义，所以必须断言它们永远相等）。
 */
function invariant(state: CourtState): CourtState {
  if (state.round !== state.counters.zhongshu_reject) {
    throw new Error(`状态不变量被破坏：round=${state.round} 但 counters.zhongshu_reject=${state.counters.zhongshu_reject}`);
  }
  if (state.stage === 'halted' && state.halt_reason === null) {
    throw new Error('状态不变量被破坏：halted 但 halt_reason 为空');
  }
  return state;
}

function ok(state: CourtState, effects: readonly Effect[] = []): Outcome {
  return { ok: true, state: invariant(state), effects };
}

function no(code: RejectCode, message: string): Outcome {
  return { ok: false, code, message };
}

function halted(state: CourtState, reason: string): Outcome {
  return ok({ ...state, stage: 'halted', halt_reason: reason, pending_questions: [] }, [
    { kind: 'notify', text: `已停机：${reason}` },
  ]);
}

/** 门禁身份 → 它守的待批状态 */
const GATE_STAGE: Readonly<Record<GateId, Stage>> = {
  zhongshu: 'zhongshu_gate',
  menxia: 'menxia_per_task',
  shangshu: 'shangshu_gate',
};

/**
 * 版本守卫（P0-7）：人做的决定必须针对**当前**这个版本。
 *
 * @returns 通过返回 null，否则返回拒绝结论
 */
function staleGuard(state: CourtState, sha: string): Outcome | null {
  if (state.artifact === null) return no('NO_ARTIFACT', '当前阶段还没有可批的产物');
  if (state.artifact.sha !== sha) {
    return no(
      'SHA_STALE',
      `卡片过期：你批的是 ${sha.slice(0, 7)}，当前版本是 ${state.artifact.sha.slice(0, 7)}，请重新开卡`,
    );
  }
  return null;
}

function allDecided(tasks: Readonly<Record<string, TaskStatus>>): boolean {
  return Object.keys(tasks).every((id) => tasks[id] !== 'pending');
}

/** 阶段失败后还能不能再试（§3.2 的 retry 边） */
function retryable(state: CourtState, budget: Budget): boolean {
  return state.counters.stage_retries < budget.maxStageRetries;
}

/**
 * 唯一的状态转移函数。
 *
 * @param state - 当前状态
 * @param event - 已通过 schema 的事件
 * @param budget - 预算上限
 * @returns 新状态 + 待执行副作用，或被拒原因
 */
export function transition(state: CourtState, event: CourtEvent, budget: Budget = DEFAULT_BUDGET): Outcome {
  switch (event.kind) {
    case 'halt':
      return halted(state, event.reason);

    case 'reset': {
      // P0-3 方案 A：halted 的**唯一**出口。为什么不是"run 直接覆盖 halted"：
      // "放弃一次 run"是本项目最需要留痕的决定，必须是一条独立的、带原因的事件（§13.2）。
      if (state.stage !== 'halted') return no('BAD_STAGE', `reset 只能在 halted（当前 ${state.stage}）`);
      if (event.reason.trim() === '') return no('MISSING_REASON', 'reset 必须写清放弃原因');
      return ok({ ...initialState() }, [
        {
          kind: 'write_decision',
          text:
            `放弃本次 run（${state.run_id ?? '-'}，原停机原因：${state.halt_reason ?? '-'}）` +
            `｜${event.reason.trim()}`,
        },
        { kind: 'notify', text: '已重置为 idle，可以 /court run 开新卷' },
      ]);
    }

    case 'active_ms': {
      if (!Number.isFinite(event.delta) || event.delta < 0) return no('BAD_EVENT', 'active_ms delta 必须是非负有限数');
      const activeMs = state.active_ms + event.delta;
      if (activeMs > budget.maxActiveMs) {
        // B8：熔断必须说清"为什么"，而不是只丢一句"预算超限"。
        // 原因 = 机器工时（不是挂钟）超限 + 停机时的现场（阶段/轮次/迭代/重试）。
        const used = (activeMs / 1000).toFixed(0);
        const cap = (budget.maxActiveMs / 1000).toFixed(0);
        const last = (event.delta / 1000).toFixed(1);
        return halted(
          { ...state, active_ms: activeMs },
          `机器工时超限：累计 ${used}s > 上限 ${cap}s（最后一次区间 +${last}s）；` +
            `停机现场 stage=${state.stage} round=${state.round} ` +
            `iter=${state.counters.shangshu_iter} retries=${state.counters.stage_retries}。` +
            `注意：等人/审阅时间不计入，超限只可能是 agent 空转或阶段反复重跑，请看 /court status 与 journal`,
        );
      }
      return ok({ ...state, active_ms: activeMs });
    }

    case 'gate_broken':
      if (state.stage !== GATE_STAGE[event.gate]) return no('BAD_STAGE', `gate_broken 只能在 ${GATE_STAGE[event.gate]}`);
      return halted(state, `门禁通道故障（${event.code}）：环境问题，不自动重试，修好后重开卡片`);

    case 'gate_cancelled': {
      if (state.stage !== GATE_STAGE[event.gate]) return no('BAD_STAGE', `gate_cancelled 只能在 ${GATE_STAGE[event.gate]}`);
      // P0-4：原地不动、不扣轮次，并且**保留 pending_questions**——
      // 否则状态停在 *_gate 却没有任何入口能把卡片重新打开（§8 的重发条件是它非空）。
      return ok({ ...state }, [{ kind: 'notify', text: '已取消本次批红；状态未变，可用 /court gate 重新开卡' }]);
    }

    case 'run': {
      if (state.stage !== 'idle') return no('BUSY', `已有 run 在进行（${state.stage}）`);
      // §3.2 守卫：spec 必须可读且已落盘（P0-11：先过状态机再写文件，sha 由调用方算好传进来）
      if (event.spec_sha.trim() === '') return no('BAD_EVENT', 'run 必须带 spec 的 sha256（先落 01-spec.md 再开卷）');
      return ok(
        {
          ...IDLE,
          run_id: event.run_id,
          stage: 'zhongshu_draft',
          counters: { ...IDLE.counters },
          tasks: {},
          asks_per_task: {},
          querying: null,
          pending_questions: [],
        },
        [{ kind: 'start_stage', stage: 'zhongshu_draft', round: 0, iter: 0 }],
      );
    }

    case 'manual_edit_done': {
      if (state.stage !== 'halted' || state.halt_reason !== 'MANUAL_EDIT_REQUIRED') {
        return no('BAD_STAGE', 'manual_edit_done 只能从"强制人工编辑"的 halted 出来');
      }
      if (state.artifact === null) return no('NO_ARTIFACT', '没有可批的产物，无法重新开批');
      const round = state.round + 1;
      return ok(
        {
          ...state,
          stage: 'zhongshu_gate',
          round,
          counters: { ...state.counters, zhongshu_reject: round },
          artifact: { path: state.artifact.path, sha: event.artifact_sha },
          halt_reason: null,
          pending_questions: ['zhongshu-approve'],
        },
        [
          { kind: 'write_decision', text: `人工编辑后重新开批：${state.artifact.path} @ ${event.artifact_sha.slice(0, 7)}` },
          { kind: 'open_gate', gate: 'zhongshu' },
        ],
      );
    }

    case 'stage_done': {
      switch (state.stage) {
        case 'zhongshu_draft':
          return ok(
            {
              ...state,
              stage: 'zhongshu_gate',
              counters: { ...state.counters, stage_retries: 0 },
              artifact: { path: event.artifact_path, sha: event.artifact_sha },
              pending_questions: ['zhongshu-approve'],
            },
            [{ kind: 'open_gate', gate: 'zhongshu' }],
          );
        case 'menxia_review':
        case 'menxia_query':
          return ok(
            {
              ...state,
              stage: 'menxia_per_task',
              counters: { ...state.counters, stage_retries: 0 },
              querying: null,
              pending_questions: ['menxia-per-task'],
            },
            [{ kind: 'open_gate', gate: 'menxia' }],
          );
        case 'shangshu_impl':
          return ok(
            {
              ...state,
              stage: 'shangshu_gate',
              counters: { ...state.counters, stage_retries: 0 },
              artifact: { path: event.artifact_path, sha: event.artifact_sha },
              pending_questions: ['shangshu-accept'],
            },
            [{ kind: 'open_gate', gate: 'shangshu' }],
          );
        default:
          return no('BAD_STAGE', `stage_done 在 ${state.stage} 无意义`);
      }
    }

    case 'menxia_tasked': {
      if (state.stage !== 'menxia_review') return no('BAD_STAGE', 'menxia_tasked 只能在 menxia_review');
      if (event.task_ids.length === 0) return no('BAD_EVENT', '门下省没有产出任何 task，不许进入逐条');
      const tasks: Record<string, TaskStatus> = {};
      for (const id of event.task_ids) {
        if (tasks[id] !== undefined) return no('BAD_EVENT', `04-todo.json 里 task id 重复：${id}`);
        tasks[id] = 'pending';
      }
      return ok({ ...state, stage: 'menxia_per_task', tasks, pending_questions: ['menxia-per-task'] }, [
        { kind: 'open_gate', gate: 'menxia' },
      ]);
    }

    case 'stage_failed': {
      const live =
        state.stage === 'zhongshu_draft' ||
        state.stage === 'menxia_review' ||
        state.stage === 'menxia_query' ||
        state.stage === 'shangshu_impl';
      if (!live) return no('BAD_STAGE', `stage_failed 在 ${state.stage} 无意义`);
      if (retryable(state, budget)) {
        return ok(
          {
            ...state,
            counters: { ...state.counters, stage_retries: state.counters.stage_retries + 1 },
          },
          [{ kind: 'start_stage', stage: state.stage, round: state.round, iter: state.counters.shangshu_iter }],
        );
      }
      return halted(
        state,
        `阶段 ${state.stage} 连续失败 ${state.counters.stage_retries + 1} 次（上限 ${budget.maxStageRetries} 次重试）：${event.reason}`,
      );
    }

    case 'approve': {
      if (state.stage !== GATE_STAGE[event.gate]) return no('BAD_STAGE', `approve 不能在 ${state.stage}`);
      const stale = staleGuard(state, event.sha);
      if (stale !== null) return stale;
      if (event.gate === 'zhongshu') {
        return ok({ ...state, stage: 'menxia_review', pending_questions: [] }, [
          {
            kind: 'write_decision',
            text: `中书省 批红 ✅ ${event.sha.slice(0, 7)}${event.note === undefined ? '' : `｜${event.note}`}`,
          },
          { kind: 'start_stage', stage: 'menxia_review', round: state.round, iter: 0 },
        ]);
      }
      if (event.gate === 'shangshu') {
        return ok({ ...state, stage: 'idle', pending_questions: [] }, [
          { kind: 'write_decision', text: `尚书省 交付 ✅ ${event.sha.slice(0, 7)}（残余风险见上方 accept_risk 条目）` },
          { kind: 'notify', text: '交付完成' },
        ]);
      }
      return no('BAD_EVENT', 'menxia 的通过必须逐条用 per_task 表达');
    }

    case 'reject': {
      if (state.stage !== GATE_STAGE[event.gate]) return no('BAD_STAGE', `reject 不能在 ${state.stage}`);
      if (event.gate === 'menxia') return no('BAD_EVENT', 'menxia 的否决必须逐条用 per_task 表达');
      if (event.prompt.trim() === '') return no('MISSING_REASON', '否决必须带理由（§4.2 铁律 3）');
      const stale = staleGuard(state, event.sha);
      if (stale !== null) return stale;
      const decision: Effect = {
        kind: 'write_decision',
        text: `${event.gate === 'zhongshu' ? '中书省' : '尚书省'} 否决 ❌ ${event.sha.slice(0, 7)}｜指令：${event.prompt.trim()}`,
      };
      if (event.gate === 'shangshu') {
        if (state.counters.shangshu_iter >= budget.maxShangshuIters) {
          return halted(state, `尚书省迭代超限（${state.counters.shangshu_iter}/${budget.maxShangshuIters}）`);
        }
        const iter = state.counters.shangshu_iter + 1;
        return ok(
          {
            ...state,
            stage: 'shangshu_impl',
            counters: { ...state.counters, shangshu_iter: iter },
            pending_questions: [],
          },
          [decision, { kind: 'start_stage', stage: 'shangshu_impl', round: state.round, iter }],
        );
      }
      if (state.round >= budget.maxZhongshuRounds) {
        return ok({ ...state, stage: 'halted', halt_reason: 'MANUAL_EDIT_REQUIRED', pending_questions: [] }, [
          decision,
          { kind: 'notify', text: '中书省轮次已用尽，请人工编辑 02-arch.md 后 /court resume' },
        ]);
      }
      const round = state.round + 1;
      return ok(
        {
          ...state,
          stage: 'zhongshu_draft',
          round,
          counters: { ...state.counters, zhongshu_reject: round },
          pending_questions: [],
        },
        [decision, { kind: 'start_stage', stage: 'zhongshu_draft', round, iter: 0 }],
      );
    }

    case 'revise': {
      if (state.stage !== 'shangshu_gate') return no('BAD_STAGE', 'revise 只能在 shangshu_gate');
      if (event.prompt.trim() === '') return no('MISSING_REASON', 'revise 必须带指令');
      const stale = staleGuard(state, event.sha);
      if (stale !== null) return stale;
      if (state.counters.shangshu_iter >= budget.maxShangshuIters) {
        return halted(state, `尚书省迭代超限（${state.counters.shangshu_iter}/${budget.maxShangshuIters}）`);
      }
      const iter = state.counters.shangshu_iter + 1;
      return ok(
        { ...state, stage: 'shangshu_impl', counters: { ...state.counters, shangshu_iter: iter }, pending_questions: [] },
        [
          { kind: 'write_decision', text: `尚书省 责令修改 ✏️ ${event.sha.slice(0, 7)}｜指令：${event.prompt.trim()}` },
          { kind: 'start_stage', stage: 'shangshu_impl', round: state.round, iter },
        ],
      );
    }

    case 'escalate': {
      if (state.stage !== 'shangshu_gate') return no('BAD_STAGE', 'escalate 只能在 shangshu_gate');
      if (event.reason.trim() === '') return no('MISSING_REASON', 'escalate 必须带缺陷说明');
      const stale = staleGuard(state, event.sha);
      if (stale !== null) return stale;
      if (state.round >= budget.maxZhongshuRounds) return halted(state, '架构缺陷上报，但中书省轮次已用尽');
      const round = state.round + 1;
      return ok(
        {
          ...state,
          stage: 'zhongshu_draft',
          round,
          counters: { ...state.counters, zhongshu_reject: round, shangshu_iter: 0 },
          pending_questions: [],
        },
        [
          { kind: 'write_decision', text: `架构缺陷上报 ⤴️ ${event.sha.slice(0, 7)}｜${event.reason.trim()}` },
          { kind: 'start_stage', stage: 'zhongshu_draft', round, iter: 0 },
        ],
      );
    }

    case 'per_task': {
      if (state.stage !== 'menxia_per_task') return no('BAD_STAGE', 'per_task 只能在 menxia_per_task');
      const current = state.tasks[event.task_id];
      if (current === undefined) return no('UNKNOWN_TASK', `未知 task ${event.task_id}`);
      if (current !== 'pending') return no('TASK_DECIDED', `task ${event.task_id} 已决（${current}）`);
      // P0-7：裁决必须针对当前架构版本，否则是过期卡片
      const stale = staleGuard(state, event.plan_sha);
      if (stale !== null) return stale;

      if (event.verdict === 'approve') {
        const tasks: Record<string, TaskStatus> = { ...state.tasks, [event.task_id]: 'approved' };
        return ok({ ...state, tasks }, allDecided(tasks) ? [{ kind: 'notify', text: '全部 task 已决，可 /court submit' }] : []);
      }

      if (event.verdict === 'question') {
        // 质询**不设上限**（拍板：可能每一条都要亲眼看，人为卡次数只会挡住人）。
        // 计数保留，只当观察值给 /court status 看。空转的最后一道闸是 maxActiveMs（§9）。
        const asked = (state.asks_per_task[event.task_id] ?? 0) + 1;
        return ok(
          {
            ...state,
            stage: 'menxia_query',
            asks_per_task: { ...state.asks_per_task, [event.task_id]: asked },
            // 焦点必须进 state：否则重评 agent 不知道该重评哪一条，重载后更会丢
            querying: { task_id: event.task_id, reason: (event.reason ?? '').trim() },
          },
          [{ kind: 'start_stage', stage: 'menxia_query', round: state.round, iter: 0 }],
        );
      }

      // repudiate / accept_risk：语义相反，但都要求理由（§3.5）
      if (event.verdict !== 'repudiate' && event.verdict !== 'accept_risk') {
        return no('BAD_VERDICT', `未知 verdict ${String(event.verdict)}`);
      }
      if ((event.reason ?? '').trim() === '') return no('MISSING_REASON', `${event.verdict} 必须带理由`);
      const status: TaskStatus = event.verdict === 'repudiate' ? 'rejected' : 'accepted_risk';
      const tasks: Record<string, TaskStatus> = { ...state.tasks, [event.task_id]: status };
      return ok(
        { ...state, tasks },
        allDecided(tasks) ? [{ kind: 'notify', text: '全部 task 已决，可 /court submit' }] : [],
      );
    }

    case 'submit': {
      if (state.stage !== 'menxia_per_task') return no('BAD_STAGE', 'submit 只能在 menxia_per_task');
      if (!allDecided(state.tasks)) return no('TASKS_OPEN', '还有 task 未决');
      // P0-8：先把裁决写回 04-todo.json，再起尚书省——否则它拿到的全是 pending
      return ok({ ...state, stage: 'shangshu_impl', counters: { ...state.counters, shangshu_iter: 0 }, pending_questions: [] }, [
        { kind: 'write_todo_status' },
        { kind: 'start_stage', stage: 'shangshu_impl', round: state.round, iter: 0 },
      ]);
    }

    default: {
      const never: CourtEvent = event;
      return no('BAD_EVENT', `未知事件 ${JSON.stringify(never)}`);
    }
  }
}

/**
 * 进尚书省输入的 task 过滤——`repudiate` 不进，`accept_risk` 进（§3.5）。
 *
 * **P0-8：这个函数现在真的被 `/court submit` 用上了**（`write_todo_status`
 * 的落盘内容就是它算出来的），不再是一条死代码。
 *
 * @param state - 当前状态
 * @returns 允许进入尚书省 prompt 的 task id
 */
export function shangshu_inputs(state: CourtState): readonly string[] {
  return Object.keys(state.tasks).filter((id) => {
    const status = state.tasks[id];
    return status === 'approved' || status === 'accepted_risk';
  });
}

/** 交付时要再念一遍的残余风险（§3.5 硬规则 3） */
export function residualRisks(state: CourtState): readonly string[] {
  return Object.keys(state.tasks).filter((id) => state.tasks[id] === 'accepted_risk');
}
