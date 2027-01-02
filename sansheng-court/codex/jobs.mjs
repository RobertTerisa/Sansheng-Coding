import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';

const DEFAULT_POLL_SECONDS = 15;
const MAX_POLL_SECONDS = 30;
const MAX_EVENTS = 200;
const MAX_COMPLETED_JOBS = 100;

const STAGE_NAMES = {
  zhongshu_draft: '中书省',
  menxia_review: '门下省',
  menxia_query: '门下省重评',
  shangshu_impl: '尚书省',
};

export function formatStageProgress(message, data) {
  let text = String(message);
  const stage = text.match(/^(zhongshu_draft|menxia_review|menxia_query|shangshu_impl)\b/u)?.[1];
  if (stage && data?.detail) text = `${STAGE_NAMES[stage]}：${data.detail}`;
  else if (stage && text.endsWith('worker 启动')) text = `${STAGE_NAMES[stage]}正在执行阶段任务`;
  else if (stage && text.endsWith('worker 完成')) text = `${STAGE_NAMES[stage]}模型回合完成，正在整理产物`;
  else if (stage && text.includes('产物已过验收门')) text = `${STAGE_NAMES[stage]}产物已生成，正在写入账本`;
  else if (message === '尚书后台作业已启动' && data?.job_id) text = `尚书省后台作业已启动（${data.job_id}）`;
  else if (message === 'state') text = `阶段状态更新：${data?.stage ?? ''}（${data?.event ?? ''}）`;
  return text;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Own one long-running Shangshu worker outside a single MCP tools/call.
 * The manager returns immediately with a job id and lets a separate poll tool
 * attach to the same promise. One project can have at most one active job.
 */
export class ShangshuJobManager {
  constructor({ courtFactory, now = () => Date.now() }) {
    if (typeof courtFactory !== 'function') throw new Error('ShangshuJobManager 需要 courtFactory');
    this.courtFactory = courtFactory;
    this.now = now;
    this.jobs = new Map();
    this.activeByProject = new Map();
    this.latestByProject = new Map();
  }

  record(job, message, data) {
    const entry = {
      at: new Date(this.now()).toISOString(),
      message: formatStageProgress(message, data),
    };
    job.events.push(entry);
    if (job.events.length > MAX_EVENTS) job.events.splice(0, job.events.length - MAX_EVENTS);
  }

  elapsedSeconds(job) {
    const end = job.finishedAt ?? this.now();
    return Math.max(0, Math.floor((end - job.startedAt) / 1000));
  }

  recentProgress(job, count = 8) {
    return job.events.slice(-count);
  }

  locate(projectDir, jobId) {
    const key = resolve(String(projectDir ?? ''));
    const job = this.jobs.get(String(jobId ?? ''));
    if (!job) {
      throw new Error('找不到该尚书后台作业；MCP server 可能已重启。请先用 court_status 查看 Court 状态与日志，再由用户明确要求重试。');
    }
    if (job.projectDir !== key) throw new Error('job_id 与 project_dir 不匹配，拒绝读取其他项目的后台作业');
    return job;
  }

  publicJob(job) {
    if (!job) return null;
    return {
      job_id: job.id,
      status: job.status,
      phase: job.status === 'running' ? 'shangshu_running'
        : job.status === 'completed' ? job.result?.phase ?? 'shangshu_acceptance_ready' : 'shangshu_failed',
      started_at: new Date(job.startedAt).toISOString(),
      finished_at: job.finishedAt === null ? null : new Date(job.finishedAt).toISOString(),
      elapsed_seconds: this.elapsedSeconds(job),
      progress: this.recentProgress(job, 1)[0]?.message ?? '尚书后台作业已启动',
    };
  }

  start({ projectDir, feedback = '', model, timeoutMs = 0 }) {
    const normalized = resolve(String(projectDir ?? ''));
    const activeId = this.activeByProject.get(normalized);
    if (activeId) {
      const active = this.jobs.get(activeId);
      if (active?.status === 'running') return this.runningResult(active, true);
      this.activeByProject.delete(normalized);
    }

    const startedAt = this.now();
    const job = {
      id: `shangshu-${startedAt}-${randomUUID().slice(0, 8)}`,
      projectDir: normalized,
      status: 'running',
      startedAt,
      finishedAt: null,
      events: [],
      waiters: new Set(),
      result: null,
      runId: null,
      mode: null,
      workdir: null,
      logsDir: null,
    };
    this.jobs.set(job.id, job);

    let court;
    try {
      court = this.courtFactory({
        projectDir: normalized,
        model,
        timeoutMs,
        progress: (message, data) => this.record(job, message, data),
      });
      // Validate the stage and persist submit synchronously so invalid calls
      // fail immediately instead of creating an orphan background job.
      court.prepareShangshuStart();
      job.runId = court.runId;
      job.mode = court.mode;
      job.workdir = court.state.run_id
        ? join(court.courtDir, '.runs', court.state.run_id, 'shangshu_impl')
        : null;
      job.logsDir = join(court.courtDir, 'logs');
    } catch (error) {
      this.jobs.delete(job.id);
      throw error;
    }

    this.activeByProject.set(normalized, job.id);
    this.latestByProject.set(normalized, job.id);
    this.trimHistory();

    Promise.resolve(court.runShangshuToAcceptance(feedback)).then(
      (result) => this.finish(job, court, result),
      (error) => this.fail(job, court, error),
    );
    return this.runningResult(job, false);
  }

  finish(job, court, result) {
    if (job.status !== 'running') return;
    job.status = result?.ok === false ? 'failed' : 'completed';
    job.result = result;
    job.finishedAt = this.now();
    this.activeByProject.delete(job.projectDir);
    this.notify(job);
  }

  fail(job, court, error) {
    if (job.status !== 'running') return;
    const reason = errorMessage(error);
    let stage = court?.state?.stage ?? 'shangshu_impl';
    try {
      if (court?.state?.stage === 'shangshu_impl') {
        court.fail('shangshu_impl', reason);
        stage = court.state.stage;
      }
    } catch (failureError) {
      this.record(job, `尚书省失败落账异常：${errorMessage(failureError)}`);
    }
    job.status = 'failed';
    job.result = {
      ok: false,
      is_final: false,
      phase: 'shangshu_failed',
      run_id: court?.runId ?? job.runId,
      project_dir: job.projectDir,
      mode: court?.mode ?? job.mode,
      stage,
      reason,
      workdir: job.workdir,
      logs_dir: job.logsDir,
      next_action: `尚书后台作业失败：${reason}。请先检查工作目录与日志；只有用户明确要求重试、且原因已处理时，才重新调用 court_run_shangshu。`,
    };
    job.finishedAt = this.now();
    this.activeByProject.delete(job.projectDir);
    this.notify(job);
  }

  runningResult(job, reused) {
    return {
      ok: true,
      is_final: false,
      phase: 'shangshu_running',
      status: 'running',
      job_id: job.id,
      run_id: job.runId,
      project_dir: job.projectDir,
      mode: job.mode,
      stage: 'shangshu_impl',
      started_at: new Date(job.startedAt).toISOString(),
      elapsed_seconds: this.elapsedSeconds(job),
      reused,
      workdir: job.workdir,
      logs_dir: job.logsDir,
      progress: this.recentProgress(job, 1)[0]?.message ?? '尚书后台作业已启动',
      recent_progress: this.recentProgress(job),
      next_action: {
        tool: 'court_poll_shangshu',
        arguments: { project_dir: job.projectDir, job_id: job.id },
        instruction: '尚书后台作业已启动。立即调用 court_poll_shangshu；只要 phase=shangshu_running 就继续轮询，不要重复启动 court_run_shangshu，也不要把 running 当作完成。',
      },
    };
  }

  completedResult(job) {
    const base = job.result ?? {
      ok: false, is_final: false, phase: 'shangshu_failed', reason: '尚书后台作业没有返回结果',
      project_dir: job.projectDir, stage: 'shangshu_impl', next_action: '请检查日志后再决定是否重试。',
    };
    return {
      ...base,
      job_id: job.id,
      elapsed_seconds: this.elapsedSeconds(job),
      recent_progress: this.recentProgress(job),
    };
  }

  notify(job) {
    for (const resolveWaiter of [...job.waiters]) resolveWaiter();
  }

  async waitForChange(job, timeoutMs) {
    if (job.status !== 'running' || timeoutMs <= 0) return;
    await new Promise((resolveWait) => {
      let timer;
      const done = () => {
        clearTimeout(timer);
        job.waiters.delete(done);
        resolveWait();
      };
      timer = setTimeout(done, timeoutMs);
      job.waiters.add(done);
    });
  }

  async poll({ projectDir, jobId, waitSeconds = DEFAULT_POLL_SECONDS }) {
    const job = this.locate(projectDir, jobId);
    const requested = Number(waitSeconds);
    const seconds = Number.isFinite(requested)
      ? Math.min(MAX_POLL_SECONDS, Math.max(0, requested))
      : DEFAULT_POLL_SECONDS;
    if (job.status === 'running' && seconds > 0) await this.waitForChange(job, seconds * 1000);
    if (job.status === 'running') return this.runningResult(job, false);
    return this.completedResult(job);
  }

  statusForProject(projectDir) {
    const id = this.latestByProject.get(resolve(String(projectDir ?? '')));
    return id ? this.publicJob(this.jobs.get(id)) : null;
  }

  trimHistory() {
    if (this.jobs.size <= MAX_COMPLETED_JOBS) return;
    for (const [id, job] of this.jobs) {
      if (job.status === 'running') continue;
      this.jobs.delete(id);
      if (this.latestByProject.get(job.projectDir) === id) this.latestByProject.delete(job.projectDir);
      if (this.jobs.size <= MAX_COMPLETED_JOBS) break;
    }
  }
}
