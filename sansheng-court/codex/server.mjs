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
      'Step 2 after draft_message has been shown. Opens a SHORT multi-select Zhongshu card and returns IMMEDIATELY after the human decision. Approve persists zhongshu approval and returns phase=zhongshu_approved with next_action court_run_menxia; it must not keep the human waiting through downstream workers. Reject with reason regenerates a revised Zhongshu draft. Both agree and reject means reject.',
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
    name: 'court_draft_existing',
    description:
      'Start Sansheng-Coding on an existing non-empty Git project. Freezes only explicitly whitelisted working-tree files into .sansheng/project-snapshots, then runs ONLY Zhongshu to produce a change plan and program skeleton for the proposed change. Returns draft_message; show it and call court_review_zhongshu. Never modifies tracked user files.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string', description: 'Existing Git project directory.' },
        spec: { type: 'string', description: 'Requested change for the existing project.' },
        whitelist: { type: 'array', items: { type: 'string' }, description: 'Explicit project-relative files, directories, or glob patterns visible to Zhongshu and Menxia. Tracked does not imply visible.' },
        model: { type: 'string', description: 'Optional Codex worker model; defaults to deepseek-flash.' },
      },
      required: ['project_dir', 'spec', 'whitelist'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_run_menxia',
    description:
      'Step 3 after Zhongshu approval. Runs the unchanged Menxia review worker and each per-task native review card, then returns immediately when all tasks are decided (phase=menxia_approved). It does NOT start Shangshu in the same call. The assistant must continue with court_run_shangshu.',
    inputSchema: {
      type: 'object', properties: { project_dir: { type: 'string' }, model: { type: 'string' } },
      required: ['project_dir'], additionalProperties: false,
    },
  },
  {
    name: 'court_run_shangshu',
    description:
      'Step 4 after all Menxia tasks are decided, or after a Shangshu rejection. If needed applies submit, runs Shangshu implementation and tests, stops at shangshu_gate, and returns phase=shangshu_acceptance_ready with acceptance_message. The assistant MUST send acceptance_message to the conversation and then call court_review_shangshu.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        feedback: { type: 'string', description: 'Human rejection/modification reason when rerunning after Shangshu review rejection.' },
        model: { type: 'string' },
      },
      required: ['project_dir'], additionalProperties: false,
    },
  },
  {
    name: 'court_review_shangshu',
    description:
      'Step 5 after acceptance_message has been shown. Opens the first of two delivery gates: confirm landing. Approve writes only the candidate to the project worktree, creates NO commit and returns phase=landed_pending_acceptance with next_action court_confirm_acceptance. Reject/cancel leaves the worktree unchanged. Both agree and reject means reject.',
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
    name: 'court_confirm_acceptance',
    description:
      'Step 6 after files were landed. Opens the final acceptance card only after confirming the landed worktree. Approval creates exactly one local commit on the current branch containing only this delivery, never pushes, then archives a complete snapshot of the project worktree under .sansheng/<first7OfFullCommitHash>/snapshot. The snapshot excludes previous hash-named archive folders directly under .sansheng and its own staging directory. Rejection creates no commit and returns the candidate to Shangshu. If a previous approval failed at commit or archive, calling again resumes only the unfinished step.',
    inputSchema: {
      type: 'object',
      properties: { project_dir: { type: 'string' } },
      required: ['project_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'court_status',
    description: 'Read Court state reconstructed from .sansheng/journal.jsonl, including existing-project mode and the two-step delivery phase when present.',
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
    const configPath = join(courtDir, 'run-config.json');
    const deliveryPath = join(courtDir, 'delivery.json');
    const mode = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')).mode : 'greenfield';
    const delivery = existsSync(deliveryPath) ? JSON.parse(readFileSync(deliveryPath, 'utf8')) : null;
    return textResult({ project_dir: projectDir, mode, replayed_from_journal: true, state: loaded.state, delivery, journal_tail: tail });
  }
  if (['court_draft_greenfield', 'court_draft_existing', 'court_review_zhongshu', 'court_run_menxia', 'court_run_shangshu', 'court_review_shangshu', 'court_confirm_acceptance'].includes(name)) {
    const reportProgress = createProgressReporter(meta.progressToken);
    reportProgress('三省流程已启动，正在准备当前阶段');
    const court = new GreenfieldCourt({
      projectDir: args.project_dir,
      spec: ['court_draft_greenfield', 'court_draft_existing'].includes(name) ? args.spec : '',
      model: args.model,
      timeoutMs: Number(process.env.SANSHENG_STAGE_TIMEOUT_MS || 600000),
      elicit,
      progress: (message, data) => {
        process.stderr.write(`[sansheng] ${new Date().toISOString()} ${message}${data ? ` ${JSON.stringify(data)}` : ''}\n`);
        reportProgress(message, data);
      },
    });
    if (name === 'court_draft_greenfield') return textResult(await court.startDraft());
    if (name === 'court_draft_existing') return textResult(await court.startExisting(args.whitelist));
    if (name === 'court_review_zhongshu') return textResult(await court.reviewZhongshu());
    if (name === 'court_run_menxia') return textResult(await court.runMenxia());
    if (name === 'court_run_shangshu') return textResult(await court.runShangshu(args.feedback));
    if (name === 'court_review_shangshu') return textResult(await court.reviewShangshu());
    return textResult(await court.confirmAcceptance());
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
        serverInfo: { name: 'sansheng-court-codex', version: '0.6.0' },
        instructions: 'Follow next_action after every intermediate phase. Review tools return immediately after the human decision; worker tools must be separate calls. Always show draft_message before Zhongshu review and acceptance_message before Shangshu review. court_review_shangshu only confirms landing and never commits. After it returns landed_pending_acceptance, call court_confirm_acceptance for final acceptance. Only phase=delivered is final; never push.',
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
