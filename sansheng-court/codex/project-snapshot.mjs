/**
 * Existing-project baseline snapshots.
 *
 * Git is used as the inventory. A file enters the model-visible snapshot only
 * when it matches the explicit whitelist; being tracked by Git is not enough.
 */
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export const DEFAULT_SNAPSHOT_LIMITS = Object.freeze({ maxFiles: 20_000, maxBytes: 64 * 1024 * 1024 });

export class ProjectSnapshotError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ProjectSnapshotError';
    this.code = code;
  }
}

function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeRelative(value) {
  const rel = String(value).replaceAll('\\', '/');
  if (rel === '' || rel.startsWith('/') || isAbsolute(rel) || /^[a-z]:/iu.test(rel)) {
    throw new ProjectSnapshotError('BAD_PATH', `项目路径必须是相对路径：${value}`);
  }
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..') || rel.includes('\0')) {
    throw new ProjectSnapshotError('BAD_PATH', `项目路径含非法段：${value}`);
  }
  if (parts[0] === '.git' || parts[0] === '.sansheng') {
    throw new ProjectSnapshotError('RESERVED_PATH', `流程不能读取保留目录：${rel}`);
  }
  return rel;
}

function globRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        i += 1;
        if (pattern[i + 1] === '/') {
          i += 1;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += /[.*+?^${}()|[\]\\]/u.test(ch) ? `\\${ch}` : ch;
    }
  }
  return new RegExp(`${out}$`, 'u');
}

/** Compile project-relative file, directory, or glob whitelist entries. */
export function compileWhitelist(patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) {
    throw new ProjectSnapshotError('EMPTY_WHITELIST', '已有项目必须显式提供至少一个白名单条目');
  }
  return patterns.map((raw) => {
    let pattern = String(raw).trim().replaceAll('\\', '/').replace(/^\.\//u, '');
    if (pattern === '') throw new ProjectSnapshotError('EMPTY_WHITELIST', '白名单条目不能为空');
    const directoryOnly = pattern.endsWith('/');
    pattern = pattern.replace(/\/+$/u, '');
    if (pattern === '..' || pattern.startsWith('../') || pattern.includes('/../') || pattern.startsWith('/') || isAbsolute(pattern)) {
      throw new ProjectSnapshotError('BAD_WHITELIST', `白名单不能越出项目根目录：${raw}`);
    }
    if (pattern.split('/')[0] === '.git' || pattern.split('/')[0] === '.sansheng') {
      throw new ProjectSnapshotError('RESERVED_PATH', `不能把流程目录加入白名单：${raw}`);
    }
    if (pattern.includes('*') || pattern.includes('?')) {
      if (directoryOnly) throw new ProjectSnapshotError('BAD_WHITELIST', `通配条目不要再以 / 结尾：${raw}`);
      const match = globRegExp(pattern);
      return (rel) => match.test(rel);
    }
    return (rel) => rel === pattern || rel.startsWith(`${pattern}/`);
  });
}

function git(projectDir, args) {
  const result = spawnSync('git', ['-C', projectDir, ...args], {
    encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, timeout: 30_000, windowsHide: true,
  });
  if (result.error) throw new ProjectSnapshotError('GIT_UNAVAILABLE', `无法运行 Git：${result.error.message}`);
  if (result.status !== 0) {
    throw new ProjectSnapshotError('NOT_GIT_REPOSITORY', `已有项目快照需要 Git 仓库：${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout;
}

/**
 * Inventory tracked files plus untracked/ignored files, without reading or
 * exposing any file that does not later match the whitelist.
 */
export function gitInventory(projectDir) {
  const root = resolve(projectDir);
  if (git(root, ['rev-parse', '--is-inside-work-tree']).trim() !== 'true') {
    throw new ProjectSnapshotError('NOT_GIT_REPOSITORY', '目标不是 Git 工作区');
  }
  const topLevel = resolve(git(root, ['rev-parse', '--show-toplevel']).trim());
  if (process.platform === 'win32' ? topLevel.toLowerCase() !== root.toLowerCase() : topLevel !== root) {
    throw new ProjectSnapshotError('PROJECT_MUST_BE_GIT_ROOT', `已有项目入口必须是 Git 仓库根目录：${topLevel}`);
  }
  const tracked = new Set(git(root, ['ls-files', '-z', '--cached', '--']).split('\0').filter(Boolean));
  // --others without --exclude-standard includes ignored files too. This is
  // deliberate: an explicitly whitelisted design document may be ignored.
  const present = git(root, ['ls-files', '-z', '--others', '--']).split('\0').filter(Boolean);
  const files = new Set([...tracked, ...present].map((p) => p.replaceAll('\\', '/')));
  return { tracked: new Set([...tracked].map((p) => p.replaceAll('\\', '/'))), files: [...files].sort() };
}

/**
 * Freeze the whitelisted working-tree files into
 * `<courtDir>/project-snapshots/<snapshotId>/{repo,manifest.json}`.
 */
export function createProjectSnapshot({
  projectDir, courtDir, whitelist, limits = DEFAULT_SNAPSHOT_LIMITS,
}) {
  const root = resolve(projectDir);
  const court = resolve(courtDir ?? join(root, '.sansheng'));
  const matches = compileWhitelist(whitelist);
  const inventory = gitInventory(root);
  const wanted = inventory.files.filter((rel) => {
    const first = rel.split('/')[0];
    return first !== '.git' && first !== '.sansheng' && matches.some((match) => match(rel));
  });
  const files = [];
  const contents = [];
  const skipped = [];
  let totalBytes = 0;

  for (const candidate of wanted) {
    let rel;
    try {
      rel = normalizeRelative(candidate);
    } catch (error) {
      skipped.push({ path: candidate, reason: error.message });
      continue;
    }
    const full = join(root, ...rel.split('/'));
    let info;
    try {
      info = lstatSync(full);
    } catch {
      skipped.push({ path: rel, reason: '工作区中不存在（可能已删除或改名）' });
      continue;
    }
    if (info.isSymbolicLink()) {
      skipped.push({ path: rel, reason: '符号链接不进入快照' });
      continue;
    }
    if (!info.isFile()) {
      skipped.push({ path: rel, reason: '不是普通文件（子模块或特殊文件）' });
      continue;
    }
    if (files.length >= limits.maxFiles) {
      skipped.push({ path: rel, reason: `超过文件数上限 ${limits.maxFiles}` });
      continue;
    }
    if (totalBytes + info.size > limits.maxBytes) {
      skipped.push({ path: rel, reason: `超过快照体积上限 ${limits.maxBytes} 字节` });
      continue;
    }
    let bytes;
    try {
      bytes = readFileSync(full);
    } catch (error) {
      skipped.push({ path: rel, reason: `读取失败：${error.message}` });
      continue;
    }
    const sha256 = digest(bytes);
    files.push({ path: rel, sha256, bytes: bytes.length });
    contents.push({ rel, bytes });
    totalBytes += bytes.length;
  }

  const contentId = digest(Buffer.from(JSON.stringify(files), 'utf8'));
  const snapshotId = contentId.slice(0, 16);
  const snapshotsRoot = join(court, 'project-snapshots');
  const snapshotDir = join(snapshotsRoot, snapshotId);
  const manifest = {
    schema_version: 1,
    mode: 'existing',
    snapshot_id: snapshotId,
    content_sha256: contentId,
    created_at: new Date().toISOString(),
    source: 'git-working-tree',
    inventory_count: inventory.files.length,
    tracked_count: inventory.tracked.size,
    included_count: files.length,
    included_bytes: totalBytes,
    whitelist: whitelist.map(String),
    files,
    skipped,
  };

  if (existsSync(snapshotDir)) {
    const old = JSON.parse(readFileSync(join(snapshotDir, 'manifest.json'), 'utf8'));
    if (old.content_sha256 !== contentId) {
      throw new ProjectSnapshotError('SNAPSHOT_COLLISION', `快照目录撞名：${snapshotId}`);
    }
    return { snapshotId, snapshotDir, repoDir: join(snapshotDir, 'repo'), manifestPath: join(snapshotDir, 'manifest.json'), manifest: old };
  }

  mkdirSync(snapshotsRoot, { recursive: true });
  const staging = join(snapshotsRoot, `.tmp-${randomUUID()}`);
  try {
    for (const { rel, bytes } of contents) {
      const dest = join(staging, 'repo', ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, bytes);
    }
    mkdirSync(join(staging, 'repo'), { recursive: true });
    writeFileSync(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    renameSync(staging, snapshotDir);
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return { snapshotId, snapshotDir, repoDir: join(snapshotDir, 'repo'), manifestPath: join(snapshotDir, 'manifest.json'), manifest };
}

/** Copy the immutable baseline into the single writable Shangshu worktree. */
export function materializeCandidate(snapshotDir, candidateDir) {
  const repoDir = join(snapshotDir, 'repo');
  if (!existsSync(repoDir)) throw new ProjectSnapshotError('MISSING_SNAPSHOT', `找不到快照目录 ${repoDir}`);
  const dest = resolve(candidateDir);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(repoDir, dest, { recursive: true, errorOnExist: false });
  return dest;
}

function listTree(root) {
  const out = new Map();
  const walk = (dir, prefix = '') => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new ProjectSnapshotError('SYMLINK_IN_CANDIDATE', `候选目录不能含符号链接：${rel}`);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) out.set(rel, readFileSync(full));
    }
  };
  walk(root);
  return out;
}

/** Byte-accurate diff of a candidate against its frozen baseline. */
export function collectCandidateChanges(snapshotDir, candidateDir) {
  return collectDirectoryChanges(join(snapshotDir, 'repo'), candidateDir);
}

/** Byte-accurate diff between any two mirrored directories. */
export function collectDirectoryChanges(beforeDir, afterDir) {
  const before = listTree(resolve(beforeDir));
  const after = listTree(resolve(afterDir));
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  const changes = [];
  for (const path of paths) {
    const a = before.get(path);
    const b = after.get(path);
    const beforeSha = a === undefined ? null : digest(a);
    const afterSha = b === undefined ? null : digest(b);
    if (beforeSha === afterSha) continue;
    changes.push({
      path,
      kind: a === undefined ? 'add' : b === undefined ? 'delete' : 'modify',
      beforeSha,
      afterSha,
      beforeBytes: a?.length ?? 0,
      afterBytes: b?.length ?? 0,
    });
  }
  return changes;
}

/** Treat every regular file under a greenfield candidate as a project-root addition. */
export function collectCandidateAdditions(candidateDir) {
  const files = [...listTree(resolve(candidateDir))].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return files.map(([path, bytes]) => ({
    path,
    kind: 'add',
    beforeSha: null,
    afterSha: digest(bytes),
    beforeBytes: 0,
    afterBytes: bytes.length,
  }));
}

/** Display path relative to project root, independent of the host separator. */
export function toProjectPath(root, absolute) {
  return relative(resolve(root), resolve(absolute)).replaceAll('\\', '/');
}
