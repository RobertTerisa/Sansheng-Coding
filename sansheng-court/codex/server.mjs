#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DEFAULT_BUDGET } from '../src/machine.ts';
import { loadState } from '../src/journal.ts';
import { GreenfieldCourt } from './controller.mjs';

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pendingElicitations = new Map();
let nextElicitation = 1;

function elicit(params) {
  const id = `sansheng-question-${nextElicitation++}`;
  return new Promise((resolve, reject) => {
    pendingElicitations.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method: 'elicitation/create', params });
  });
}

const tools = [
  {
    name: 'court_draft_greenfield',
    description:
      'Step 1 for a new Sansheng-Coding greenfield project. Requires a new/empty project_dir. Runs ONLY Zhongshu to draft the architecture decision and compilable skeleton, then returns draft_message without opening a review card. After this tool returns, the general assistant MUST send draft_message to the conversation so the user can read it, then call court_review_zhongshu. Do not skip the conversation display.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'Absolute path to a new or empty target directory.' },
        spec: { type: 'string', description: 'Software requirement for the greenfield project.' },
        model: { type: 'string', description: 'Optional Codex worker model; defaults to deepseek-flash.' },
      },
      required: ['project_dir', 'spec'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_review_zhongshu',
    description:
      'Step 2 after draft_message has been shown in the conversation. Opens a SHORT native Codex multi-select Zhongshu review card. Approve continues through the unchanged Menxia per-task review and Shangshu implementation, then STOPS at shangshu_gate and returns acceptance_message; it does not deliver yet. The assistant MUST send acceptance_message to the conversation and then call court_review_shangshu. Reject requires a reason and regenerates a revised Zhongshu draft for conversation display. Selecting both agree and reject is treated as reject.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'The greenfield project already prepared by court_draft_greenfield.' },
        model: { type: 'string', description: 'Optional Codex worker model; defaults to deepseek-flash.' },
      },
      required: ['project_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_review_shangshu',
    description:
      'Step 3 after acceptance_message has been shown in the conversation. Opens a SHORT native Codex multi-select Shangshu acceptance card. Approve delivers the accepted files to project_dir. Reject requires a modification reason, reruns Shangshu, and returns a revised acceptance_message that the assistant must show in the conversation before calling this tool again. Selecting both agree and reject is treated as reject. Never call this before displaying acceptance_message.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'The greenfield project waiting at shangshu_gate.' },
        model: { type: 'string', description: 'Optional Codex worker model; defaults to deepseek-flash.' },
      },
      required: ['project_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_status',
    description: 'Read the greenfield Court state reconstructed from .sansheng/journal.jsonl.',
    inputSchema: {
      type: 'object',
      properties: { project_dir: { type: 'string' } },
      required: ['project_dir'],
      additionalProperties: false,
    },
  },
];

function textResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function createProgressReporter(token) {
  let progress = 0;
  const stageName = { zhongshu_draft: '中书省', menxia_review: '门下省', menxia_query: '门下省重评', shangshu_impl: '尚书省' };
  return (message, data) => {
    if (token === undefined || token === null) return;
    let text = String(message);
    const stage = text.match(/^(zhongshu_draft|menxia_review|menxia_query|shangshu_impl)\b/u)?.[1];
    if (stage && data?.detail) text = `${stageName[stage]}：${data.detail}`;
    else if (stage && text.endsWith('worker 启动')) text = `${stageName[stage]}正在执行阶段任务`;
    else if (stage && text.endsWith('worker 完成')) text = `${stageName[stage]}模型回合完成，正在整理产物`;
    else if (stage && text.includes('产物已过验收门')) text = `${stageName[stage]}产物已生成，正在写入账本`;
    else if (message === 'state') text = `阶段状态更新：${data?.stage ?? ''}（${data?.event ?? ''}）`;
    progress += 1;
    send({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress, message: text } });
  };
}

async function callTool(name, args = {}, meta = {}) {
  if (name === 'court_status') {
    const projectDir = resolve(String(args.project_dir ?? ''));
    const courtDir = join(projectDir, '.sansheng');
    if (!existsSync(join(courtDir, 'journal.jsonl'))) return textResult('该项目没有 .sansheng/journal.jsonl', true);
    const loaded = loadState(courtDir, DEFAULT_BUDGET);
    const tail = readFileSync(join(courtDir, 'journal.jsonl'), 'utf8').trim().split('\n').filter(Boolean).slice(-8).map((x) => JSON.parse(x));
    return textResult({ project_dir: projectDir, replayed_from_journal: true, state: loaded.state, journal_tail: tail });
  }
  if (name === 'court_draft_greenfield' || name === 'court_review_zhongshu' || name === 'court_review_shangshu') {
    const reportProgress = createProgressReporter(meta.progressToken);
    reportProgress('三省流程已启动，正在准备当前阶段');
    const court = new GreenfieldCourt({
      projectDir: args.project_dir,
      spec: name === 'court_draft_greenfield' ? args.spec : '',
      model: args.model,
      timeoutMs: Number(process.env.SANSHENG_STAGE_TIMEOUT_MS || 600000),
      elicit,
      progress: (message, data) => {
        process.stderr.write(`[sansheng] ${new Date().toISOString()} ${message}${data ? ` ${JSON.stringify(data)}` : ''}\n`);
        reportProgress(message, data);
      },
    });
    if (name === 'court_draft_greenfield') return textResult(await court.startDraft());
    if (name === 'court_review_zhongshu') return textResult(await court.reviewZhongshu());
    return textResult(await court.reviewShangshu());
  }
  return textResult(`未知工具：${name}`, true);
}

async function handle(message) {
  if (message.id !== undefined && message.method === undefined) {
    const waiting = pendingElicitations.get(message.id);
    if (waiting) {
      pendingElicitations.delete(message.id);
      if (message.error) waiting.reject(new Error(JSON.stringify(message.error)));
      else waiting.resolve(message.result);
    }
    return;
  }
  if (message.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'sansheng-court-codex', version: '0.4.1' },
        instructions: 'Use court_draft_greenfield only when a human is available. Always send draft_message to the conversation before court_review_zhongshu, and always send acceptance_message before court_review_shangshu. Only the human form answer can approve or reject a stage.',
      },
    });
    return;
  }
  if (message.method === 'notifications/initialized' || message.method === 'notifications/cancelled') return;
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
      const progressToken = message.params?._meta?.progressToken ?? message.params?.progressToken;
      send({ jsonrpc: '2.0', id: message.id, result: await callTool(message.params?.name, message.params?.arguments ?? {}, { progressToken }) });
    } catch (error) {
      process.stderr.write(`[sansheng] tool error: ${error?.stack ?? error}\n`);
      send({ jsonrpc: '2.0', id: message.id, result: textResult(error instanceof Error ? error.message : String(error), true) });
    }
    return;
  }
  if (message.id !== undefined) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  void handle(message);
});
