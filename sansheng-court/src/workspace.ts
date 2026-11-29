/**
 * Sansheng-Coding — 阶段工作副本（§5.1）
 *
 * harness 只提供**写围栏**（根 = session 的不可变 cwd），没有读隔离。
 * 所以"给 agent 授权子集"的唯一物理手段是：把该阶段要看的文书**复制**进它的
 * 工作目录，阶段结束后再把产物**复制回** court/。
 *
 * `court/` 永远不由 agent 直写：写围栏会拦（`FS_SANDBOX_DENIED`），而且
 * `restrict()` 只按工具名、不能按路径（§5.1 尾注）。
 *
 * @module sansheng-court/workspace
 */

import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256 } from './journal.ts';

/** 每个阶段放进工作目录的输入 / 要收回的产物 */
export interface StageIo {
  /** 复制进工作目录的相对 court/ 路径 */
  readonly inputs: readonly string[];
  /** 阶段结束后要收回的相对 court/ 路径 */
  readonly outputs: readonly string[];
}

/** §5.2 的授权子集，一处定义、两处使用（复制 + 白名单） */
export const STAGE_IO: Readonly<Record<string, StageIo>> = {
  'zhongshu_draft': { inputs: ['01-spec.md'], outputs: ['02-arch.md', '05-impl'] },
  'menxia_review': { inputs: ['01-spec.md', '02-arch.md', '05-impl', 'evidence'], outputs: ['03-redteam.md', '04-todo.json', 'evidence'] },
  'menxia_query': { inputs: ['01-spec.md', '02-arch.md', '04-todo.json'], outputs: ['03-redteam.md', '04-todo.json'] },
  'shangshu_impl': { inputs: ['02-arch.md', '04-todo.json', '05-impl'], outputs: ['05-impl', 'evidence'] },
};

/**
 * 建立（或重建）一个阶段的工作目录。
 *
 * 幂等：先 `rm -rf` 再复制，保证"同一 round 重试"不会看到上一次的半成品。
 *
 * @param courtDir - court/ 目录
 * @param runDir - `.runs/<run-id>/<stage>/`
 * @param stage - 阶段名，用于查 {@link STAGE_IO}
 * @returns 工作目录绝对路径
 */
export function prepareWorkdir(courtDir: string, runDir: string, stage: string): string {
  const io = STAGE_IO[stage];
  if (io === undefined) throw new Error(`未知阶段 ${stage}：没有登记输入/产物`);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  for (const rel of io.inputs) {
    const from = join(courtDir, rel);
    if (!existsSync(from)) continue;
    const to = join(runDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to, { recursive: true });
  }
  return runDir;
}

/** 一份从工作目录收回的产物 */
export interface Collected {
  readonly path: string;
  readonly text: string;
  readonly sha: string;
}

/**
 * 从工作目录收回产物。
 *
 * 只收 {@link STAGE_IO} 里登记过的路径——**这是唯一能让 agent 的改动进入 court/ 的通道**，
 * 所以它同时也是"阶段白名单"的第二道闸。
 *
 * @param runDir - 阶段工作目录
 * @param stage - 阶段名
 * @returns 产物列表（文件内容 + sha）
 */
export function collectOutputs(runDir: string, stage: string): readonly Collected[] {
  const io = STAGE_IO[stage];
  if (io === undefined) throw new Error(`未知阶段 ${stage}`);
  const collected: Collected[] = [];
  for (const rel of io.outputs) {
    const target = join(runDir, rel);
    if (!existsSync(target)) continue;
    const stat = statSync(target);
    if (stat.isDirectory()) {
      collectDir(runDir, rel, collected);
    } else {
      const text = readFileSync(target, 'utf8');
      collected.push({ path: rel, text, sha: sha256(text) });
    }
  }
  return collected;
}

function collectDir(runDir: string, rel: string, out: Collected[]): void {
  const dir = join(runDir, rel);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const childRel = `${rel}/${entry.name}`;
    if (entry.isDirectory()) {
      collectDir(runDir, childRel, out);
      continue;
    }
    const text = readFileSync(join(runDir, childRel), 'utf8');
    out.push({ path: childRel, text, sha: sha256(text) });
  }
}

// ── 甲 + 丁：把**工作区**当输入带进副本，交付时把改动落地回工作区 ──────────────

/** 复制工作区快照时要排除的东西（体积大、非源码、或本来就属于 court 自己） */
export const WORKSPACE_EXCLUDES: readonly string[] = [
  'court',
  '.git',
  'node_modules',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  'target',
  '.idea',
  '.vscode',
  '.next',
  '.cache',
  'coverage',
];

/** 工作区快照的上限（防止把超大仓库整个搬进副本） */
export interface SnapshotLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = { maxFiles: 2_000, maxBytes: 20 * 1024 * 1024 };

/** 工作区快照的结果 */
export interface RepoSnapshot {
  /** 复制了多少个文件（0 = 没带，或工作区是空的） */
  readonly files: number;
  /** 总字节数 */
  readonly bytes: number;
  /** 触到上限被截断时的说明，正常为 undefined */
  readonly truncated?: string;
}

/**
 * 把工作区**只读快照**复制进阶段工作副本的 `repo/` 子目录（丁方案）。
 *
 * 三个部门从此看到的是**真实项目**，而不是 court/ 里那几份文书；
 * 它们仍然只在自己的副本里动，出围栏的东西不会被回收（§5 隔离不变）。
 *
 * @param workspaceRoot - 人的工作区根目录
 * @param runDir - 阶段工作目录
 * @param limits - 文件数/字节数上限
 * @returns 快照统计
 */
export function snapshotWorkspace(
  workspaceRoot: string,
  runDir: string,
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
): RepoSnapshot {
  const dest = join(runDir, 'repo');
  mkdirSync(dest, { recursive: true });
  const baseline: Record<string, string> = {};
  let files = 0;
  let bytes = 0;
  let truncated: string | undefined;

  const walk = (relDir: string): void => {
    if (truncated !== undefined) return;
    const abs = relDir === '' ? workspaceRoot : join(workspaceRoot, relDir);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (truncated !== undefined) return;
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (WORKSPACE_EXCLUDES.includes(entry.name)) continue;
        walk(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files >= limits.maxFiles) {
        truncated = `文件数超过上限 ${limits.maxFiles}，只带前 ${files} 个`;
        return;
      }
      const from = join(workspaceRoot, rel);
      const size = statSync(from).size;
      if (bytes + size > limits.maxBytes) {
        truncated = `体积超过上限 ${limits.maxBytes} 字节，只带前 ${files} 个文件`;
        return;
      }
      const to = join(dest, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to);
      const text = readFileSync(to);
      baseline[rel] = sha256(text.toString('utf8'));
      files += 1;
      bytes += size;
    }
  };
  walk('');
  writeFileSync(join(runDir, '.repo-baseline.json'), JSON.stringify({ files: baseline }, null, 2), 'utf8');
  return truncated === undefined ? { files, bytes } : { files, bytes, truncated };
}

/** 一处改动：新增或修改 */
export interface RepoChange {
  readonly path: string;
  readonly text: string;
  readonly sha: string;
}

/** 交付时的差异：改了哪些、删了哪些 */
export interface RepoDelta {
  readonly changed: readonly RepoChange[];
  readonly deleted: readonly string[];
}

/**
 * 算出"副本里的 repo/ 相对开工前快照"的差异。
 *
 * @param runDir - 阶段工作目录（含 `repo/` 与 `.repo-baseline.json`）
 * @returns 改动与删除清单
 */
export function collectRepoDelta(runDir: string): RepoDelta {
  const baselinePath = join(runDir, '.repo-baseline.json');
  const repoDir = join(runDir, 'repo');
  if (!existsSync(baselinePath) || !existsSync(repoDir)) return { changed: [], deleted: [] };
  const baseline = (JSON.parse(readFileSync(baselinePath, 'utf8')) as { files: Record<string, string> }).files;
  const changed: RepoChange[] = [];
  const seen = new Set<string>();
  const walk = (relDir: string): void => {
    const abs = relDir === '' ? repoDir : join(repoDir, relDir);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
        continue;
      }
      if (!entry.isFile()) continue;
      seen.add(rel);
      const text = readFileSync(join(repoDir, rel), 'utf8');
      const sha = sha256(text);
      if (baseline[rel] === sha) continue;
      changed.push({ path: rel, text, sha });
    }
  };
  walk('');
  const deleted = Object.keys(baseline).filter((rel) => !seen.has(rel));
  return { changed, deleted };
}

/** 落地结果 */
export interface ApplyReport {
  readonly written: number;
  readonly deleted: number;
  /** 被覆盖前的备份目录（相对 court/），没有覆盖时为 undefined */
  readonly backup?: string;
}

/**
 * 把副本里的改动**落地到工作区**（甲方案）。
 *
 * 三条安全规则：
 *  1. 只写差异（没改的文件一个都不碰）；
 *  2. 覆盖前把原文件备份进 `court/snapshots/delivery-backup/<时间戳>/`；
 *  3. 从不删除工作区里"本来就没有"的东西以外的内容——删除清单只包含**开工时有、现在被 agent 删掉**的文件。
 *
 * @param workspaceRoot - 人的工作区根目录
 * @param courtDir - 卷宗根（备份落这里）
 * @param delta - {@link collectRepoDelta} 的结果
 * @param stamp - 备份目录名后缀（通常用 run id + 时间）
 * @returns 落地统计
 */
export function applyRepoDelta(
  workspaceRoot: string,
  courtDir: string,
  delta: RepoDelta,
  stamp: string,
): ApplyReport {
  let written = 0;
  let deleted = 0;
  let backupRel: string | undefined;
  const backupDir = join(courtDir, 'snapshots', 'delivery-backup', stamp);
  const keep = (rel: string): void => {
    const from = join(workspaceRoot, rel);
    if (!existsSync(from)) return;
    const to = join(backupDir, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
    backupRel ??= `snapshots/delivery-backup/${stamp}`;
  };
  for (const change of delta.changed) {
    keep(change.path);
    const to = join(workspaceRoot, change.path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, change.text, 'utf8');
    written += 1;
  }
  for (const rel of delta.deleted) {
    keep(rel);
    const target = join(workspaceRoot, rel);
    if (existsSync(target)) {
      rmSync(target, { force: true });
      deleted += 1;
    }
  }
  return backupRel === undefined ? { written, deleted } : { written, deleted, backup: backupRel };
}
