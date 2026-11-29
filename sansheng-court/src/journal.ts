/**
 * Sansheng-Coding — 卷宗账本（journal = WAL，state.json = 可重建视图）
 *
 * 设计见 §2.1 / §7.4。三条铁律：
 *  1. journal 只追加；`seq` 单调，断号视为损坏（抛错，不静默修补）。
 *  2. `state.json` 任何时候都可以 `rm` 掉，由 `replay()` 全量重建。
 *  3. 崩溃最多毁掉**最后一行**；该行只在 `loadState({repair:true})` 下被截断。
 *
 * @module sansheng-court/journal
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { initialState, transition } from './machine.ts';
import type { Budget, CourtEvent, CourtState } from './machine.ts';

/** 谁改的（§7.4 `actor`） */
export type Actor = 'zhongshu' | 'menxia' | 'shangshu' | 'human' | 'driver';

/**
 * §7.4 的 `op` 词表。
 *
 * 前六个是**人读的决策**（§7.4 原文就有）；后三个是机器内部账目，
 * 为了让 journal 能自证"每一次状态变化是谁、因为什么"而补（见 §7.4 表格）。
 */
export type Op =
  | 'write'
  | 'approve'
  | 'reject'
  | 'revise'
  | 'escalate'
  | 'halt'
  | 'reset'
  | 'stage'
  | 'gate'
  | 'meter';

/** 一行 journal（§7.4）。`event` 是唯一会被 `replay()` 消费的载荷。 */
export interface JournalLine {
  readonly v: 1;
  readonly seq: number;
  readonly ts: string;
  readonly actor: Actor;
  /** 该行所属阶段；`run` 事件发生在 idle，故可为 null */
  readonly stage: CourtState['stage'] | null;
  readonly op: Op;
  /** 文书路径（相对 court/），`write` 行必有 */
  readonly path?: string;
  /** 内容 sha256 全量 64 位（§7.4 / P0-7） */
  readonly sha?: string;
  readonly bytes?: number;
  /** 谁触发的（哪一轮、哪条否决理由） */
  readonly cause?: string;
  /** 结构化小件（≤4KiB）内联全文 */
  readonly content?: string;
  /** 其余一律内容寻址：snapshots/<sha> */
  readonly blob?: string;
  /** 状态机事件载荷；有它的行会被回放，没有它的行只记账（如 `write`） */
  readonly event?: CourtEvent;
}

/** 内联阈值：只有结构化小件才进 journal（§7.4 内联策略） */
export const INLINE_LIMIT = 4096;

/** 内容 sha256（64 位十六进制）—— 唯一权威的版本号（P0-7 / B7 / B12） */
export function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 前 7 位，**只**用于终端里给人看的短标签，禁止当文件名或校验依据 */
export function sha7(text: string): string {
  return sha256(text).slice(0, 7);
}

function courtPath(courtDir: string, ...rest: string[]): string {
  return join(courtDir, ...rest);
}

/** `readJournal` 的结果 */
export interface JournalRead {
  readonly lines: readonly JournalLine[];
  /** 是否截断过撕裂末行 */
  readonly repaired: boolean;
}

/**
 * 读全部 journal 行，并校验 seq 单调无断号。
 *
 * `repair` 只会处理**最后一行**（崩溃/掉电导致的半行）。中间行损坏、断号、
 * 版本不符一律抛错——那是真损坏，必须人来判断，不能猜。
 *
 * @param courtDir - court/ 目录
 * @param opts.repair - 允许截断撕裂的末行
 * @returns 按 seq 升序的行 + 是否修复过
 * @throws {Error} 中间行无法解析、断号、重复、版本不支持
 */
export function readJournal(courtDir: string, opts: { readonly repair?: boolean } = {}): JournalRead {
  const file = courtPath(courtDir, 'journal.jsonl');
  if (!existsSync(file)) return { lines: [], repaired: false };
  const raw = readFileSync(file, 'utf8');
  const parts = raw.split('\n');
  const lines: JournalLine[] = [];
  let expect = 1;
  /** 已经完整消费掉（含换行）的字符数；截断时用它当保留长度 */
  let goodChars = 0;

  for (let i = 0; i < parts.length; i += 1) {
    const text = parts[i];
    const isLastPart = i === parts.length - 1;
    if (text.trim() === '') {
      goodChars += text.length + 1;
      continue;
    }
    let parsed: JournalLine;
    try {
      parsed = JSON.parse(text) as JournalLine;
    } catch (cause) {
      if (!isLastPart) {
        throw new Error(`journal 第 ${expect} 行（非末行）无法解析：真损坏，需人工处理`, { cause });
      }
      if (opts.repair !== true) {
        throw new Error(`journal 末行不完整（期望 seq=${expect}）：崩溃残留，用 repair 截断`);
      }
      truncateSync(file, Buffer.byteLength(raw.slice(0, goodChars), 'utf8'));
      return { lines, repaired: true };
    }
    if (parsed.v !== 1) throw new Error(`journal 版本不支持：v${String(parsed.v)}`);
    if (parsed.seq !== expect) throw new Error(`journal seq 断号：期望 ${expect}，实际 ${parsed.seq}`);
    lines.push(parsed);
    expect += 1;
    goodChars += text.length + 1;
  }
  return { lines, repaired: false };
}

/** `appendLine` 的入参：调用方只给语义字段，seq/ts 由 WAL 补 */
export type JournalDraft = Omit<JournalLine, 'v' | 'seq' | 'ts'>;

/**
 * 追加一行（唯一写入口）。
 *
 * 单次 `writeSync` + `fsyncSync`：要么整行进盘，要么（掉电时）留一个可被
 * `repair` 识别的半行。**返回后调用方才可以提交内存状态。**
 *
 * @param courtDir - court/ 目录
 * @param draft - 不含 seq/ts 的行
 * @returns 已落盘的完整行
 */
export function appendLine(courtDir: string, draft: JournalDraft): JournalLine {
  // 先读一遍：既拿到 seq，也让"断号/损坏"在这里暴露，而不是写坏之后才发现
  const { lines } = readJournal(courtDir);
  const last = lines.at(-1);
  const seq = last === undefined ? 1 : last.seq + 1;
  const full: JournalLine = { v: 1, seq, ts: new Date().toISOString(), ...draft };
  mkdirSync(courtDir, { recursive: true });
  const fd = openSync(courtPath(courtDir, 'journal.jsonl'), 'a');
  try {
    writeSync(fd, `${JSON.stringify(full)}\n`, null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  return full;
}

/**
 * 落一份文书的**记账**：小结构化件内联进 journal，其余落到 `snapshots/<sha256>`。
 *
 * @param courtDir - court/ 目录
 * @param actor - 谁写的
 * @param path - 相对 court/ 的路径
 * @param text - 完整内容
 * @param cause - 触发原因（哪一轮、哪条否决）
 * @param structuredInline - 是否允许内联（只有 04-todo.json / state 类允许）
 * @returns 落盘后的行
 */
export function writeArtifact(
  courtDir: string,
  actor: Actor,
  path: string,
  text: string,
  cause: string | undefined,
  structuredInline: boolean,
): JournalLine {
  const sha = sha256(text);
  const bytes = Buffer.byteLength(text, 'utf8');
  mkdirSync(courtPath(courtDir, 'snapshots'), { recursive: true });
  const inline = structuredInline && bytes <= INLINE_LIMIT;
  if (!inline) writeFileSync(courtPath(courtDir, 'snapshots', sha), text, 'utf8');
  return appendLine(courtDir, {
    actor,
    stage: null,
    op: 'write',
    path,
    sha,
    bytes,
    ...(cause === undefined ? {} : { cause }),
    ...(inline ? { content: text } : { blob: `snapshots/${sha}` }),
  });
}

/**
 * 落一份文书：**先写实体文件，再记 journal**。
 *
 * court/ 里的文书只能由插件写（agent 的写围栏根是它的工作目录，见 §5.1），
 * 所以这个函数是"agent 的改动进入卷宗"的唯一入口。
 *
 * 这里的顺序与"状态先落 WAL"不同：文件本体是**幂等可重放物**（snapshots 里有
 * 同一份内容，sha256 可校验），崩溃窗口只导致"文件比 journal 新一行"；而状态
 * 一旦先提交就无法回滚，所以状态一律走 WAL 优先（§10.1 `dispatch`）。
 *
 * @returns 落盘后的 journal 行
 */
export function persistArtifact(
  courtDir: string,
  actor: Actor,
  path: string,
  text: string,
  cause: string | undefined,
  structuredInline: boolean,
): JournalLine {
  const target = courtPath(courtDir, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, text, 'utf8');
  return writeArtifact(courtDir, actor, path, text, cause, structuredInline);
}

/** 读一份卷宗文书；不存在返回 null */
export function readArtifact(courtDir: string, path: string): string | null {
  const target = courtPath(courtDir, path);
  return existsSync(target) ? readFileSync(target, 'utf8') : null;
}

/** 某份文书的历代版本（给 `/court log` 用，§7.4） */
export function historyOf(courtDir: string, path: string): readonly JournalLine[] {
  return readJournal(courtDir).lines.filter((line) => line.path === path);
}

/**
 * 把 journal 重放成 `CourtState`。
 *
 * 状态机是纯函数，所以"当前状态"永远等于"把所有带 `event` 的行按序喂给
 * `transition` 的结果"。任何一行被状态机拒绝，都说明 journal 与代码版本不匹配
 * —— 抛错，不猜（§8）。
 *
 * @param lines - journal 行
 * @param budget - 预算上限
 * @returns 重放得到的状态
 * @throws {Error} 状态机拒绝某个事件
 */
export function replay(lines: readonly JournalLine[], budget: Budget): CourtState {
  let state = initialState();
  for (const line of lines) {
    if (line.event === undefined) continue;
    const outcome = transition(state, line.event, budget);
    if (!outcome.ok) {
      throw new Error(`journal seq=${line.seq}（${line.op}）被状态机拒绝：${outcome.code} ${outcome.message}`);
    }
    state = outcome.state;
  }
  return state;
}

/** 原子写 `state.json`（temp + fsync + rename，禁用"半截文件"） */
export function writeStateAtomic(courtDir: string, state: CourtState): void {
  mkdirSync(courtDir, { recursive: true });
  const tmp = courtPath(courtDir, 'state.json.tmp');
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, `${JSON.stringify(state, null, 2)}\n`, null, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, courtPath(courtDir, 'state.json'));
}

/** `loadState` 的结果 */
export interface LoadResult {
  readonly state: CourtState;
  /** 是否截断过撕裂末行 */
  readonly repaired: boolean;
  /** `state.json` 是否被重写（缺失或不一致） */
  readonly rewritten: boolean;
}

/**
 * 启动时加载：以 journal 为准重放，`state.json` 只当作一致性校验对象。
 *
 * @param courtDir - court/ 目录
 * @param budget - 预算上限
 * @returns 权威状态 + 修复痕迹
 * @throws {Error} journal 真损坏 / 重放被状态机拒绝（调用方必须进只读，见 §10.1）
 */
export function loadState(courtDir: string, budget: Budget): LoadResult {
  let read: JournalRead;
  try {
    read = readJournal(courtDir);
  } catch (cause) {
    // 只给"撕裂末行"一次机会；其它错误在 readJournal 里已经是终局
    read = readJournal(courtDir, { repair: true });
    if (!read.repaired) throw cause;
  }
  const state = replay(read.lines, budget);

  const file = courtPath(courtDir, 'state.json');
  const canonical = `${JSON.stringify(state, null, 2)}\n`;
  const rewritten = !existsSync(file) || readFileSync(file, 'utf8') !== canonical;
  if (rewritten) {
    // 磁盘文件是缓存，不一致就覆盖并记一条 driver 事件（§8）
    writeStateAtomic(courtDir, state);
    appendLine(courtDir, {
      actor: 'driver',
      stage: state.stage,
      op: 'meter',
      cause: read.repaired ? 'journal 末行已截断，state.json 重建' : 'state.json 与 journal 不一致，已重建',
      event: { kind: 'active_ms', delta: 0 },
    });
  }
  return { state, repaired: read.repaired, rewritten };
}

/** `court/` 是否已经存在（用于 `/court status` 的友好提示） */
export function courtExists(courtDir: string): boolean {
  return existsSync(courtDir) && statSync(courtDir).isDirectory();
}
