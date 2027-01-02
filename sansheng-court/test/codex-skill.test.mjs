import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CODEX_SKILL_NAME, CODEX_SKILL_OWNER, CODEX_SKILL_RELATIVE_PATH, installCodexSkill,
} from '../codex/skill-install.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const courtRoot = dirname(here);
const projectRoot = dirname(courtRoot);
const tempBase = join(here, '.tmp');
mkdirSync(tempBase, { recursive: true });
const root = mkdtempSync(join(tempBase, 'skill-'));
const sourceRoot = join(root, 'installed-runtime');
const codexHome = join(root, 'codex-home');
const sourceFile = join(sourceRoot, CODEX_SKILL_RELATIVE_PATH);
const targetDir = join(codexHome, 'skills', CODEX_SKILL_NAME);
const publishedSkill = join(courtRoot, CODEX_SKILL_RELATIVE_PATH);

const skill = (description) => `---\nname: sansheng-coding\ndescription: ${description}\n---\n\n正文\n`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

let passed = 0;
async function test(name, body) {
  await body();
  passed += 1;
  console.log(`  ✔ ${name}`);
}

function snapshotTree(directory) {
  const files = new Map();
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.set(relative(directory, full).replaceAll('\\', '/'), readFileSync(full));
      else throw new Error(`测试快照遇到非普通文件：${full}`);
    }
  };
  walk(directory);
  return files;
}

function assertTreeUnchanged(before, directory) {
  const after = snapshotTree(directory);
  assert.deepEqual([...after.keys()], [...before.keys()]);
  for (const [name, bytes] of before) {
    assert.equal(Buffer.compare(after.get(name), bytes), 0, `${name} 必须逐字节不变`);
  }
}

function createFakeCodex(directory) {
  mkdirSync(directory, { recursive: true });
  const script = join(directory, 'fake-codex.mjs');
  writeFileSync(script, `
const args = process.argv.slice(2);
if (args[0] === '--version') process.stdout.write('codex-cli fake-1.0.0\\n');
else process.stdout.write('sansheng_court fake registration\\n');
`, 'utf8');
  if (process.platform === 'win32') {
    const wrapper = join(directory, 'codex.cmd');
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, 'utf8');
    return wrapper;
  }
  const wrapper = join(directory, 'codex');
  writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, 'utf8');
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function runInstaller(home, codexBin) {
  return spawnSync(process.execPath, [join(courtRoot, 'install.mjs')], {
    cwd: projectRoot,
    env: { ...process.env, CODEX_HOME: home, SANSHENG_CODEX_BIN: codexBin },
    encoding: 'utf8', windowsHide: true, timeout: 30_000,
  });
}

function selfTestInstalled(dest) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(dest, 'codex', 'server.mjs')], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
      env: { ...process.env, SANSHENG_INSTALL_ROOT: dest },
    });
    let buffer = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`已安装 MCP server 自检超时：${stderr}`));
    }, 10_000);
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString();
      for (;;) {
        const at = buffer.indexOf('\n');
        if (at < 0) break;
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1) {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })}\n`);
        }
        if (message.id === 2) {
          clearTimeout(timer);
          child.kill();
          const names = message.result?.tools?.map((item) => item.name) ?? [];
          resolve(names);
        }
      }
    });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'skill-installer-test', version: '1' } },
    })}\n`);
  });
}

try {
  mkdirSync(dirname(sourceFile), { recursive: true });
  writeFileSync(sourceFile, skill('首次安装'), 'utf8');

  await test('安装到 Codex 技能发现目录并记录所有者与 SHA-256', () => {
    const result = installCodexSkill({ sourceRoot, codexHome });
    assert.equal(result.path, join(targetDir, 'SKILL.md'));
    assert.equal(result.marker, join(targetDir, '.sansheng-managed.json'));
    assert.equal(readFileSync(result.path, 'utf8'), skill('首次安装'));
    const marker = JSON.parse(readFileSync(result.marker, 'utf8'));
    assert.equal(marker.managed_by, CODEX_SKILL_OWNER);
    assert.equal(marker.sha256, result.sha256);
  });

  await test('重复安装只更新本程序管理的技能', () => {
    const previous = JSON.parse(readFileSync(join(targetDir, '.sansheng-managed.json'), 'utf8')).sha256;
    writeFileSync(sourceFile, skill('更新后的说明'), 'utf8');
    const result = installCodexSkill({ sourceRoot, codexHome });
    assert.equal(readFileSync(result.path, 'utf8'), skill('更新后的说明'));
    assert.notEqual(result.sha256, previous);
    assert.equal(JSON.parse(readFileSync(result.marker, 'utf8')).sha256, result.sha256);
  });

  await test('同名用户技能不被覆盖', () => {
    rmSync(targetDir, { recursive: true, force: true });
    mkdirSync(targetDir, { recursive: true });
    const userFile = join(targetDir, 'SKILL.md');
    writeFileSync(userFile, '用户自己的技能\n', 'utf8');
    assert.throws(
      () => installCodexSkill({ sourceRoot, codexHome }),
      /拒绝覆盖不由 Sansheng-Coding 管理/u,
    );
    assert.equal(readFileSync(userFile, 'utf8'), '用户自己的技能\n');
  });

  await test('技能名错误时不落盘', () => {
    writeFileSync(sourceFile, '---\nname: another-skill\ndescription: 错误名称\n---\n', 'utf8');
    rmSync(targetDir, { recursive: true, force: true });
    assert.throws(() => installCodexSkill({ sourceRoot, codexHome }), /缺少 name=sansheng-coding/u);
    assert.equal(existsSync(targetDir), false);
  });

  await test('真实安装流程发布技能、写入清单与回执并保留旧安装冲突前状态', async () => {
    const integrationHome = join(root, 'integration-home');
    mkdirSync(integrationHome, { recursive: true });
    const fakeCodex = createFakeCodex(join(root, 'fake-codex'));
    const first = runInstaller(integrationHome, fakeCodex);
    assert.equal(first.status, 0, `首次安装失败：${first.stderr || first.stdout}`);

    const dest = join(integrationHome, 'sansheng-court-codex');
    const installedSkill = join(integrationHome, 'skills', CODEX_SKILL_NAME, 'SKILL.md');
    const marker = join(integrationHome, 'skills', CODEX_SKILL_NAME, '.sansheng-managed.json');
    const publishedBytes = readFileSync(publishedSkill);
    const expectedSha = sha256(publishedBytes);
    assert.equal(Buffer.compare(readFileSync(installedSkill), publishedBytes), 0, '发布技能必须逐字节复制');
    assert.equal(sha256(readFileSync(installedSkill)), expectedSha);
    assert.equal(JSON.parse(readFileSync(marker, 'utf8')).sha256, expectedSha);

    const manifestPath = join(dest, 'install-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const skillKey = Object.keys(manifest.files)
      .find((key) => key.replaceAll('\\', '/') === CODEX_SKILL_RELATIVE_PATH.replaceAll('\\', '/'));
    assert.ok(skillKey, '安装清单必须列出发布技能');
    assert.equal(manifest.files[skillKey], expectedSha);

    const receiptPath = join(dest, 'install-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    assert.deepEqual(receipt.skill, { path: installedSkill, marker, sha256: expectedSha });
    assert.equal(receipt.tools.length, 9);

    const rootReadme = readFileSync(join(projectRoot, 'README.md'), 'utf8');
    const codexReadme = readFileSync(join(courtRoot, 'README.codex.md'), 'utf8');
    for (const document of [rootReadme, codexReadme]) {
      assert.match(document, /\$sansheng-coding/u);
      assert.match(document, /skill\.path/u);
      assert.match(document, /skill\.marker/u);
      assert.match(document, /skill\.sha256/u);
      assert.match(document, /拒绝覆盖|同名冲突/u);
    }
    assert.match(rootReadme, /skills\\sansheng-coding|skills\/sansheng-coding/u);
    assert.match(codexReadme, /skills\\sansheng-coding|skills\/sansheng-coding/u);

    const oldDest = snapshotTree(dest);
    const oldConfig = readFileSync(join(integrationHome, 'config.toml'));
    const oldManifest = readFileSync(manifestPath);
    const oldReceipt = readFileSync(receiptPath);
    const userSkillDir = join(integrationHome, 'skills', CODEX_SKILL_NAME);
    rmSync(userSkillDir, { recursive: true, force: true });
    mkdirSync(userSkillDir, { recursive: true });
    const userSkill = Buffer.from('用户自建同名技能，安装器不得覆盖\n', 'utf8');
    writeFileSync(join(userSkillDir, 'SKILL.md'), userSkill);

    const second = runInstaller(integrationHome, fakeCodex);
    assert.notEqual(second.status, 0, '同名冲突必须使安装器非零退出');
    assert.match(second.stderr, /拒绝覆盖不由 Sansheng-Coding 管理/u);
    assertTreeUnchanged(oldDest, dest);
    assert.equal(Buffer.compare(readFileSync(join(integrationHome, 'config.toml')), oldConfig), 0);
    assert.equal(Buffer.compare(readFileSync(manifestPath), oldManifest), 0);
    assert.equal(Buffer.compare(readFileSync(receiptPath), oldReceipt), 0);
    assert.equal(Buffer.compare(readFileSync(join(userSkillDir, 'SKILL.md')), userSkill), 0);

    const oldTools = await selfTestInstalled(dest);
    assert.equal(oldTools.length, 9, '失败后旧安装必须仍可完成 MCP 工具自检');
  });

  console.log(`Codex skill installer: ${passed}/${passed} passed`);
} finally {
  try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* temp only */ }
  try {
    if (readdirSync(tempBase).length === 0) rmSync(tempBase, { recursive: true, force: true });
  } catch { /* temp only */ }
}
