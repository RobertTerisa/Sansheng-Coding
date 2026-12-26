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

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

/**
 * 目录遍历兜底时排除的东西（体积大、非源码、或本来就属于 court 自己）。
 *
 * **只在工作区不是 Git 仓库时才会用到**：Git 工作区走 `git ls-files`，
 * `node_modules/` `dist/` 之类本来就被 `.gitignore` 挡在追踪之外。
 */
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

/**
 * 工作区快照的上限 —— **只当安全阀用**，撞上时**跳过那个文件**并记账，
 * 绝不再像老版本那样"整个遍历当场停止"（那会把目录序后半段的源码全丢掉）。
 */
export interface SnapshotLimits {
  readonly maxFiles: number;
  readonly maxBytes: number;
}

export const DEFAULT_SNAPSHOT_LIMITS: SnapshotLimits = { maxFiles: 20_000, maxBytes: 256 * 1024 * 1024 };

/** 一个没进 `repo/` 的文件，以及原因 */
export interface SnapshotSkip {
  /** 相对工作区根的路径 */
  readonly path: string;
  /** 人读的原因（不存在的、读不了的、超上限的……） */
  readonly reason: string;
}

/** 工作区快照的结果 */
export interface RepoSnapshot {
  /** 复制了多少个文件（0 = 没带，或工作区是空的） */
  readonly files: number;
  /** 总字节数 */
  readonly bytes: number;
  /** 清单来源：`git` = `git ls-files`（只带 Git 追踪的文件，权威清单）；`walk` = 非 Git 工作区退回目录遍历 */
  readonly mode: 'git' | 'walk';
  /** `git ls-files` 报出的追踪文件数（mode=walk 时为 0） */
  readonly tracked: number;
  /** 被**白名单**强行带进来、Git 并没追踪的文件（没有白名单命中时为空数组） */
  readonly included: readonly string[];
  /** 没进 `repo/` 的文件及原因（全量收录时为空数组） */
  readonly skipped: readonly SnapshotSkip[];
  /** 有文件被跳过时的可读摘要（全部收录时 undefined） */
  readonly truncated?: string;
}

/** 快照时可选的额外约束 */
export interface SnapshotOptions {
  /**
   * 额外排除的**相对路径前缀**（通常是卷宗目录）。
   *
   * 典型场景：`court/` 也被提交进了 Git —— 不排除的话，快照会把卷宗自己
   * 递归搬进 `repo/court/`，而里面正装着这次 run 的产物。
   */
  readonly exclude?: readonly string[];
  /**
   * **白名单**：即使 Git 没追踪也要强行带进 `repo/` 的路径。
   *
   * 为什么需要：`.gitignore` 里的文件（设计文档、开发日志、本地配置）在
   * `git ls-files` 里根本不存在，可它们恰恰是最该给 agent 看的材料。
   * 三种写法：相对文件路径 / 相对目录（递归整棵）/ 简单通配（`*` `?` `**`）。
   */
  readonly include?: readonly string[];
}

/**
 * 问 Git：这个工作区追踪了哪些文件。
 *
 * `-z` 用 NUL 分隔，这样带空格/中文/换行的文件名都不会被切错。
 *
 * @param workspaceRoot - 工作区根目录
 * @returns 相对路径列表；**不是 Git 仓库 / 没装 git / 命令失败**时返回 null（调用方退回目录遍历）
 */
export function gitTrackedFiles(workspaceRoot: string): readonly string[] | null {
  const result = spawnSync('git', ['ls-files', '-z', '--cached'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true,
  });
  if (result.error !== undefined || result.status !== 0 || typeof result.stdout !== 'string') return null;
  return result.stdout.split('\u0000').filter((rel) => rel !== '');
}

/** 从异常里掏出错误码（ENOENT / EBUSY / EPERM…），掏不到就退化成 message */
function codeOf(cause: unknown): string {
  const code = (cause as { code?: unknown } | null | undefined)?.code;
  if (typeof code === 'string') return code;
  return cause instanceof Error ? cause.message : String(cause);
}

/**
 * 把白名单（`include`）解析成**具体文件清单**。
 *
 * 三种写法：
 *  - 相对文件路径：直接命中；
 *  - 相对目录：递归整棵（同样遵守 {@link WORKSPACE_EXCLUDES}）；
 *  - 简单通配：`**` → 任意层、`*` → 段内任意、`?` → 单字符。
 *
 * 静态前缀之前的部分不参与遍历，避免为了一个「docs 下所有 md」把整个仓库走一遍。
 *
 * @param workspaceRoot - 工作区根
 * @param patterns - 白名单条目（相对路径或通配）
 * @returns 命中的相对路径（已去重、已排序）；未命中的条目不报错（`agent_development.md` 可能本来就不存在）
 */
const PATH_SEP = String.fromCharCode(92);
const REGEX_SPECIALS = '.*+^${}()|[]';

/**
 * 把白名单（`include`）解析成**具体文件清单**。
 *
 * 三种写法：
 *  - 相对文件路径：直接命中；
 *  - 相对目录：递归整棵（同样遵守 WORKSPACE_EXCLUDES）；
 *  - 简单通配：`**` 任意层、`*` 段内任意、`?` 单字符。
 *
 * 只从"第一个通配符之前的静态前缀"开始遍历，避免为了一个目录级通配把整个仓库走一遍。
 *
 * @param workspaceRoot - 工作区根
 * @param patterns - 白名单条目（相对路径或通配）
 * @returns 命中的相对路径（去重、排序）；未命中的条目不报错（文件本来就可能不存在）
 */
export function resolveIncludePatterns(workspaceRoot: string, patterns: readonly string[]): readonly string[] {
  const hits = new Set<string>();

  const toRegExp = (pattern: string): RegExp => {
    let re = '';
    for (let i = 0; i < pattern.length; i += 1) {
      const ch = pattern[i];
      if (ch === '*') {
        if (pattern[i + 1] === '*') {
          re += '.*';
          i += 1;
          if (pattern[i + 1] === '/') i += 1;
        } else {
          re += '[^/]*';
        }
      } else if (ch === '?') {
        re += '[^/]';
      } else if (REGEX_SPECIALS.includes(ch)) {
        re += PATH_SEP + ch;                       // 转义成正则字面量
      } else {
        re += ch;
      }
    }
    return new RegExp('^' + re + '$', 'u');
  };

  /** 递归列出一个目录下的普通文件（跳过 WORKSPACE_EXCLUDES） */
  const walkFiles = (relDir: string, visit: (rel: string) => void): void => {
    let entries;
    try {
      entries = readdirSync(relDir === '' ? workspaceRoot : join(workspaceRoot, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : relDir + '/' + entry.name;
      if (entry.isDirectory()) {
        if (!WORKSPACE_EXCLUDES.includes(entry.name)) walkFiles(rel, visit);
        continue;
      }
      if (entry.isFile()) visit(rel);
    }
  };

  for (const raw of patterns) {
    const pattern = raw.split(PATH_SEP).join('/').replace(/^\.\//u, '').replace(/\/+$/u, '');
    if (pattern === '') continue;

    if (!pattern.includes('*') && !pattern.includes('?')) {
      // 精确路径：文件直接命中，目录递归整棵
      let st;
      try {
        st = statSync(join(workspaceRoot, pattern));
      } catch {
        continue;                                  // 白名单里的东西不存在 = 正常，静默跳过
      }
      if (st.isFile()) {
        hits.add(pattern);
      } else if (st.isDirectory()) {
        walkFiles(pattern, (rel) => hits.add(rel));
      }
      continue;
    }

    // 通配：从静态前缀开始走
    const prefix = pattern.slice(0, pattern.search(/[*?]/u));
    const base = prefix.includes('/') ? prefix.slice(0, prefix.lastIndexOf('/')) : '';
    const matcher = toRegExp(pattern);
    walkFiles(base, (rel) => {
      if (matcher.test(rel)) hits.add(rel);
    });
  }
  return [...hits].sort();
}

/**
 * 把工作区**只读快照**复制进阶段工作副本的 `repo/` 子目录（丁方案）。
 *
 * 三个部门从此看到的是**真实项目**，而不是 court/ 里那几份文书；
 * 它们仍然只在自己的副本里动，出围栏的东西不会被回收（§5 隔离不变）。
 *
 * 清单来源有两种（`mode` 字段会说清是哪一种）：
 *  1. **Git 工作区 → `git ls-files`**：Git 追踪的文件**全部**带进来。
 *     这是权威清单——`.gitignore` 里的 `node_modules/`、`*.exe`、`__pycache__/`
 *     本来就不该进副本，也不用我们维护排除表。
 *  2. **非 Git 工作区 → 目录遍历**：按 {@link WORKSPACE_EXCLUDES} 排除，
 *     符号链接不跟（防环）。
 *
 * 两条路径共同的容错原则：**一个文件出问题只影响它自己**——
 * 读不了的、超上限的、已删除的，统统记进 `.repo-manifest.json` 的 `skipped`，
 * 遍历继续。绝不因为一个文件让整棵树停摆。
 *
 * @param workspaceRoot - 人的工作区根目录
 * @param runDir - 阶段工作目录
 * @param limits - 文件数/字节数安全阀
 * @param opts - 额外排除的前缀（如卷宗目录）
 * @returns 快照统计（含追踪数、跳过清单）
 */
export function snapshotWorkspace(
  workspaceRoot: string,
  runDir: string,
  limits: SnapshotLimits = DEFAULT_SNAPSHOT_LIMITS,
  opts: SnapshotOptions = {},
): RepoSnapshot {
  const dest = join(runDir, 'repo');
  mkdirSync(dest, { recursive: true });
  const baseline: Record<string, string> = {};
  const skipped: SnapshotSkip[] = [];
  const excludes = opts.exclude ?? [];
  let files = 0;
  let bytes = 0;

  /** 收录一个文件；任何问题都只记进 skipped，不抛错 */
  const copyOne = (rel: string): void => {
    const hit = excludes.find((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
    if (hit !== undefined) {
      skipped.push({ path: rel, reason: `被排除（${hit} 是卷宗/自身目录）` });
      return;
    }
    const from = join(workspaceRoot, rel);
    try {
      lstatSync(from);
    } catch {
      skipped.push({ path: rel, reason: '工作区里已不存在（可能刚被删/改名）' });
      return;
    }
    let info;
    try {
      info = statSync(from);
    } catch (cause) {
      skipped.push({ path: rel, reason: `stat 失败：${codeOf(cause)}` });
      return;
    }
    if (info.isDirectory()) {
      // gitlink（子模块）在 ls-files 里也是一条，但工作区里是个目录
      skipped.push({ path: rel, reason: '目录/子模块（gitlink），未展开' });
      return;
    }
    if (files >= limits.maxFiles) {
      skipped.push({ path: rel, reason: `超过文件数上限 ${limits.maxFiles}` });
      return;
    }
    if (bytes + info.size > limits.maxBytes) {
      skipped.push({ path: rel, reason: `超过体积上限 ${limits.maxBytes} 字节` });
      return;
    }
    try {
      const to = join(dest, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { dereference: true });   // 符号链接按目标内容复制（agent 读到的必须是文件）
      baseline[rel] = sha256(readFileSync(to).toString('utf8'));
    } catch (cause) {
      // 单个文件被占用 / 无权限 / 路径过长，都只跳过它自己（老版本的整棵树中断就死在这）
      skipped.push({ path: rel, reason: `复制失败：${codeOf(cause)}` });
      return;
    }
    files += 1;
    bytes += info.size;
  };

  /** 非 Git 工作区的兜底：目录遍历 */
  const walk = (relDir: string): void => {
    const abs = relDir === '' ? workspaceRoot : join(workspaceRoot, relDir);
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch (cause) {
      skipped.push({ path: relDir === '' ? '.' : relDir, reason: `目录不可读：${codeOf(cause)}` });
      return;
    }
    for (const entry of entries) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`;
      if (entry.isDirectory()) {
        if (WORKSPACE_EXCLUDES.includes(entry.name)) continue;
        walk(rel);
        continue;
      }
      if (!entry.isFile()) {
        skipped.push({ path: rel, reason: '不是普通文件（符号链接等），未跟随' });
        continue;
      }
      copyOne(rel);
    }
  };

  const tracked = gitTrackedFiles(workspaceRoot);
  const mode: 'git' | 'walk' = tracked === null ? 'walk' : 'git';
  if (tracked === null) walk('');
  else for (const rel of tracked) copyOne(rel);

  // 白名单：Git 没追踪也要带进来的东西（`.gitignore` 里的设计文档、开发日志…）
  const included: string[] = [];
  for (const rel of resolveIncludePatterns(workspaceRoot, opts.include ?? [])) {
    if (baseline[rel] !== undefined) continue;      // 追踪文件已经带过，不重复
    const before = skipped.length;
    copyOne(rel);
    if (baseline[rel] !== undefined) included.push(rel);
    else if (skipped.length > before) skipped[skipped.length - 1] = { path: rel, reason: `白名单带入失败：${skipped[skipped.length - 1].reason}` };
  }

  writeFileSync(join(runDir, '.repo-baseline.json'), JSON.stringify({ files: baseline }, null, 2), 'utf8');
  writeFileSync(
    join(runDir, '.repo-manifest.json'),
    JSON.stringify(
      {
        schema_version: 1,
        mode,
        root: workspaceRoot,
        tracked: tracked?.length ?? 0,
        files,
        bytes,
        limits,
        included_count: included.length,
        included,
        skipped_count: skipped.length,
        skipped,
        generated_at: new Date().toISOString(),
      },
      null,
      2,
    ),
    'utf8',
  );

  const truncated =
    skipped.length === 0
      ? undefined
      : `快照不全：收录 ${files} 个${mode === 'git' ? `（git 追踪 ${tracked?.length ?? 0} 个）` : ''}，` +
        `跳过 ${skipped.length} 个 —— 明细在 .repo-manifest.json`;
  return {
    files,
    bytes,
    mode,
    tracked: tracked?.length ?? 0,
    included,
    skipped,
    ...(truncated === undefined ? {} : { truncated }),
  };
}

/**
 * 把 `.repo-manifest.json` 渲染成**卡片上的一行**（给人在批红前核对）。
 *
 * 为什么必须上卡：快照可能因为 `.gitignore`、体积上限、被占用文件而少东西。
 * 老版本只在 `logger.warn` 里说一句，人和模型都不知道，等于让中书省"闭着眼睛画架构"。
 *
 * @param runDir - 阶段工作目录（`.runs/<runId>/<stage>/`）
 * @returns 一行摘要；没有清单（比如老卷宗、或快照没跑）时返回 null
 */
export function describeSnapshot(runDir: string): string | null {
  const path = join(runDir, '.repo-manifest.json');
  let manifest: {
    mode?: unknown;
    tracked?: unknown;
    files?: unknown;
    bytes?: unknown;
    included?: unknown;
    skipped?: unknown;
  };
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8')) as typeof manifest;
  } catch {
    return null;
  }
  const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
  const source = manifest.mode === 'git' ? `git 追踪 ${num(manifest.tracked)} 个文件` : '目录遍历（非 Git 工作区）';
  const files = num(manifest.files);
  const bytes = num(manifest.bytes);
  const skipped = Array.isArray(manifest.skipped) ? (manifest.skipped as readonly SnapshotSkip[]) : [];
  const includedCount = Array.isArray(manifest.included) ? manifest.included.length : 0;
  const viaWhitelist = includedCount > 0 ? `，含白名单带入 ${includedCount} 个` : '';
  const size = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (skipped.length === 0) {
    return `📦 工作区快照：${source}，已全部带入 repo/（${files} 个文件 / ${size}${viaWhitelist}）`;
  }
  // 跳过时给出前 3 条原因，其余让人去翻清单
  const head = skipped
    .slice(0, 3)
    .map((item) => `\`${item.path}\`（${item.reason}）`)
    .join('、');
  const more = skipped.length > 3 ? ` 等 ${skipped.length} 个` : '';
  return `⚠ 工作区快照不全：${source}，只带入 ${files} 个 / ${size}${viaWhitelist}；跳过 ${head}${more} —— 明细见 .repo-manifest.json`;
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
