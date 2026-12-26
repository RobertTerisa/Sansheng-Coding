/**
 * 观战台（dev 工具）：把某个工作区里「阶段 agent」的会话，实时渲染成人类可读的流水账。
 *
 * 为什么需要它：阶段 agent 跑在独立会话里，Lite 版侧边栏经常不显示那些工作区，
 * 于是"看模型干活"这件事在界面里做不到。这个脚本绕开 UI，直接读会话日志。
 *
 * 用法：
 *   node dev/watch.mjs D:\CSV2JSON           # 看这个工作区最近一次 run 的三个阶段
 *   node dev/watch.mjs D:\CSV2JSON --follow   # 持续跟（每 2 秒刷新，新事件实时追加）
 *
 * 输出：终端 + <工作区>/court/watch.md（可直接用编辑器/Markdown 预览看）
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const target = process.argv[2];
const follow = process.argv.includes('--follow');
if (target === undefined) {
  console.error('用法: node dev/watch.mjs <工作区路径> [--follow]');
  process.exit(2);
}
const courtDir = join(target, 'court');
const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? '', '.dsh-v4lite');

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** 解开一个多帧 zstd 会话日志。 */
function decode(file) {
  const buf = readFileSync(file);
  const starts = [];
  let i = 0;
  while ((i = buf.indexOf(MAGIC, i)) !== -1) { starts.push(i); i += 4; }
  let out = '';
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try { out += zstdDecompressSync(buf.subarray(starts[k], end)).toString('utf8'); } catch { /* 半帧 */ }
  }
  return out.split('\n').filter((l) => l.trim() !== '').flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
}

/** 找到最近一次 run 的阶段工作目录 → 对应的会话文件。 */
function stageSessions() {
  const runs = join(courtDir, '.runs');
  if (!existsSync(runs)) return [];
  const runIds = readdirSync(runs).sort().reverse();
  if (runIds.length === 0) return [];
  const run = runIds[0];
  const found = [];
  for (const stage of readdirSync(join(runs, run))) {
    const dir = join(runs, run, stage);
    const home_ = join(home, 'sessions');
    if (!existsSync(home_)) continue;
    for (const ws of readdirSync(home_)) {
      if (!ws.includes(run) || !ws.includes(stage)) continue;
      for (const sess of readdirSync(join(home_, ws))) {
        // 会话文件名有两种写法，都试
        for (const name of ['session.v4.jsonl.zstd', 'session.jsonl.zstd']) {
          const f = join(home_, ws, sess, name);
          if (existsSync(f)) { found.push({ stage, session: sess, file: f }); break; }
        }
      }
    }
  }
  return found;
}

/** 把事件渲染成一行人类看得懂的话。 */
function render(event) {
  const d = event.data ?? {};
  switch (event.type) {
    case 'turn/start': return `▶ 第 ${d.turn} 轮开始`;
    case 'step/start': return `  ── 第 ${d.step} 步`;
    case 'tool/call': {
      let brief = '';
      try { const a = JSON.parse(d.arguments ?? '{}'); brief = a.path ?? a.command ?? a.pattern ?? ''; } catch { /* 忽略 */ }
      return `    🔧 ${d.name}${brief === '' ? '' : `(${String(brief).slice(0, 70)})`}`;
    }
    case 'tool/result': return `    ${d.isError ? '✘' : '✔'} 结果 ${String((d.content ?? [])[0]?.text ?? '').slice(0, 70).replace(/\n/gu, ' ')}`;
    case 'assistant/message': {
      const text = (d.message?.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').trim();
      const u = d.usage ?? {};
      const tok = `[in ${u.inputTokens ?? 0} / out ${u.outputTokens ?? 0}${u.cacheReadTokens ? ` / cache ${u.cacheReadTokens}` : ''}]`;
      return `    💬 ${tok} ${text.slice(0, 100).replace(/\n/gu, ' ')}`;
    }
    case 'turn/end': return `■ 第 ${d.turn} 轮结束（${d.reason ?? ''}）`;
    case 'session/title': return `标题：${d.title}`;
    default: return undefined;
  }
}

let lastCounts = new Map();
function snapshot() {
  const sessions = stageSessions();
  const sections = [];
  let totalIn = 0; let totalOut = 0; let totalTools = 0;
  for (const s of sessions) {
    const events = decode(s.file);
    const lines = [];
    for (const e of events) {
      const line = render(e);
      if (line !== undefined) lines.push(line);
      if (e.type === 'tool/call') totalTools += 1;
      if (e.type === 'assistant/message') { totalIn += e.data?.usage?.inputTokens ?? 0; totalOut += e.data?.usage?.outputTokens ?? 0; }
    }
    sections.push({ ...s, events: events.length, lines });
  }
  return { sections, totalIn, totalOut, totalTools };
}

function draw() {
  const { sections, totalIn, totalOut, totalTools } = snapshot();
  if (sections.length === 0) {
    console.log(`（${courtDir} 下还没找到阶段会话：先在工作区里敲 /court run）`);
    return;
  }
  const out = [];
  out.push(`# 观战台 · ${courtDir}`, '');
  out.push(`累计：工具调用 ${totalTools} 次 | token in ${totalIn} / out ${totalOut}`, '');
  for (const s of sections) {
    out.push(`## ${s.stage}（${s.session}）`, '', ...s.lines, '');
    console.log(`\n=== ${s.stage} ===`);
    console.log(s.lines.slice(-14).join('\n'));
  }
  writeFileSync(join(courtDir, 'watch.md'), `${out.join('\n')}\n`, 'utf8');
  console.log(`\n—— 累计 token in ${totalIn} / out ${totalOut}，工具调用 ${totalTools} 次`);
  console.log(`—— 完整流水账已写到 ${join(courtDir, 'watch.md')}`);
}

draw();
if (follow) {
  console.log('\n（跟播中，Ctrl+C 退出）');
  setInterval(draw, 2000);
}
