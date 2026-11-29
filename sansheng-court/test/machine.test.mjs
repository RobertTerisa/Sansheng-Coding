/**
 * A1 / machine.ts —— 35 条断言（对应 §14.4 第一行）
 *
 * 覆盖：P0-3（reset 出口）、P0-4（gate_cancelled 保 pending）、P0-7（sha 守卫）、
 * P0-8（shangshu_inputs / write_todo_status）、B8（熔断自解释）、§13.6（质询焦点）。
 */
import { assert, test, summary, sha } from './harness.mjs';
import { DEFAULT_BUDGET, initialState, residualRisks, shangshu_inputs, transition } from '../src/machine.ts';

const ok = (state, event) => {
  const r = transition(state, event);
  assert.equal(r.ok, true, `${event.kind} 应通过，实际 ${r.ok ? '' : `${r.code} ${r.message}`}`);
  return r;
};
const bad = (state, event, code) => {
  const r = transition(state, event);
  assert.equal(r.ok, false, `${event.kind} 应被拒（期望 ${code}）`);
  assert.equal(r.code, code, `期望 ${code}，实际 ${r.code}：${r.message}`);
  return r;
};
const effects = (r) => r.effects.map((e) => e.kind);

/** 走到 zhongshu_gate（artifact 已就位） */
function toZhongshuGate(artifactSha = sha(1)) {
  let s = initialState();
  s = ok(s, { kind: 'run', run_id: 'r-1', spec_sha: sha(9) }).state;
  s = ok(s, { kind: 'stage_done', artifact_path: '02-arch.md', artifact_sha: artifactSha }).state;
  return s;
}
/** 走到 menxia_per_task（两条待审意见） */
function toPerTask() {
  let s = toZhongshuGate(sha(1));
  s = ok(s, { kind: 'approve', gate: 'zhongshu', sha: sha(1) }).state;
  s = ok(s, {
    kind: 'menxia_tasked',
    task_ids: ['T-001', 'T-002'],
    todo_sha: sha(2),
  }).state;
  return s;
}

console.log('machine.ts');

await test('run 从非 idle 起 → BUSY（单飞）', () => {
  const busy = toZhongshuGate();
  bad(busy, { kind: 'run', run_id: 'r-2', spec_sha: sha(9) }, 'BUSY');
});

await test('run 不带 spec_sha → BAD_EVENT（P0-11：先落 spec 再开卷）', () => {
  bad(initialState(), { kind: 'run', run_id: 'r-1', spec_sha: '   ' }, 'BAD_EVENT');
});

await test('stage_done 记下版本并挂上批红卡', () => {
  let s = ok(initialState(), { kind: 'run', run_id: 'r-1', spec_sha: sha(9) }).state;
  s = ok(s, { kind: 'stage_done', artifact_path: '02-arch.md', artifact_sha: sha(1) }).state;
  assert.equal(s.stage, 'zhongshu_gate');
  assert.deepEqual(s.artifact, { path: '02-arch.md', sha: sha(1) });
  assert.deepEqual([...s.pending_questions], ['zhongshu-approve']);
});

await test('state 形状 = §7.3（snake_case + counters 分组）', () => {
  const s = initialState();
  assert.deepEqual(Object.keys(s).sort(), [
    'active_ms',
    'artifact',
    'asks_per_task',
    'counters',
    'halt_reason',
    'pending_questions',
    'querying',
    'round',
    'run_id',
    'schema_version',
    'stage',
    'tasks',
  ]);
  assert.equal(s.schema_version, 1);
  assert.deepEqual(Object.keys(s.counters).sort(), ['shangshu_iter', 'stage_retries', 'zhongshu_reject']);
});

await test('P0-7 approve 带过期 sha → SHA_STALE', () => {
  bad(toZhongshuGate(sha(1)), { kind: 'approve', gate: 'zhongshu', sha: sha(7) }, 'SHA_STALE');
});

await test('P0-7 per_task 带过期 plan_sha → SHA_STALE', () => {
  bad(toPerTask(), { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(8) }, 'SHA_STALE');
});

await test('P0-4 gate_cancelled 保留 pending_questions（重开卡片的唯一线索）', () => {
  const s = toZhongshuGate();
  const r = ok(s, { kind: 'gate_cancelled', gate: 'zhongshu' });
  assert.deepEqual([...r.state.pending_questions], ['zhongshu-approve']);
  assert.equal(r.state.stage, 'zhongshu_gate');
});

await test('P0-4 gate_cancelled 不扣轮次、不涨重试', () => {
  const before = toZhongshuGate();
  const after = ok(before, { kind: 'gate_cancelled', gate: 'zhongshu' }).state;
  assert.equal(after.round, before.round);
  assert.equal(after.counters.zhongshu_reject, before.counters.zhongshu_reject);
  assert.equal(after.counters.stage_retries, before.counters.stage_retries);
});

await test('reject 不带理由 → MISSING_REASON（铁律 3）', () => {
  bad(toZhongshuGate(), { kind: 'reject', gate: 'zhongshu', sha: sha(1), prompt: '  ' }, 'MISSING_REASON');
});

await test('round 与 counters.zhongshu_reject 恒等（invariant）', () => {
  let s = toZhongshuGate(sha(1));
  s = ok(s, { kind: 'reject', gate: 'zhongshu', sha: sha(1), prompt: '换纯文件存储' }).state;
  assert.equal(s.stage, 'zhongshu_draft');
  assert.equal(s.round, 1);
  assert.equal(s.counters.zhongshu_reject, 1);
});

await test('menxia_tasked 空表 → BAD_EVENT', () => {
  let s = toZhongshuGate(sha(1));
  s = ok(s, { kind: 'approve', gate: 'zhongshu', sha: sha(1) }).state;
  bad(s, { kind: 'menxia_tasked', task_ids: [], todo_sha: sha(2) }, 'BAD_EVENT');
});

await test('menxia_tasked 重复 id → BAD_EVENT', () => {
  let s = toZhongshuGate(sha(1));
  s = ok(s, { kind: 'approve', gate: 'zhongshu', sha: sha(1) }).state;
  bad(s, { kind: 'menxia_tasked', task_ids: ['T-001', 'T-001'], todo_sha: sha(2) }, 'BAD_EVENT');
});

await test('未知 task → UNKNOWN_TASK', () => {
  bad(toPerTask(), { kind: 'per_task', task_id: 'T-999', verdict: 'approve', plan_sha: sha(1) }, 'UNKNOWN_TASK');
});

await test('同一 task 重复裁决 → TASK_DECIDED', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }).state;
  bad(s, { kind: 'per_task', task_id: 'T-001', verdict: 'accept_risk', plan_sha: sha(1), reason: 'x' }, 'TASK_DECIDED');
});

await test('P0-8 shangshu_inputs：approve + accept_risk 进，rejected 不进', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'repudiate', plan_sha: sha(1), reason: '红队说错了' }).state;
  s = ok(s, { kind: 'per_task', task_id: 'T-002', verdict: 'accept_risk', plan_sha: sha(1), reason: '已知风险' }).state;
  assert.deepEqual([...shangshu_inputs(s)], ['T-002']);
  assert.equal(s.tasks['T-001'], 'rejected');
  assert.equal(s.tasks['T-002'], 'accepted_risk');
});

await test('P0-8 residualRisks 只报 accepted_risk', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }).state;
  s = ok(s, { kind: 'per_task', task_id: 'T-002', verdict: 'accept_risk', plan_sha: sha(1), reason: '认了' }).state;
  assert.deepEqual([...residualRisks(s)], ['T-002']);
});

await test('P0-8 submit 先产出 write_todo_status 再起尚书省', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }).state;
  s = ok(s, { kind: 'per_task', task_id: 'T-002', verdict: 'approve', plan_sha: sha(1) }).state;
  const r = ok(s, { kind: 'submit' });
  assert.equal(r.state.stage, 'shangshu_impl');
  assert.deepEqual(effects(r), ['write_todo_status', 'start_stage']);
});

await test('还有 task 未决时 submit → TASKS_OPEN', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }).state;
  bad(s, { kind: 'submit' }, 'TASKS_OPEN');
});

await test('B8 熔断原因含累计/上限与停机现场 stage=', () => {
  const r = transition(initialState(), { kind: 'active_ms', delta: 181 * 60_000 });
  assert.equal(r.ok, true);
  assert.equal(r.state.stage, 'halted');
  assert.match(r.state.halt_reason ?? '', /机器工时超限/u);
  assert.match(r.state.halt_reason ?? '', /stage=idle/u);
});

await test('B8 熔断原因含 retries=', () => {
  const r = transition(initialState(), { kind: 'active_ms', delta: 181 * 60_000 });
  assert.match(r.state.halt_reason ?? '', /retries=0/u);
});

await test('B8 熔断原因含最后一次区间（+Xs）', () => {
  const r = transition(initialState(), { kind: 'active_ms', delta: 181 * 60_000 });
  assert.match(r.state.halt_reason ?? '', /最后一次区间 \+/u);
});

await test('阶段连续失败超上限 → halted（而不是无限重试）', () => {
  let s = ok(initialState(), { kind: 'run', run_id: 'r-1', spec_sha: sha(9) }).state;
  for (let i = 0; i < DEFAULT_BUDGET.maxStageRetries; i += 1) {
    s = ok(s, { kind: 'stage_failed', reason: `boom${i}` }).state;
    assert.equal(s.stage, 'zhongshu_draft');
  }
  s = ok(s, { kind: 'stage_failed', reason: 'boom-final' }).state;
  assert.equal(s.stage, 'halted');
  assert.match(s.halt_reason ?? '', /连续失败/u);
});

await test('P0-3 reset 只能在 halted', () => {
  bad(toZhongshuGate(), { kind: 'reset', reason: '不想做了' }, 'BAD_STAGE');
});

await test('P0-3 reset 必须带放弃原因', () => {
  const halted = ok(toZhongshuGate(), { kind: 'halt', reason: '人工叫停' }).state;
  bad(halted, { kind: 'reset', reason: '   ' }, 'MISSING_REASON');
});

await test('P0-3 reset 回到干净初态', () => {
  const halted = ok(toZhongshuGate(), { kind: 'halt', reason: '人工叫停' }).state;
  const r = ok(halted, { kind: 'reset', reason: '需求变了' });
  assert.equal(r.state.stage, 'idle');
  assert.equal(r.state.run_id, null);
  assert.equal(r.state.artifact, null);
  assert.deepEqual(r.state.tasks, {});
  assert.deepEqual([...r.state.pending_questions], []);
  assert.deepEqual(r.state.counters, { zhongshu_reject: 0, shangshu_iter: 0, stage_retries: 0 });
});

await test('P0-3 reset 产出 write_decision（放弃也是一条决定）', () => {
  const halted = ok(toZhongshuGate(), { kind: 'halt', reason: '人工叫停' }).state;
  const r = ok(halted, { kind: 'reset', reason: '需求变了' });
  assert.deepEqual(effects(r), ['write_decision', 'notify']);
  assert.match(r.effects[0].text, /放弃本次 run/u);
  assert.match(r.effects[0].text, /需求变了/u);
});

await test('P0-3 reset 之后能重新开卷', () => {
  const halted = ok(toZhongshuGate(), { kind: 'halt', reason: '人工叫停' }).state;
  const idle = ok(halted, { kind: 'reset', reason: '需求变了' }).state;
  const reopened = ok(idle, { kind: 'run', run_id: 'r-2', spec_sha: sha(5) });
  assert.equal(reopened.state.stage, 'zhongshu_draft');
  assert.equal(reopened.state.run_id, 'r-2');
});

await test('§13.6 question 把焦点（task_id）写进 state.querying', () => {
  const r = ok(toPerTask(), { kind: 'per_task', task_id: 'T-002', verdict: 'question', plan_sha: sha(1), reason: '这条证据不足' });
  assert.equal(r.state.stage, 'menxia_query');
  assert.equal(r.state.querying?.task_id, 'T-002');
});

await test('§13.6 question 的质询理由被保留', () => {
  const r = ok(toPerTask(), { kind: 'per_task', task_id: 'T-002', verdict: 'question', plan_sha: sha(1), reason: '证据不足' });
  assert.equal(r.state.querying?.reason, '证据不足');
});

await test('§13.6 stage_done 之后清空 querying（焦点是一次性的）', () => {
  let s = ok(toPerTask(), { kind: 'per_task', task_id: 'T-001', verdict: 'question', plan_sha: sha(1) }).state;
  s = ok(s, { kind: 'stage_done', artifact_path: '04-todo.json', artifact_sha: sha(4) }).state;
  assert.equal(s.stage, 'menxia_per_task');
  assert.equal(s.querying, null);
});

await test('§13.6 同一 task 连质询 13 次不 halt（不设次数上限）', () => {
  let s = toPerTask();
  for (let i = 0; i < 13; i += 1) {
    s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'question', plan_sha: sha(1), reason: `第${i}次` }).state;
    assert.equal(s.stage, 'menxia_query');
    s = ok(s, { kind: 'stage_done', artifact_path: '04-todo.json', artifact_sha: sha(4) }).state;
  }
  assert.equal(s.stage, 'menxia_per_task');
  assert.equal(s.asks_per_task['T-001'], 13);
  assert.equal(s.tasks['T-001'], 'pending');
});

await test('§13.6 question 允许空理由（质询不强制写理由）', () => {
  const r = ok(toPerTask(), { kind: 'per_task', task_id: 'T-001', verdict: 'question', plan_sha: sha(1) });
  assert.equal(r.state.querying?.task_id, 'T-001');
  assert.equal(r.state.querying?.reason, '');
});

await test('§13.6 question 仍受 SHA_STALE 约束', () => {
  bad(toPerTask(), { kind: 'per_task', task_id: 'T-001', verdict: 'question', plan_sha: sha(6) }, 'SHA_STALE');
});

await test('per_task 只能发生在 menxia_per_task（阶段守卫）', () => {
  bad(toZhongshuGate(), { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }, 'BAD_STAGE');
});

await test('B11 escalate 从 shangshu_gate 回到 zhongshu_draft（死代码变可达）', () => {
  let s = toPerTask();
  s = ok(s, { kind: 'per_task', task_id: 'T-001', verdict: 'approve', plan_sha: sha(1) }).state;
  s = ok(s, { kind: 'per_task', task_id: 'T-002', verdict: 'approve', plan_sha: sha(1) }).state;
  s = ok(s, { kind: 'submit' }).state;
  s = ok(s, { kind: 'stage_done', artifact_path: '05-impl', artifact_sha: sha(5) }).state;
  assert.equal(s.stage, 'shangshu_gate');
  const r = ok(s, { kind: 'escalate', sha: sha(5), reason: '架构本身有问题' });
  assert.equal(r.state.stage, 'zhongshu_draft');
  assert.equal(r.state.counters.shangshu_iter, 0);
  assert.deepEqual(effects(r), ['write_decision', 'start_stage']);
});

summary('machine.ts');
