/**
 * 安装随 Sansheng-Coding 发布的 Codex 技能。
 * 只管理 $CODEX_HOME/skills 下带 Sansheng-Coding 标记的技能目录。
 */
import { createHash } from 'node:crypto';
import {
  lstatSync, mkdirSync, readFileSync, statSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';

export const CODEX_SKILL_OWNER = 'sansheng-court-codex';
export const CODEX_SKILL_NAME = 'sansheng-coding';
export const CODEX_SKILL_RELATIVE_PATH = join('codex', 'skills', CODEX_SKILL_NAME, 'SKILL.md');

const OWNERSHIP_FILE = '.sansheng-managed.json';

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function assertSkill(content, sourceFile) {
  const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u);
  const hasName = frontmatter && /^(?:name):\s*sansheng-coding\s*$/mu.test(frontmatter[1]);
  const hasDescription = frontmatter && /^(?:description):\s*\S.+$/mu.test(frontmatter[1]);
  if (!hasName || !hasDescription) {
    throw new Error(`技能源文件缺少 name=${CODEX_SKILL_NAME} 或 description：${sourceFile}`);
  }
}

function lstatIfExists(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function statIfExists(path) {
  try {
    return statSync(path);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

function readOwnedMarker(markerFile, targetDir) {
  const markerInfo = lstatIfExists(markerFile);
  if (!markerInfo || !markerInfo.isFile() || markerInfo.isSymbolicLink()) {
    throw new Error(`拒绝覆盖不由 Sansheng-Coding 管理的同名技能：${targetDir}`);
  }
  try {
    const marker = JSON.parse(readFileSync(markerFile, 'utf8'));
    if (marker.managed_by !== CODEX_SKILL_OWNER) {
      throw new Error('ownership changed');
    }
    return marker;
  } catch {
    throw new Error(`拒绝覆盖不由 Sansheng-Coding 管理的同名技能：${targetDir}`);
  }
}

/**
 * 只读校验技能源、目标类型、所有权及冲突。安装器在触碰旧运行目录前调用它。
 */
export function preflightCodexSkillInstall({ sourceRoot, codexHome }) {
  if (!sourceRoot || !codexHome) throw new Error('安装技能需要 sourceRoot 和 codexHome');
  const sourceFile = resolve(sourceRoot, CODEX_SKILL_RELATIVE_PATH);
  const sourceInfo = lstatIfExists(sourceFile);
  if (!sourceInfo) throw new Error(`找不到已复制的技能：${sourceFile}`);
  if (!sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
    throw new Error(`技能源文件必须是普通文件：${sourceFile}`);
  }
  const content = readFileSync(sourceFile, 'utf8');
  assertSkill(content, sourceFile);

  const homeRoot = resolve(codexHome);
  const homeInfo = statIfExists(homeRoot);
  if (homeInfo && !homeInfo.isDirectory()) {
    throw new Error(`CODEX_HOME 不是目录：${homeRoot}`);
  }
  const skillsDir = join(homeRoot, 'skills');
  const skillsInfo = statIfExists(skillsDir);
  if (skillsInfo && !skillsInfo.isDirectory()) {
    throw new Error(`Codex 技能目录不是目录：${skillsDir}`);
  }

  const targetDir = join(skillsDir, CODEX_SKILL_NAME);
  const targetFile = join(targetDir, 'SKILL.md');
  const markerFile = join(targetDir, OWNERSHIP_FILE);
  const targetInfo = lstatIfExists(targetDir);
  if (targetInfo) {
    if (!targetInfo.isDirectory() || targetInfo.isSymbolicLink()) {
      throw new Error(`同名技能目标不是普通目录：${targetDir}`);
    }
    readOwnedMarker(markerFile, targetDir);
    const targetFileInfo = lstatIfExists(targetFile);
    if (targetFileInfo && (!targetFileInfo.isFile() || targetFileInfo.isSymbolicLink())) {
      throw new Error(`受管技能文件不是普通文件：${targetFile}`);
    }
  }

  return { sourceFile, targetDir, targetFile, markerFile, content, digest: sha256(content) };
}

/**
 * 把已复制到 sourceRoot 的技能装到 Codex 的发现目录。
 * 同名目录没有本程序标记时拒绝接管，防止覆盖用户自己的技能。
 */
export function installCodexSkill({ sourceRoot, codexHome }) {
  const plan = preflightCodexSkillInstall({ sourceRoot, codexHome });
  mkdirSync(plan.targetDir, { recursive: true });
  writeFileSync(plan.targetFile, plan.content, 'utf8');
  writeFileSync(plan.markerFile, `${JSON.stringify({
    managed_by: CODEX_SKILL_OWNER,
    source: plan.sourceFile,
    sha256: plan.digest,
  }, null, 2)}\n`, 'utf8');

  return { path: plan.targetFile, marker: plan.markerFile, sha256: plan.digest };
}
