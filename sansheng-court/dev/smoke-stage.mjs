/**
 * 阶段冒烟自检（dev 用）：验证「开卷 → 起中书省 → 阶段会话出现」这条链没有运行时错误。
 *
 * 它抓的是那种 `node --check` 抓不到、但一跑就炸的错（例如未定义变量 —— 
 * 上一版就栽在 `stageTitle is not defined`，连炸 3 次把流水线打进 halted）。
 *
 * 用法：DSH_HOME=<临时目录> node dev/smoke-stage.mjs
 */
import { mkdtempSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import Loader from '@deepseek-ai/cordis-plugin-loader';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import Fs from '@deepseek-ai/dsh-fs';
import FsLocal from '@deepseek-ai/dsh-fs-local';
import Subprocess from '@deepseek-ai/dsh-subprocess';
import SubprocessLocal from '@deepseek-ai/dsh-subprocess-local';
import SessionStore from '@deepseek-ai/dsh-session';
import SessionPersistence from '@deepseek-ai/dsh-session-persistence';
import JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl';
import Storage from '@deepseek-ai/dsh-storage';
import * as StorageJsonMod from '@deepseek-ai/dsh-storage-json';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import AgentRegistry from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import AgentPresets from '@deepseek-ai/dsh-agent-presets';
import Commands from '@deepseek-ai/dsh-commands';
import UserQuestions from '@deepseek-ai/dsh-user-questions';
import SessionTitle from '@deepseek-ai/dsh-session-title';
import { SessionId } from '@deepseek-ai/dsh-session';
import * as Court from '../src/index.ts';

const StorageJson = StorageJsonMod.default ?? StorageJsonMod;
const ctx = new Context();
ctx.plugin(Loader, {});
ctx.plugin(Storage, {}); ctx.plugin(StorageJson, {});
ctx.plugin(SystemPrompt, {}); ctx.plugin(ToolRuntime, {});
ctx.plugin(Fs, {}); ctx.plugin(FsLocal, {});
ctx.plugin(Subprocess, {}); ctx.plugin(SubprocessLocal, {});
ctx.plugin(SessionStore, {}); ctx.plugin(SessionPersistence, {}); ctx.plugin(JsonlPersistence, {});
ctx.plugin(LlmRuntime, {}); ctx.plugin(AgentRegistry, {}); ctx.plugin(AgentLoop, {});
ctx.plugin(UserQuestions, {}); ctx.plugin(Commands, {});
ctx.plugin(SessionTitle, { fallbackMaxWords: 6, fallbackMaxBytes: 60, maxTitleBytes: 120 });
ctx.plugin(AgentPresets, { default: 'court-zhongshu', roots: [{ path: process.argv[2] ?? 'D:/Sansheng-Coding/sansheng-court/presets', trust: 'system' }] });
await new Promise((r) => setTimeout(r, 900));

const work = mkdtempSync(join(tmpdir(), 'court-smoke-'));
mkdirSync(join(work, 'court'), { recursive: true });
process.chdir(work);

let captured;
const real = ctx.commands.register.bind(ctx.commands);
ctx.commands.register = (d) => { captured = d; return real(d); };
Court.apply(ctx, Court.Config({ courtDir: 'court', provider: 'no-such-provider', model: 'no-such-model' }));

const human = await ctx.agents.create({ sessionId: SessionId('human-smoke'), meta: { cwd: work }, agentOptions: {} });
const stageAgents = [];
ctx.on('agent/created', ({ agent }) => { if (String(agent.id).startsWith('court-')) stageAgents.push(agent); }, { global: true });

const res = await captured.handler({ commandId: 'c1', agent: human.agent, rawInput: ' run 冒烟需求', attachments: [], signal: new AbortController().signal });
console.log('开卷返回 =', res.kind, '|', String(res.text).split('\n')[0]);

// 给阶段一点时间：要么真跑起来，要么快速失败（关键是**不能**炸在未定义变量上）
await new Promise((r) => setTimeout(r, 2500));

const journal = join(work, 'court', 'journal.jsonl');
const text = existsSync(journal) ? readFileSync(journal, 'utf8') : '';
const failed = text.split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.event?.kind === 'stage_failed');
console.log('阶段会话创建数 =', stageAgents.length, '| 首个会话 id =', String(stageAgents[0]?.id ?? '-'));
if (stageAgents[0] !== undefined) {
  console.log('阶段会话标题 =', ctx.sessionTitle.get(stageAgents[0].session)?.title ?? '(无)');
}
console.log('stage_failed 次数 =', failed.length);
for (const e of failed.slice(0, 2)) console.log('  reason:', String(e.event.reason).slice(0, 120));

const bad = failed.some((e) => /is not defined|ReferenceError|is not a function/u.test(String(e.event.reason)));
console.log(bad ? '❌ 运行时错误（未定义变量/类型错误）' : '✅ 没有运行时错误');
process.exit(bad ? 1 : 0);
