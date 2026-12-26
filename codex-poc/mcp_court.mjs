#!/usr/bin/env node
/**
 * Sansheng-Coding -> Codex Desktop proof of concept.
 *
 * This is a stdio MCP server.  Its only UI primitive is MCP form elicitation:
 * the server asks the Codex client to render a card and waits for the human's
 * structured answer.  State changes still go through Sansheng's existing pure
 * state machine and WAL journal; no model output is trusted as a transition.
 */
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';

import { initialState, transition, DEFAULT_BUDGET } from '../sansheng-court/src/machine.ts';
import {
  appendLine,
  loadState,
  sha256,
  sha7,
  writeStateAtomic,
} from '../sansheng-court/src/journal.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = process.env.SANSHENG_POC_ROOT ? resolve(process.env.SANSHENG_POC_ROOT) : HERE;
const COURT = join(DATA_ROOT, 'court');
const EVIDENCE = join(DATA_ROOT, 'evidence');
mkdirSync(COURT, { recursive: true });
mkdirSync(EVIDENCE, { recursive: true });
mkdirSync(join(COURT, 'snapshots'), { recursive: true });

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const pending = new Map();
let nextRequestId = 1;

function evidence(name, value) {
  const line = typeof value === 'string' ? value : JSON.stringify(value);
  appendFileSync(join(EVIDENCE, name), `${line}\n`, 'utf8');
}

function emit(actor, op, stage, cause, event, extra = {}) {
  return appendLine(COURT, { actor, op, stage, cause, event, ...extra });
}

function stateNow() {
  if (!existsSync(join(COURT, 'journal.jsonl'))) return initialState();
  return loadState(COURT, DEFAULT_BUDGET).state;
}

function textResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function askCodex(params) {
  const id = `court-elicit-${nextRequestId++}`;
  const response = new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
  send({ jsonrpc: '2.0', id, method: 'elicitation/create', params });
  evidence('elicitation-wire.jsonl', {
    at: new Date().toISOString(),
    direction: 'server->client',
    method: 'elicitation/create',
    id,
    params,
  });
  const result = await response;
  evidence('elicitation-wire.jsonl', {
    at: new Date().toISOString(),
    direction: 'client->server',
    id,
    result,
  });
  return result;
}

const tools = [
  {
    name: 'court_begin',
    description:
      'Begin the Sansheng-Coding proof run in Codex. Persists a proposal as 02-arch.md, writes WAL events, and stops at zhongshu_gate waiting for the human.',
    inputSchema: {
      type: 'object',
      properties: {
        proposal: {
          type: 'string',
          description: 'The architecture proposal shown to the human for approval.',
        },
      },
      required: ['proposal'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_ask',
    description:
      'Open the native Codex question card for the current zhongshu_gate. The tool blocks until the human accepts, declines, or cancels the MCP elicitation. Human input alone can advance the state machine.',
    inputSchema: {
      type: 'object',
      properties: {
        artifact_sha: { type: 'string', description: 'Exact 64-character artifact sha shown by court_begin.' },
        summary: { type: 'string', description: 'Short proposal summary shown on the card.' },
      },
      required: ['artifact_sha', 'summary'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_status',
    description: 'Read state reconstructed from the WAL journal and return the last journal entries.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function callTool(name, args = {}) {
  if (name === 'court_status') {
    const state = stateNow();
    const lines = existsSync(join(COURT, 'journal.jsonl'))
      ? readFileSync(join(COURT, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-6).map((x) => JSON.parse(x))
      : [];
    return textResult({ replayed_from_journal: true, state, journal_tail: lines });
  }

  if (name === 'court_begin') {
    let state = stateNow();
    if (state.stage !== 'idle') {
      return textResult(`court_begin 只允许 idle，当前 ${state.stage}。如需重跑，请用新的证据目录。`, true);
    }
    const proposal = String(args.proposal ?? '').trim();
    if (proposal.length < 20) return textResult('proposal 太短，至少 20 个字符。', true);

    const runId = `codex-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    const spec = `# 01-spec.md\n\n在 Codex Desktop 中用 MCP elicitation 复现三省人工批红门禁，并保留原状态机与 WAL 语义。\n`;
    const specSha = sha256(spec);
    const runLine = emit('human', 'stage', null, 'Codex 对话发起证明运行', {
      kind: 'run', run_id: runId, spec_sha: specSha,
    }, { sha: specSha });
    state = transition(state, runLine.event, DEFAULT_BUDGET).state;

    const artifact = `# 02-arch.md\n\n${proposal}\n`;
    const artifactSha = sha256(artifact);
    appendFileSync(join(COURT, '02-arch.md'), artifact, 'utf8');
    // Content-addressed snapshot is written explicitly; this small .md is also the live artifact.
    appendFileSync(join(COURT, 'snapshots', artifactSha), artifact, 'utf8');
    emit('zhongshu', 'write', 'zhongshu_draft', 'Codex 当前模型提交方案', undefined, {
      path: '02-arch.md', sha: artifactSha, bytes: Buffer.byteLength(artifact, 'utf8'), blob: `snapshots/${artifactSha}`,
    });
    const doneLine = emit('driver', 'stage', 'zhongshu_draft', '提案落盘，进入人工批红', {
      kind: 'stage_done', artifact_path: '02-arch.md', artifact_sha: artifactSha,
    }, { sha: artifactSha });
    const outcome = transition(state, doneLine.event, DEFAULT_BUDGET);
    if (!outcome.ok) return textResult(`状态机拒绝 stage_done：${outcome.code} ${outcome.message}`, true);
    writeStateAtomic(COURT, outcome.state);
    evidence('run.jsonl', { at: new Date().toISOString(), run_id: runId, artifact: '02-arch.md', artifact_sha: artifactSha });
    return textResult({
      run_id: runId,
      stage: outcome.state.stage,
      artifact_path: '02-arch.md',
      artifact_sha: artifactSha,
      sha7: sha7(artifactSha),
      pending_questions: outcome.state.pending_questions,
      next: '调用 court_ask，把同一个 artifact_sha 交给人批红。',
    });
  }

  if (name === 'court_ask') {
    let state = stateNow();
    if (state.stage !== 'zhongshu_gate' || !state.artifact) {
      return textResult(`当前不在 zhongshu_gate（${state.stage}）。`, true);
    }
    if (args.artifact_sha !== state.artifact.sha) {
      return textResult('SHA_STALE：卡片必须绑定当前 artifact 的完整 sha。', true);
    }
    const summary = String(args.summary ?? '').trim().slice(0, 1800);
    if (!summary) return textResult('summary 不能为空。', true);

    const requestedSchema = {
      type: 'object',
      properties: {
        decision: {
          type: 'string',
          title: '批红决定',
          description: '同意后状态才进入门下省；否决必须填写理由。',
          enum: ['同意，进入门下省', '否决并补充理由'],
        },
        reason: {
          type: 'string',
          title: '否决理由',
          description: '选择同意可留空；选择否决时必填，会写入 DECISIONS.md 并作为下一轮修改指令。',
        },
      },
      required: ['decision'],
    };
    const message = [
      `三省批红卡 · 中书省方案 @ ${sha7(state.artifact.sha)}`,
      '',
      summary,
      '',
      '裁决只由这张卡上的人输入产生；模型无权点击同意。',
    ].join('\n');

    const elicitation = await askCodex({ message, requestedSchema });
    if (elicitation?.action !== 'accept') {
      const line = emit('driver', 'gate', state.stage, `MCP_ELICITATION_${String(elicitation?.action ?? 'unknown').toUpperCase()}`, {
        kind: 'gate_cancelled', gate: 'zhongshu',
      });
      state = transition(state, line.event, DEFAULT_BUDGET).state;
      writeStateAtomic(COURT, state);
      return textResult({ accepted: false, action: elicitation?.action ?? 'unknown', stage: state.stage, pending_questions: state.pending_questions });
    }

    const content = elicitation.content ?? {};
    const decision = String(content.decision ?? '');
    const reason = String(content.reason ?? '').trim();
    let event;
    if (decision === '同意，进入门下省') {
      event = { kind: 'approve', gate: 'zhongshu', sha: state.artifact.sha, ...(reason ? { note: reason } : {}) };
    } else if (decision === '否决并补充理由') {
      if (!reason) return textResult('否决必须带理由；状态未推进，请重新打开卡片。', true);
      event = { kind: 'reject', gate: 'zhongshu', sha: state.artifact.sha, prompt: reason };
    } else {
      return textResult(`卡片返回了未识别的裁决：${decision}`, true);
    }

    const outcome = transition(state, event, DEFAULT_BUDGET);
    if (!outcome.ok) return textResult(`状态机拒绝人工输入：${outcome.code} ${outcome.message}`, true);
    const line = emit('human', event.kind === 'approve' ? 'approve' : 'reject', state.stage, reason || 'Codex MCP 表单批红', event, { sha: state.artifact.sha });
    writeStateAtomic(COURT, outcome.state);
    appendFileSync(join(EVIDENCE, 'DECISIONS.md'), `\n## ${line.ts} 中书省 ${event.kind === 'approve' ? '批红 ✅' : '否决 ❌'} ${sha7(state.artifact.sha)}\n\n${reason || '同意，进入门下省。'}\n`, 'utf8');

    const receipt = {
      accepted: true,
      action: elicitation.action,
      human_content: content,
      transitioned: { from: state.stage, to: outcome.state.stage },
      artifact_sha: state.artifact.sha,
      journal_seq: line.seq,
      state_persisted_before_return: existsSync(join(COURT, 'state.json')),
      next_stage: outcome.state.stage,
    };
    evidence('gate-receipt.json', receipt);
    return textResult(receipt);
  }

  return textResult(`unknown tool: ${name}`, true);
}

async function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    const p = pending.get(message.id);
    if (p) {
      pending.delete(message.id);
      if (message.error) p.reject(new Error(JSON.stringify(message.error)));
      else p.resolve(message.result);
    }
    return;
  }
  if (message.method === 'initialize') {
    const protocolVersion = message.params?.protocolVersion ?? '2025-06-18';
    evidence('mcp-handshake.jsonl', {
      at: new Date().toISOString(),
      client: message.params?.clientInfo,
      client_capabilities: message.params?.capabilities,
      protocolVersion,
    });
    send({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'sansheng-court-codex-poc', version: '0.1.0' },
      instructions: 'Only call court_ask when a real human is present to answer the native Codex card.',
    } });
    return;
  }
  if (message.method === 'notifications/initialized') return;
  if (message.method === 'ping') {
    send({ jsonrpc: '2.0', id: message.id, result: {} });
    return;
  }
  if (message.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: message.id, result: { tools } });
    return;
  }
  if (message.method === 'tools/call') {
    try {
      const result = await callTool(message.params?.name, message.params?.arguments ?? {});
      send({ jsonrpc: '2.0', id: message.id, result });
    } catch (error) {
      evidence('server-errors.log', `${new Date().toISOString()} ${error?.stack ?? error}\n`);
      send({ jsonrpc: '2.0', id: message.id, result: textResult(`MCP server error: ${error?.message ?? error}`, true) });
    }
    return;
  }
  if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch (error) { evidence('server-errors.log', `bad JSON: ${line}`); return; }
  void handle(message);
});

