#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { DEFAULT_BUDGET } from '../src/machine.ts';
import { loadState } from '../src/journal.ts';
import { GreenfieldCourt } from './controller.mjs';
import { formatStageProgress, ShangshuJobManager } from './jobs.mjs';

const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pendingElicitations = new Map();
let nextElicitation = 1;

function stageTimeoutMs() {
  const raw = process.env.SANSHENG_STAGE_TIMEOUT_MS;
  if (raw === undefined || raw === '') return 0;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function elicit(params) {
  const id = `sansheng-question-${nextElicitation++}`;
  return new Promise((resolve, reject) => {
    pendingElicitations.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method: 'elicitation/create', params });
  });
}

const shangshuJobs = new ShangshuJobManager({
  courtFactory: (options) => new GreenfieldCourt({ ...options, spec: '', elicit }),
});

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
      'Step 4 after all Menxia tasks are decided, or after a Shangshu rejection. Applies submit if needed, starts the Shangshu implementation/test worker as a background job, and returns IMMEDIATELY with phase=shangshu_running and a job_id. It never waits for implementation or tests. The assistant must call court_poll_shangshu with the returned job_id and keep polling while phase=shangshu_running. When the job finishes, show acceptance_message and call court_review_shangshu.',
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
    name: 'court_poll_shangshu',
    description:
      'Poll the background Shangshu job created by court_run_shangshu. Waits up to wait_seconds (default 15, max 30) for a state change. While phase=shangshu_running, call this tool again with the SAME project_dir and job_id; never start a duplicate job. When implementation and tests finish, returns phase=shangshu_acceptance_ready with acceptance_message and next_action court_review_shangshu. A failed job returns ok=false, phase=shangshu_failed, and stops.',
    inputSchema: {
      type: 'object',
      properties: {
        project_dir: { type: 'string' },
        job_id: { type: 'string', description: 'job_id returned by court_run_shangshu or an earlier poll.' },
        wait_seconds: { type: 'number', minimum: 0, maximum: 30, default: 15, description: 'Maximum seconds this poll waits for a state change.' },
      },
      required: ['project_dir', 'job_id'], additionalProperties: false,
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
      'Step 6 after files were landed. Opens the final acceptance card only after confirming the landed worktree. Approval creates exactly one local commit on the current branch containing only this delivery, never pushes, then moves the runtime-only records under .sansheng/<first7OfFullCommitHash>/ (manifest.json plus spec/arch/redteam/todo/decisions/journal/state/run-config/delivery/evidence/logs/snapshots). Repository files and derived working copies are not archived because Git tracks them; after the archive completes, the archived runtime records and transient working copies are deleted from .sansheng itself. Rejection creates no commit and returns the candidate to Shangshu. If a previous approval failed at commit or archive, calling again resumes only the unfinished step.',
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
  return (message, data) => {
    if (token === undefined || token === null) return;
    const text = formatStageProgress(message, data);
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
    const shangshuJob = shangshuJobs.statusForProject(projectDir);
    return textResult({ project_dir: projectDir, mode, replayed_from_journal: true, state: loaded.state, delivery, shangshu_job: shangshuJob, journal_tail: tail });
  }
  if (name === 'court_poll_shangshu') {
    return textResult(await shangshuJobs.poll({
      projectDir: args.project_dir,
      jobId: args.job_id,
      waitSeconds: args.wait_seconds,
    }));
  }
  if (name === 'court_run_shangshu') {
    const reportProgress = createProgressReporter(meta.progressToken);
    const job = shangshuJobs.start({
      projectDir: args.project_dir,
      feedback: args.feedback,
      model: args.model,
      timeoutMs: stageTimeoutMs(),
    });
    reportProgress('尚书后台作业已启动', { job_id: job.job_id });
    return textResult(job);
  }
  if (['court_draft_greenfield', 'court_draft_existing', 'court_review_zhongshu', 'court_run_menxia', 'court_review_shangshu', 'court_confirm_acceptance'].includes(name)) {
    const reportProgress = createProgressReporter(meta.progressToken);
    reportProgress('三省流程已启动，正在准备当前阶段');
    const court = new GreenfieldCourt({
      projectDir: args.project_dir,
      spec: ['court_draft_greenfield', 'court_draft_existing'].includes(name) ? args.spec : '',
      model: args.model,
      timeoutMs: stageTimeoutMs(),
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
        serverInfo: { name: 'sansheng-court-codex', version: '0.6.1' },
        instructions: 'Follow next_action after every intermediate phase. Review tools return immediately after the human decision. court_run_shangshu starts a background job and returns immediately with job_id; poll it with court_poll_shangshu while phase=shangshu_running and never start a duplicate job. Always show draft_message before Zhongshu review and acceptance_message before Shangshu review. court_review_shangshu only confirms landing and never commits. After it returns landed_pending_acceptance, call court_confirm_acceptance for final acceptance. Only phase=delivered is final; never push.',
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
