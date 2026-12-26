import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { rmSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = join(here, '.test-fixture');
rmSync(fixture, { recursive: true, force: true });
const child = spawn(process.execPath, [join(here, 'mcp_court.mjs')], {
  env: { ...process.env, SANSHENG_POC_ROOT: fixture }, stdio: ['pipe', 'pipe', 'inherit'],
});
let buffer = '';
let seenElicitation = false;
const waiters = new Map();
const send = (value) => child.stdin.write(`${JSON.stringify(value)}\n`);
const rpc = (id, method, params) => new Promise((resolve, reject) => {
  waiters.set(id, { resolve, reject });
  send({ jsonrpc: '2.0', id, method, params });
});
child.stdout.on('data', (chunk) => {
  buffer += chunk.toString();
  for (;;) {
    const at = buffer.indexOf('\n');
    if (at < 0) break;
    const message = JSON.parse(buffer.slice(0, at));
    buffer = buffer.slice(at + 1);
    if (message.method === 'elicitation/create') {
      seenElicitation = true;
      assert.equal(message.params.requestedSchema.properties.decision.enum.length, 2);
      send({ jsonrpc: '2.0', id: message.id, result: { action: 'accept', content: { decision: '同意，进入门下省', reason: '' } } });
      continue;
    }
    if (message.id !== undefined && waiters.has(message.id)) {
      waiters.get(message.id).resolve(message.result);
      waiters.delete(message.id);
    }
  }
});

try {
  await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: { elicitation: {} }, clientInfo: { name: 'mock', version: '1' } });
  const tools = await rpc(2, 'tools/list', {});
  assert.deepEqual(tools.tools.map((x) => x.name), ['court_begin', 'court_ask', 'court_status']);
  const begin = await rpc(3, 'tools/call', { name: 'court_begin', arguments: { proposal: '在 Codex 中复用原状态机与 WAL，用 MCP elicitation 作为人工批红门禁。' } });
  const begun = JSON.parse(begin.content[0].text);
  assert.equal(begun.stage, 'zhongshu_gate');
  assert.equal(begun.artifact_sha.length, 64);
  const ask = await rpc(4, 'tools/call', { name: 'court_ask', arguments: { artifact_sha: begun.artifact_sha, summary: '测试摘要' } });
  const receipt = JSON.parse(ask.content[0].text);
  assert.equal(seenElicitation, true);
  assert.equal(receipt.accepted, true);
  assert.equal(receipt.next_stage, 'menxia_review');
  const status = await rpc(5, 'tools/call', { name: 'court_status', arguments: {} });
  const replay = JSON.parse(status.content[0].text);
  assert.equal(replay.state.stage, 'menxia_review');
  assert.equal(replay.replayed_from_journal, true);
  const disk = JSON.parse(readFileSync(join(fixture, 'court', 'state.json'), 'utf8'));
  assert.equal(disk.stage, 'menxia_review');
  const journal = readFileSync(join(fixture, 'court', 'journal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(journal.map((x) => x.seq), journal.map((_, i) => i + 1));
  assert.equal(journal.at(-1).actor, 'human');
  assert.equal(journal.at(-1).event.kind, 'approve');
  assert.equal(existsSync(join(fixture, 'evidence', 'elicitation-wire.jsonl')), true);
  console.log('MCP gate loop: PASS');
  console.log(JSON.stringify({ artifact_sha7: begun.sha7, states: ['idle', begun.stage, receipt.next_stage], journal_seq: journal.at(-1).seq }));
} finally {
  child.stdin.end();
  child.kill();
  rmSync(fixture, { recursive: true, force: true });
}
