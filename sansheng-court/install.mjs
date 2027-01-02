#!/usr/bin/env node
/**
 * Sansheng-Coding Codex installer / mounter.
 *
 * 1. copies the production Codex package and portable core into $CODEX_HOME;
 * 2. discovers the installed Codex CLI and writes the MCP registration directly into Codex config;
 * 3. sets a long tool timeout for human-in-the-loop forms;
 * 4. starts the INSTALLED server and performs an MCP initialize + tools/list self-test.
 */
import {
  chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODEX_SKILL_RELATIVE_PATH, installCodexSkill, preflightCodexSkillInstall,
} from './codex/skill-install.mjs';

const SOURCE = dirname(fileURLToPath(import.meta.url));
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
const DEST = join(CODEX_HOME, 'sansheng-court-codex');
const VERSION = '0.6.1';
const FILES = [
  'codex/server.mjs', 'codex/controller.mjs', 'codex/workers.mjs', 'codex/jobs.mjs',
  'codex/prompts.mjs', 'codex/project-snapshot.mjs', 'codex/delivery.mjs',
  'src/machine.ts', 'src/journal.ts', 'src/workspace.ts', 'src/verify.ts',
  CODEX_SKILL_RELATIVE_PATH,
];

function preflightInstallation() {
  for (const rel of FILES) {
    const source = join(SOURCE, rel);
    let info;
    try {
      info = lstatSync(source);
    } catch {
      throw new Error(`找不到安装源文件：${source}`);
    }
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error(`安装源文件必须是普通文件：${source}`);
    }
  }
  // 在删除旧 DEST、写清单、配置或回执之前先发现同名技能冲突。
  preflightCodexSkillInstall({ sourceRoot: SOURCE, codexHome: CODEX_HOME });
}

function hash(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function isCommandScript(path) {
  return process.platform === 'win32' && /\.(cmd|bat)$/iu.test(path);
}

function probeCodex(path) {
  if (!path) return { ok: false, path, reason: '路径为空' };
  // Do not pre-filter with existsSync: on Windows an app execution alias below a
  // protected WindowsApps directory can report EACCES to stat but still execute.
  const result = spawnSync(path, ['--version'], {
    encoding: 'utf8', windowsHide: true, timeout: 8000,
    shell: isCommandScript(path),
  });
  if (result.error) return { ok: false, path, reason: result.error.code || result.error.message };
  if (result.status !== 0) return { ok: false, path, reason: `退出码 ${result.status}：${(result.stderr || result.stdout || '').trim().slice(0, 160)}` };
  return { ok: true, path, version: `${result.stdout || result.stderr || ''}`.trim().split(/\r?\n/u)[0] };
}

function readConfiguredCodexBins() {
  const file = join(CODEX_HOME, 'config.toml');
  if (!existsSync(file)) return [];
  const values = [];
  const text = readFileSync(file, 'utf8');
  for (const match of text.matchAll(/^\s*CODEX_BIN\s*=\s*(["'])(.*?)\1\s*$/gmu)) {
    try {
      const value = match[1] === '"' ? JSON.parse(`"${match[2]}"`) : match[2];
      if (typeof value === 'string') values.push(value);
    } catch {
      // Ignore a malformed old value; later candidates can still succeed.
    }
  }
  return values;
}

function powershellLines(script) {
  if (process.platform !== 'win32') return [];
  const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  if (!existsSync(ps)) return [];
  const result = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 10000,
  });
  if (result.error || result.status !== 0) return [];
  return `${result.stdout || ''}`.split(/\r?\n/u).map((x) => x.trim()).filter(Boolean);
}

function findCodexBin() {
  const seen = new Set();
  const candidates = [];
  const add = (value) => {
    if (!value) return;
    const normalized = isAbsolute(value) ? value : null;
    if (!normalized) return;
    const key = normalized.toLowerCase();
    if (!seen.has(key)) { seen.add(key); candidates.push(normalized); }
  };

  // Explicit override wins and gets a specific error if it is unusable.
  const explicit = process.env.SANSHENG_CODEX_BIN;
  if (explicit) {
    const probe = probeCodex(explicit);
    if (!probe.ok) throw new Error(`SANSHENG_CODEX_BIN 不是可运行的 Codex CLI：${explicit}（${probe.reason}）`);
    return probe;
  }

  for (const key of ['CODEX_BIN', 'CODEX_APP_RUNTIME_CLI_PATH', 'CODEX_CLI_PATH']) add(process.env[key]);
  // Reuse the absolute CLI path saved by a previous installation. This matters in
  // ordinary VS Code terminals that cannot enumerate Program Files\WindowsApps.
  for (const item of readConfiguredCodexBins()) add(item);

  const exeNames = process.platform === 'win32'
    ? ['codex.exe', 'codex.cmd', 'codex.bat']
    : ['codex'];
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean)) {
    for (const name of exeNames) add(join(dir, name));
  }

  const home = homedir();
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming');
  const programFiles = process.env.ProgramFiles || 'C:\\Program Files';
  const common = process.platform === 'win32' ? [
    join(local, 'Microsoft', 'WindowsApps', 'codex.exe'),
    join(local, 'Programs', 'Codex', 'codex.exe'),
    join(local, 'Programs', 'OpenAI Codex', 'codex.exe'),
    join(roaming, 'npm', 'codex.cmd'),
    join(home, '.codex', 'bin', 'codex.exe'),
    join(home, '.local', 'bin', 'codex.exe'),
    join(home, 'scoop', 'shims', 'codex.exe'),
  ] : [
    join(home, '.local', 'bin', 'codex'),
    join(home, '.npm-global', 'bin', 'codex'),
    '/usr/local/bin/codex', '/usr/bin/codex',
  ];
  for (const item of common) add(item);

  // Official Codex Desktop packages live under versioned WindowsApps directories.
  if (process.platform === 'win32') {
    // Package registration is queryable without enumerating WindowsApps and works
    // in standard user shells where readdirSync(WindowsApps) receives access denied.
    const installLocations = powershellLines(
      "Get-AppxPackage -Name 'OpenAI.Codex' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty InstallLocation",
    );
    for (const location of installLocations) add(join(location, 'app', 'resources', 'codex.exe'));

    // If Desktop is already running (normal when installing from inside Codex), its
    // process image is another authoritative source for the versioned CLI path.
    const running = powershellLines(
      "Get-Process -Name codex -ErrorAction SilentlyContinue | Where-Object { $_.Path } | Select-Object -ExpandProperty Path -Unique",
    );
    for (const item of running) add(item);

    try {
      const packages = readdirSync(join(programFiles, 'WindowsApps'), { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('OpenAI.Codex_'))
        .map((entry) => entry.name)
        .sort()
        .reverse();
      for (const name of packages) add(join(programFiles, 'WindowsApps', name, 'app', 'resources', 'codex.exe'));
    } catch {
      // WindowsApps may be unreadable to standard users; PATH/common locations still work.
    }
  }

  const attempts = [];
  for (const candidate of candidates) {
    const probe = probeCodex(candidate);
    if (probe.ok) return probe;
    attempts.push(probe);
  }
  const details = attempts.slice(-16).map((item) => `- ${item.path}：${item.reason}`).join('\n');
  throw new Error(
    '找不到可运行的 Codex CLI。请先确认 Codex 已安装且能启动；若 codex 不在 PATH，可设置 ' +
    `SANSHENG_CODEX_BIN 为 codex.exe/codex.cmd 的绝对路径后重跑安装器。\n已尝试：\n${details}`,
  );
}

function selfTest() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(DEST, 'codex', 'server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, SANSHENG_INSTALL_ROOT: DEST },
    });
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('已安装 MCP server 自检超时')); }, 10000);
    const finish = (fn, value) => { clearTimeout(timer); child.kill(); fn(value); };
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
        let message; try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        }
        if (message.id === 2) {
          const names = message.result?.tools?.map((x) => x.name) ?? [];
          if (!['court_draft_greenfield', 'court_draft_existing', 'court_review_zhongshu', 'court_run_menxia', 'court_run_shangshu', 'court_poll_shangshu', 'court_review_shangshu', 'court_confirm_acceptance', 'court_status'].every((name) => names.includes(name))) {
            return finish(reject, new Error(`工具清单不符：${names.join(',')}；stderr=${stderr}`));
          }
          finish(resolve, names);
        }
      }
    });
    child.on('error', (error) => finish(reject, error));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'sansheng-installer', version: VERSION } } })}\n`);
  });
}

function removeTomlSection(text, header) {
  const lines = text.split(/\r?\n/u);
  for (;;) {
    const start = lines.findIndex((line) => line.trim() === header);
    if (start < 0) break;
    let end = start + 1;
    while (end < lines.length && !/^\s*\[/u.test(lines[end])) end += 1;
    lines.splice(start, end - start);
  }
  return lines.join('\n');
}

function mountInCodexConfig(codexBin) {
  const configPath = join(CODEX_HOME, 'config.toml');
  mkdirSync(CODEX_HOME, { recursive: true });
  const old = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const backup = `${configPath}.before-sansheng`;
  if (old && !existsSync(backup)) writeFileSync(backup, old, 'utf8');
  let text = removeTomlSection(old, '[mcp_servers.sansheng_court]');
  text = removeTomlSection(text, '[mcp_servers.sansheng_court.env]');
  text = text.replace(/\s*$/u, '');
  const q = (value) => JSON.stringify(String(value));
  const section = [
    '[mcp_servers.sansheng_court]',
    `command = ${q(process.execPath)}`,
    `args = [${q(join(DEST, 'codex', 'server.mjs'))}]`,
    'startup_timeout_sec = 30',
    'tool_timeout_sec = 1800',
    '',
    '[mcp_servers.sansheng_court.env]',
    `SANSHENG_INSTALL_ROOT = ${q(DEST)}`,
    `CODEX_BIN = ${q(codexBin)}`,
    '',
  ].join('\n');
  writeFileSync(configPath, `${text ? `${text}\n\n` : ''}${section}`, 'utf8');
  const written = readFileSync(configPath, 'utf8');
  if (!written.includes(`CODEX_BIN = ${q(codexBin)}`) || !written.includes('tool_timeout_sec = 1800')) {
    throw new Error('Codex 配置写入后的回读校验失败');
  }
  return configPath;
}

function verifyRegistration(codexBin) {
  const result = spawnSync(codexBin, ['mcp', 'get', 'sansheng_court'], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
    shell: isCommandScript(codexBin),
    env: { ...process.env, CODEX_HOME },
  });
  if (result.error || result.status !== 0 || !result.stdout.includes('sansheng_court')) {
    throw new Error(`Codex 配置回读失败：${(result.stderr || result.stdout || result.error?.message || '').trim()}`);
  }
}

async function main() {
  if (!existsSync(join(SOURCE, 'codex', 'server.mjs'))) throw new Error('请从 sansheng-court 源码目录运行安装程序');
  preflightInstallation();
  console.log('[install] 查找已安装的 Codex CLI');
  const codex = findCodexBin();
  console.log(`[install] 使用 Codex CLI：${codex.path}（${codex.version || '版本未报告'}）`);
  console.log(`[install] 安装到 ${DEST}`);
  if (existsSync(DEST)) rmSync(DEST, { recursive: true, force: true });
  mkdirSync(join(DEST, 'codex'), { recursive: true });
  mkdirSync(join(DEST, 'src'), { recursive: true });
  const hashes = {};
  for (const rel of FILES) {
    const from = join(SOURCE, rel); const to = join(DEST, rel);
    mkdirSync(dirname(to), { recursive: true }); cpSync(from, to);
    if (rel.endsWith('.mjs')) chmodSync(to, 0o755);
    hashes[rel] = hash(to);
  }
  const pkg = {
    name: 'sansheng-court-codex', version: VERSION, private: true, type: 'module',
    main: 'codex/server.mjs', description: 'Sansheng-Coding greenfield three-ministry workflow for Codex',
  };
  writeFileSync(join(DEST, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  writeFileSync(join(DEST, 'install-manifest.json'), `${JSON.stringify({ installedAt: new Date().toISOString(), source: SOURCE, files: hashes }, null, 2)}\n`, 'utf8');
  const skill = installCodexSkill({ sourceRoot: DEST, codexHome: CODEX_HOME });

  console.log('[install] 直接写入 Codex 配置以挂载 MCP server sansheng_court');
  const configPath = mountInCodexConfig(codex.path);
  verifyRegistration(codex.path);

  console.log('[install] 自检已安装的 MCP server');
  const tools = await selfTest();
  const receipt = {
    ok: true, version: VERSION, installed_at: new Date().toISOString(),
    codex_home: CODEX_HOME, install_dir: DEST, server: join(DEST, 'codex', 'server.mjs'),
    codex_bin: codex.path, codex_version: codex.version, config: configPath,
    registered_as: 'sansheng_court', tools, manifest: join(DEST, 'install-manifest.json'), skill,
  };
  writeFileSync(join(DEST, 'install-receipt.json'), `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify(receipt, null, 2));
}

main().catch((error) => { console.error(`[install] 失败：${error?.stack ?? error}`); process.exitCode = 1; });
