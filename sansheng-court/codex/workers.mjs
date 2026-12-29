import { spawn } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';

/**
 * Run one non-interactive Codex worker in a stage working copy.
 * The installed MCP server is disabled for children; stage workers cannot open
 * Sansheng gates or recursively start more court runs.
 */
export async function runCodexWorker({ stage, cwd, prompt, logBase, model, timeoutMs = 0, onProgress }) {
  const stdoutPath = `${logBase}.jsonl`;
  const stderrPath = `${logBase}.stderr.log`;
  writeFileSync(stdoutPath, '', 'utf8');
  writeFileSync(stderrPath, '', 'utf8');

  const args = [
    'exec', '--ephemeral', '--skip-git-repo-check', '--json', '--color', 'never',
    '-C', cwd,
    // The outer Codex client launches MCP servers outside its workspace helper.
    // A nested codex exec cannot provision a second Windows sandbox there, so the
    // worker runs without that inner sandbox. The controller still gives it a
    // dedicated workdir and only collects registered outputs into Court/delivery.
    '--dangerously-bypass-approvals-and-sandbox',
    '-m', model || process.env.SANSHENG_MODEL || 'deepseek-flash',
    '-c', 'mcp_servers.sansheng_court.enabled=false',
    prompt,
  ];

  return await new Promise((resolve, reject) => {
    const codexBin = process.env.CODEX_BIN || 'codex';
    const child = spawn(codexBin, args, {
      cwd,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', SANSHENG_WORKER_STAGE: stage },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/iu.test(codexBin),
    });
    let stdoutBuffer = '';
    let lastMessage = '';
    let timedOut = false;
    const startedAt = Date.now();
    let lastHeartbeatAt = startedAt;
    const note = (message) => {
      if (typeof onProgress === 'function') onProgress(String(message).replace(/\s+/gu, ' ').trim().slice(0, 220));
    };
    note('已进入独立工作目录，准备启动模型');
    const heartbeat = setInterval(() => {
      const now = Date.now();
      if (now - lastHeartbeatAt >= 15000) {
        lastHeartbeatAt = now;
        note(`worker 正在运行，已持续 ${Math.floor((now - startedAt) / 1000)} 秒`);
      }
    }, 5000);
    const numericTimeout = Number(timeoutMs);
    const effectiveTimeoutMs = Number.isFinite(numericTimeout) && numericTimeout > 0 ? numericTimeout : 0;
    const timer = effectiveTimeoutMs > 0
      ? setTimeout(() => {
        timedOut = true;
        child.kill();
      }, effectiveTimeoutMs)
      : null;

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      appendFileSync(stdoutPath, text, 'utf8');
      stdoutBuffer += text;
      for (;;) {
        const at = stdoutBuffer.indexOf('\n');
        if (at < 0) break;
        const line = stdoutBuffer.slice(0, at).trim();
        stdoutBuffer = stdoutBuffer.slice(at + 1);
        if (!line.startsWith('{')) continue;
        try {
          const event = JSON.parse(line);
          if (event.type === 'turn.started') note('模型回合已开始');
          if (event.type === 'turn.completed') note('模型回合完成，正在回收进程与产物');
          if (event.type === 'item.completed' && event.item?.type === 'agent_message' && event.item.text) {
            lastMessage = event.item.text;
            note(event.item.phase === 'final_answer' ? '正在整理阶段产物' : `模型进度：${event.item.text}`);
          }
        } catch {
          // Worker stdout may contain a non-JSON warning; it is kept in the log.
        }
      }
    });
    child.stderr.on('data', (chunk) => appendFileSync(stderrPath, chunk.toString(), 'utf8'));
    child.on('error', (error) => {
      if (timer) clearTimeout(timer);
      clearInterval(heartbeat);
      reject(new Error(`无法启动 Codex stage worker：${error.message}`));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      clearInterval(heartbeat);
      if (timedOut) return reject(new Error(`${stage} worker 超过 ${Math.round(effectiveTimeoutMs / 1000)} 秒`));
      if (code !== 0) return reject(new Error(`${stage} worker 退出码 ${code}，详见 ${stderrPath}`));
      resolve({ stage, stdoutPath, stderrPath, lastMessage });
    });
  });
}
