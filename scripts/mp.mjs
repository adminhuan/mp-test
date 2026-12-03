#!/usr/bin/env node
/**
 * mp - 微信小程序测试 CLI
 *
 * 使用微信开发者工具服务端口开窗，并按项目运行自动化测试。
 *
 * Usage:
 *   mp start [项目路径]           自动搜索产物路径并打开精简窗口
 *   mp stop                      关闭项目窗口
 *   mp connect                   检查连接状态
 *   mp status                    查看当前项目与连接状态
 *   mp logs [lines]              查看最近日志
 *   mp console [seconds]         监听微信开发者工具控制台
 *   mp pages                     列出项目中所有页面路径
 *   mp test <page>               快速测试（跳转+日志+截图）
 *   mp test-all [page]           完整测试（系统信息+页面+元素+存储+日志+截图）
 *   mp diagnose [page]           全面诊断（注入拦截器捕获所有运行时错误）
 *   mp screenshot [filename]     截图
 *   mp snapshot <page>           跳转到页面并获取元素+数据快照
 *   mp <mp-test命令> [args...]   透传给 mp-test
 */

import { execFileSync, spawn, spawnSync } from 'child_process';
import { chmodSync, closeSync, existsSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync, unlinkSync, appendFileSync, mkdirSync } from 'fs';
import { basename, dirname, isAbsolute, join, resolve } from 'path';
import { createHash, randomBytes } from 'crypto';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { buildGrepCommand, outputHasIssue, redactText, redactValue, sanitizeUrl, secureWriteFile } from './mp-utils.mjs';
import { findRegisteredSession, projectKey } from './mp-session-utils.mjs';
import { ensureProjectRegistered, startupFailureMessage } from './mp-start-utils.mjs';
import { normalizeMiniProgramRoute, readProjectIdentity, runtimeAppidMatches } from './mp-project-utils.mjs';
import { compareRegistrySnapshot, getRegistryCompatibility, projectArgumentPolicy, readContractBaseline, readToolRegistry } from './wechatide-contract.mjs';

const require = createRequire(import.meta.url);
const automator = require(process.env.MP_AUTOMATOR_MODULE || 'miniprogram-automator');
const JSON5 = require('json5');
const { callOfficial, createOfficialAutomation, isChannelError } = require('./mp-official-automation.cjs');
const { MP_SCHEMA_VERSION, MP_TOOL_VERSION } = require('./mp-diagnostic-utils.cjs');
const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const MP_TEST_SCRIPT = process.env.MP_TEST_SCRIPT || join(SCRIPT_DIR, 'mp-test.cjs');

const DEVTOOLS_CLI = process.env.MP_DEVTOOLS_CLI || '/Applications/wechatwebdevtools.app/Contents/MacOS/cli';

// Nightly 开发版可能启动卡死、模拟器长时间无响应、AppID 需要手动刷新才显示，
// 自动更新也可能报 file not exist。识别发布通道有助于排查这些工具问题。
function detectDevtoolsChannel() {
  const pkgPath = DEVTOOLS_CLI.replace(/\/Contents\/MacOS\/cli$/, '/Contents/Resources/app.asar.unpacked/package.json');
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
    const title = String(pkg.window?.title || '');
    const channel = /nightly/i.test(title) ? 'Nightly' : (/\brc\b/i.test(title) ? 'RC' : 'Stable');
    return { channel, version: pkg.version || '?', title };
  } catch { return null; }
}
const DEFAULT_PORT = 9420;
const DEFAULT_IDE_PORT = 23572;
const CONNECT_TIMEOUT_MS = Number(process.env.MP_CONNECT_TIMEOUT_MS || 5000);
const INITIAL_CONNECT_ROUNDS = Number(process.env.MP_INITIAL_CONNECT_ROUNDS || 10);
const COLD_CONNECT_ROUNDS = Number(process.env.MP_COLD_CONNECT_ROUNDS || 30);
const SCREENSHOT_DIR = process.env.MP_SCREENSHOT_DIR || '/tmp/mp-screenshots';
const ARTIFACT_DIR = process.env.MP_ARTIFACT_DIR || '/tmp/mp-inspect';
const KEEP_SCREENSHOT = process.env.MP_KEEP_SCREENSHOT === '1';
const STATE_DIR = process.env.MP_STATE_DIR || process.env.HOME || '/tmp';
const SESSION_FILE = join(STATE_DIR, '.mp-session.json');
const SESSIONS_DIR = join(STATE_DIR, '.mp-sessions');
const LOG_FILE = join(STATE_DIR, '.mp.log');
// 安装目录里的 skill.yaml 可能滞后，以官方 CLI 返回的 skillVersion 为准。
// 缓存 CLI 自报的版本供后续调用使用，官方升版后可以自动跟随。
const WECHATIDE_VERSION_CACHE = join(STATE_DIR, '.mp-wechatide-version');
// 发版账本：记住每个项目上次发到哪个版本，供 --bump 确定性递增（不存真实 appid，只存指纹）
const UPLOAD_LEDGER_FILE = join(STATE_DIR, '.mp-upload-history.json');
// 上传证据：保存开发者 CLI 的 info-output 与脱敏后的执行摘要，避免只凭退出码误报成功。
const UPLOAD_EVIDENCE_DIR = process.env.MP_UPLOAD_EVIDENCE_DIR || join(STATE_DIR, '.mp-upload-evidence');
// 官方升级时改名会让旧工具名失效。mp doctor --diff 用快照报告这类变更。
const TOOLS_SNAPSHOT_FILE = join(STATE_DIR, '.mp-wechatide-tools-snapshot.json');
const PROJECT_COMMANDS = new Set([
  'navigate', 'relaunch', 'switchtab', 'back', 'tap', 'longpress', 'input', 'element', 'elements',
  'data', 'storage', 'eval', 'info', 'screenshot', 'test', 'test-all', 'snapshot', 'diagnose', 'inspect',
  'run-all', 'navcheck', 'diagnose-action', 'console', 'connect', 'status', 'pagestack', 'setdata',
  'scrollto', 'callwx', 'watch', 'window', 'device', 'dark', 'popup', 'stop', 'size',
]);
let explicitSession = null;
let pinnedSession;

function withMpSchema(result) {
  return { schemaVersion: MP_SCHEMA_VERSION, toolVersion: MP_TOOL_VERSION, ...result };
}

function ensureRuntimeDirectories() {
  for (const dir of [SCREENSHOT_DIR, ARTIFACT_DIR, SESSIONS_DIR, UPLOAD_EVIDENCE_DIR]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
}

function writeLog(level, message, extra = {}) {
  appendFileSync(LOG_FILE, JSON.stringify(redactValue({ ts: new Date().toISOString(), level, message, ...extra })) + '\n', { mode: 0o600 });
  chmodSync(LOG_FILE, 0o600);
}

function projectSessionFile(targetDir) {
  return join(SESSIONS_DIR, projectKey(targetDir) + '.json');
}

// 保存 session：既写"当前活动项目"(SESSION_FILE，兼容所有 loadSession)，也写该项目的独立文件
function saveSession(session) {
  const withTs = { ...session, ts: Date.now() };
  if (session.targetDir) writeSessionFile(projectSessionFile(session.targetDir), withTs);
  writeSessionFile(SESSION_FILE, withTs);
}

function writeSessionFile(filepath, session) {
  const tmp = `${filepath}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try {
    secureWriteFile(tmp, JSON.stringify(session));
    renameSync(tmp, filepath);
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp);
  }
}

function loadSession() {
  return explicitSession || (pinnedSession === undefined ? readCurrentSession() : pinnedSession);
}

function readCurrentSession() {
  if (!existsSync(SESSION_FILE)) return null;
  try {
    return JSON.parse(readFileSync(SESSION_FILE, 'utf-8'));
  } catch {
    return null;
  }
}

function loadProjectSession(targetDir) {
  const f = projectSessionFile(targetDir);
  if (existsSync(f)) {
    try { return JSON.parse(readFileSync(f, 'utf-8')); } catch {}
  }
  return listProjectSessions().find((session) => session.targetDir === targetDir) || null;
}

// 列出所有已登记的项目 session（用于 mp list / 并行管理）
function listProjectSessions() {
  try {
    const sessions = readdirSync(SESSIONS_DIR)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try { return JSON.parse(readFileSync(join(SESSIONS_DIR, f), 'utf-8')); } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
    const seen = new Set();
    return sessions.filter((session) => {
      const key = session.targetDir || session.projectRoot || JSON.stringify(session);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  } catch {
    return [];
  }
}

// 把某项目设为"当前活动项目"（切换后续命令默认操作的对象）
function setCurrentProject(targetDir) {
  const s = loadProjectSession(targetDir);
  if (s) { writeSessionFile(SESSION_FILE, s); return s; }
  return null;
}

// 删除 session：传 targetDir 只删该项目（并在它是当前项目时清掉 current）；不传则删 current
function clearSession(targetDir) {
  if (targetDir) {
    for (const filename of readdirSync(SESSIONS_DIR).filter((item) => item.endsWith('.json'))) {
      const filepath = join(SESSIONS_DIR, filename);
      try {
        const session = JSON.parse(readFileSync(filepath, 'utf-8'));
        if (session.targetDir === targetDir) unlinkSync(filepath);
      } catch {}
    }
    const cur = readCurrentSession();
    if (cur?.targetDir === targetDir && existsSync(SESSION_FILE)) {
      const next = listProjectSessions().find((session) => !session.invalidReason);
      if (next) writeSessionFile(SESSION_FILE, next);
      else unlinkSync(SESSION_FILE);
    }
    return;
  }
  if (existsSync(SESSION_FILE)) unlinkSync(SESSION_FILE);
}

// 清空所有项目 session（--force / stop --all 用）
function clearAllSessions() {
  if (existsSync(SESSION_FILE)) unlinkSync(SESSION_FILE);
  try {
    for (const f of readdirSync(SESSIONS_DIR)) {
      if (f.endsWith('.json')) unlinkSync(join(SESSIONS_DIR, f));
    }
  } catch {}
}

function invalidateAllSessions(reason) {
  const invalidatedAt = Date.now();
  for (const session of listProjectSessions()) {
    if (!session?.targetDir) continue;
    const invalidated = {
      ...session,
      wsEndpoint: null,
      autoPort: null,
      invalidatedAt,
      invalidReason: reason,
      ts: invalidatedAt,
    };
    secureWriteFile(projectSessionFile(session.targetDir), JSON.stringify(invalidated));
  }
  if (existsSync(SESSION_FILE)) unlinkSync(SESSION_FILE);
}

function run(file, args = [], opts = {}) {
  if (!Array.isArray(args)) throw new TypeError('run args 必须是数组');
  try {
    return execFileSync(file, args.map(String), { encoding: 'utf-8', timeout: opts.timeout || 15000, ...opts }).trim();
  } catch (e) {
    if (opts.silent) return null;
    throw e;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function stripAnsi(text = '') {
  return String(text).replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1B\\))/g, '');
}

function redactUploadOutput(text = '') {
  return redactText(String(text)).replace(/\bwx[0-9a-f]{16}\b/gi, 'wx****************');
}

function hasFlag(args = [], flag) {
  return args.includes(flag);
}

function getFlagValue(args = [], flag, fallback = '') {
  const prefix = `${flag}=`;
  const match = args.find((item) => String(item || '').startsWith(prefix));
  if (match) return match.slice(prefix.length);
  const index = args.indexOf(flag);
  if (index >= 0 && args[index + 1] && !String(args[index + 1]).startsWith('--')) {
    return args[index + 1];
  }
  return fallback;
}

function getNumberFlagValue(args = [], flag, fallback) {
  const raw = getFlagValue(args, flag, '');
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function formatAny(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function sanitizeName(value, fallback = 'current') {
  const name = String(value || fallback)
    .replace(/^\/+/, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return name || fallback;
}

function createArtifactDir(prefix) {
  const dir = join(ARTIFACT_DIR, `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

// ─── 官方 wechatide 能力透传 ───
// mp 自身强在诊断（run-all/diagnose/inspect），编译/预览/上传/云由官方 skill 提供；
// 这里把它们接进 mp，用同一个 --project（mp-weixin 产物目录）透传给 wechatide，避免重写。
const WECHATIDE_BIN = process.env.MP_WECHATIDE_BIN || 'wechatide';
const WECHATIDE_CLIENT = process.env.MP_WECHATIDE_CLIENT || 'Codex';
const WECHATIDE_SKILL_DIR = process.env.MP_WECHATIDE_SKILL_DIR || '/Applications/wechatwebdevtools.app/Contents/Resources/app.asar.unpacked/wechatide-skill';
const WECHATIDE_BASELINE_FILE = process.env.MP_WECHATIDE_BASELINE_FILE || join(SCRIPT_DIR, '..', 'references', 'wechatide-contract-baseline.json');
let wechatidePreflightComplete = false;

function wechatideAvailable() {
  return Boolean(run('/usr/bin/which', [WECHATIDE_BIN], { silent: true }));
}

function parseWechatideJson(raw = '') {
  const start = String(raw).indexOf('{');
  if (start < 0) return null;
  try { return JSON.parse(String(raw).slice(start)); } catch { return null; }
}

function getWechatideCompatibility() {
  const installedVersion = installedWechatideVersion();
  const version = installedVersion || knownWechatideVersion() || null;
  const versionSource = installedVersion ? 'skill_metadata' : version ? 'cached_cli' : 'unknown';
  return getRegistryCompatibility({
    skillDir: WECHATIDE_SKILL_DIR, baselineFile: WECHATIDE_BASELINE_FILE, version, versionSource,
  });
}

// 取本次要声明的 skill 版本：优先用上次从官方 CLI 学到的权威值，其次读 skill.yaml（可能落后）
function knownWechatideVersion() {
  try {
    const cached = readFileSync(WECHATIDE_VERSION_CACHE, 'utf-8').trim();
    if (/^\d+\.\d+\.\d+$/.test(cached)) return cached;
  } catch {}
  return installedWechatideVersion();
}

function installedWechatideVersion() {
  for (const name of ['SKILL.md', 'skill.yaml']) {
    const file = join(WECHATIDE_SKILL_DIR, name);
    try {
      const raw = readFileSync(file, 'utf8');
      const version = (name === 'SKILL.md' ? raw.split('---')[1] : raw)?.match(/^version:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1];
      if (version) return version;
    } catch {}
  }
  return '';
}

function runWechatideStatus(version) {
  const checkArgs = ['-c', WECHATIDE_CLIENT, '-t', 'check_wechatide_status'];
  if (version) checkArgs.push('--skill-version', version);
  let status;
  try {
    status = parseWechatideJson(run(WECHATIDE_BIN, checkArgs, { timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (error) {
    status = parseWechatideJson(error.stdout);
    if (!status) throw new Error(error.code === 'ENOENT' ? '找不到 wechatide 命令' : '无法连接开发者工具服务端口');
  }
  return { status, result: status?.result || status };
}

function ensureWechatideReady() {
  if (wechatidePreflightComplete) return;
  let { status, result } = runWechatideStatus(knownWechatideVersion());

  // 官方 CLI 自报的 skillVersion 才是权威（skill.yaml 常落后一版）。发现自己声明的版本不一致时，
  // 用权威值重试一次并缓存 → 版本关系变 equal，忠告消失；官方以后升版也自动跟随，无需改 mp。
  const authoritative = result?.skillVersion || status?.skillVersion || '';
  const relation = result?.versionRelation || status?.versionRelation || '';
  if (authoritative && relation && relation !== 'equal') {
    try { writeFileSync(WECHATIDE_VERSION_CACHE, authoritative, { mode: 0o600 }); } catch {}
    const retry = runWechatideStatus(authoritative);
    if (retry.status && retry.status.ok !== false) ({ status, result } = retry);
  } else if (authoritative) {
    try { writeFileSync(WECHATIDE_VERSION_CACHE, authoritative, { mode: 0o600 }); } catch {}
  }

  if (!status || status.ok === false || result?.success === false) throw new Error(status?.message || '微信开发者工具状态检查失败');
  if (result?.loginExpired) throw new Error('微信开发者工具登录已过期，请登录后重试');
  // 0.3.0 起 openid 挪到 result.loginUser.openid（旧版在顶层 openid）；两种都认
  const openid = result?.loginUser?.openid || result?.openid || status.loginUser?.openid || status.openid;
  if (!openid) throw new Error('微信开发者工具尚未登录，未获取到 openid');
  // 到这里官方已返回 ok+登录态：剩余 warning 属忠告（如版本提示），只提示不阻断——
  // 否则官方一升版就把所有命令打死，而那跟小程序本身对错无关。
  const warning = result?.warning || status.warning;
  if (warning) console.error(`提示（不影响执行）: ${warning}`);
  wechatidePreflightComplete = true;
}

// 解析 wechatide --project 需要的 DevTools 项目目录：
// 显式传入 → 走 resolveTargetDir 归一到 mp-weixin 产物目录；否则用当前活动 session 的 targetDir
function resolveDevtoolsProject(explicit) {
  if (explicit) {
    const registered = findRegisteredSession(listProjectSessions(), explicit);
    try { return resolveTargetDir(resolve(explicit)).targetDir || registered?.targetDir || resolve(explicit); }
    catch { return registered?.targetDir || resolve(explicit); }
  }
  const s = loadSession();
  return s && s.targetDir ? s.targetDir : null;
}

function assertValidProjectAppid(project) {
  readProjectIdentity(project);
}

// 只拦截可以确定无法正常发版或访问的问题，例如产物引用本机地址、缺少 AppID 或启动页。
// 其他配置风险提示人工核对，例如开发专用 .env 中的本机地址。
const LOCAL_ADDR_RE = /\b(127\.0\.0\.1|localhost|0\.0\.0\.0|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/;
const SENSITIVE_UPLOAD_KEY_RE = /token|secret|password|passwd|pwd|key/i;

function redactUploadAddress(value) {
  return value
    .replace(/(\b[a-z][a-z\d+.-]*:\/\/)[^/?#\s"'`]+@/gi, '$1<redacted>@')
    .replace(/([?&])([^?&=#\s"'`]+)=([^&#\s"'`]*)/g, (match, separator, key) => (
      SENSITIVE_UPLOAD_KEY_RE.test(key) ? `${separator}${key}=<redacted>` : match
    ));
}

function collectProductJsFiles(dir, acc = [], depth = 0) {
  if (depth > 6 || acc.length > 4000) return acc;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === 'miniprogram_npm') continue;
      collectProductJsFiles(p, acc, depth + 1);
    } else if (e.name.endsWith('.js') || e.name.endsWith('.json')) {
      acc.push(p);
    }
  }
  return acc;
}

function preflightUpload(project) {
  const blockers = [];
  const warnings = [];

  // 1) appid：空 / 游客 / 占位符都不能发版
  let appid = '';
  try {
    const cfg = JSON5.parse(readFileSync(join(project, 'project.config.json'), 'utf8'));
    appid = String(cfg.appid || '');
  } catch { blockers.push('读不到 project.config.json，无法确认 appid'); }
  if (!appid) blockers.push('project.config.json 的 appid 为空');
  else if (/^touristappid$/i.test(appid)) blockers.push('appid 是 touristappid（游客身份），不能发版');
  else if (!/^wx[0-9a-f]{16}$/i.test(appid)) warnings.push(`appid 格式不像正式小程序 appid（${appid.slice(0, 4)}***）`);

  // 2) 启动页必须真实存在（避免体验码打开即白屏）
  try {
    const app = JSON5.parse(readFileSync(join(project, 'app.json'), 'utf8'));
    const first = Array.isArray(app.pages) ? app.pages[0] : '';
    if (!first) blockers.push('app.json 没有 pages，无法确定启动页');
    else if (!existsSync(join(project, `${first}.wxml`)) && !existsSync(join(project, `${first}.js`))) {
      blockers.push(`启动页在产物中不存在: ${first}`);
    }
  } catch { blockers.push('读不到 app.json'); }

  // 3) 产物里的 API 地址：本机/内网地址一律拦截（发出去别人必然连不上）
  const hits = [];
  const files = collectProductJsFiles(project);
  // 产物正在重新编译时目录会被清空/重写，这时扫不到东西会假装"通过"——挡掉这种空扫
  if (files.length < 3) {
    blockers.push(`产物目录看起来不完整（只扫到 ${files.length} 个 js/json 文件），可能正在重新编译。等编译完成再发版`);
  }
  for (const f of files) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    if (!LOCAL_ADDR_RE.test(text)) continue;
    const filename = f.slice(project.length + 1);
    for (const line of text.split('\n')) {
      const m = line.match(new RegExp(`https?://[^"'\`\\s)]*${LOCAL_ADDR_RE.source.slice(2, -2)}[^"'\`\\s)]*`));
      if (m) {
        const key = line.slice(0, m.index).match(/\b([\w$]+)["']?\s*[:=]\s*["'`]?\s*$/)?.[1];
        const address = SENSITIVE_UPLOAD_KEY_RE.test(key || '') ? '<redacted>' : redactUploadAddress(m[0]);
        hits.push(`${filename}: ${address}`);
        break;
      }
      if (LOCAL_ADDR_RE.test(line) && /base|api|url|host|端点|请求/i.test(line)) {
        // 压缩产物的同一行可能混有密钥配置，此时只报命中的主机地址。
        const snippet = SENSITIVE_UPLOAD_KEY_RE.test(line)
          ? line.match(LOCAL_ADDR_RE)[0]
          : redactUploadAddress(line.trim()).slice(0, 90);
        hits.push(`${filename}: ${snippet}`);
        break;
      }
    }
    if (hits.length >= 6) break;
  }
  if (hits.length) {
    blockers.push(`产物里存在本机/内网地址（发出去别人连不上）：\n      ${hits.join('\n      ')}`);
  }

  // 4) 上传的是 dev 产物：能发，但通常应发 build 产物
  if (/dist\/dev\/mp-weixin\/?$/.test(project)) {
    warnings.push('上传的是 dist/dev 开发产物（未压缩、可能带调试配置），确认这就是你要发的');
  }

  // .env 是接口地址的源头。产物扫描只看编译进去的字面量，修改 .env 后未重新编译时，
  // 产物仍会使用旧地址。两处都要核对，才能发现源码和产物各自的配置问题。
  const env = checkEnvUrls(project);
  blockers.push(...env.blockers);
  warnings.push(...env.warnings);

  return { blockers, warnings, appid, envFiles: env.files };
}

// 找仓库根：.env 常在兄弟目录（后端/、管理端/），只沿产物目录向上找会全部漏掉。
function findRepoRoot(project) {
  let dir = project;
  for (let i = 0; i < 8; i += 1) {
    if (!dir || dir === '/') break;
    if (existsSync(join(dir, '.git'))) return dir;
    dir = dirname(dir);
  }
  return null;
}

// 从仓库根整棵扫 .env*（含后端/管理端等兄弟目录）。.example 是模板不算。
function collectEnvFiles(project) {
  const root = findRepoRoot(project) || project;
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || found.length > 40) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (/^(node_modules|\.git|dist|build|coverage|unpackage|miniprogram_npm)$/.test(e.name)) continue;
        walk(join(dir, e.name), depth + 1);
      } else if (/^\.env(\..+)?$/.test(e.name) && !/\.example$/.test(e.name)) {
        found.push(join(dir, e.name));
      }
    }
  };
  walk(root, 0);
  return found;
}

// 核对 .env 里的接口地址是不是线上的：本机/内网一律拦截，http:// 提醒（小程序线上要求 https）。
function checkEnvUrls(project) {
  const blockers = [];
  const warnings = [];
  const files = collectEnvFiles(project);
  if (!files.length) {
    warnings.push('没扫到 .env 文件，无法自动核对接口地址——请人工确认小程序连的是线上域名而不是本地');
    return { blockers, warnings, files };
  }
  const localHits = [];   // 小程序自己会用到的（拦截）
  const otherHits = [];   // 后端/管理端的（只提醒人工确认，本地后端配 localhost 是正常的）
  const devHits = [];     // 小程序自己的开发专用 .env（只在 dev 编译时读，build 产物不读）
  const httpHits = [];
  // dist/dev 产物是 dev 模式编出来的，这时 .env.development 才是它的地址来源
  const isDevProduct = /[\\/]dist[\\/]dev[\\/]/.test(`${project}/`);
  for (const f of files) {
    let text;
    try { text = readFileSync(f, 'utf8'); } catch { continue; }
    // 该 .env 是否管着这个小程序：它所在目录是产物目录的祖先才算
    const ownsProject = project.startsWith(dirname(f));
    const devOnly = /^\.env\.(development|dev)(\.local)?$/.test(basename(f));
    for (const raw of text.split('\n')) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const m = line.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (!m) continue;
      const [, key, value] = m;
      // DB_HOST/REDIS_HOST 这类是服务端内部地址，本来就该是 localhost，不参与判定
      if (/^(DB|MYSQL|REDIS|MONGO|PG|POSTGRES|SMTP|MAIL)_/i.test(key)) continue;
      if (!/URL|HOST|API|BASE|DOMAIN|ENDPOINT|ORIGIN/i.test(key) || !value) continue;
      const shownValue = SENSITIVE_UPLOAD_KEY_RE.test(key) ? '<redacted>' : redactUploadAddress(value).slice(0, 60);
      const where = `${f.replace(process.env.HOME || '~', '~')}: ${key}=${shownValue}`;
      if (LOCAL_ADDR_RE.test(value)) {
        if (!ownsProject) otherHits.push(where);
        else if (devOnly && !isDevProduct) devHits.push(where);
        else localHits.push(where);
      }
      else if (/^http:\/\//i.test(value)) httpHits.push(where);
    }
  }
  if (localHits.length) {
    blockers.push(`.env 里小程序要用的接口地址还是本机/内网，不是线上（体验版发出去必然连不上）：\n      ${localHits.join('\n      ')}`);
  }
  if (devHits.length) {
    warnings.push(`开发专用 .env 里是本机地址（只在本地开发时读，build 产物不读，不拦截；产物里的地址已单独核对）：\n      ${devHits.join('\n      ')}`);
  }
  if (otherHits.length) {
    warnings.push(`其它 .env 里有本机地址（后端本地开发正常，但请确认小程序连的是线上）：\n      ${otherHits.join('\n      ')}`);
  }
  if (httpHits.length) {
    warnings.push(`.env 里有 http:// 地址（小程序线上要求 https，体验版会请求失败）：\n      ${httpHits.join('\n      ')}`);
  }
  return { blockers, warnings, files };
}

// ── 发版记账：记住每个项目上次发到哪个版本 ──
// --bump 按账本中上次上传的版本递增，避免在没有版本基线时临时编一个日期式版本号。
function loadUploadLedger() {
  let raw;
  try { raw = JSON.parse(readFileSync(UPLOAD_LEDGER_FILE, 'utf8')); } catch { return {}; }
  // 迁移旧账本：早期按产物路径记，导致同一小程序的 dev/build 被当成两个项目。
  // 这里按 appid 指纹归并（路径还在且能读出 appid 时），同一 appid 保留最新一条。
  let migrated = false;
  for (const [key, rec] of Object.entries(raw)) {
    if (key.startsWith('appid:') || !rec || typeof rec !== 'object') continue;
    let fp;
    try { fp = readProjectIdentity(key).fingerprint; } catch { continue; }   // 路径已删/读不到就原样留着
    const target = `appid:${fp}`;
    if (!raw[target] || String(raw[target].at || '') < String(rec.at || '')) {
      raw[target] = { ...rec, project: rec.project || key };
    }
    delete raw[key];
    migrated = true;
  }
  if (migrated) saveUploadLedger(raw);
  return raw;
}

function saveUploadLedger(ledger) {
  try { writeFileSync(UPLOAD_LEDGER_FILE, JSON.stringify(ledger, null, 2), { mode: 0o600 }); } catch {}
}

function bumpVersion(prev, kind) {
  const m = String(prev || '').match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return null;
  let [major, minor, patch] = m.slice(1).map(Number);
  if (kind === 'major') { major += 1; minor = 0; patch = 0; }
  else if (kind === 'minor') { minor += 1; patch = 0; }
  else { patch += 1; }
  return `${major}.${minor}.${patch}`;
}

// 比较 主.次.修订：a>b 返回 1，相等 0，a<b -1
function compareVersion(a, b) {
  const pa = String(a).split('.').map(Number);
  const pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function makeUploadEvidencePaths(identity, version) {
  const stamp = `${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const safeVersion = String(version).replace(/[^0-9.]/g, '_');
  const base = `${stamp}-${identity.fingerprint}-v${safeVersion}`;
  return {
    infoPath: join(UPLOAD_EVIDENCE_DIR, `${base}-info.json`),
    auditPath: join(UPLOAD_EVIDENCE_DIR, `${base}-audit.json`),
  };
}

function parseUploadInfo(infoPath) {
  if (!existsSync(infoPath)) {
    throw new Error(`开发者 CLI 未生成 --info-output 结果文件: ${infoPath}`);
  }
  let info;
  try {
    info = JSON.parse(readFileSync(infoPath, 'utf8'));
  } catch (error) {
    throw new Error(`开发者 CLI 的 info-output 不是有效 JSON: ${error.message}`);
  }
  if (info === null || typeof info !== 'object') {
    throw new Error('开发者 CLI 的 info-output 不是 JSON 对象或数组');
  }
  try { chmodSync(infoPath, 0o600); } catch {}
  return info;
}

function reportedUploadAppids(output, info) {
  const reported = new Set();
  const labeled = String(output).matchAll(/(?:^|\b)(?:app\s*id|appid|小程序\s*appid)\s*[:=]\s*["']?(wx[0-9a-f]{16})\b/gim);
  for (const match of labeled) reported.add(match[1].toLowerCase());
  if (info && !Array.isArray(info)) {
    for (const key of ['appid', 'appId', 'miniProgramAppid', 'miniProgramAppId', 'targetAppid', 'targetAppId']) {
      const value = info[key];
      if (/^wx[0-9a-f]{16}$/i.test(String(value || ''))) reported.add(String(value).toLowerCase());
    }
  }
  return [...reported];
}

function verifyCliUploadResult({ project, identity, stdout, stderr, infoPath }) {
  const output = stripAnsi(`${stdout}\n${stderr}`).replace(/\r/g, '\n');
  const completed = /(?:^|\n)\s*(?:[✔√✓]\s*)?(?:upload(?: project)? success|upload|上传成功)\s*(?:\n|$)/im.test(output);
  if (!completed) {
    throw new Error('开发者 CLI 未输出明确的上传完成信号');
  }

  const info = parseUploadInfo(infoPath);
  const reportedAppids = reportedUploadAppids(output, info);
  if (reportedAppids.some((appid) => appid !== identity.appid.toLowerCase())) {
    throw new Error('开发者 CLI 报告的目标 AppID 与产物 project.config.json 不一致');
  }

  const identityAfter = readProjectIdentity(project);
  if (identityAfter.fingerprint !== identity.fingerprint) {
    throw new Error('上传期间产物 AppID 发生变化，无法确认上传目标');
  }

  return { info, reportedAppids, completed };
}

function saveUploadAudit(auditPath, data) {
  secureWriteFile(auditPath, JSON.stringify(redactValue(data), null, 2));
}

function isVerifiedUploadRecord(record) {
  if (!record?.evidence || !existsSync(record.evidence)) return false;
  try {
    const audit = JSON.parse(readFileSync(record.evidence, 'utf8'));
    return audit?.status === 'verified' && audit?.version === record.version;
  } catch {
    return false;
  }
}

// 官方 wechatide upload 经 MCP 调用时会弹出客户端授权框。
// mp upload 和 mp ide upload 改走开发者工具的 cli upload，绕开该入口并直接上传开发版本。
function doCliUpload(args) {
  const explicitProject = getFlagValue(args, '--project') || getFlagValue(args, '-p');
  const project = resolveDevtoolsProject(explicitProject);
  if (!project) {
    console.error('ERROR: 无法确定项目目录。先 mp start <项目路径>，或传 --project <mp-weixin 产物目录>');
    process.exit(1);
  }
  // 发版会直接上传到微信服务器。当前会话可能已经切换到别的项目，
  // 因此应显式传 --project。只有用 --yes 确认目标后才可沿用当前会话。
  if (!explicitProject && !hasFlag(args, '--last') && !hasFlag(args, '--yes')) {
    let name = '';
    try { name = String(JSON5.parse(readFileSync(join(project, 'project.config.json'), 'utf8')).projectname || ''); } catch {}
    console.error('ERROR: 未指定 --project，发版目标来自当前 session，可能不是你要发的项目。');
    console.error(`  当前 session 项目: ${project}`);
    if (name) console.error(`  项目名: ${name}`);
    console.error('\n确认无误后二选一：');
    console.error(`  mp upload --project ${project} ...   # 显式指定（推荐）`);
    console.error('  mp upload --yes ...                   # 确认就用当前 session 项目');
    process.exit(1);
  }
  const ledger = loadUploadLedger();
  // 账本只存 AppID 指纹。同一小程序的 dist/dev 和 dist/build 路径不同，
  // 按路径记账会导致换一个产物目录后查不到上次上传记录。
  let ledgerKey = project;
  try { ledgerKey = `appid:${readProjectIdentity(project).fingerprint}`; } catch {}
  const record = ledger[ledgerKey] || ledger[project];   // 兼容按路径记的旧账本
  const recordVerified = isVerifiedUploadRecord(record);

  // mp upload --last：只查上次发了什么，不发版
  if (hasFlag(args, '--last')) {
    if (!record) {
      console.log('该小程序还没有用 mp 上传过开发版本');
    } else if (!recordVerified) {
      console.log(`历史本地记录（未经上传证据校验）: v${record.version}  ${record.at}`);
      console.log('  该记录不能证明微信公众平台已收到代码，请以公众平台「版本管理」为准。');
    } else {
      console.log(`上次已校验上传: v${record.version}  ${record.at}\n  说明: ${record.desc}${record.project ? `\n  从: ${record.project}` : ''}\n  证据: ${record.evidence}`);
    }
    return;
  }

  if (hasFlag(args, '--file-size')) printProjectSize(project);

  // 显式指定的版本号优先于 --bump，两者都必须符合主版本.次版本.修订号格式。
  let version = getFlagValue(args, '--version') || getFlagValue(args, '--upload-version') || getFlagValue(args, '-v');
  const bump = getFlagValue(args, '--bump', hasFlag(args, '--bump') ? 'patch' : '');
  if (!version && bump) {
    if (!record) {
      console.error('ERROR: 该项目没有上传记录，--bump 无从递增。首次上传请显式指定，如 --version 1.0.0');
      process.exit(1);
    }
    if (!recordVerified) console.error('提示：递增基线来自旧版 mp 的未校验记录，请确认版本号是否符合预期。');
    version = bumpVersion(record.version, bump);
    if (!version) {
      console.error(`ERROR: 上次版本号 "${record.version}" 不是 主.次.修订 格式，无法递增。请显式指定 --version`);
      process.exit(1);
    }
    console.log(`版本号递增(${bump}): ${record.version} → ${version}`);
  }
  if (!version) {
    console.error('用法: mp upload --version <版本号> [--desc "<说明>"] [--project <mp-weixin 产物目录>]');
    console.error('     mp upload --bump patch --desc "<说明>"   # 在上次版本上自动 +1');
    console.error('     mp upload --last                          # 查上次发的版本');
    if (record) console.error(`\n该项目上次发版: v${record.version}（${record.at}）`);
    process.exit(1);
  }
  // 限制每段为 0 至 999 且禁止前导零，以拒绝日期式版本。
  // 仅检查三段数字会把年.月.日也判为合法。
  if (!/^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.test(version)) {
    console.error(`ERROR: 版本号必须是 主.次.修订 三段数字、每段 0-999 且无前导零（如 1.0.1），拿到的是 "${version}"。`);
    console.error('       禁止日期式版本（年月日或年.月.日）、v 前缀、-beta 后缀。');
    process.exit(1);
  }
  if (record && record.version === version) {
    if (recordVerified) {
      console.error(`ERROR: 版本号 ${version} 与上次已校验上传相同（${record.at}）。请用 --bump patch 递增，或显式指定新版本号。`);
      process.exit(1);
    }
    console.error(`提示：版本号 ${version} 只存在于旧版 mp 的未校验记录中，可重新上传并校验。`);
  }

  // 开发者 CLI 即使报上传成功，微信公众平台也可能隐藏版本号不高于线上版本的开发版本。
  // 例如线上为 2.3.1 时，应使用更高的版本号。账本也用于避免低于上次上传的版本号。
  const onlineFlag = getFlagValue(args, '--online-version');
  if (onlineFlag && onlineFlag !== 'none' && !/^\d+\.\d+\.\d+$/.test(onlineFlag)) {
    console.error(`ERROR: --online-version 要写线上版本号（如 2.3.1），全新小程序没有线上版本写 none，拿到的是 "${onlineFlag}"`);
    process.exit(1);
  }
  const onlineVersion = onlineFlag || record?.onlineVersion;
  if (!onlineVersion) {
    console.error('ERROR: 不知道这个小程序的线上版本号。微信后台不显示比线上版本号小的开发版本，CLI 却照样报上传成功。');
    console.error('  先到公众平台「管理 → 版本管理」看「线上版本」的版本号，再加 --online-version <线上版本号> 重试；');
    console.error('  全新小程序还没有线上版本就加 --online-version none。之后会记进账本，不用每次都写。');
    process.exit(1);
  }
  if (onlineVersion !== 'none' && compareVersion(version, onlineVersion) <= 0) {
    console.error(`ERROR: 版本号 ${version} 不大于线上版本 ${onlineVersion}，上传后公众平台「版本管理」里看不到。请用大于 ${onlineVersion} 的版本号。`);
    process.exit(1);
  }
  if (record?.version && /^\d+\.\d+\.\d+$/.test(record.version) && compareVersion(version, record.version) < 0) {
    console.error(`ERROR: 版本号 ${version} 小于上次上传的 ${record.version}，请用更大的版本号（可 --bump patch）。`);
    process.exit(1);
  }

  const desc = getFlagValue(args, '--desc') || getFlagValue(args, '-d') || `mp upload ${version}`;
  let identity;
  try {
    assertValidProjectAppid(project);
    identity = readProjectIdentity(project);
  } catch (e) {
    console.error(`ERROR: ${e.message}`);
    process.exit(1);
  }

  // 在调用开发者 CLI 之前核对源码和产物，避免上传后才发现配置错误。
  if (!hasFlag(args, '--skip-check')) {
    const { blockers, warnings, envFiles } = preflightUpload(project);
    // 列出检查范围，便于确认各端的 .env 是否都被扫描到。
    if (envFiles?.length) {
      console.log(`已核对 .env（${envFiles.length} 个）: ${envFiles.map((f) => f.replace(process.env.HOME || '~', '~')).join(', ')}`);
    }
    for (const w of warnings) console.log(`  警告：${w}`);
    if (blockers.length) {
      console.error('\n发版前置检查未通过，已阻止上传：');
      for (const b of blockers) console.error(`  • ${b}`);
      console.error('\n修好后重试。确认无误要强行发版：加 --skip-check');
      process.exit(1);
    }
    console.log('发版前置检查: 通过（含 .env 接口地址核对）');
  } else {
    console.log('警告：已跳过发版前置检查(--skip-check)');
  }

  const evidence = makeUploadEvidencePaths(identity, version);
  console.log(`上传开发版本（开发者 CLI，免确认）: v${version} --project ${project}`);
  const cliArgs = [
    'upload', '-v', String(version), '-d', String(desc),
    '--project', project,
    '--info-output', evidence.infoPath,
    '--lang', 'en',
  ];
  let cliStdout = '';
  let cliStderr = '';
  try {
    const uploadTimeout = Math.max(60, getNumberFlagValue(args, '--timeout', 600)) * 1000; // 默认 10 分钟：冷启动服务+大包上传，5 分钟常不够
    const cliResult = spawnSync(DEVTOOLS_CLI, cliArgs, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: uploadTimeout,
    });
    cliStdout = String(cliResult.stdout || '');
    cliStderr = String(cliResult.stderr || '');
    if (cliResult.error) {
      cliResult.error.stdout = cliStdout;
      cliResult.error.stderr = cliStderr;
      cliResult.error.status = cliResult.status;
      throw cliResult.error;
    }
    if (cliResult.status !== 0) {
      const error = new Error(`开发者 CLI 退出码 ${cliResult.status}`);
      error.status = cliResult.status;
      error.stdout = cliStdout;
      error.stderr = cliStderr;
      throw error;
    }
    if (cliStdout) process.stdout.write(cliStdout);
    if (cliStderr) process.stderr.write(cliStderr);
    const verified = verifyCliUploadResult({ project, identity, stdout: cliStdout, stderr: cliStderr, infoPath: evidence.infoPath });
    saveUploadAudit(evidence.auditPath, {
      schemaVersion: '1.0',
      status: 'verified',
      version,
      desc,
      project,
      appidFingerprint: identity.fingerprint,
      reportedAppidCount: verified.reportedAppids.length,
      completionSignal: verified.completed,
      infoOutput: evidence.infoPath,
      cliOutput: redactUploadOutput(`${cliStdout}\n${cliStderr}`),
      at: new Date().toISOString(),
    });
    console.log(`\n开发版本上传成功并完成本地证据校验: v${version}`);
    console.log(`上传证据: ${evidence.auditPath}`);
    console.log('下一步：到微信公众平台「版本管理」中确认该开发版本，并将它选为体验版。');
    ledger[ledgerKey] = {
      version,
      desc,
      project,
      onlineVersion,
      evidence: evidence.auditPath,
      at: new Date().toISOString().slice(0, 16).replace('T', ' '),
    };
    saveUploadLedger(ledger);
  } catch (e) {
    cliStdout = cliStdout || String(e?.stdout || '');
    cliStderr = cliStderr || String(e?.stderr || '');
    if (e?.stdout) process.stdout.write(String(e.stdout));
    if (e?.stderr) process.stderr.write(String(e.stderr));
    try {
      saveUploadAudit(evidence.auditPath, {
        schemaVersion: '1.0',
        status: 'unverified',
        version,
        desc,
        project,
        appidFingerprint: identity.fingerprint,
        infoOutput: evidence.infoPath,
        cliOutput: redactUploadOutput(`${cliStdout}\n${cliStderr}`),
        error: String(e?.message || e),
        at: new Date().toISOString(),
      });
    } catch {}
    const timedOut = e?.code === 'ETIMEDOUT' || /ETIMEDOUT|timed out/i.test(String(e?.message || ''));
    const verificationFailed = e?.status === undefined && !timedOut;
    console.error(verificationFailed
      ? `\n开发版本上传结果验证失败：${e.message}`
      : `\n开发版本上传${timedOut ? '超时' : '失败'}（退出码 ${e.status ?? '?'}）。`);
    console.error(`本次证据: ${evidence.auditPath}`);
    // cli upload 会启动无界面的 Electron 服务。上传超时退出后，它可能继续占用服务端口。
    // 后续重试会连到残留服务并再次卡住，因此失败后尝试回收它并等待端口释放。
    const ideePort = detectRunningIdePort() || DEFAULT_IDE_PORT;
    if (isPortInUse(ideePort)) {
      console.error(`清理本次上传拉起的 CLI 服务（端口 ${ideePort}）...`);
      try { run(DEVTOOLS_CLI, ['quit', '--port', String(ideePort)], { silent: true, timeout: 30000 }); } catch {}
      const deadline = Date.now() + 15000;
      while (isPortInUse(ideePort) && Date.now() < deadline) sleepSync(500);
      console.error(isPortInUse(ideePort)
        ? `  警告：端口仍被占用，请手动执行: ${DEVTOOLS_CLI} quit --port ${ideePort}`
        : '  已释放，可以直接重试上传');
    }
    if (verificationFailed) {
      console.error('未写入发版账本，也不会再把本次结果报告为上传成功。');
    } else if (timedOut) {
      console.error('超时排查：确认开发者工具已登录；产物过大或需冷启动服务时会更慢，可加 --timeout <秒> 放宽。');
    } else {
      console.error('若提示 token，去 开发者工具→设置→安全设置 开启并配置 CLI 密钥。');
    }
    process.exitCode = 1;
  }
}

// ── 官方工具参数表：调用前本地校验必填项，省得靠"记得先查文档" ──
function getToolSchema(toolId) {
  try {
    const reg = JSON.parse(readFileSync(join(WECHATIDE_SKILL_DIR, 'wechatide-tools', 'references', 'tools.yaml'), 'utf8'));
    return (Array.isArray(reg.tools) ? reg.tools : []).find((t) => String(t.id) === String(toolId)) || null;
  } catch { return null; }
}

const toKebab = (s) => String(s).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

function formatToolSchema(tool) {
  const schema = tool?.inputSchema || {};
  const lines = [`工具: ${tool.id}${tool.name ? `（${tool.name}）` : ''}`];
  if (tool.summary) lines.push(`说明: ${tool.summary}`);
  lines.push('参数:');
  for (const [k, v] of Object.entries(schema)) {
    const flag = `--${toKebab(k)}`;
    const req = v?.required ? '必填' : '可选';
    const en = Array.isArray(v?.enum) ? `  取值: ${v.enum.join(' | ')}` : '';
    const desc = v?.description ? `  ${v.description}` : '';
    lines.push(`  ${flag.padEnd(22)} ${req}${en}${desc}`);
  }
  return lines.join('\n');
}

// 返回缺失的必填参数（project 由 mp 自动补，不算）
function missingRequiredArgs(tool, passArgs) {
  const schema = tool?.inputSchema || {};
  const given = new Set();
  for (const a of passArgs) {
    const m = String(a).match(/^--([^=]+)/);
    if (m) given.add(m[1]);
  }
  return Object.entries(schema)
    .filter(([k, v]) => v?.required && k !== 'project')
    .filter(([k]) => !given.has(toKebab(k)) && !given.has(k))
    .map(([k]) => `--${toKebab(k)}`);
}

// ── 开发期设置自动勾选：「不校验合法域名、web-view、TLS 版本以及 HTTPS 证书」──
// 即 setting.urlCheck=false。没勾时后端域名没备案/走 http 的请求会被开发者工具拦掉，
// 小程序加载不全 → wx.getAccountInfoSync() 拿不到东西 → 看起来就是"appid 不显示、一直报错"。
// 产物目录每次编译都会重生成，所以源码 manifest.json 也要一起固化，否则重编译又丢。
// 官方 project-config skill 明确规定：「关合法域名校验」属于本机开发偏好，
// 要写 project.private.config.json（private 同名字段优先级高于 project.config.json）。
// 写进共享的 project.config.json 会被 private 覆盖 → 界面上那个勾还是不生效。
function setUrlCheckInPrivateConfig(targetDir) {
  const file = join(targetDir, 'project.private.config.json');
  let cfg = {};
  if (existsSync(file)) {
    try { cfg = JSON5.parse(readFileSync(file, 'utf8')); } catch { return { changed: false, error: 'project.private.config.json 解析失败' }; }
  }
  cfg.setting = cfg.setting || {};
  if (cfg.setting.urlCheck === false) return { changed: false };
  cfg.setting.urlCheck = false;
  writeFileSync(file, JSON.stringify(cfg, null, 2));   // 合并写回，保留其余字段
  return { changed: true, created: !existsSync(file) };
}

function setUrlCheckInProductConfig(targetDir) {
  const file = join(targetDir, 'project.config.json');
  if (!existsSync(file)) return null;
  let cfg;
  try { cfg = JSON5.parse(readFileSync(file, 'utf8')); } catch { return null; }
  cfg.setting = cfg.setting || {};
  if (cfg.setting.urlCheck === false) return { changed: false, file };
  cfg.setting.urlCheck = false;
  // 产物里的 project.config.json 是编译生成的（无注释），可以整体重写
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return { changed: true, file };
}

// 从产物目录向上找 uniapp 源码 manifest.json（dist/dev/mp-weixin → 项目根）
function findSourceManifest(targetDir) {
  let dir = targetDir;
  for (let i = 0; i < 6; i += 1) {
    dir = dirname(dir);
    if (!dir || dir === '/') break;
    const f = join(dir, 'manifest.json');
    if (existsSync(f) && isUniManifest(f)) return f;
  }
  return null;
}

// 源码 manifest 的 mp-weixin.appid 为空时，uni-app 重新编译会退回 touristappid 游客模式。
// 即使现有产物有效，也可能在下次编译后出现 AppID 不显示、基础库下拉为空或模拟器卡死。
function warnIfSourceAppidMissing(targetDir) {
  const manifest = findSourceManifest(targetDir);
  if (!manifest) return;
  let j;
  try { j = JSON5.parse(readFileSync(manifest, 'utf-8')); } catch { return; }
  const appid = String((j['mp-weixin'] && j['mp-weixin'].appid) || '').trim();
  if (!appid || appid === 'touristappid') {
    console.error('警告：源码 manifest 未配微信 appid（mp-weixin.appid 为空）——下次重新编译会退成 touristappid（游客模式），');
    console.error('    游客模式可能导致 AppID 不显示、基础库下拉为空或模拟器卡死。');
    console.error(`    请在 HBuilderX 的 manifest.json → 微信小程序配置 填 appid，或直接改该文件 mp-weixin.appid：`);
    console.error(`    ${manifest}\n`);
  }
}

function setUrlCheckInManifest(manifestPath) {
  const raw = readFileSync(manifestPath, 'utf8');
  let j;
  try { j = JSON5.parse(raw); } catch { return { ok: false, error: 'manifest.json 解析失败' }; }
  const cur = j['mp-weixin'] && j['mp-weixin'].setting ? j['mp-weixin'].setting.urlCheck : undefined;
  if (cur === false) return { ok: true, changed: false };

  // manifest.json 常带 HBuilderX 写的注释，不能整体 JSON 重写——只做定点替换
  let next;
  if (cur !== undefined) {
    next = raw.replace(/("urlCheck"\s*:\s*)(true|false)/, '$1false');
  } else if (/"mp-weixin"\s*:\s*\{[\s\S]*?"setting"\s*:\s*\{/.test(raw)) {
    next = raw.replace(/("mp-weixin"\s*:\s*\{[\s\S]*?"setting"\s*:\s*\{)/, '$1\n                "urlCheck" : false,');
  } else if (/"mp-weixin"\s*:\s*\{/.test(raw)) {
    next = raw.replace(/("mp-weixin"\s*:\s*\{)/, '$1\n            "setting" : { "urlCheck" : false },');
  } else {
    return { ok: false, error: 'manifest.json 里没有 mp-weixin 段，跳过' };
  }
  // 写回前必须能解析且值确实生效，否则宁可不动用户源码
  try {
    const check = JSON5.parse(next);
    if (check['mp-weixin']?.setting?.urlCheck !== false) return { ok: false, error: '改写后未生效，已放弃' };
  } catch { return { ok: false, error: '改写会破坏 manifest.json 结构，已放弃' }; }
  writeFileSync(manifestPath, next);
  return { ok: true, changed: true };
}

function ensureDevUrlCheck(targetDir) {
  const out = [];
  // ① private 才是这个开关的生效位置（官方规定），必须先写它
  const priv = setUrlCheckInPrivateConfig(targetDir);
  if (priv?.changed) out.push('已勾选「不校验合法域名/TLS/HTTPS 证书」(project.private.config.json)');
  else if (priv?.error) out.push(`private 配置未写入: ${priv.error}`);
  // ② 共享配置也补上，作为 private 丢失时的兜底
  const prod = setUrlCheckInProductConfig(targetDir);
  if (prod?.changed) out.push('同步到 project.config.json（兜底）');
  // ③ 源码 manifest 固化：产物每次编译都重生成，不固化下次又丢
  const manifest = findSourceManifest(targetDir);
  if (manifest) {
    const r = setUrlCheckInManifest(manifest);
    if (r.changed) out.push('已固化到源码 manifest.json（重新编译也不会丢）');
    else if (!r.ok) out.push(`源码 manifest.json 未固化: ${r.error}——重新编译后可能需要再勾一次`);
  }
  if (out.length) out.push('注意: 项目窗口已打开时该设置需要重开项目（mp window close 后再 mp start）');
  return out;
}

// ── DCloud AppID（uni-app 应用标识 __UNI__）自动归一 ──
// 背景：manifest.json 顶层 appid（如 __UNI__XXXXXXX）是 DCloud 云服务标识，和 mp-weixin.appid（微信小程序 appid）是两码事。
// 真实值只能在 HBuilderX 登录后点「重新获取」向 DCloud 领——CLI/脚本领不到。但只要项目不用 uniCloud/uni统计/热更新，
// 它对微信小程序毫无作用，只需「每项目唯一 + 稳定不变 + 格式合法」。故从项目自身身份（微信 appid）确定性哈希生成，
// 满足 自动/不写死/不再乱变，且无需 DCloud 登录。
function deriveDcloudAppid(seed) {
  const hash = createHash('sha1').update(String(seed)).digest('hex').slice(0, 7).toUpperCase();
  return `__UNI__${hash}`; // 形如 __UNI__XXXXXXX，与 DCloud 真实格式一致
}

function isUniManifest(p) {
  try {
    const j = JSON5.parse(readFileSync(p, 'utf8'));
    return !!(j['mp-weixin'] || j['app-plus'] || j.h5 || j.vueVersion
      || (typeof j.appid === 'string' && j.appid.startsWith('__UNI__')));
  } catch { return false; }
}

// 从起点定位 uniapp 源码的 manifest.json（排除 node_modules/unpackage/dist/build）
function findUniManifest(startRaw) {
  const start = resolve(startRaw || process.cwd());
  if (existsSync(start) && statSync(start).isFile()) {
    return basename(start) === 'manifest.json' ? [start] : [];
  }
  const skip = new Set(['node_modules', 'unpackage', 'dist', 'build', '.git', '.hbuilderx']);
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (!skip.has(e.name)) walk(join(dir, e.name), depth + 1); }
      else if (e.name === 'manifest.json') found.push(join(dir, e.name));
    }
  };
  if (existsSync(start) && statSync(start).isDirectory()) walk(start, 0);
  return found;
}

// 精准替换顶层 appid 的值，保留注释与格式（不做 JSON 重写）
function normalizeDcloudAppid(manifestPath, opts = {}) {
  const raw = readFileSync(manifestPath, 'utf8');
  let j;
  try { j = JSON5.parse(raw); } catch (e) { return { ok: false, error: `manifest.json 解析失败: ${e.message}` }; }
  const wx = (j['mp-weixin'] && j['mp-weixin'].appid) ? String(j['mp-weixin'].appid) : '';
  const name = j.name ? String(j.name) : '';
  const seedSource = wx ? 'mp-weixin.appid' : (name ? 'name' : 'folder');
  const seed = wx || name || basename(dirname(manifestPath));
  const newId = deriveDcloudAppid(seed);
  const current = j.appid ? String(j.appid) : '';
  const info = { ok: true, manifestPath, id: newId, from: current, seed, seedSource };
  if (current === newId) return { ...info, changed: false };

  let next;
  const firstMatch = raw.match(/"appid"\s*:\s*"([^"]*)"/);
  if (j.appid === undefined || !firstMatch) {
    // 顶层没有 appid → 在 name 后（或开头大括号后）插入
    if (/"name"\s*:\s*"[^"]*"\s*,?/.test(raw)) {
      next = raw.replace(/("name"\s*:\s*"[^"]*")\s*,?/, `$1,\n    "appid" : "${newId}",`);
    } else {
      next = raw.replace(/^(\s*\{)/, `$1\n    "appid" : "${newId}",`);
    }
  } else if (/^wx/i.test(firstMatch[1])) {
    return { ok: false, error: '第一个 appid 看起来是微信 appid，manifest 结构异常，已跳过（未修改）' };
  } else {
    next = raw.replace(/"appid"\s*:\s*"[^"]*"/, `"appid" : "${newId}"`); // 无 /g，只换第一个（顶层）
  }
  if (opts.dryRun) return { ...info, changed: true, dryRun: true };
  writeFileSync(manifestPath, next);
  return { ...info, changed: true };
}

// 透传调用官方 wechatide 工具；passArgs 里的 --project 会被抽出并归一，其余参数原样转发（不臆造参数）
function buildWechatideArgs(tool, passArgs = [], opts = {}) {
  const schema = getToolSchema(tool);
  if (!schema) throw new Error(`没有这个工具: ${tool}（用 mp tools 查当前工具名）`);
  const policy = projectArgumentPolicy(schema, passArgs, opts.noProject);
  if (policy === 'none') return ['-c', WECHATIDE_CLIENT, '-t', tool, ...passArgs.map(String)];
  const explicitProject = getFlagValue(passArgs, '--project', '');
  const rest = [];
  for (let i = 0; i < passArgs.length; i++) {
    const arg = String(passArgs[i]);
    if (arg === '--project') { i++; continue; }
    if (!arg.startsWith('--project=')) rest.push(passArgs[i]);
  }
  const project = resolveDevtoolsProject(explicitProject);
  if (!project && policy === 'required') {
    throw new Error('无法确定项目目录（先 mp start 或传 --project）');
  }
  return ['-c', WECHATIDE_CLIENT, '-t', tool,
    ...(project ? ['--project', project] : []), ...rest.map(String)];
}

function runWechatide(tool, passArgs = [], opts = {}) {
  if (!wechatideAvailable()) {
    console.error('ERROR: 未找到 wechatide 命令（编译/预览/上传/云由官方微信开发者工具 skill 提供）');
    console.error('请先安装最新版微信开发者工具，或设置 MP_WECHATIDE_BIN 指向其路径');
    process.exit(1);
  }
  ensureWechatideReady();
  const commandArgs = buildWechatideArgs(tool, passArgs, opts);
  console.log(`调用 wechatide: ${tool}`);
  try {
    const out = run(WECHATIDE_BIN, commandArgs, { timeout: opts.timeout || 180000 });
    if (out) console.log(out);
  } catch (e) {
    console.error(`ERROR: wechatide 调用失败: ${e.message}`);
    if (e.stdout) console.error(String(e.stdout).trim());
    if (e.stderr) console.error(String(e.stderr).trim());
    console.error('提示: 首次调用需在弹窗中授权；若提示服务端口关闭，请到 开发者工具→设置→安全设置 打开服务端口');
    process.exit(1);
  }
}

// 取第一个位置参数（跳过带值 flag 及其值），用于 devconsole/devnetwork 从混合参数里取过滤词
function firstPositional(args = [], valueFlags = new Set()) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a.startsWith('--')) { if (valueFlags.has(a)) i += 1; continue; }
    return args[i];
  }
  return '';
}

// 走服务端口(23572)调 wechatide 并捕获解析 JSON（不打印，供 verify/devconsole 程序化使用）。
// 借鉴官方：这条通道不依赖自动化 WebSocket，环境里自动化卡死时它照样能用。
function callWechatideJson(tool, passArgs = [], opts = {}) {
  if (!wechatideAvailable()) return { ok: false, error: 'wechatide 命令不存在' };
  let commandArgs;
  try {
    commandArgs = buildWechatideArgs(tool, passArgs, opts);
    ensureWechatideReady();
  } catch (error) { return { ok: false, error: error.message }; }
  let raw = '';
  try {
    raw = run(WECHATIDE_BIN, commandArgs, { timeout: opts.timeout || 120000 }) || '';
  } catch (e) {
    raw = (e.stdout ? String(e.stdout) : '') || e.message || '';
  }
  return parseWechatideJson(raw) || { ok: false, error: '返回非 JSON 或解析失败', raw };
}

// 从 wechatide 返回里取 { status, taskId }（异步任务返回 status:pending + taskId）
function extractTask(res) {
  const r = (res && res.result != null) ? res.result : res;
  const status = (r && r.status) || (res && res.status);
  const taskId = (r && r.taskId) || (res && res.taskId);
  return { status, taskId };
}

// 自动轮询异步任务到终态（success/failed/cancelled/expired）或超时。
// 官方对 upload/preview 等默认「不轮询、让用户去确认」；mp 这里替用户自动等到完成，省去手动确认摩擦。
function pollWechatideTask(taskId, opts = {}) {
  const maxTries = opts.maxTries || 12;   // 12 次 × 5s = 最长 ~60s
  const intervalSec = opts.intervalSec || 5;
  for (let i = 0; i < maxTries; i += 1) {
    run('sleep', [String(intervalSec)], { silent: true });
    const res = callWechatideJson('polling_task_result', ['--task-id', taskId], { noProject: true, timeout: 30000 });
    const { status } = extractTask(res);
    console.log(`  轮询[${i + 1}/${maxTries}] status=${status || '?'}`);
    if (status && status !== 'pending') return { status, res };
  }
  return { status: 'pending', timedOut: true };
}

// 从产物 app.json 读取所有页面路径（不带扩展名，相对 miniprogramRoot）
function readArtifactPages(project) {
  try {
    const appJson = JSON.parse(readFileSync(join(project, 'app.json'), 'utf-8'));
    const pages = Array.isArray(appJson.pages) ? [...appJson.pages] : [];
    for (const sub of (appJson.subPackages || appJson.subpackages || [])) {
      const root = sub && sub.root ? String(sub.root).replace(/\/$/, '') + '/' : '';
      for (const p of (sub && sub.pages) || []) pages.push(root + p);
    }
    return pages;
  } catch {
    return [];
  }
}

// 判断 compile_wxml/wxss 返回是否表示编译有错（保守：只认明确的错误信号，避免误报）
function compileHasError(res) {
  if (!res) return true;
  if (res.ok === false) return true;
  const r = res.result != null ? res.result : res;
  if (r && typeof r === 'object') {
    if (Array.isArray(r.errors) && r.errors.length) return true;
    if (r.error || r.errMsg) return true;
    if (r.success === false) return true;
  }
  return false;
}

// 把 get_simulator_console / get_simulator_network 的返回清理成人类可读（去重、省略长堆栈）
function printDevBuffer(res, label) {
  if (!res || res.ok === false) {
    console.error(`ERROR: 读取${label}失败: ${(res && (res.message || res.error)) || '未知'}`);
    if (res && res.raw) console.error(String(res.raw).slice(0, 300));
    process.exit(1);
  }
  const raw = res.result != null ? res.result : '';
  const lines = String(raw).split('\n').map((s) => s.trim()).filter((s) => s && s !== '--');
  if (!lines.length) { console.log(`(${label}无匹配内容)`); return; }
  const seen = new Set();
  let n = 0;
  for (const ln of lines) {
    let text = ln;
    try { const arr = JSON.parse(ln); if (Array.isArray(arr)) text = arr.map((x) => String(x)).join(' '); } catch { /* 原样 */ }
    const head = text.replace(/\\n/g, '\n').split('\n')[0].trim().slice(0, 240);
    if (!head || seen.has(head)) continue;
    seen.add(head);
    console.log(`  ${head}`);
    n += 1;
  }
  console.log(`\n共 ${n} 条${label}记录（已去重、省略堆栈）`);
}

function writeJsonFile(filepath, data) {
  secureWriteFile(filepath, JSON.stringify(redactValue(data), null, 2));
}

function writeTextFile(filepath, data) {
  secureWriteFile(filepath, redactText(data));
}

function normalizeMpConsoleEvent(event = {}) {
  const level = event.level || event.type || event.method || 'log';
  const args = Array.isArray(event.args)
    ? event.args
    : Array.isArray(event.message)
      ? event.message
      : event.message !== undefined
        ? [event.message]
        : [];
  return {
    ts: new Date().toISOString(),
    level,
    text: redactText(event.text || args.map(formatAny).join(' ') || event.message || ''),
    args: redactValue(args),
    url: sanitizeUrl(event.url || event.source || ''),
    lineNumber: event.lineNumber ?? event.line ?? null,
    columnNumber: event.columnNumber ?? event.column ?? null,
    raw: redactValue(event),
  };
}

function normalizeMpExceptionEvent(event = {}) {
  return {
    ts: new Date().toISOString(),
    level: 'exception',
    text: redactText(event.message || event.text || formatAny(event)),
    args: [],
    url: sanitizeUrl(event.url || event.source || ''),
    lineNumber: event.lineNumber ?? event.line ?? null,
    columnNumber: event.columnNumber ?? event.column ?? null,
    stack: redactText(event.stack || ''),
    raw: redactValue(event),
  };
}

function formatMpConsoleLine(item = {}) {
  const loc = item.url ? ` (${item.url}:${item.lineNumber ?? 0}:${item.columnNumber ?? 0})` : '';
  const argsText = Array.isArray(item.args) && item.args.length > 0
    ? ` args=${item.args.map(formatAny).join(' ')}`
    : '';
  const stack = item.stack ? `\n    ${String(item.stack).split('\n').slice(0, 3).join('\n    ')}` : '';
  return `[${item.level}] ${item.text || ''}${argsText}${loc}${stack}`;
}

function filterMpConsoleMessages(messages = [], level = 'all') {
  const normalized = String(level || 'all').toLowerCase();
  if (normalized === 'all') return messages;
  const aliases = {
    warn: ['warn', 'warning'],
    warning: ['warn', 'warning'],
    error: ['error', 'exception'],
    exception: ['exception'],
    log: ['log'],
    info: ['info'],
    debug: ['debug'],
  };
  const accepted = aliases[normalized] || [normalized];
  return messages.filter((item) => accepted.includes(String(item.level || '').toLowerCase()));
}

function summarizeConsole(consoleResult = {}) {
  const summary = consoleResult.summary || {};
  return `total=${summary.total || 0}, errors=${summary.errors || 0}, warnings=${summary.warnings || 0}`;
}

function printConsoleResult(consoleResult = {}) {
  console.log(`\n--- DevTools 控制台 (${consoleResult.seconds || 0}s) ---`);
  console.log(`Summary: ${summarizeConsole(consoleResult)}`);
  const messages = consoleResult.messages || [];
  if (!messages.length) {
    console.log('  (none)');
    return;
  }
  for (const item of messages) {
    console.log(`  ${formatMpConsoleLine(item)}`);
  }
}

function printArtifactSummary(label, paths = {}) {
  console.log(`\n--- ${label} ---`);
  for (const [key, value] of Object.entries(paths)) {
    if (value) console.log(`${key}: ${value}`);
  }
}

function getMpTestEnv() {
  const env = { ...process.env };
  const session = loadSession();
  delete env.MP_OFFICIAL_PROJECT;
  delete env.MP_EXPECTED_APPID;
  if (session?.targetDir) {
    if (usesOfficialAutomation(session)) {
      env.MP_OFFICIAL_PROJECT = session.targetDir;
      env.MP_EXPECTED_APPID = readProjectIdentity(session.targetDir).appid;
    } else if (session.wsEndpoint) {
      env.MP_WS_ENDPOINT = session.wsEndpoint;
      if (session.appidFingerprint || explicitSession) env.MP_EXPECTED_APPID = readProjectIdentity(session.targetDir).appid;
    } else {
      throw new Error('项目会话已失效，请先运行 mp start <项目路径>');
    }
  }
  if (!env.MP_SCREENSHOT_DIR) {
    env.MP_SCREENSHOT_DIR = SCREENSHOT_DIR;
  }
  if (!env.MP_ARTIFACT_DIR) env.MP_ARTIFACT_DIR = ARTIFACT_DIR;
  if (!env.MP_PROJECT_ROOT && session?.projectRoot) env.MP_PROJECT_ROOT = session.projectRoot;
  if (env.MP_DISABLE_SCREENSHOT === undefined) {
    env.MP_DISABLE_SCREENSHOT = '1';
  }
  return env;
}

function isTabBarRoute(project, route) {
  if (!project || !route) return false;
  try {
    const list = JSON.parse(readFileSync(join(project, 'app.json'), 'utf8')).tabBar?.list;
    return Array.isArray(list) && list.some((item) => normalizeMiniProgramRoute(item?.pagePath) === route);
  } catch {
    return false;
  }
}

function cleanupTestScreenshot(output) {
  if (KEEP_SCREENSHOT) return 0;
  const file = extractScreenshotPath(output);
  if (!file || dirname(file) !== resolve(SCREENSHOT_DIR) || !/^mp-screenshot-\d+(?:-\d+)?\.png$/.test(basename(file))) return 0;
  try { unlinkSync(file); return 1; } catch { return 0; }
}

function runMpTest(args, options = {}) {
  const commandArgs = Array.isArray(args) ? args.map(String) : [String(args)];
  try {
    if (usesOfficialAutomation(loadSession())) ensureWechatideReady();
    else if (!options.quiet) console.error('通道: 旧 WebSocket 自动化');
    const result = run(process.execPath, [MP_TEST_SCRIPT, ...commandArgs], {
      timeout: options.timeout || (usesOfficialAutomation(loadSession()) ? 120000 : 40000),
      env: getMpTestEnv(),
      stdio: options.quiet ? ['ignore', 'pipe', 'ignore'] : ['ignore', 'pipe', 'pipe'],
    });
    return result;
  } catch (e) {
    const output = (
      [e.stdout, e.stderr].filter((part) => part?.length).map(String).join('\n').trim() ||
      e.message ||
      ''
    );
    if (options.quiet) return null;
    throw new Error(redactText(output));
  }
}

function listRunningIdePorts() {
  try {
    const output = run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { silent: true });
    return String(output || '')
      .split('\n')
      .filter((line) => /wechatweb|wechatdevtools|wechatwebdevtools/i.test(line))
      .map((line) => {
        const match = line.match(/127\\.0\\.0\\.1:(\\d+)\\s*\\(LISTEN\\)/);
        return match ? Number(match[1]) : null;
      })
      .filter((port) => Number.isFinite(port) && port !== DEFAULT_PORT);
  } catch {
    return [];
  }
}

function detectRunningIdePort() {
  const session = loadSession();
  return Number(process.env.MP_IDE_PORT)
    || Number(session?.idePort)
    || listRunningIdePorts()[0]
    || DEFAULT_IDE_PORT;
}

function warnCompetingAutomation() {
  let hits = [];
  try {
    const out = run('pgrep', ['-fl', 'cli/index.js auto'], { silent: true });
    hits = hits.concat(String(out || '').split('\n').filter((l) => l.trim()));
  } catch {}
  if (!hits.length) return;
  console.log('警告：检测到其他旧版自动化进程。同一个开发者工具只支持一个旧版自动化客户端，同时驱动会导致断线。');
  console.log('    请在该会话结束后再驱动同一个开发者工具。');
}

function stopIdeServers() {
  const ports = Array.from(new Set([detectRunningIdePort(), ...listRunningIdePorts(), DEFAULT_IDE_PORT]))
    .filter((port) => Number.isFinite(port) && port > 0);

  for (const port of ports) {
    try {
      run(DEVTOOLS_CLI, ['quit', '--port', String(port)], { silent: true, timeout: 30000 });
    } catch {}
  }
  // quit 返回后端口释放还有延迟，固定等两秒会偶尔误报端口仍在监听。
  // 轮询端口状态，直到端口释放或达到等待上限。
  if (process.env.MP_SKIP_IDE_PORT_VERIFY !== '1') {
    const deadline = Date.now() + 20000;
    let remaining = ports.filter((port) => isPortInUse(port));
    while (remaining.length > 0 && Date.now() < deadline) {
      sleepSync(500);
      remaining = remaining.filter((port) => isPortInUse(port));
    }
    if (remaining.length > 0) {
      throw new Error(`DevTools 服务端口仍在监听（已等 20 秒）: ${remaining.join(', ')}。`
        + `\n  可能是上次上传/操作留下的孤儿 CLI 服务。先手动释放: ${DEVTOOLS_CLI} quit --port ${remaining[0]}`);
    }
  }
}

async function automationCallWithTimeout(call) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(call),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('automation_call_timeout')), CONNECT_TIMEOUT_MS); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function probeAutomatorEndpoint(wsEndpoint) {
  const probe = { ready: false, transportConnected: false };
  if (!wsEndpoint) return probe;
  let miniProgram;
  try {
    miniProgram = await connectAutomatorEndpoint(wsEndpoint);
    probe.transportConnected = true;
    try {
      const page = await automationCallWithTimeout(() => miniProgram.currentPage());
      if (page?.path) return { ...probe, ready: true };
    } catch {}
    try {
      const runtimeAppid = await automationCallWithTimeout(() => miniProgram.evaluate(() =>
        String(wx.getAccountInfoSync?.().miniProgram?.appId || '')));
      probe.runtimeAppidMissing = runtimeAppid === '';
    } catch {}
    return probe;
  } catch {
    return probe;
  } finally {
    if (miniProgram) {
      try { await automationCallWithTimeout(() => miniProgram.disconnect()); } catch {}
    }
  }
}

async function canAutomatorConnectToEndpoint(wsEndpoint) {
  return (await probeAutomatorEndpoint(wsEndpoint)).ready;
}

async function connectAutomatorEndpoint(wsEndpoint) {
  let abandoned = false;
  let timeoutId = null;
  const connectPromise = automator.connect({ wsEndpoint });
  connectPromise.then((lateConnection) => {
    if (abandoned) Promise.resolve(lateConnection.disconnect()).catch(() => {});
  }).catch(() => {});
  try {
    const miniProgram = await Promise.race([
      connectPromise,
      new Promise((_, reject) => {
        timeoutId = setTimeout(() => reject(new Error('connect_timeout')), CONNECT_TIMEOUT_MS);
      }),
    ]);
    if (timeoutId) clearTimeout(timeoutId);
    return miniProgram;
  } catch {
    abandoned = true;
    throw new Error(`无法连接自动化端口: ${wsEndpoint}`);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function synchronizeRuntimeAppid(wsEndpoint, identity, { relaunch = true } = {}) {
  let miniProgram = null;
  try {
    miniProgram = await connectAutomatorEndpoint(wsEndpoint);
    const readRuntimeAppid = async () => await automationCallWithTimeout(() => miniProgram.evaluate(() => {
      try {
        return String(wx.getAccountInfoSync?.().miniProgram?.appId || '');
      } catch {
        return '';
      }
    }));

    let runtimeAppid = await readRuntimeAppid();
    if (runtimeAppidMatches(identity, runtimeAppid)) {
      const currentPage = await automationCallWithTimeout(() => miniProgram.currentPage()).catch(() => null);
      return { synced: true, runtimeAvailable: true, currentPage: currentPage?.path || '' };
    }

    if (relaunch) {
      const currentPage = await automationCallWithTimeout(() => miniProgram.currentPage()).catch(() => null);
      const route = normalizeMiniProgramRoute(currentPage?.path || '');
      if (route) {
        try { await automationCallWithTimeout(() => miniProgram.reLaunch(route)); } catch {}
        await new Promise((resolve) => setTimeout(resolve, 1000));
        runtimeAppid = await readRuntimeAppid();
        if (runtimeAppidMatches(identity, runtimeAppid)) {
          return { synced: true, runtimeAvailable: true, currentPage: route.replace(/^\//, '') };
        }
      }
    }

    return { synced: false, runtimeAvailable: Boolean(runtimeAppid), currentPage: '' };
  } finally {
    if (miniProgram) {
      try { await miniProgram.disconnect(); } catch {}
    }
  }
}

function parseDiagnoseSections(rawOutput) {
  const output = stripAnsi(rawOutput || '');
  const lines = output.split('\n');
  const sections = {};
  let current = '';

  for (const line of lines) {
    const titleMatch = line.match(/^---\s*\d+\.\s*(.+?)\s*---\s*$/);
    if (titleMatch) {
      current = titleMatch[1];
      sections[current] = [];
      continue;
    }
    if (current) {
      sections[current].push(line);
    }
  }

  const knownToolIssue =
    /Cannot read property 'networkFails' of undefined/i.test(output) ||
    /执行失败:\s*timeout/i.test(output);

  const hasSectionIssue = (title, pattern) => {
    const block = (sections[title] || []).join('\n');
    if (!block) return false;
    if (/\(\s*无\s*\)/.test(block)) return false;
    return pattern.test(block);
  };

  const hasRuntimeErrors = hasSectionIssue('运行时错误', /\[ERROR|UNCAUGHT|TypeError|ReferenceError|SyntaxError/i);
  const hasRuntimeWarnings = hasSectionIssue('运行时警告', /\[WARN|warning/i);
  const hasNetworkFails = hasSectionIssue('网络请求失败', /\[FAIL\]|\[HTTP\s+[45]\d{2}\]|request:fail|连接失败/i);
  const hasUncaught = hasSectionIssue('未捕获异常', /\[UNCAUGHT\]|TypeError|ReferenceError|SyntaxError|RangeError/i);
  const hasFatal = /连接失败|FATAL:/i.test(output) || (/执行失败/i.test(output) && !knownToolIssue);

  const hasIssue = hasFatal || hasRuntimeErrors || hasRuntimeWarnings || hasNetworkFails || hasUncaught;
  return { hasIssue, knownToolIssue };
}

function detectApiBaseUrl(projectRoot) {
  const candidates = [
    join(projectRoot, '用户端/utils/config.ts'),
    join(projectRoot, 'app/utils/config.ts'),
    join(projectRoot, 'src/utils/config.ts'),
    join(projectRoot, 'utils/config.ts'),
  ];

  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const content = readFileSync(file, 'utf-8');
      const match = content.match(/DEFAULT_BASE_URL\s*=\s*['"]([^'"]+)['"]/);
      if (match?.[1]) return match[1].trim();
    } catch {}
  }

  return null;
}

function checkLocalApiReachable(apiBase) {
  try {
    const u = new URL(apiBase);
    const isLocal = ['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
    if (!isLocal) return { ok: true, skipped: true };
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    const host = u.hostname;
    let ok = false;
    try {
      execFileSync('nc', ['-z', '-w', '2', host, String(port)], { stdio: 'ignore' });
      ok = true;
    } catch {
      ok = false;
    }
    return { ok, skipped: false, host, port };
  } catch {
    return { ok: true, skipped: true };
  }
}

/**
 * 递归搜索 mp-weixin 产物目录
 */
function findMpWeixinDirs(rootDir) {
  const results = [];
  const maxDepth = 6;

  function walk(dir, depth) {
    if (depth > maxDepth) return;
    try {
      const entries = readdirSync(dir);
      for (const entry of entries) {
        if (entry === 'node_modules' || entry === '.git' || entry.startsWith('.')) continue;
        const full = join(dir, entry);
        try {
          const stat = statSync(full);
          if (!stat.isDirectory()) continue;
          if (entry === 'mp-weixin' && dir.includes('dist')) {
            results.push(full);
          } else {
            walk(full, depth + 1);
          }
        } catch {}
      }
    } catch {}
  }

  walk(rootDir, 0);
  return results;
}

function rankMpWeixinDir(dir) {
  const normalized = String(dir);
  const appJs = join(dir, 'app.js');
  const mtime = existsSync(appJs) ? statSync(appJs).mtimeMs : 0;
  let score = mtime;
  if (normalized.includes('/dist/dev/mp-weixin')) score += 10 ** 15;
  if (normalized.includes('/dist/build/mp-weixin')) score += 10 ** 14;
  return score;
}

function sortMpWeixinDirs(dirs) {
  return [...dirs].sort((a, b) => rankMpWeixinDir(b) - rankMpWeixinDir(a));
}

function isMpWeixinDir(dir) {
  return (
    existsSync(join(dir, 'app.js')) &&
    existsSync(join(dir, 'app.json')) &&
    existsSync(join(dir, 'project.config.json'))
  );
}

// 生产产物通常已压缩且缺少源码映射。自动发现时将它与开发产物区分，以便优先诊断开发产物。
function isProdBuildDir(dir) {
  return /\/(dist|unpackage\/dist)\/build\/mp-weixin\/?$/.test(String(dir));
}

function resolveTargetDir(inputRoot) {
  const root = resolve(inputRoot);
  if (isMpWeixinDir(root)) {
    return { targetDir: root, dirs: [root], direct: true, prodOnly: isProdBuildDir(root) };
  }
  const all = sortMpWeixinDirs(findMpWeixinDirs(root));
  const dev = all.filter((d) => !isProdBuildDir(d));
  // 有 dev 产物就只认 dev、彻底不碰 build（杜绝"两个 mp-weixin"歧义与双窗口）；实在只有 build 才兜底
  const dirs = dev.length ? dev : all;
  return { targetDir: dirs[0], dirs, direct: false, prodOnly: dev.length === 0 && all.length > 0 };
}

// 检测 dev 产物是否落后于源码（避免测到旧代码）；返回 {stale, artifactTime, srcTime} 或 null
function checkArtifactStale(targetDir) {
  try {
    const appJs = join(targetDir, 'app.js');
    if (!existsSync(appJs)) return null;
    const artifactTime = statSync(appJs).mtimeMs;
    // dist/dev/mp-weixin -> 上溯到 miniprogram 根，找同级 src
    const projRoot = resolve(targetDir, '..', '..', '..');
    const srcDir = join(projRoot, 'src');
    if (!existsSync(srcDir)) return null;
    let srcTime = statSync(srcDir).mtimeMs;
    const scanLatestMtime = (dir, depth = 0) => {
      if (depth > 12) return;
      for (const entry of readdirSync(dir)) {
        if (entry === 'node_modules' || entry.startsWith('.')) continue;
        try {
          const full = join(dir, entry);
          const stat = statSync(full);
          srcTime = Math.max(srcTime, stat.mtimeMs);
          if (stat.isDirectory()) scanLatestMtime(full, depth + 1);
        } catch {}
      }
    };
    scanLatestMtime(srcDir);
    return { stale: srcTime > artifactTime + 2000, artifactTime, srcTime };
  } catch {
    return null;
  }
}

/**
 * 从单个 pages.json / app.json 解析出主包 + 分包的所有页面路径
 */
function readPagesFromJson(p) {
  try {
    const content = readFileSync(p, 'utf-8');
    const json = JSON5.parse(content);
    const pages = [];
    if (Array.isArray(json.pages)) {
      for (const pg of json.pages) {
        const path = typeof pg === 'string' ? pg : pg && pg.path;
        if (path) pages.push('/' + String(path).replace(/^\//, ''));
      }
    }
    const subs = json.subPackages || json.subpackages;
    if (Array.isArray(subs)) {
      for (const sub of subs) {
        if (!sub || !Array.isArray(sub.pages)) continue;
        const root = sub.root ? String(sub.root).replace(/^\/|\/$/g, '') + '/' : '';
        for (const pg of sub.pages) {
          const path = typeof pg === 'string' ? pg : pg && pg.path;
          if (path) pages.push('/' + root + String(path).replace(/^\//, ''));
        }
      }
    }
    return pages;
  } catch {
    return [];
  }
}

function dedupePages(pages) {
  const seen = new Set();
  const out = [];
  for (const p of pages) {
    if (p && !seen.has(p)) { seen.add(p); out.push(p); }
  }
  return out;
}

/**
 * 找出项目所有页面路径。
 * 优先用编译产物 app.json（编译后的最终结果，含全部主包 + 分包，最全最准）；
 * 没有产物时退回源码 pages.json，并合并所有来源去重（不再"找到一个就返回"，避免漏页面）。
 */
// ── 重复跳转扫描 ──
// run-all 用 reLaunch 直达每个页面，页面栈永远只有 1 层，所以"点击跳转造成的重复入栈"
// 它一个都测不出来。用户症状：返回要点两次才退得回去 —— 栈里堆了两层同一个页面。
// 这里从源码静态找出三种成因，不依赖连接，一次覆盖全项目。
const NAV_FORWARD_RE = /\b(?:wx|uni)\.(navigateTo|redirectTo|switchTab|reLaunch)\s*\(/;
const DEBOUNCE_HINT_RE = /lock|locking|navigating|jumping|isJump|isNav|clicked|debounce|throttle|disabled|loading|_busy|inFlight/i;

function collectPageScriptFiles(dir, acc = [], depth = 0) {
  if (depth > 6 || acc.length > 2000) return acc;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return acc; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (/^(node_modules|miniprogram_npm|\.git|unpackage|coverage)$/.test(e.name)) continue;
      collectPageScriptFiles(p, acc, depth + 1);
    } else if (/\.(js|ts|vue)$/.test(e.name) && !/\.(min|d)\.(js|ts)$/.test(e.name)) {
      acc.push(p);
    }
  }
  return acc;
}

// 把文件按"方法块"粗切：小程序页面就是 Page({ onLoad(){}, goDetail(){} }) 这种结构，
// 知道跳转写在哪个方法里，才能判断它是不是 onShow（返回即被弹走）还是点击处理。
function splitMethodBlocks(lines) {
  const blocks = [];
  const methodRe = /^\s{2,6}(?:async\s+)?([A-Za-z0-9_$]+)\s*(?:\([^)]*\)\s*\{|:\s*(?:async\s*)?function)/;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(methodRe);
    if (m) blocks.push({ name: m[1], start: i });
  }
  for (let i = 0; i < blocks.length; i += 1) {
    blocks[i].end = i + 1 < blocks.length ? blocks[i + 1].start : lines.length;
  }
  return blocks;
}

function routeOfScript(file, root) {
  const rel = file.slice(root.length + 1).replace(/\\/g, '/');
  return rel.replace(/\.(js|ts|vue)$/, '').replace(/^src\//, '');
}

function scanDuplicateNavigation(root) {
  const findings = [];
  const files = collectPageScriptFiles(root);
  for (const file of files) {
    let text;
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    if (!NAV_FORWARD_RE.test(text)) continue;

    const lines = text.split('\n');
    const selfRoute = routeOfScript(file, root);
    const fileHasGuard = DEBOUNCE_HINT_RE.test(text);
    const blocks = splitMethodBlocks(lines);
    const blockAt = (i) => blocks.find((b) => i >= b.start && i < b.end);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const nav = line.match(NAV_FORWARD_RE);
      if (!nav) continue;
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;   // 注释里的不算
      const api = nav[1];
      const where = `${file.slice(root.length + 1)}:${i + 1}`;
      const block = blockAt(i);
      const method = block?.name || '(顶层)';
      // 跳转目标：本行取不到就往后看两行（url 常换行写）
      const urlM = (line + lines[i + 1] + (lines[i + 2] || '')).match(/url\s*:\s*[`'"]([^`'"]+)/);
      const url = urlM ? urlM[1].split('?')[0].replace(/^\//, '') : '';

      // ① onShow/onLoad 里前进跳转：返回到该页会被立刻弹走，表现就是"返回要点两次"
      if (/^(onShow|onLoad)$/.test(method) && api !== 'reLaunch') {
        findings.push({ level: 'HIGH', where, method, api, url,
          why: `${method} 里做前进跳转：返回到本页会被立刻再弹走，用户感觉"返回要点两次"` });
        continue;
      }
      // ② 跳到自己：栈里堆两层同一页，返回一次还在本页
      if (url && (url === selfRoute || selfRoute.endsWith(url))) {
        findings.push({ level: 'HIGH', where, method, api, url,
          why: `navigateTo 跳到当前页自己（${url}）：栈里出现两层同一页，返回一次还停在本页。应改用 redirectTo` });
        continue;
      }
      // ③ 点击处理里的跳转且全文无防抖：双击必然连跳两次
      if (api === 'navigateTo' && !fileHasGuard && /tap|click|go|jump|handle|to[A-Z]|open|enter|detail|nav/i.test(method)) {
        findings.push({ level: 'MED', where, method, api, url,
          why: '点击跳转且本文件没有任何防抖/锁：手快双击会连续 navigateTo 两次，栈里堆两层' });
      }
    }
  }
  return findings;
}

// 运行时读页面栈：栈里出现重复路由 = 已经重复入栈（现场证据）
async function readPageStack() {
  const session = loadSession();
  const mini = await createSessionAutomation(session);
  try {
    const stack = await mini.pageStack();
    return stack.map((p) => String(p.path || '').replace(/^\//, ''));
  } finally {
    try { mini.disconnect(); } catch { /* 断开失败不影响结果 */ }
  }
}

function findPages(projectRoot, targetDir = '') {
  // 优先级 1：编译产物 app.json
  const appJsonCandidates = [];
  if (targetDir) appJsonCandidates.push(join(targetDir, 'app.json'));
  appJsonCandidates.push(join(projectRoot, 'app.json'));
  try {
    for (const d of findMpWeixinDirs(projectRoot)) appJsonCandidates.push(join(d, 'app.json'));
  } catch {}
  for (const p of appJsonCandidates) {
    if (existsSync(p)) {
      const pages = dedupePages(readPagesFromJson(p));
      if (pages.length > 0) {
        console.error(`[pages] 产物 app.json: ${p}（${pages.length} 页）`);
        return pages;
      }
    }
  }

  // 优先级 2：源码 pages.json —— 合并所有来源去重
  const srcCandidates = [
    join(projectRoot, 'src/pages.json'),
    join(projectRoot, 'pages.json'),
  ];
  try {
    const entries = readdirSync(projectRoot);
    for (const entry of entries) {
      const full = join(projectRoot, entry);
      try {
        if (statSync(full).isDirectory() && !entry.startsWith('.') && entry !== 'node_modules') {
          srcCandidates.push(join(full, 'src/pages.json'));
          srcCandidates.push(join(full, 'pages.json'));
        }
      } catch {}
    }
  } catch {}

  const merged = [];
  for (const p of srcCandidates) {
    if (existsSync(p)) merged.push(...readPagesFromJson(p));
  }
  const deduped = dedupePages(merged);
  if (deduped.length > 0) console.error(`[pages] 源码合并: ${deduped.length} 页`);
  return deduped;
}

/**
 * 检查连接状态
 */
function checkConnection() {
  const result = runMpTest(['connect'], { quiet: true });
  const ok = Boolean(result && result.includes('连接成功'));
  if (ok) writeLog('info', 'connect_ok');
  return ok;
}

async function collectDevtoolsConsole({ seconds = 5, level = 'all', evalCode = '', emitTest = false, reLaunchPage = '' } = {}) {
  const session = loadSession();
  const miniProgram = await createSessionAutomation(session);
  const messages = [];
  const consoleHandler = (event) => {
    messages.push(normalizeMpConsoleEvent(event));
  };
  const exceptionHandler = (event) => {
    messages.push(normalizeMpExceptionEvent(event));
  };

  try {
    await miniProgram.startLogs?.();
    miniProgram.on('console', consoleHandler);
    miniProgram.on('exception', exceptionHandler);
    // 关键：先挂上监听，再重新加载页面。页面 onLoad/onShow 阶段抛出的
    // console.error / 异常（绝大多数错误都在这一瞬间发生）才能被抓到。
    if (reLaunchPage) {
      try {
        await miniProgram.reLaunch(reLaunchPage);
      } catch (e) {
        if (miniProgram.official) throw e;
        messages.push(normalizeMpExceptionEvent({ message: `reLaunch(${reLaunchPage}) 失败: ${(e && e.message) || e}` }));
      }
    }
    if (emitTest) {
      await miniProgram.evaluate(function emitConsoleTest() {
        console.log('mp-console-log', { from: 'mp-test', n: 1 });
        console.warn('mp-console-warn', 42);
        console.error('mp-console-error', new Error('visa-console-check'));
        return 'ok';
      });
    } else if (evalCode) {
      await miniProgram.evaluate(
        function evaluateConsoleSource(source) {
          console.log('mp-console-eval-source', source);
          return source;
        },
        evalCode,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, seconds) * 1000));
    await miniProgram.flushLogs?.();
  } finally {
    miniProgram.removeListener?.('console', consoleHandler);
    miniProgram.removeListener?.('exception', exceptionHandler);
    await miniProgram.disconnect();
  }

  const filtered = filterMpConsoleMessages(messages, level);
  return {
    seconds,
    level,
    messages: filtered,
    summary: {
      total: filtered.length,
      errors: filtered.filter((item) => ['error', 'exception'].includes(String(item.level).toLowerCase())).length,
      warnings: filtered.filter((item) => ['warn', 'warning'].includes(String(item.level).toLowerCase())).length,
    },
  };
}

function extractScreenshotPath(rawOutput = '') {
  const output = String(rawOutput || '');
  const match = output.match(/(?:截图(?:已保存)?|保存到|路径)[:：][ \t]*(.+\.png)[ \t]*$/im);
  return match ? match[1] : '';
}

async function buildInspectReport({ page = '', outputDir = '', consoleSeconds = 3 } = {}) {
  const inspectDir = outputDir
    ? (isAbsolute(outputDir) ? outputDir : resolve(process.cwd(), outputDir))
    : createArtifactDir(`mp-inspect-${sanitizeName(page || 'current')}`);
  mkdirSync(inspectDir, { recursive: true, mode: 0o700 });
  chmodSync(inspectDir, 0o700);

  const targetPage = page || '';
  // 先挂监听 + reLaunch，抓住加载期（onLoad/onShow）的 console 错误；页面也随之切到 targetPage
  const consoleResult = await collectDevtoolsConsole({ seconds: consoleSeconds, reLaunchPage: targetPage });

  const info = runMpTest(['info']);
  const data = runMpTest(['data']);
  const storage = runMpTest(['storage']);
  const diagnose = runMpTest(targetPage ? ['diagnose', targetPage] : ['diagnose']);

  const screenshotOutput = runMpTest(['screenshot']);
  const screenshotPath = extractScreenshotPath(screenshotOutput);

  const report = withMpSchema({
    createdAt: new Date().toISOString(),
    page: targetPage || '(current)',
    info,
    data,
    storage,
    console: consoleResult,
    diagnose,
    screenshotOutput,
    screenshotPath,
  });

  const jsonPath = join(inspectDir, 'inspect.json');
  const consolePath = join(inspectDir, 'console.json');
  const diagnosePath = join(inspectDir, 'diagnose.txt');
  const infoPath = join(inspectDir, 'info.txt');
  const dataPath = join(inspectDir, 'data.txt');
  const storagePath = join(inspectDir, 'storage.txt');

  writeJsonFile(jsonPath, report);
  writeJsonFile(consolePath, withMpSchema(consoleResult));
  writeTextFile(diagnosePath, diagnose);
  writeTextFile(infoPath, info);
  writeTextFile(dataPath, data);
  writeTextFile(storagePath, storage);

  return {
    ...report,
    inspectDir,
    jsonPath,
    consolePath,
    diagnosePath,
    infoPath,
    dataPath,
    storagePath,
  };
}

/**
 * 等待连接就绪
 */
function isPortInUse(port) {
  const result = run('lsof', [`-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { silent: true });
  return Boolean(result && String(result).trim());
}

function findAvailablePort(start = DEFAULT_PORT, limit = 30) {
  for (let i = 0; i < limit; i++) {
    const port = start + i;
    if (!isPortInUse(port)) return port;
  }
  throw new Error(`未找到可用端口（起始 ${start}）`);
}

async function launchLegacyProject(targetDir, projectRoot, identity, { restartIde = false, reloadCurrent = false } = {}) {
  let port = findAvailablePort(DEFAULT_PORT);
  let wsEndpoint = `ws://127.0.0.1:${port}`;
  let idePort = detectRunningIdePort();
  let currentPage = '';

  const cliLogPath = join('/tmp', `mp-cli-auto-${projectKey(targetDir)}.log`);
  const launchViaCliAuto = () => {
    const logFd = openSync(cliLogPath, 'a', 0o600);
    chmodSync(cliLogPath, 0o600);
    const child = spawn(DEVTOOLS_CLI, [
      'auto', '--project', targetDir, '--auto-port', String(port), '--trust-project', '--port', String(idePort),
    ], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
    });
    closeSync(logFd);
    child.on('error', (error) => writeLog('error', 'launch_cli_auto_process_error', { targetDir, error: error.message }));
    child.unref();
  };

  let lastProbe;
  const waitConnect = async (rounds) => {
    for (let i = 0; i < rounds; i += 1) {
      lastProbe = await probeAutomatorEndpoint(wsEndpoint);
      if (lastProbe.ready) return true;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    return false;
  };

  const closeCurrentProjectForReload = async () => {
    run(DEVTOOLS_CLI, ['close', '--project', targetDir], { timeout: 30000 });
    await new Promise((resolve) => setTimeout(resolve, 1000));
  };

  if (restartIde) {
    console.log('已收到 --restart-ide 授权，正在优雅退出 DevTools 并以自动化模式冷启动...');
    stopIdeServers();
    invalidateAllSessions('restart-ide');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    port = findAvailablePort(DEFAULT_PORT);
    wsEndpoint = `ws://127.0.0.1:${port}`;
    idePort = DEFAULT_IDE_PORT;
    // 冷启动时 cli auto 可能只等待服务端口，直到超时也没有拉起完整 IDE。
    // 先用 cli open 启动开发者工具，确认服务端口就绪后再连接旧版自动化通道。
    console.log('正在通过 cli open 冷启动完整 DevTools ...');
    try {
      run(DEVTOOLS_CLI, ['open', '--project', targetDir, '--port', String(idePort)], { silent: true, timeout: 120000 });
    } catch (error) {
      writeLog('warn', 'cold_start_cli_open_failed', { targetDir, error: error?.message || String(error) });
    }
    const ideDeadline = Date.now() + 90000;
    while (!isPortInUse(idePort) && Date.now() < ideDeadline) sleepSync(1000);
    if (!isPortInUse(idePort)) {
      throw new Error(`DevTools 冷启动失败：服务端口 ${idePort} 等 90 秒仍未就绪。`
        + `\n  请手动打开微信开发者工具后重试: mp start ${projectRoot}`);
    }
  } else if (reloadCurrent) {
    console.log('检测到运行时 AppID 与项目配置未同步，正在重载当前项目...');
    await closeCurrentProjectForReload();
  }

  let registration = ensureProjectRegistered(targetDir, identity, callWechatideJson);
  if (registration.status === 'imported') console.log('已补齐开发者工具项目登记，AppID 核对通过');
  if (registration.status === 'unavailable') console.error('WARN: 无法读取开发者工具项目登记，将继续尝试 CLI 启动，不把登记查询失败视为代码错误。');

  try {
    launchViaCliAuto();
  } catch (error) {
    writeLog('warn', 'launch_cli_auto_failed', {
      targetDir,
      wsEndpoint,
      error: error?.message || String(error),
    });
    throw error;
  }

  // 未授权重启时只做短等待并明确失败；已授权时直接走冷启动长等待，不重复执行注定失败的 attach。
  let connected = await waitConnect((restartIde || reloadCurrent) ? COLD_CONNECT_ROUNDS : INITIAL_CONNECT_ROUNDS);
  if (!connected && registration.status === 'unavailable') {
    registration = ensureProjectRegistered(targetDir, identity, callWechatideJson);
    if (registration.status === 'imported') {
      console.log('服务就绪后已补齐项目登记，仅重开当前项目一次');
      await closeCurrentProjectForReload();
      launchViaCliAuto();
      connected = await waitConnect(COLD_CONNECT_ROUNDS);
    }
  }
  if (!connected) {
    const portListening = isPortInUse(port);
    const message = startupFailureMessage(lastProbe, portListening, projectRoot);
    writeLog('warn', 'startup_not_ready', { targetDir, wsEndpoint, portListening, ...lastProbe, registration: registration.status });
    throw new Error(message);
  }

  let identityResult = await synchronizeRuntimeAppid(wsEndpoint, identity, { relaunch: true });
  if (!identityResult.synced) {
    console.log('运行时 AppID 尚未生效，正在自动关闭并重开当前项目一次...');
    writeLog('warn', 'runtime_appid_not_synced', { targetDir, appidFingerprint: identity.fingerprint, runtimeAvailable: identityResult.runtimeAvailable });
    await closeCurrentProjectForReload();
    launchViaCliAuto();
    connected = await waitConnect(COLD_CONNECT_ROUNDS);
    if (!connected) throw new Error('重开当前项目后自动化端口未恢复');
    identityResult = await synchronizeRuntimeAppid(wsEndpoint, identity, { relaunch: true });
  }

  if (!identityResult.synced) {
    throw new Error('运行时 AppID 与 project.config.json 仍不一致，未将本次启动标记为成功');
  }

  currentPage = identityResult.currentPage || '';
  saveSession({ projectRoot, targetDir, autoPort: port, idePort, wsEndpoint, currentPage, appidFingerprint: identity.fingerprint, appidSynced: true });
  writeLog('info', 'start_ok', { projectRoot, targetDir, idePort, wsEndpoint, currentPage, appidFingerprint: identity.fingerprint, appidSynced: true });
  return { port, idePort, wsEndpoint, currentPage, appidSynced: true };
}

function usesOfficialAutomation(session) {
  return session?.channel === 'official' && !session.invalidReason;
}

async function readOfficialIdentity(project) {
  return createOfficialAutomation(project).evaluate(() => ({
    appid: wx.getAccountInfoSync?.().miniProgram?.appId,
    page: getCurrentPages().slice(-1)[0]?.route,
  }));
}

async function createSessionAutomation(session) {
  if (usesOfficialAutomation(session)) {
    ensureWechatideReady();
    const mini = createOfficialAutomation(session.targetDir);
    const expected = readProjectIdentity(session.targetDir);
    const actual = await mini.evaluate(() => wx.getAccountInfoSync?.().miniProgram?.appId);
    if (!runtimeAppidMatches(expected, actual)) throw new Error('项目运行时 AppID 不匹配，已阻止操作，避免串项目');
    return mini;
  }
  if (!session?.wsEndpoint) throw new Error('未连接，先运行: mp start');
  console.error('通道: 旧 WebSocket 自动化');
  const mini = await connectAutomatorEndpoint(session.wsEndpoint);
  if (session.appidFingerprint || explicitSession) {
    try {
      const expected = readProjectIdentity(session.targetDir);
      const actual = await automationCallWithTimeout(() => mini.evaluate(() => wx.getAccountInfoSync?.().miniProgram?.appId));
      if (!runtimeAppidMatches(expected, actual)) throw new Error('旧通道运行时 AppID 不匹配，已阻止操作，避免串项目');
    } catch (error) {
      await mini.disconnect();
      throw error;
    }
  }
  return mini;
}

async function sessionIsOnline(session) {
  if (usesOfficialAutomation(session)) {
    try {
      ensureWechatideReady();
      const { appid, page } = await readOfficialIdentity(session.targetDir);
      return Boolean(page && runtimeAppidMatches(readProjectIdentity(session.targetDir), appid));
    } catch { return false; }
  }
  return Boolean(session?.wsEndpoint && await canAutomatorConnectToEndpoint(session.wsEndpoint));
}

async function waitForOfficialRuntime(project, identity) {
  const rounds = Math.min(10, INITIAL_CONNECT_ROUNDS);
  let error;
  for (let attempt = 0; attempt < rounds; attempt += 1) {
    try {
      const { appid, page } = await readOfficialIdentity(project);
      if (page && runtimeAppidMatches(identity, appid)) return normalizeMiniProgramRoute(page).slice(1);
      error = new Error(page ? '运行时 AppID 与 project.config.json 不一致' : '页面尚未初始化');
      if (appid && page) break;
    } catch (caught) {
      if (!caught.channel && !isChannelError(caught.message)) throw caught;
      error = caught;
    }
    if (attempt + 1 < rounds) await new Promise((done) => setTimeout(done, 500));
  }
  throw error || new Error('页面尚未初始化');
}

async function closeOfficialProject(project) {
  await callOfficial(project, 'close_project_window', [], { timeout: 30000 });
  const deadline = Date.now() + 12000;
  do {
    try {
      await callOfficial(project, 'automation_runtime_info', ['--action', 'pageStack'], { timeout: 5000 });
    } catch (error) {
      if (/cant find runtimeid by projectpath/i.test(error.message)) return;
      if (!error.channel) throw error;
    }
    await new Promise((done) => setTimeout(done, 400));
  } while (Date.now() < deadline);
  throw new Error('关窗后运行时仍在线，未确认窗口已关闭');
}

async function openOfficialProject(targetDir, projectRoot, identity, windowMode, { reopen = false, preserveCurrent = false } = {}) {
  ensureWechatideReady();
  const previous = loadProjectSession(targetDir) || (loadSession()?.targetDir === targetDir ? loadSession() : null);
  const open = () => callOfficial(targetDir, 'open_project_window', ['--window-mode', windowMode], { timeout: 45000 });
  const close = () => closeOfficialProject(targetDir);
  const live = await Promise.all(listProjectSessions()
    .filter((session) => session.targetDir !== targetDir && usesOfficialAutomation(session))
    .map(async (session) => await sessionIsOnline(session) ? session : null));
  const peers = live.filter(Boolean);
  let result;
  let ownsWindow = false;
  try {
    result = await open();
    if (result.winId && peers.some((peer) => peer.winId === result.winId)) {
      throw new Error('官方通道为第二个项目返回了相同的窗口，已停止接入，请先关闭另一项目');
    }
    ownsWindow = result.type === 'newopen';
    const modeMatches = usesOfficialAutomation(previous)
      && previous.winId === result.winId && previous.windowMode === windowMode;
    if (!ownsWindow && (reopen || !modeMatches)) {
      console.log('开发者工具需要先关闭当前窗口，正在关闭后重开…');
      await close();
      result = await open();
      ownsWindow = result.type === 'newopen';
      if (!ownsWindow) throw new Error('关闭后仍复用旧窗口，无法确认窗口模式');
      console.log(`已关闭后重开为 ${windowMode === 'liteMode' ? '精简窗口' : '完整窗口'}`);
    }
    const currentPage = await waitForOfficialRuntime(targetDir, identity);
    for (const peer of peers) {
      if ((peer.winId && peer.winId === result.winId) || !await sessionIsOnline(peer)) {
        throw new Error(`官方通道无法同时连接第二个项目，先结束另一项目的测试再重试：${peer.targetDir}`);
      }
    }
    const session = {
      projectRoot, targetDir, channel: 'official', windowMode, winId: result.winId,
      idePort: detectRunningIdePort(), wsEndpoint: null, currentPage, appidFingerprint: identity.fingerprint, appidSynced: true,
    };
    if (preserveCurrent) writeSessionFile(projectSessionFile(targetDir), { ...session, ts: Date.now() });
    else saveSession(session);
    writeLog('info', 'start_official_ok', session);
    return session;
  } catch (error) {
    if (ownsWindow && !peers.some((peer) => peer.winId && peer.winId === result?.winId)) {
      try { await close(); } catch (closeError) {
        console.error(`关闭本次打开的窗口失败：${closeError.message}；可用 mp window close --project "${targetDir}"`);
      }
    }
    if (peers.length && !previous && !String(error.message).includes('第二个项目')) {
      throw new Error(`接入第二个项目失败：${error.message}`);
    }
    throw error;
  }
}

function takeProjectOption(args) {
  const values = [];
  const rest = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--') { rest.push(...args.slice(index + 1)); break; }
    if (arg === '--project') {
      const next = args[++index];
      if (!next || next.startsWith('--')) throw new Error('--project 需要项目路径');
      values.push(next);
    } else if (arg.startsWith('--project=')) {
      values.push(arg.slice('--project='.length));
    } else {
      rest.push(arg);
    }
  }
  if (values.length > 1 || values.includes('')) throw new Error('--project 只接受一个有效项目路径');
  return { project: values[0], rest };
}

function selectExplicitProject(project) {
  const targetDir = resolveDevtoolsProject(project);
  const session = loadProjectSession(targetDir) || (readCurrentSession()?.targetDir === targetDir ? readCurrentSession() : null);
  explicitSession = session || { targetDir, projectRoot: resolve(project), channel: 'official' };
}

function printProjectSize(project) {
  const files = [];
  const walk = (dir, prefix = '') => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), name + '/');
      else if (entry.isFile()) files.push({ name, bytes: statSync(join(dir, entry.name)).size });
    }
  };
  walk(project);
  files.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const bytes = files.reduce((total, file) => total + file.bytes, 0);
  console.log(`产物目录: ${project}`);
  console.log(`本地原始体积: ${bytes} B，共 ${files.length} 个文件（含未打包文件，未压缩）`);
  console.log('文件大小前 20 项:');
  for (const file of files.slice(0, 20)) console.log(`  ${String(file.bytes).padStart(10)} B  ${file.name}`);
}

async function main() {
  let args = process.argv.slice(2);
  const cmd = args[0];
  if (PROJECT_COMMANDS.has(cmd)) {
    const { project, rest } = takeProjectOption(args.slice(1));
    args = [cmd, ...rest];
    if (project) selectExplicitProject(project);
    else pinnedSession = readCurrentSession();
  }

  if (!cmd || ['help', '--help', '-h'].includes(cmd)) {
    console.log(`mp - 微信小程序测试 CLI

命令:
  mp start [项目路径] [--full] [--legacy] [--allow-build]
                               默认打开仅模拟器的精简窗口，自动化走官方服务端口
                               自动勾选「不校验合法域名/TLS/HTTPS证书」并固化到源码 manifest（--no-fix-setting 关）
                               自动搜索产物；冷启动重启和生产包测试均需显式授权
  mp window lite|full|close [--project P]
  mp device [机型] [--project P]
  mp dark on|off [--project P]
  mp popup [--project P]
  mp tap <选择器> | mp tap --x <x> --y <y> [--project P]
  mp longpress <选择器> | mp longpress --x <x> --y <y> [--project P]
  mp size [--project P]       统计产物文件大小并显示前 20 项
  mp stop [--project P]       关闭目标项目窗口
  mp list / mp use <项目路径>  列出 / 切换默认项目
  自动化命令均可加 --project P 指定目标项目
  mp stop --all --confirm-all  优雅退出全部 DevTools 并清理全部 session
  mp connect                   检查连接状态
  mp status                    查看当前项目与连接状态
  mp logs [lines]              查看最近日志
  mp doctor [--json]           只读检查 Session、官方技能版本和工具注册表
  mp console [seconds] [--level level] [--emit-test] [--json] 监听微信开发者工具控制台
  mp pages                     列出项目所有页面路径
  mp test <page>               快速测试（跳转+日志5秒+截图）
  mp test-all [page]           完整测试
  mp diagnose [page]           全面诊断（注入拦截器）
  mp diagnose-action tap <selector> [--duration ms] [--output dir] [--json]
                               捕获短暂提示与扩展通道并保存证据
  mp inspect [page]            生成页面诊断包
  mp screenshot [filename]     截图保存到 ${SCREENSHOT_DIR}
  mp snapshot <page>           跳转页面 + 获取元素和数据
  mp run-all                   遍历所有页面逐个 diagnose

  ── uniapp manifest 维护 ──
  mp fixappid [源码目录|manifest.json] [--dry]
                              归一 DCloud AppID(__UNI__)：从微信appid确定性生成稳定唯一值
                              （保留 mp-weixin.appid 和原有注释）

  ── 服务端口通道（带加工，不依赖自动化 WebSocket）──
  mp verify [页面]             通过服务端口批量校验 WXML 和 WXSS
  mp devconsole [过滤|--level] 读 DevTools 控制台（去重与脱敏）
  mp devnetwork [过滤]         读 DevTools 网络请求（去重清洗）

  ── 上传与官方工具透传 ──
  mp tools [过滤]              列出当前官方全部工具名（改名/新增自动可见）
  mp upload --version <版本> [--desc "<说明>"] [--file-size] --project <目录>
                              通过开发者 CLI 真实上传开发版本，不弹确认框
                              发版前自动检查：本机/内网 API 地址、appid、启动页存在性
                              成功后仍需到公众平台将该开发版本选为体验版
                              版本号必须 主.次.修订（禁日期式）；不带 --project 会要求确认
  mp upload --bump patch|minor|major --desc "<说明>" --project <目录>
                              在上次版本上自动 +1（不用记上次发到几）
  mp upload --last --project <目录>   查该项目上次发的版本
  mp doctor --diff [--save]   对比官方工具清单快照，报告新增/删除/改名（升级后先跑这个）
  mp doctor --update-check    查开发者工具本体有没有新版可装（复用官方 installer 脚本）
  mp ide <工具名> [flags...]    调用任意官方 wechatide 工具（自动判 --project；appid 类自动不加）
  mp ide <工具名> --help      打印该工具的参数表（必填/可选/取值），不用翻 tools.yaml
                              缺必填参数会直接报错并列出参数表，不会盲发
  （异步任务如云部署自动轮询到完成；--no-poll 可关闭轮询）
    例: mp ide simulator_screenshot --path x.png
        mp ide simulator_open_page --page pages/index/index
        mp ide cloud_fn_deploy --appid <id> --env <env> --path <fn>

  mp <mp-test命令> [args...]   透传给 mp-test`);
    return;
  }

  const metadataHelp = cmd === 'ide' && (hasFlag(args, '--help') || hasFlag(args, '-h'));
  if (!['doctor', 'tools'].includes(cmd) && !metadataHelp) ensureRuntimeDirectories();

  switch (cmd) {
    // ─── start ───
    case 'start': {
      const searchRoot = resolve(getFlagValue(args, '--project') || firstPositional(args.slice(1), new Set(['--project'])) || process.cwd());
      const forceFlag = hasFlag(args, '--force');
      const restartIdeFlag = hasFlag(args, '--restart-ide');
      const legacy = hasFlag(args, '--legacy');
      const windowMode = hasFlag(args, '--full') ? 'fullMode' : 'liteMode';

      if (legacy && !existsSync(DEVTOOLS_CLI)) {
        console.error('ERROR: 未找到微信开发者工具');
        console.error(`期望路径: ${DEVTOOLS_CLI}`);
        console.error('请先安装微信开发者工具');
        process.exit(1);
      }

      const devCh = detectDevtoolsChannel();
      if (devCh?.channel === 'Nightly') {
        console.error(`警告：当前使用 Nightly 开发版（${devCh.version}）。可能出现启动卡死、模拟器无响应、AppID 需要手动刷新或自动更新报 file not exist。`);
        console.error('    如遇这些症状，可以改用稳定版或候选发布版（RC）复测。');
      }

      if (forceFlag) {
        console.error('ERROR: --force 已禁用，因为它会无提示关闭所有 DevTools。请明确使用 --restart-ide。');
        process.exit(2);
      }

      if (legacy) warnCompetingAutomation();
      console.log(`搜索小程序产物目录... (${searchRoot})`);
      const { targetDir, dirs, direct, prodOnly } = resolveTargetDir(searchRoot);

      if (dirs.length === 0) {
        console.error('ERROR: 未找到 mp-weixin 产物目录');
        console.error('未发现开发产物，请先编译小程序再重试。');
        console.error('编译后产物在: dist/dev/mp-weixin/');
        process.exit(1);
      }

      // 开发期必须勾上「不校验合法域名/TLS/HTTPS 证书」，否则请求被拦、小程序加载不全，
      // 表现就是 appid 读不到、一直报错。默认自动勾选；--no-fix-setting 可关掉。
      if (!hasFlag(args, '--no-fix-setting')) {
        for (const line of ensureDevUrlCheck(targetDir)) console.log(`  ${line}`);
        warnIfSourceAppidMissing(targetDir);
      }

      let projectIdentity;
      try {
        projectIdentity = readProjectIdentity(targetDir);
      } catch (error) {
        console.error(`ERROR: ${error.message}`);
        process.exit(1);
      }
      console.log(`AppID 配置检查: 有效（指纹 ${projectIdentity.fingerprint}）`);

      // 生产构建的压缩和源码映射缺失会影响诊断，默认拒绝测试。
      // 显式传 --allow-build 才会用生产构建继续诊断。
      if (prodOnly) {
        if (!hasFlag(args, '--allow-build')) {
          const devHint = targetDir.replace(/\/dist\/build\/mp-weixin\/?$/, '/dist/dev/mp-weixin').replace(/\/unpackage\/dist\/build\/mp-weixin\/?$/, '/unpackage/dist/dev/mp-weixin');
          console.error('ERROR: 只找到生产构建包 dist/build/mp-weixin（压缩、无 sourcemap，不适合自动化诊断）');
          console.error(`       测试请用 dev 产物: ${devHint}`);
          console.error('       没有 dev 产物时请由用户在本地编译；确实要测 build 包，加 --allow-build');
          process.exit(1);
        }
        console.error('警告：当前正在诊断生产构建，部分诊断信息可能缺失。');
      }

      // dev 产物落后于源码 → 测的是旧代码，先提醒重编
      const staleInfo = checkArtifactStale(targetDir);
      if (staleInfo?.stale) {
        console.error('WARN: dev 产物比源码旧，你测到的是旧代码。请由用户在本地重新编译后再测试。');
      }

      if (!legacy) {
        console.log(`产物路径: ${targetDir}`);
        try {
          const result = await openOfficialProject(targetDir, searchRoot, projectIdentity, windowMode, { reopen: restartIdeFlag });
          console.log(`OK: 官方服务端口已连接（${windowMode === 'liteMode' ? '精简窗口' : '完整窗口'}）`);
          console.log('AppID 运行时同步: 成功');
          console.log(`当前项目: ${targetDir}`);
          console.log(`当前页面: ${result.currentPage}`);
        } catch (error) {
          writeLog('warn', 'start_official_failed', { targetDir, error: error.message });
          console.error(`WARN: 启动失败：${error.message}`);
          console.error('确认开发者工具已登录且服务端口已开启。需要旧通道时可显式使用 mp start --legacy。');
          process.exitCode = 1;
        }
        break;
      }

      console.error('通道: 旧 WebSocket 自动化');
      // 该项目已有活的自动化连接？直接复用并切为当前项目，不重启、不动其他项目
      let reloadCurrent = false;
      if (!restartIdeFlag) {
        const existing = loadProjectSession(targetDir);
        if (existing && existing.wsEndpoint && await canAutomatorConnectToEndpoint(existing.wsEndpoint)) {
          const identityResult = await synchronizeRuntimeAppid(existing.wsEndpoint, projectIdentity, { relaunch: true });
          if (identityResult.synced) {
            saveSession({ ...existing, currentPage: identityResult.currentPage || existing.currentPage || '', appidFingerprint: projectIdentity.fingerprint, appidSynced: true });
            console.log('OK: 该项目已有连接且运行时 AppID 已同步，切为当前项目');
            console.log(`当前项目: ${targetDir}`);
            console.log(`wsEndpoint: ${existing.wsEndpoint}`);
            break;
          }
          reloadCurrent = true;
        }
      }

      if (dirs.length > 1) {
        console.log('找到多个产物目录:');
        dirs.forEach((d, i) => console.log(`  [${i}] ${d}`));
        console.log(`默认使用: [0] ${dirs[0]}`);
      } else if (direct) {
        console.log('检测到直接传入 mp-weixin 产物目录');
      }

      console.log(`产物路径: ${targetDir}`);
      console.log('启动自动化端口...');

      try {
        const result = await launchLegacyProject(targetDir, searchRoot, projectIdentity, { restartIde: restartIdeFlag, reloadCurrent });
        console.log('OK: 自动化端口已启动，连接成功');
        console.log(`AppID 运行时同步: ${result.appidSynced ? '成功' : '失败'}`);
        console.log(`当前项目: ${targetDir}`);
        console.log(`wsEndpoint: ${result.wsEndpoint}`);
        if (result.currentPage) console.log(`当前页面: ${result.currentPage}`);
      } catch (error) {
        writeLog('warn', 'start_pending', { projectRoot: searchRoot, targetDir, error: error.message });
        console.error(`WARN: 启动失败：${error.message}`);
        console.error('可先运行: mp logs 30');
        process.exitCode = 1;
      }
      break;
    }

    case 'window': {
      const action = args[1];
      if (!['lite', 'full', 'close'].includes(action)) throw new Error('用法: mp window lite|full|close [--project P]');
      const session = loadSession();
      if (!session?.targetDir) throw new Error('请先 mp start 或传 --project');
      const { targetDir, projectRoot } = session;
      if (action === 'close') {
        ensureWechatideReady();
        await closeOfficialProject(targetDir);
        clearSession(targetDir);
        console.log(`OK: 已关闭项目窗口 ${targetDir}`);
        break;
      }
      const mode = action === 'lite' ? 'liteMode' : 'fullMode';
      const currentTarget = readCurrentSession()?.targetDir;
      const preserveCurrent = Boolean(explicitSession && currentTarget && currentTarget !== targetDir);
      await openOfficialProject(targetDir, projectRoot, readProjectIdentity(targetDir), mode, { preserveCurrent });
      console.log(`OK: ${action === 'lite' ? '精简窗口' : '完整窗口'} ${targetDir}`);
      break;
    }

    case 'device':
    case 'dark':
    case 'popup': {
      const session = loadSession();
      if (!session?.targetDir) throw new Error('请先 mp start 或传 --project');
      ensureWechatideReady();
      const value = args[1];
      if (cmd === 'dark' && !['on', 'off'].includes(value)) throw new Error('用法: mp dark on|off [--project P]');
      const tool = cmd === 'popup' ? 'simulator_popup' : cmd === 'dark' ? 'simulator_set_darkmode'
        : value ? 'simulator_set_device' : 'simulator_get_device';
      const flags = cmd === 'dark' ? ['--mode', value === 'on' ? 'dark' : 'light'] : value && cmd === 'device' ? ['--device', value] : [];
      if (cmd === 'popup' && session.windowMode === 'liteMode') {
        await openOfficialProject(session.targetDir, session.projectRoot, readProjectIdentity(session.targetDir), 'fullMode', {
          preserveCurrent: Boolean(explicitSession && readCurrentSession()?.targetDir !== session.targetDir),
        });
      }
      try {
        const result = await callOfficial(session.targetDir, tool, flags, { timeout: 30000 });
        console.log(JSON.stringify(result, null, 2));
      } catch (error) {
        const devices = error.response?.detail?.rawResult?.devices;
        if (Array.isArray(devices)) console.error(JSON.stringify(devices, null, 2));
        throw error;
      }
      break;
    }

    case 'size': {
      const project = args[1] ? resolveDevtoolsProject(args[1]) : loadSession()?.targetDir || resolveTargetDir(process.cwd()).targetDir;
      if (!project || !isMpWeixinDir(project)) throw new Error('找不到小程序产物，请通过 --project 指定项目');
      printProjectSize(project);
      break;
    }

    // ─── stop ───
    case 'stop': {
      if (hasFlag(args, '--all')) {
        if (!hasFlag(args, '--confirm-all')) {
          console.error('ERROR: 此操作会关闭所有 DevTools 窗口。确认后请使用: mp stop --all --confirm-all');
          process.exit(2);
        }
        stopIdeServers();
        clearAllSessions();
        writeLog('info', 'stopped_all');
        console.log('OK: 已关闭所有项目自动化（含开发者工具）');
        break;
      }
      // 默认：只停当前项目（或指定项目），不杀 IDE、不影响其他项目
      const input = args[1] && !String(args[1]).startsWith('--') ? args[1] : '';
      const current = loadSession();
      const registered = input ? findRegisteredSession(listProjectSessions(), input) : current;
      let target = registered?.targetDir || '';
      if (!target && input) {
        try { target = resolveTargetDir(resolve(input)).targetDir || ''; } catch {}
      }
      if (!target) {
        console.error('ERROR: 未找到对应的已登记项目，未执行关闭');
        process.exit(1);
      }

      try {
        if (registered?.wsEndpoint && !usesOfficialAutomation(registered)) {
          console.error('通道: 旧 WebSocket 自动化');
          run(DEVTOOLS_CLI, ['close', '--project', target], { timeout: 30000 });
        } else {
          ensureWechatideReady();
          await closeOfficialProject(target);
        }
      } catch (error) {
        writeLog('warn', 'stop_project_failed', { target, error: error?.message || String(error) });
        console.error(`ERROR: 关闭项目失败，Session 已保留: ${target}（${error.message}）`);
        process.exit(1);
      }

      const endpoint = registered?.wsEndpoint || (current?.targetDir === target ? current.wsEndpoint : '');
      if (endpoint) {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline && await canAutomatorConnectToEndpoint(endpoint)) {
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        if (await canAutomatorConnectToEndpoint(endpoint)) {
          writeLog('warn', 'stop_project_still_connected', { target, wsEndpoint: endpoint });
          console.error(`ERROR: CLI 已返回但自动化连接仍在线，Session 已保留: ${target}`);
          process.exit(1);
        }
      }
      clearSession(target);
      writeLog('info', 'stopped_project', { target });
      console.log(`OK: 已停止 ${target}（其他项目不受影响，用 mp list 看剩余）`);
      break;
    }

    // ─── list：列出所有已连接的项目及端口 ───
    case 'list': {
      const sessions = listProjectSessions();
      const cur = loadSession();
      if (!sessions.length) {
        console.log('暂无已登记的项目。用 mp start <项目> 启动。');
        break;
      }
      const report = [];
      for (const s of sessions) {
        report.push({
          targetDir: s.targetDir,
          projectRoot: s.projectRoot,
          wsEndpoint: s.wsEndpoint || null,
          online: await sessionIsOnline(s),
          ...(usesOfficialAutomation(s) ? { channel: s.channel, windowMode: s.windowMode } : {}),
          current: Boolean(cur && cur.targetDir === s.targetDir),
          invalidatedAt: s.invalidatedAt || null,
          invalidReason: s.invalidReason || null,
        });
      }
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(withMpSchema({ sessions: report }), null, 2));
        break;
      }
      console.log(`已登记 ${sessions.length} 个项目：`);
      for (const item of report) {
        const currentMark = item.current ? ' 当前' : '';
        const invalidMark = item.invalidReason ? ` 已失效(${item.invalidReason})` : '';
        console.log(`  ${item.online ? 'ONLINE' : 'OFFLINE'}  ${item.wsEndpoint || item.windowMode || '-'}  ${item.targetDir}${currentMark}${invalidMark}`);
      }
      break;
    }

    case 'doctor': {
      // mp doctor --update-check：查开发者工具本体有没有新版可装。
      // 直接复用官方 installer 子技能的脚本（它自己维护下载源），不自己去猜官方接口。
      if (hasFlag(args, '--update-check')) {
        const scripts = join(WECHATIDE_SKILL_DIR, 'skills', 'installer', 'scripts');
        const checkScript = join(scripts, 'check-installation.mjs');
        const resolveScript = join(scripts, 'resolve-download.mjs');
        if (!existsSync(checkScript) || !existsSync(resolveScript)) {
          console.error('ERROR: 官方 installer 脚本不存在（开发者工具版本可能过旧）');
          console.error(`期望目录: ${scripts}`);
          process.exit(1);
        }
        const readJson = (raw) => { try { return JSON.parse(String(raw || '').match(/\{[\s\S]*\}/)?.[0] || ''); } catch { return null; } };
        const cur = readJson(run(process.execPath, [checkScript], { timeout: 30000, silent: true }));
        const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
        const channel = getFlagValue(args, '--channel', 'stable');
        const latest = readJson(run(process.execPath, [resolveScript, '--platform', process.platform, '--arch', arch, '--channel', channel], { timeout: 60000, silent: true }));

        const curVer = cur?.version || '?';
        const newVer = latest?.downloadVersion || '?';
        console.log(`当前版本: ${curVer}`);
        console.log(`官方最新: ${newVer}${latest?.kind && latest.kind !== channel ? `（${latest.kind} 版）` : ''}`);
        if (latest?.fallbackReason) console.log(`说明: ${latest.fallbackReason}`);
        const cmp = (a, b) => {
          const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
          for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
            const d = (pa[i] || 0) - (pb[i] || 0);
            if (d) return d;
          }
          return 0;
        };
        if (curVer === '?' || newVer === '?') {
          console.log('\n无法比较版本（取值失败），可手动查看官方下载页。');
        } else if (cmp(curVer, newVer) >= 0) {
          console.log(`\n无需更新（当前版本${cmp(curVer, newVer) > 0 ? '比官方下载页的还新' : '已是最新'}）`);
        } else {
          console.log('\n有新版可装');
          if (latest?.url) console.log(`下载: ${latest.url}`);
          console.log('注意: 升级后先跑 mp doctor --diff 看官方工具有无改名/新增');
        }
        break;
      }
      // mp doctor --diff：对比上次快照，报告官方工具的新增/删除/改名。
      // 官方升级时可能一次改动多个工具名，自动对比能发现旧命令失效的原因。
      if (hasFlag(args, '--diff')) {
        const { contracts } = readToolRegistry(WECHATIDE_SKILL_DIR);
        const current = Object.keys(contracts);
        const compatibility = getWechatideCompatibility();
        const hasSnapshot = existsSync(TOOLS_SNAPSHOT_FILE);
        let snap;
        if (hasSnapshot) {
          try { snap = JSON.parse(readFileSync(TOOLS_SNAPSHOT_FILE, 'utf8')); }
          catch { throw new Error('本地工具快照无法解析，已保留原文件'); }
        } else {
          const baseline = readContractBaseline(WECHATIDE_BASELINE_FILE);
          snap = { version: baseline.reviewedVersion, tools: Object.keys(baseline.toolContracts), toolContracts: baseline.toolContracts };
        }
        const diff = compareRegistrySnapshot(snap, contracts);
        const saved = hasFlag(args, '--save');
        if (saved) {
          secureWriteFile(TOOLS_SNAPSHOT_FILE, JSON.stringify({
            schemaVersion: 1, version: compatibility.version, tools: current, toolContracts: contracts,
          }, null, 2));
        }
        const report = {
          baselineSource: hasSnapshot ? 'local_snapshot' : 'bundled_reviewed_contracts',
          beforeVersion: snap.version ?? null,
          currentVersion: compatibility.version,
          beforeCount: snap.tools.length,
          currentCount: current.length,
          ...diff,
          snapshotSaved: saved,
          compatibility,
        };
        if (hasFlag(args, '--json')) {
          console.log(JSON.stringify(withMpSchema(report), null, 2));
        } else {
          console.log(`版本记录: ${report.beforeVersion || '未知'} → ${report.currentVersion || '未知'}`);
          console.log(`工具数: ${report.beforeCount} → ${report.currentCount}`);
          for (const [label, ids] of [['新增', diff.added], ['移除', diff.removed], ['参数或调用契约变化', diff.changed]]) {
            if (ids?.length) console.log(`${label} (${ids.length}): ${ids.join(', ')}`);
          }
          if (diff.changed === null) console.log('旧快照只有名称，无法比较历史参数；已另对比随附契约基线。');
          if (!hasSnapshot) console.log('未创建本地快照；本次与随附的已审查注册表比较。');
          console.log(saved ? '已保存本地差异快照；这不代表运行时兼容验证通过。' : '只读检查；仅 --save 会保存本地快照。');
        }
        if (compatibility.needsCompatibilityReview || diff.removed.length || diff.changed?.length) process.exitCode = 1;
        break;
      }
      const compatibility = getWechatideCompatibility();
      const sessions = listProjectSessions().map((session) => ({
        targetDir: session.targetDir,
        wsEndpoint: session.wsEndpoint || null,
        invalidReason: session.invalidReason || null,
      }));
      const report = { compatibility, sessions, current: loadSession()?.targetDir || null };
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(withMpSchema(report), null, 2));
        if (compatibility.needsCompatibilityReview) process.exitCode = 1;
        break;
      }
      const dch = detectDevtoolsChannel();
      console.log(`devtools_channel: ${dch ? `${dch.channel} (${dch.version})` : '未知'}${dch?.channel === 'Nightly' ? '  警告：如遇兼容问题可改用稳定版或 RC' : ''}`);
      console.log(`wechatide_installed: ${compatibility.installed ? 'yes' : 'no'}`);
      console.log(`wechatide_version: ${compatibility.version || '-'}`);
      console.log(`wechatide_tools: ${compatibility.toolCount}`);
      console.log(`version_source: ${compatibility.versionSource}`);
      console.log(`reviewed_registry_version: ${compatibility.reviewedVersion || '-'}`);
      console.log(`contract_status: ${compatibility.contractStatus}`);
      console.log('runtime_verified: no（本次未连接 IDE）');
      console.log(`compatibility_review: ${compatibility.needsCompatibilityReview ? 'required' : 'not_required'}`);
      if (compatibility.changes?.added.length) console.log(`新增工具: ${compatibility.changes.added.join(', ')}`);
      if (compatibility.changes?.removed.length) console.log(`已移除工具: ${compatibility.changes.removed.join(', ')}`);
      if (compatibility.changes?.changed.length) console.log(`契约已变化: ${compatibility.changes.changed.join(', ')}`);
      if (compatibility.error) console.log(`检查错误: ${compatibility.error}`);
      console.log(`registered_sessions: ${sessions.length}`);
      console.log('说明: doctor 只读检查；官方技能升级后先复跑契约测试，不直接修改应用包');
      if (compatibility.needsCompatibilityReview) process.exitCode = 1;
      break;
    }

    // ─── use：切换当前项目（后续 diagnose/console 等作用于它）───
    case 'use': {
      const input = args[1];
      if (!input) {
        console.error('用法: mp use <项目路径>');
        process.exit(1);
      }
      const target = resolve(input);
      const sess = loadProjectSession(target) || findRegisteredSession(listProjectSessions(), target);
      if (!sess) {
        console.error(`未找到已登记的项目: ${target}`);
        console.error('先 mp start 它，或 mp list 看已登记项目');
        process.exit(1);
      }
      if (!await sessionIsOnline(sess)) {
        console.error(`该项目连接已断开: ${sess.targetDir}`);
        console.error('用 mp start 重新连接');
        process.exit(1);
      }
      setCurrentProject(sess.targetDir);
      console.log(`OK: 当前项目切为 ${sess.targetDir}`);
      if (sess.wsEndpoint) console.log(`wsEndpoint: ${sess.wsEndpoint}`);
      else console.log(`通道: 官方服务端口（${sess.windowMode}）`);
      break;
    }

    // ─── connect ───
    case 'connect': {
      if (!checkConnection()) {
        console.log('连接失败');
        const session = loadSession();
        if (session?.targetDir) console.log(`当前项目: ${session.targetDir}`);
        process.exit(1);
      }
      const session = loadSession();
      console.log('连接成功');
      if (session?.wsEndpoint) {
        console.error('通道: 旧 WebSocket 自动化');
        console.log(`wsEndpoint: ${session.wsEndpoint}`);
      }
      if (session?.targetDir) console.log(`当前项目: ${session.targetDir}`);
      break;
    }

    // ─── status ───
    case 'status': {
      const session = loadSession();
      console.log(`session_file: ${SESSION_FILE}`);
      console.log(`session_exists: ${session ? 'yes' : 'no'}`);
      console.log(`log_file: ${LOG_FILE}`);
      console.log(`auto_port: ${session?.autoPort || DEFAULT_PORT}`);
      console.log(`ide_port: ${session?.idePort || detectRunningIdePort()}`);
      console.log(`ws_endpoint: ${session?.wsEndpoint || '-'}`);
      console.log(`connected: ${checkConnection() ? 'yes' : 'no'}`);
      console.log(`project_root: ${session?.projectRoot || '-'}`);
      console.log(`target_dir: ${session?.targetDir || '-'}`);
      const info = runMpTest(['info']);
      const match = info.match(/路径:\s*(.+)/);
      console.log(`current_page: ${match ? match[1] : '-'}`);
      break;
    }

    // ─── logs ───
    case 'logs': {
      const lines = Math.max(1, Number(args[1] || 20));
      console.log(`log_file: ${LOG_FILE}`);
      if (!existsSync(LOG_FILE)) {
        console.log('暂无日志');
        break;
      }
      const raw = readFileSync(LOG_FILE, 'utf-8').trim();
      const items = raw ? raw.split('\n').slice(-lines) : [];
      if (!items.length) {
        console.log('暂无日志');
        break;
      }
      items.forEach((line) => console.log(line));
      break;
    }

    // ─── console ───
    case 'console': {
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }
      const secondsArg = args[1] && !String(args[1]).startsWith('--') ? Number(args[1]) : 5;
      const seconds = Number.isFinite(secondsArg) && secondsArg > 0 ? secondsArg : 5;
      const level = getFlagValue(args, '--level', 'all');
      const evalCode = getFlagValue(args, '--eval', '');
      const emitTest = hasFlag(args, '--emit-test');
      const result = await collectDevtoolsConsole({ seconds, level, evalCode, emitTest });
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(withMpSchema(result), null, 2));
        break;
      }
      console.log(`监听: ${result.seconds}s`);
      console.log(`Console (${result.messages.length}):`);
      if (!result.messages.length) {
        console.log('  (none)');
      } else {
        for (const item of result.messages) {
          console.log(`  ${formatMpConsoleLine(item)}`);
        }
      }
      console.log(`Summary: total=${result.summary.total}, errors=${result.summary.errors}, warnings=${result.summary.warnings}`);
      break;
    }

    // ─── pages ───
    case 'pages': {
      const root = args[1] || process.cwd();
      const pages = findPages(resolve(root));
      if (pages.length === 0) {
        console.error('未找到 pages.json 或无页面配置');
        console.error('请指定项目根目录: mp pages /path/to/project');
        process.exit(1);
      }
      console.log(`共 ${pages.length} 个页面:\n`);
      pages.forEach((p, i) => console.log(`  [${i}] ${p}`));
      break;
    }

    // 查"页面重复跳转/返回要点两次"——run-all 用 reLaunch 直达页面测不出这类问题
    case 'navcheck': {
      if (args[1] && !explicitSession) {
        const registered = findRegisteredSession(listProjectSessions(), args[1]);
        if (registered) explicitSession = registered;
      }
      const root = resolve(args[1] || loadSession()?.projectRoot || process.cwd());
      console.log(`=== 重复跳转扫描: ${root} ===\n`);
      const findings = scanDuplicateNavigation(root);

      // 连着 IDE 就顺手取现场页面栈，有重复即实锤
      try {
        const stack = await readPageStack();
        console.log(`当前页面栈（${stack.length} 层）:`);
        stack.forEach((p, i) => console.log(`  ${i + 1}. ${p}`));
        const dup = stack.filter((p, i) => stack.indexOf(p) !== i);
        if (dup.length) {
          console.log(`\n页面栈里有重复页面: ${[...new Set(dup)].join(', ')}`);
          console.log('   这就是"返回要点两次"的现场证据——同一个页面被压了两层。\n');
        } else {
          console.log('  （栈内无重复）\n');
        }
      } catch (e) {
        console.log(`（未连接 IDE，跳过页面栈检查：${e.message}）\n`);
      }

      if (!findings.length) {
        console.log('源码扫描: 未发现重复跳转风险');
        break;
      }
      const high = findings.filter((f) => f.level === 'HIGH');
      const med = findings.filter((f) => f.level === 'MED');
      if (high.length) {
        console.log(`高风险 ${high.length} 处（基本可确定会重复）:`);
        for (const f of high) console.log(`  • ${f.where}  [${f.method}] ${f.api}\n    ${f.why}`);
        console.log('');
      }
      if (med.length) {
        console.log(`警告：待确认 ${med.length} 处（双击才会触发）:`);
        for (const f of med) console.log(`  • ${f.where}  [${f.method}] ${f.api} ${f.url || ''}\n    ${f.why}`);
        console.log('');
      }
      console.log('建议为 onShow 中的跳转添加条件，同页跳转使用 redirectTo。');
      console.log('点击触发跳转时可以加锁，防止连续点击导致重复入栈。');
      if (high.length) process.exitCode = 1;
      break;
    }

    // ─── test ───
    case 'test': {
      const page = args[1];
      if (!page) {
        console.error('用法: mp test <page>');
        console.error('示例: mp test /pages/index/index');
        process.exit(1);
      }

      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }

      console.log(`=== 测试: ${page} ===\n`);

      // watch = 跳转 + 监听日志 + 截图
      const result = runMpTest(['watch', page, '5']);
      console.log(result);
      console.log('\n=== 测试完成 ===');
      if (outputHasIssue(result)) process.exitCode = 1;
      break;
    }

    // ─── test-all ───
    case 'test-all': {
      const page = args[1] && !args[1].startsWith('--') ? args[1] : '';
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }

      if (page) {
        console.log(`=== 完整测试: ${page} ===\n`);
        const result = runMpTest(['test-all', page]);
        console.log(result);
        if (outputHasIssue(result)) process.exitCode = 1;
      } else {
        console.log('用法: mp test-all <page>');
        console.log('遍历所有页面: mp run-all');
      }
      break;
    }

    // ─── diagnose ───
    case 'diagnose': {
      const page = args[1] && !args[1].startsWith('--') ? args[1] : '';
      const consoleSeconds = getNumberFlagValue(args, '--console-seconds', 5);
      const shouldSaveConsole = !hasFlag(args, '--no-console-file');
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }

      let result = '';
      // 先挂监听 + 重载页面，抓住加载期（onLoad/onShow）抛出的错误，再跑 mp-test 其余检查
      const consoleResult = await collectDevtoolsConsole({ seconds: consoleSeconds, reLaunchPage: page || '' });
      if (page) {
        console.log(`=== 诊断: ${page} ===\n`);
        result = runMpTest(['diagnose', page]);
      } else {
        console.log('=== 诊断当前页面 ===\n');
        result = runMpTest(['diagnose']);
      }
      console.log(result);
      printConsoleResult(consoleResult);

      if (shouldSaveConsole) {
        const dir = createArtifactDir(`mp-diagnose-${sanitizeName(page || 'current')}`);
        const consolePath = join(dir, 'console.json');
        const diagnosePath = join(dir, 'diagnose.txt');
        writeJsonFile(consolePath, consoleResult);
        writeTextFile(diagnosePath, result);
        printArtifactSummary('诊断证据', { dir, console_json: consolePath, diagnose_txt: diagnosePath });
      }
      const diagnosis = parseDiagnoseSections(result);
      const consoleHasIssue = (consoleResult.summary?.errors || 0) > 0 || (consoleResult.summary?.warnings || 0) > 0;
      if (diagnosis.hasIssue || consoleHasIssue || outputHasIssue(result)) process.exitCode = 1;
      break;
    }

    // ─── inspect ───
    case 'inspect': {
      const page = args[1] && !String(args[1]).startsWith('--') ? args[1] : '';
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }
      const consoleSeconds = getNumberFlagValue(args, '--console-seconds', 3);
      const outputDir = getFlagValue(args, '--output', '');
      const report = await buildInspectReport({ page, outputDir, consoleSeconds });
      if (hasFlag(args, '--json')) {
        console.log(JSON.stringify(withMpSchema(report), null, 2));
        break;
      }
      console.log(`OK: 已生成小程序诊断包 ${report.inspectDir}`);
      console.log(`页面: ${report.page}`);
      console.log(`控制台: ${summarizeConsole(report.console)}`);
      console.log(`JSON: ${report.jsonPath}`);
      console.log(`Console JSON: ${report.consolePath}`);
      console.log(`Diagnose: ${report.diagnosePath}`);
      if (report.screenshotPath) console.log(`截图: ${report.screenshotPath}`);
      break;
    }

    // ─── screenshot ───
    case 'screenshot': {
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }
      const result = runMpTest(['screenshot', ...args.slice(1)]);
      console.log(result);
      break;
    }

    // ─── snapshot ───
    case 'snapshot': {
      const page = args[1] && !args[1].startsWith('--') ? args[1] : '';
      if (!usesOfficialAutomation(loadSession()) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }

      if (page) {
        // 先跳转
        console.log(`跳转到: ${page}`);
        runMpTest(['relaunch', page]);
        sleepSync(2000);
      }

      // 获取页面信息
      console.log('\n--- 页面信息 ---');
      const info = runMpTest(['info']);
      console.log(info);

      // 获取页面数据
      console.log('\n--- 页面数据 ---');
      const data = runMpTest(['data']);
      console.log(data);

      // 获取元素
      console.log('\n--- 可交互元素 ---');
      // 常见的可交互元素选择器
      const selectors = ['button', 'input', 'navigator', '.btn', '.tab', 'picker', 'switch', 'slider'];
      for (const sel of selectors) {
        const elResult = runMpTest(['elements', sel]);
        if (elResult && !elResult.includes('未找到') && !elResult.includes('ERROR') && !elResult.includes('error')) {
          console.log(`  ${sel}: ${elResult}`);
        }
      }

      // 截图
      console.log('\n--- 截图 ---');
      const ssResult = runMpTest(['screenshot']);
      console.log(ssResult);
      const removed = cleanupTestScreenshot(ssResult);
      if (removed > 0) console.log(`已清理测试截图: ${removed} 张`);
      break;
    }

    // ─── run-all ───
    case 'run-all': {
      const positionalRoot = firstPositional(args.slice(1), new Set(['--console-seconds']));
      if (positionalRoot && !explicitSession) {
        const targetDir = resolveTargetDir(positionalRoot).targetDir;
        if (targetDir && loadSession()?.targetDir !== targetDir) selectExplicitProject(positionalRoot);
      }
      const session = loadSession();
      const root = positionalRoot || session?.projectRoot || process.cwd();
      const consoleSeconds = getNumberFlagValue(args, '--console-seconds', 3);
      if (!usesOfficialAutomation(session) && !checkConnection()) {
        console.error('ERROR: 未连接，先运行: mp start');
        process.exit(1);
      }

      const apiBase = detectApiBaseUrl(resolve(root));
      if (apiBase) {
        const probe = checkLocalApiReachable(apiBase);
        if (!probe.ok) {
          console.error(`ERROR: 本地后端不可达 (${probe.host}:${probe.port})`);
          console.error(`请先启动后端服务，再执行: mp run-all ${resolve(root)}`);
          process.exit(1);
        }
      }

      const pages = findPages(resolve(root), session?.targetDir);
      if (pages.length === 0) {
        console.error('未找到页面，请指定项目路径: mp run-all /path/to/project');
        process.exit(1);
      }

      console.log(`========== 小程序全页面测试 ==========`);
      console.log(`共 ${pages.length} 个页面\n`);

      const runDir = createArtifactDir('mp-run-all');
      console.log(`证据目录: ${runDir}\n`);

      const results = [];

      for (let i = 0; i < pages.length; i++) {
        const page = pages[i];
        console.log(`[${i + 1}/${pages.length}] 测试: ${page}`);
        console.log('-'.repeat(40));

        const pageName = sanitizeName(page);
        const diagnosePath = join(runDir, `${pageName}-diagnose.txt`);
        const consolePath = join(runDir, `${pageName}-console.json`);
        let consoleResult;
        let result;
        let error;
        let retried = false;
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            consoleResult = await collectDevtoolsConsole({ seconds: consoleSeconds, reLaunchPage: page });
            result = runMpTest(['diagnose', page]);
            error = null;
            break;
          } catch (caught) {
            error = caught;
            if (attempt || !(caught.channel || isChannelError(caught.message))) break;
            retried = true;
            console.log(`  自动化通道异常（${caught.message}），2 秒后重试一次...`);
            await new Promise((done) => setTimeout(done, 2000));
          }
        }
        writeTextFile(diagnosePath, result ?? error.message);
        writeJsonFile(consolePath, consoleResult ?? { messages: [], error: redactText(error.message) });
        const evidence = { page, diagnosePath, consolePath, ...(retried ? { retried } : {}) };

        if (!error) {
          const { hasIssue, knownToolIssue } = parseDiagnoseSections(result);
          const hasConsoleIssue = Boolean(consoleResult.summary?.errors || consoleResult.summary?.warnings);
          if (hasIssue || hasConsoleIssue || (!knownToolIssue && outputHasIssue(result))) {
            console.log(result);
            printConsoleResult(consoleResult);
            results.push({ ...evidence, status: 'FAIL', detail: result, console: consoleResult.summary });
          } else {
            const detail = knownToolIssue ? '（已忽略旧通道已知异常）' : retried ? '（重试后通过）' : '';
            console.log(`  PASS${detail}`);
            console.log(`  Console: ${summarizeConsole(consoleResult)}`);
            results.push({ ...evidence, status: 'PASS', ...(knownToolIssue ? { ignoredToolIssue: true } : {}), console: consoleResult.summary });
          }
        } else if (error.channel || isChannelError(error.message)) {
          const project = session?.targetDir || resolveTargetDir(root).targetDir;
          const route = page.replace(/^\//, '');
          const verify = (ext) => project && callWechatideJson(
            `compile_${ext}`, ['--project', project, '--file-path', `${route}.${ext}`], { timeout: 30000 },
          );
          const wxml = verify('wxml');
          const wxss = verify('wxss');
          const compileOk = !compileHasError(wxml) && !compileHasError(wxss);
          console.log(`  CHANNEL: 自动化通道异常${compileOk ? '（服务端口交叉验证：该页编译正常）' : '（服务端口交叉验证未通过，需人工确认）'}`);
          results.push({ ...evidence, status: 'CHANNEL', detail: error.message, compileOk });
        } else {
          console.log(`  ERROR: ${error.message}`);
          results.push({ ...evidence, status: 'ERROR', detail: error.message });
        }
        console.log('');
      }

      // 汇总
      const passed = results.filter(r => r.status === 'PASS').length;
      const channel = results.filter(r => r.status === 'CHANNEL').length;
      const failed = results.filter(r => r.status !== 'PASS' && r.status !== 'CHANNEL').length;
      const ignoredToolIssues = results.filter(r => r.ignoredToolIssue).length;

      console.log('========== 测试报告 ==========');
      console.log(`通过: ${passed}/${results.length}`);
      console.log(`失败: ${failed}/${results.length}`);
      if (channel > 0) {
        console.log(`自动化通道超时: ${channel}/${results.length}（工具通道问题，不代表页面有错）`);
        const compiled = results.filter(r => r.status === 'CHANNEL' && r.compileOk).length;
        if (compiled > 0) console.log(`  其中 ${compiled} 个已用服务端口交叉验证：编译正常`);
        console.log('  这些页面需要单独复测: mp test <页面> 或 mp ide simulator_open_page --page <页面>');
      }
      if (ignoredToolIssues > 0) {
        console.log(`忽略工具已知异常: ${ignoredToolIssues}/${results.length}`);
      }
      console.log('');

      if (failed > 0) {
        console.log('失败页面（页面/接口真有问题）:');
        results.filter(r => r.status !== 'PASS' && r.status !== 'CHANNEL').forEach(r => {
          console.log(`  [${r.status}] ${r.page}${r.consolePath ? ` console=${r.consolePath}` : ''}`);
        });
      }
      if (channel > 0) {
        console.log('通道超时页面（未完成检查，需复测）:');
        results.filter(r => r.status === 'CHANNEL').forEach(r => {
          console.log(`  [CHANNEL] ${r.page}${r.compileOk ? '  编译正常' : ''}`);
        });
      }
      writeJsonFile(join(runDir, 'summary.json'), { createdAt: new Date().toISOString(), root: resolve(root), results });
      console.log(`证据目录: ${runDir}`);
      console.log('================================');
      // 通道超时也算没测完，同样返回非零——但报告里已把它和"页面真有问题"分开，不会误判成代码有错
      if (failed > 0 || channel > 0) process.exitCode = 1;
      break;
    }

    // ─── 服务端口通道（借鉴官方，走 IDE 服务端口 23572，不依赖自动化；自动化卡死时用这个）───
    case 'verify': {
      // mp verify [页面路径] [--project P]  —— 编译校验 WXML+WXSS，权威判代码对不对，绕开自动化
      // 必须跳过带值 flag 的值，否则 `mp verify --project <路径>` 会把路径当成页面名
      const explicitPage = firstPositional(args.slice(1), new Set(['--project']));
      const project = resolveDevtoolsProject(getFlagValue(args, '--project', ''));
      if (!project) {
        console.error('ERROR: 无法确定项目。先 mp start <项目> 或传 --project <mp-weixin 产物目录>');
        process.exit(1);
      }
      const pages = explicitPage
        ? [explicitPage.replace(/\.(wxml|wxss|js|vue|ts)$/, '')]
        : readArtifactPages(project);
      if (!pages.length) {
        console.error('ERROR: 未找到页面（app.json 读取失败？）。可显式传页面，如 mp verify pages/index/index');
        process.exit(1);
      }
      // 项目未就绪时，逐页编译会都超时，容易被误判为页面代码错误。
      // 先试编首页，只在超时类故障时中止。project_list 只表示项目登记状态，无法代替实际编译探测。
      const probe = callWechatideJson('compile_wxml', ['--project', project, '--file-path', `${pages[0]}.wxml`], { timeout: 30000 });
      const probeText = JSON.stringify(probe || {});
      if (/ETIMEDOUT|ETIME\b|"Timeout"|\\nTimeout|timed out/i.test(probeText)) {
        console.error('ERROR: 编译通道无响应（试编第一个页面即超时）。继续跑会每页干等到超时并报出一片 FAIL，那不代表代码有错。');
        console.error(`项目: ${project}`);
        console.error('多半是该项目未在微信开发者工具中打开/就绪。先打开再校验:');
        console.error(`  mp start ${project}`);
        process.exit(1);
      }
      console.log(`服务端口编译校验（${pages.length} 个页面，不依赖自动化通道）...\n`);
      let pass = 0;
      let fail = 0;
      for (const pg of pages) {
        const wxml = callWechatideJson('compile_wxml', ['--project', project, '--file-path', `${pg}.wxml`], { timeout: 60000 });
        const wxss = callWechatideJson('compile_wxss', ['--project', project, '--file-path', `${pg}.wxss`], { timeout: 60000 });
        const badWxml = compileHasError(wxml);
        const badWxss = compileHasError(wxss);
        if (badWxml || badWxss) {
          fail += 1;
          console.log(`  [FAIL] ${pg}`);
          if (badWxml) console.log(`     WXML: ${JSON.stringify(wxml.result ?? wxml).slice(0, 220)}`);
          if (badWxss) console.log(`     WXSS: ${JSON.stringify(wxss.result ?? wxss).slice(0, 220)}`);
        } else {
          pass += 1;
          console.log(`  [PASS] ${pg}`);
        }
      }
      console.log(`\n编译校验: 通过 ${pass}/${pages.length}, 失败 ${fail}`);
      if (fail > 0) process.exit(1);
      break;
    }

    case 'devconsole': {
      // mp devconsole [过滤词] [--level error] [--project P]  —— 读 DevTools 控制台（服务端口，可靠）
      const project = getFlagValue(args, '--project', '');
      const level = getFlagValue(args, '--level', '');
      const kw = firstPositional(args.slice(1), new Set(['--project', '--level']));
      const grep = buildGrepCommand(kw, level);
      const fwd = ['--command', grep];
      if (project) fwd.push('--project', project);
      const res = callWechatideJson('get_simulator_console', fwd, { timeout: 60000 });
      printDevBuffer(res, '控制台');
      break;
    }

    case 'devnetwork': {
      // mp devnetwork [过滤词] [--project P]  —— 读 DevTools 网络（服务端口）
      const project = getFlagValue(args, '--project', '');
      const kw = firstPositional(args.slice(1), new Set(['--project']));
      const grep = buildGrepCommand(kw);
      const fwd = ['--command', grep];
      if (project) fwd.push('--project', project);
      const res = callWechatideJson('get_simulator_network', fwd, { timeout: 60000 });
      printDevBuffer(res, '网络');
      break;
    }

    case 'tools': {
      // mp tools [过滤]  —— 列出当前官方 wechatide 全部工具名（读实时 tools.yaml，自动跟随官方版本）
      const kw = (args[1] || '').toLowerCase();
      const registry = join(WECHATIDE_SKILL_DIR, 'wechatide-tools', 'references', 'tools.yaml');
      if (!existsSync(registry)) {
        console.error(`ERROR: 找不到工具注册表 ${registry}（微信开发者工具是否已安装？）`);
        process.exit(1);
      }
      let list = [];
      try { list = JSON.parse(readFileSync(registry, 'utf-8')).tools || []; } catch (e) {
        console.error('ERROR: 解析 tools.yaml 失败:', e.message); process.exit(1);
      }
      const ver = knownWechatideVersion() || '?';
      const rows = list
        .filter((t) => !kw || (t.id + (t.name || '')).toLowerCase().includes(kw))
        .sort((a, b) => a.id.localeCompare(b.id));
      console.log(`官方 wechatide v${ver} 工具（共 ${list.length}，匹配 ${rows.length}）：用 mp ide <工具名> 调用\n`);
      for (const t of rows) console.log(`  ${t.id.padEnd(28)} ${t.name || ''}`);
      break;
    }

    case 'ide': {
      // 通用透传口：mp ide <wechatide工具名> [flags...]
      // 自动判断要不要 --project：appid 类工具（云函数部署/数据库/存储、login、appids 等）不加 --project
      // 官方改名/加工具都不用改 mp——先 `mp tools [关键词]` 查当前名，再 mp ide。
      const tool = args[1];
      if (!tool) {
        console.error('用法: mp ide <wechatide工具名> [flags...]  （先用 mp tools [关键词] 查当前工具名）');
        process.exit(1);
      }
      // mp ide <工具名> --help：直接打参数表，不用去翻 tools.yaml
      const toolSchema = getToolSchema(tool);
      if (hasFlag(args, '--help') || hasFlag(args, '-h')) {
        if (!toolSchema) { console.error(`没有这个工具: ${tool}（用 mp tools <关键词> 查当前工具名）`); process.exit(1); }
        console.log(formatToolSchema(toolSchema));
        break;
      }
      if (tool === 'upload') {
        console.log('upload 自动改走开发者 CLI（= mp upload），不经过官方 AI 上传入口。');
        doCliUpload(args);
        break;
      }
      // 调用前本地校验必填参数：缺了直接把参数表打出来，比让官方报错再猜一轮强
      if (toolSchema) {
        const missing = missingRequiredArgs(toolSchema, args.slice(2));
        if (missing.length) {
          console.error(`ERROR: 缺少必填参数: ${missing.join(' ')}\n`);
          console.error(formatToolSchema(toolSchema));
          process.exit(1);
        }
      }
      // 打开项目窗口前，先确保「不校验合法域名」已勾选（写进 private.config.json）。
      // 否则不管从哪条路径开窗，都可能要用户手动去勾一次；--no-fix-setting 可关。
      if (tool === 'open_project_window' && !hasFlag(args, '--no-fix-setting')) {
        const proj = resolveDevtoolsProject(getFlagValue(args, '--project') || getFlagValue(args, '-p'));
        if (proj) for (const line of ensureDevUrlCheck(proj)) console.log(`  ${line}`);
      }
      const noProject = hasFlag(args, '--no-project');
      const passArgs = args.slice(2).filter((a) => a !== '--no-project' && a !== '--no-poll');
      const res = callWechatideJson(tool, passArgs, { timeout: 300000, noProject });
      console.log(JSON.stringify(res, null, 2));
      // 云部署等异步任务返回 pending 和 taskId。默认轮询到终态，省去手动查询。
      // 开发者工具仍可能要求确认授权，--no-poll 可关闭轮询。
      const { status, taskId } = extractTask(res);
      if (status === 'pending' && taskId && !hasFlag(args, '--no-poll')) {
        console.log(`\n异步任务 pending（taskId=${taskId}）。如开发者工具弹授权框请点一下；mp 自动轮询到完成...`);
        const final = pollWechatideTask(taskId, { maxTries: 12, intervalSec: 5 });
        if (final.timedOut) {
          console.error('轮询超时（~60s）仍 pending：请在开发者工具内完成确认后，用 mp ide polling_task_result --task-id ' + taskId + ' 再查。');
          process.exitCode = 1;
        } else {
          console.log(`最终状态: ${final.status}`);
          console.log(JSON.stringify(final.res, null, 2));
          if (final.status !== 'success') process.exitCode = 1;
        }
      } else if (res && res.ok === false) {
        process.exitCode = 1;
      }
      break;
    }

    case 'upload': {
      doCliUpload(args);
      break;
    }

    case 'fixappid': {
      // 从微信 AppID 确定性派生本地 DCloud AppID（__UNI__），使同一个项目重复执行时保持标识稳定。
      const dryRun = hasFlag(args, '--dry') || hasFlag(args, '--dry-run');
      const startArg = firstPositional(args.slice(1));
      const candidates = findUniManifest(startArg).filter(isUniManifest);
      if (candidates.length === 0) {
        console.error('未找到 uniapp 的 manifest.json。');
        console.error('用法: mp fixappid [uniapp源码目录或manifest.json路径] [--dry]');
        process.exit(1);
      }
      if (candidates.length > 1) {
        console.error(`找到多个 manifest.json，请指定其一（传路径给 mp fixappid）：`);
        candidates.forEach((c) => console.error('  ' + c));
        process.exit(1);
      }
      const r = normalizeDcloudAppid(candidates[0], { dryRun });
      if (!r.ok) { console.error(`ERROR: ${r.error}`); process.exit(1); }
      console.log(`manifest: ${r.manifestPath}`);
      console.log(`种子来源: ${r.seedSource}（seed="${r.seed}"）`);
      if (!r.changed) {
        console.log(`DCloud AppID 已是稳定值，无需修改: ${r.id}`);
      } else if (r.dryRun) {
        console.log(`[dry-run] 将把 DCloud AppID: ${r.from || '(空)'} → ${r.id}（未写入，去掉 --dry 生效）`);
      } else {
        console.log(`DCloud AppID 已归一: ${r.from || '(空)'} → ${r.id}`);
      }
      break;
    }

    // ─── 透传给 mp-test ───
    default: {
      if (cmd === 'navigate') {
        const route = normalizeMiniProgramRoute(args[1]);
        if (isTabBarRoute(loadSession()?.targetDir, route)) {
          console.error(`目标是 tabBar 页（${route}），请用 mp switchtab ${route}`);
          process.exitCode = 1;
          break;
        }
      }
      const passArgs = args.slice();
      const result = runMpTest(passArgs);
      console.log(result);
      if (cmd !== 'eval' && outputHasIssue(result)) process.exitCode = 1;
      break;
    }
  }
}

main().catch(e => {
  console.error(`FATAL: ${e.message}`);
  process.exit(1);
});
