/**
 * Two-step delivery for accepted Sansheng-Coding candidates.
 *
 *   1. confirmLanding   -> overwrite worktree only; Git history is untouched.
 *   2. confirmAcceptance -> commit only this delivery, then archive by commit OID.
 *
 * This module never invokes `git push`.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const DELIVERY_PHASE = Object.freeze({
  awaitingLanding: 'awaiting_landing',
  landedPendingAcceptance: 'landed_pending_acceptance',
  landedRejected: 'landed_rejected',
  committing: 'committing',
  commitFailed: 'commit_failed',
  commitNeedsReview: 'commit_needs_review',
  archivePending: 'archive_pending',
  delivered: 'delivered',
});

export class DeliveryError extends Error {
  constructor(code, message, detail = undefined) {
    super(message);
    this.name = 'DeliveryError';
    this.code = code;
    this.detail = detail;
  }
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function safeRelative(value) {
  const rel = String(value).replaceAll('\\', '/');
  const parts = rel.split('/');
  if (rel === '' || rel.startsWith('/') || isAbsolute(rel) || /^[a-z]:/iu.test(rel)
    || parts.some((part) => part === '' || part === '.' || part === '..') || rel.includes('\0')) {
    throw new DeliveryError('BAD_PATH', `非法项目相对路径：${value}`);
  }
  if (parts[0] === '.git' || parts[0] === '.sansheng') {
    throw new DeliveryError('RESERVED_PATH', `交付不能写入保留路径：${rel}`);
  }
  return rel;
}

function regularBytes(root, rel) {
  const full = join(resolve(root), ...rel.split('/'));
  let info;
  try {
    info = lstatSync(full);
  } catch {
    return null;
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new DeliveryError('NOT_REGULAR_FILE', `不是普通文件：${rel}`);
  return readFileSync(full);
}

function runGit(projectDir, args, { allowFailure = false, encoding = 'utf8' } = {}) {
  const result = spawnSync('git', ['-C', projectDir, ...args], {
    encoding, maxBuffer: 128 * 1024 * 1024, timeout: 60_000, windowsHide: true,
  });
  if (result.error) throw new DeliveryError('GIT_UNAVAILABLE', `无法运行 Git：${result.error.message}`);
  if (result.status !== 0 && !allowFailure) {
    const stderr = Buffer.isBuffer(result.stderr) ? result.stderr.toString('utf8') : result.stderr;
    const stdout = Buffer.isBuffer(result.stdout) ? result.stdout.toString('utf8') : result.stdout;
    throw new DeliveryError('GIT_FAILED', `Git 失败（${args[0]}）：${(stderr || stdout || '').trim()}`);
  }
  return result;
}

/** Refuse to overwrite files that already contain uncommitted user edits. */
export function assertCleanForLanding(projectDir, changes, previouslyLandedDir = null) {
  // 返工时会话的 worktree 已经含有上一轮获准落盘的内容。此时由
  // applyCandidateChanges 逐文件核对“当前内容是否等于上一轮候选”来保护
  // 用户之后的编辑，不能再要求这些路径相对 HEAD 是干净的。
  if (previouslyLandedDir) return;
  const probe = runGit(projectDir, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (probe.status !== 0 || probe.stdout.trim() !== 'true') {
    // A brand-new greenfield directory has no index yet. applyCandidateChanges
    // still requires every added destination to be absent.
    return;
  }
  const paths = changes.map((change) => safeRelative(change.path));
  if (paths.length === 0) return;
  const result = runGit(projectDir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...paths]);
  if (result.stdout !== '') {
    throw new DeliveryError('DIRTY_TARGET', '本次要落盘的文件已有未提交内容；请先处理这些修改再落盘');
  }
}

/**
 * Overwrite/add/delete directly in the user's worktree. No Git index or ref is
 * touched. A failed write restores the files changed so far.
 */
export function applyCandidateChanges({ projectDir, candidateDir, changes, previouslyLandedDir = null }) {
  const root = resolve(projectDir);
  const candidate = resolve(candidateDir);
  if (!Array.isArray(changes) || changes.length === 0) throw new DeliveryError('EMPTY_CHANGES', '没有可落盘的改动');
  const seen = new Set();
  const plan = [];
  for (const change of changes) {
    const rel = safeRelative(change.path);
    if (seen.has(rel)) throw new DeliveryError('DUPLICATE_PATH', `重复的改动路径：${rel}`);
    seen.add(rel);
    if (!['add', 'modify', 'delete'].includes(change.kind)) {
      throw new DeliveryError('BAD_CHANGE_KIND', `未知改动类型：${change.kind}`);
    }
    const current = regularBytes(root, rel);
    let next = null;
    if (change.kind !== 'delete') {
      next = regularBytes(candidate, rel);
      if (next === null) throw new DeliveryError('MISSING_CANDIDATE_FILE', `候选副本缺少文件：${rel}`);
      if (change.afterSha && sha256(next) !== change.afterSha) {
        throw new DeliveryError('CANDIDATE_CHANGED', `候选文件与待验收版本不一致：${rel}`);
      }
    }
    const currentSha = current === null ? null : sha256(current);
    const nextSha = next === null ? null : sha256(next);
    const expectedBaseline = change.kind === 'add' ? null : change.beforeSha;
    const alreadyAtBaseline = currentSha === expectedBaseline;
    const alreadyAtNext = currentSha === nextSha;
    let matchesPreviousLanding = false;
    if (previouslyLandedDir) {
      const previous = regularBytes(previouslyLandedDir, rel);
      matchesPreviousLanding = previous === null ? current === null : current !== null && previous.equals(current);
    }
    if (!alreadyAtBaseline && !alreadyAtNext && !matchesPreviousLanding) {
      throw new DeliveryError('DELIVERY_CONFLICT', `文件在开工或上次落盘后被修改：${rel}`);
    }
    plan.push({ rel, kind: change.kind, current, next });
  }

  const applied = [];
  try {
    for (const item of plan) {
      const target = join(root, ...item.rel.split('/'));
      const currentSha = item.current === null ? null : sha256(item.current);
      const nextSha = item.next === null ? null : sha256(item.next);
      if (currentSha === nextSha) continue; // 已落盘，重试保持幂等
      if (item.kind === 'delete') rmSync(target, { force: true });
      else {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, item.next);
      }
      applied.push(item);
    }
  } catch (error) {
    for (const item of applied.reverse()) {
      const target = join(root, ...item.rel.split('/'));
      try {
        if (item.current === null) rmSync(target, { force: true });
        else {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, item.current);
        }
      } catch {
        // Best effort rollback; the original write error remains the primary failure.
      }
    }
    throw new DeliveryError('LANDING_FAILED', `落盘失败，已尝试恢复：${error.message}`);
  }
  return { landed: plan.map((item) => ({ path: item.rel, kind: item.kind })), committed: false };
}

/** Return the short branch checked out by HEAD, or fail without touching it. */
export function currentBranch(projectDir) {
  const result = runGit(projectDir, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFailure: true });
  const branch = result.status === 0 ? result.stdout.trim() : '';
  if (!branch) throw new DeliveryError('NO_CURRENT_BRANCH', '当前不在本地分支上（detached HEAD 或尚未提交），不能创建交付 commit');
  return branch;
}

function head(projectDir) {
  const result = runGit(projectDir, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true });
  const oid = result.status === 0 ? result.stdout.trim() : '';
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/iu.test(oid)) throw new DeliveryError('NO_HEAD', '当前分支还没有可用的 HEAD commit');
  return oid.toLowerCase();
}

/** Greenfield directories need their own repository and branch before the first delivery commit. */
export function ensureDeliveryRepository(projectDir) {
  const root = resolve(projectDir);
  const probe = runGit(root, ['rev-parse', '--show-toplevel'], { allowFailure: true });
  if (probe.status === 0 && resolve(probe.stdout.trim()) === root) return { initialized: false };
  runGit(root, ['init', '-q', '-b', 'main']);
  return { initialized: true };
}

/**
 * Create exactly one local commit on the current branch for the accepted paths.
 * `git commit --only` commits the working-tree contents of those paths while
 * leaving unrelated staged entries out of this commit (and still staged).
 */
export function commitAcceptedDelivery({ projectDir, paths, message, initializeRepository = false }) {
  const root = resolve(projectDir);
  const wanted = [...new Set(paths.map(safeRelative))].sort();
  if (wanted.length === 0) throw new DeliveryError('EMPTY_COMMIT', '没有可提交的交付路径');
  if (typeof message !== 'string' || message.trim() === '') throw new DeliveryError('EMPTY_MESSAGE', '交付 commit 必须有说明');
  const repository = initializeRepository ? ensureDeliveryRepository(root) : { initialized: false };
  const branch = currentBranch(root);
  let parent = null;
  try { parent = head(root); } catch (error) { if (error.code !== 'NO_HEAD') throw error; }
  // `git commit --only` accepts tracked path changes but rejects an untracked
  // new path in its pathspec. Mark only those new delivery files with
  // intent-to-add; the commit still takes their contents from the worktree.
  const newPaths = wanted.filter((rel) => runGit(root, ['ls-files', '--error-unmatch', '--', rel], { allowFailure: true }).status !== 0);
  let result;
  if (parent === null) {
    // An unborn branch cannot take `commit --only`. Add exactly the delivery
    // paths and create the root commit on the current branch.
    runGit(root, ['add', '--', ...wanted]);
    result = runGit(root, ['commit', '-m', message], { allowFailure: true });
  } else {
    if (newPaths.length > 0) runGit(root, ['add', '--intent-to-add', '--', ...newPaths]);
    result = runGit(root, ['commit', '--only', '-m', message, '--', ...wanted], { allowFailure: true });
  }
  if (result.status !== 0) {
    // Do not leave controller-created intent-to-add entries behind on a failed
    // commit. `reset` without --hard leaves the landed worktree contents alone.
    if (parent !== null && newPaths.length > 0) runGit(root, ['reset', '--quiet', '--', ...newPaths], { allowFailure: true });
    const detail = `${result.stderr || ''}${result.stdout || ''}`.trim();
    throw new DeliveryError('COMMIT_FAILED', `交付 commit 未成功：${detail}`, { branch, parent, repository });
  }
  const commit = head(root);
  if (commit === parent) throw new DeliveryError('COMMIT_FAILED', 'git commit 返回成功但 HEAD 没有前进');
  const diffArgs = parent === null ? ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', commit] : ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit];
  const actual = runGit(root, diffArgs).stdout
    .split('\0').filter(Boolean).map((p) => p.replaceAll('\\', '/')).sort();
  if (JSON.stringify(actual) !== JSON.stringify(wanted)) {
    throw new DeliveryError('COMMIT_CONTENT_MISMATCH', '新 commit 包含的路径与交付清单不一致', { branch, parent, commit, actual, wanted });
  }
  return { commit, branch, parent, paths: actual, initialized_repository: repository.initialized };
}

function readGitFile(projectDir, revision, rel) {
  const listed = runGit(projectDir, ['ls-tree', '-z', revision, '--', rel]);
  const row = listed.stdout.split('\0').find(Boolean);
  if (!row) return null;
  const tab = row.indexOf('\t');
  const [mode, type, oid] = row.slice(0, tab).split(' ');
  if (type !== 'blob' || mode === '120000') throw new DeliveryError('UNSUPPORTED_GIT_ENTRY', `留档清单暂不支持子模块或符号链接：${rel}`);
  return runGit(projectDir, ['cat-file', 'blob', oid], { encoding: 'buffer' }).stdout;
}

const ARCHIVE_STAGING_PREFIX = '.archive-';

/** Runtime records that exist only because Sansheng-Coding ran. */
export const ARCHIVE_RUNTIME_ENTRIES = Object.freeze([
  '01-spec.md',
  '02-arch.md',
  '03-redteam.md',
  '04-todo.json',
  'DECISIONS.md',
  'journal.jsonl',
  'state.json',
  'run-config.json',
  'delivery.json',
  'evidence',
  'logs',
  'snapshots',
]);

/** Runtime working copies derived from the user repository; never archived. */
export const ARCHIVE_TRANSIENT_ENTRIES = Object.freeze([
  '05-impl',
  'candidates',
  'delivery-candidates',
  'project-snapshots',
  '.runs',
  'state.json.tmp',
]);

function renameArchiveDir(source, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(source, target);
      return;
    } catch (error) {
      // Windows can briefly deny renaming a directory while a scanner or a
      // just-finished copy still holds a handle. Retry only transient codes.
      if (!['EACCES', 'EBUSY', 'EPERM'].includes(error.code) || attempt >= 7) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

function removePathWithRetry(target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['EACCES', 'EBUSY', 'ENOTEMPTY', 'EPERM'].includes(error.code) || attempt >= 7) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

function copyRuntimeEntry(source, dest) {
  const info = lstatSync(source);
  if (info.isSymbolicLink()) {
    cpSync(source, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
    return;
  }
  if (info.isFile()) {
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(source, dest);
    return;
  }
  if (info.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      copyRuntimeEntry(join(source, entry.name), join(dest, entry.name));
    }
    return;
  }
  throw new DeliveryError('UNSUPPORTED_ARCHIVE_ENTRY', `留档遇到不支持的目录项：${source}`);
}

/** Inventory archived runtime records so the manifest describes actual archived bytes. */
function inspectArchivedRecords(rootDir) {
  const files = [];
  let totalBytes = 0;
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        files.push({ path: rel, type: 'symlink', target: readlinkSync(full) });
      } else if (entry.isDirectory()) {
        walk(full, rel);
      } else if (entry.isFile()) {
        const bytes = readFileSync(full);
        files.push({ path: rel, sha256: sha256(bytes), bytes: bytes.length });
        totalBytes += bytes.length;
      } else {
        throw new DeliveryError('UNSUPPORTED_ARCHIVE_ENTRY', `留档遇到不支持的目录项：${rel}`);
      }
    }
  };
  walk(rootDir);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, totalBytes };
}

/** Mark the archived delivery.json as settled; the live copy is removed after archive succeeds. */
function settleArchivedDelivery(tempDir, { archiveDir, archivedAt }) {
  const file = join(tempDir, 'delivery.json');
  if (!existsSync(file)) return;
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { return; }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return;
  data.phase = 'delivered';
  data.archive_dir = archiveDir;
  data.last_error = null;
  data.updated_at = archivedAt;
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
}

function cleanupRuntimeSources(court, runtimeEntries, includeTransient) {
  const allowed = new Set(ARCHIVE_RUNTIME_ENTRIES);
  const targets = [...new Set(runtimeEntries)].filter((name) => allowed.has(name));
  if (includeTransient) targets.push(...ARCHIVE_TRANSIENT_ENTRIES);
  for (const name of targets) {
    const full = join(court, name);
    if (existsSync(full)) removePathWithRetry(full);
  }
}

/**
 * Move the runtime-only records into `.sansheng/<commit[0..7]>/`.
 * Repo files, `.git`, and derived working copies stay out of the archive because
 * Git already tracks them. After the archive is complete, the archived records
 * and transient working copies are deleted from `.sansheng/` itself.
 * The directory name is a prefix of the full OID; the full OID stays canonical.
 */
export function archiveCommittedDelivery({ projectDir, courtDir, commit, parent, branch, runId, artifactSha }) {
  const root = resolve(projectDir);
  const court = resolve(courtDir ?? join(root, '.sansheng'));
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/u.test(commit ?? '')) throw new DeliveryError('BAD_COMMIT', '留档需要完整 commit 哈希');
  const short = commit.slice(0, 7);
  if (parent === null) {
    const parents = runGit(root, ['rev-list', '--parents', '-n', '1', commit]).stdout.trim().split(/\s+/u);
    if (parents.length !== 1) throw new DeliveryError('BAD_PARENT', '留档记录为根 commit，但它存在父提交');
  } else {
    const parentActual = runGit(root, ['rev-parse', `${commit}^`]).stdout.trim().toLowerCase();
    if (parentActual !== parent) throw new DeliveryError('BAD_PARENT', '留档 commit 的父提交与交付记录不一致');
  }
  const actualBranch = currentBranch(root);
  if (actualBranch !== branch) throw new DeliveryError('BRANCH_CHANGED', `交付分支已从 ${branch} 变为 ${actualBranch}`);
  // A failed archive may be retried after the user commits more work. The
  // delivery commit only has to remain reachable from the same branch; the
  // manifest diff is read from the commit objects themselves.
  if (runGit(root, ['merge-base', '--is-ancestor', commit, 'HEAD'], { allowFailure: true }).status !== 0) {
    throw new DeliveryError('COMMIT_NOT_ON_BRANCH', '待留档 commit 已不在当前分支历史中');
  }

  const target = join(court, short);
  if (existsSync(target)) {
    let previous;
    try { previous = JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')); } catch { previous = null; }
    if (previous?.commit === commit) {
      // A crash may happen after the archive rename but before live records are
      // deleted. Finish that cleanup when retrying the same commit.
      const recorded = Array.isArray(previous?.records?.entries) ? previous.records.entries : [];
      cleanupRuntimeSources(court, recorded, (previous?.schema_version ?? 0) >= 3);
      return { archiveDir: target, short, commit, reused: true };
    }
    throw new DeliveryError('ARCHIVE_COLLISION', `留档目录 ${short} 已存在且属于另一个 commit`, { existing: previous?.commit ?? null, commit });
  }

  const archiveDiffArgs = parent === null ? ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '-z', commit] : ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit];
  const paths = runGit(root, archiveDiffArgs).stdout
    .split('\0').filter(Boolean).map((p) => p.replaceAll('\\', '/')).sort();
  if (paths.length === 0) throw new DeliveryError('EMPTY_ARCHIVE', 'commit 没有任何改动，不能建立空的交付留档');
  mkdirSync(court, { recursive: true });
  const temp = join(court, `${ARCHIVE_STAGING_PREFIX}${randomUUID()}`);
  const changes = [];
  let renamed = false;
  try {
    for (const rel of paths) {
      safeRelative(rel);
      const before = parent === null ? null : readGitFile(root, parent, rel);
      const after = readGitFile(root, commit, rel);
      changes.push({
        path: rel,
        kind: before === null ? 'add' : after === null ? 'delete' : 'modify',
        beforeSha: before === null ? null : sha256(before),
        afterSha: after === null ? null : sha256(after),
        beforeBytes: before?.length ?? 0,
        afterBytes: after?.length ?? 0,
      });
    }
    mkdirSync(temp, { recursive: true });
    const entries = [];
    for (const name of ARCHIVE_RUNTIME_ENTRIES) {
      const source = join(court, name);
      if (!existsSync(source)) continue;
      copyRuntimeEntry(source, join(temp, name));
      entries.push(name);
    }
    const archivedAt = new Date().toISOString();
    settleArchivedDelivery(temp, { archiveDir: target, archivedAt });
    const records = inspectArchivedRecords(temp);
    const manifest = {
      schema_version: 3,
      run_id: runId,
      artifact_sha: artifactSha,
      branch,
      commit,
      parent,
      short_commit: short,
      archived_at: archivedAt,
      changes,
      records: {
        entries,
        included_count: records.files.length,
        included_bytes: records.totalBytes,
        files: records.files,
      },
    };
    writeFileSync(join(temp, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    renameArchiveDir(temp, target);
    renamed = true;
    cleanupRuntimeSources(court, entries, true);
    return { archiveDir: target, short, commit, reused: false, manifest };
  } catch (error) {
    if (!renamed) {
      try { removePathWithRetry(temp); } catch { /* best effort */ }
    }
    if (error instanceof DeliveryError) throw error;
    throw new DeliveryError('ARCHIVE_FAILED', `写留档失败：${error.message}`, { commit, branch, parent });
  }
}

/** Small coordinator that makes the two human gates explicit and recoverable. */
export class DeliverySession {
  constructor({ projectDir, courtDir, runId, artifactSha, candidateDir, changes, commitMessage, commitPaths = null, previouslyLandedDir = null, initializeRepository = false, adapters = {} }) {
    this.projectDir = resolve(projectDir);
    this.courtDir = resolve(courtDir ?? join(this.projectDir, '.sansheng'));
    this.runId = runId;
    this.artifactSha = artifactSha;
    this.candidateDir = resolve(candidateDir);
    this.previouslyLandedDir = previouslyLandedDir ? resolve(previouslyLandedDir) : null;
    this.changes = structuredClone(changes);
    this.commitPaths = commitPaths ? [...new Set(commitPaths)].sort() : this.changes.map((change) => change.path).sort();
    this.initializeRepository = initializeRepository;
    this.commitMessage = commitMessage ?? `sansheng: accept ${runId} ${String(artifactSha).slice(0, 7)}`;
    this.phase = DELIVERY_PHASE.awaitingLanding;
    this.commit = null;
    this.archive = null;
    this.lastError = null;
    this.adapters = {
      assertClean: assertCleanForLanding,
      apply: applyCandidateChanges,
      commit: commitAcceptedDelivery,
      archive: archiveCommittedDelivery,
      ...adapters,
    };
  }

  /** Gate 1: write the candidate to the worktree. Deliberately does not commit. */
  confirmLanding() {
    if (this.phase !== DELIVERY_PHASE.awaitingLanding) throw new DeliveryError('BAD_PHASE', `当前阶段 ${this.phase} 不能确定落盘`);
    try {
      this.adapters.assertClean(this.projectDir, this.changes, this.previouslyLandedDir);
      const result = this.adapters.apply({
        projectDir: this.projectDir, candidateDir: this.candidateDir, changes: this.changes,
        previouslyLandedDir: this.previouslyLandedDir,
      });
      this.phase = DELIVERY_PHASE.landedPendingAcceptance;
      this.lastError = null;
      return { ...result, phase: this.phase };
    } catch (error) {
      this.lastError = error;
      throw error;
    }
  }

  /** Refuse final acceptance. Changes stay in the worktree and no commit is made. */
  rejectAcceptance(reason) {
    if (this.phase !== DELIVERY_PHASE.landedPendingAcceptance) throw new DeliveryError('BAD_PHASE', `当前阶段 ${this.phase} 不能拒绝验收`);
    this.phase = DELIVERY_PHASE.landedRejected;
    return { phase: this.phase, reason: String(reason ?? '').trim(), committed: false };
  }

  /** Gate 2: commit what is in the landed worktree, then archive that commit. */
  confirmAcceptance(options = {}) {
    if (this.phase === DELIVERY_PHASE.commitFailed) return this.retryCommit(options);
    if (this.phase === DELIVERY_PHASE.archivePending) return this.retryArchive();
    if (this.phase !== DELIVERY_PHASE.landedPendingAcceptance) throw new DeliveryError('BAD_PHASE', `当前阶段 ${this.phase} 不能确定验收`);
    return this.commitAndArchive(options);
  }

  retryCommit(options = {}) {
    if (this.phase !== DELIVERY_PHASE.commitFailed) throw new DeliveryError('BAD_PHASE', '只有 commit 失败后才能重试提交');
    return this.commitAndArchive(options);
  }

  retryArchive() {
    if (this.phase !== DELIVERY_PHASE.archivePending || this.commit === null) throw new DeliveryError('BAD_PHASE', '没有等待补完留档的 commit');
    return this.runArchive();
  }

  commitAndArchive(options = {}) {
    this.phase = DELIVERY_PHASE.committing;
    try {
      this.commit = this.adapters.commit({
        projectDir: this.projectDir,
        paths: this.commitPaths,
        message: this.commitMessage,
        initializeRepository: this.initializeRepository,
      });
    } catch (error) {
      this.lastError = error;
      // A commit may exist even when post-commit verification failed. Keep its
      // OID for investigation, but never archive a commit that failed review.
      if (!error?.detail?.commit) this.phase = DELIVERY_PHASE.commitFailed;
      else { this.commit = error.detail; this.phase = DELIVERY_PHASE.commitNeedsReview; }
      throw error;
    }
    this.phase = DELIVERY_PHASE.archivePending;
    this.lastError = null;
    if (typeof options.beforeArchive === 'function') {
      try {
        options.beforeArchive(this);
      } catch (error) {
        this.lastError = error;
        throw error;
      }
    }
    return this.runArchive();
  }

  runArchive() {
    this.phase = DELIVERY_PHASE.archivePending;
    try {
      this.archive = this.adapters.archive({
        projectDir: this.projectDir, courtDir: this.courtDir, ...this.commit,
        runId: this.runId, artifactSha: this.artifactSha,
      });
      this.phase = DELIVERY_PHASE.delivered;
      this.lastError = null;
      return { phase: this.phase, commit: this.commit.commit, branch: this.commit.branch, archive_dir: this.archive.archiveDir, pushed: false };
    } catch (error) {
      this.lastError = error;
      throw error;
    }
  }
}
