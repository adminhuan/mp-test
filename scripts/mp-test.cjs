#!/usr/bin/env node
/**
 * 微信小程序自动化测试通用脚本
 * 用法: mp-test <command> [options]
 *
 * 命令:
 *   connect                          测试连接
 *   info                             获取当前页面信息和系统信息
 *   navigate <url>                   跳转页面(navigateTo)
 *   relaunch <url>                   重启到页面(reLaunch，可跳过登录)
 *   switchtab <url>                  切换 tab 页
 *   back                             返回上一页
 *   screenshot [filename]            截图
 *   data                             获取当前页面数据
 *   element <selector>               查找元素
 *   elements <selector>              查找多个元素
 *   tap <selector>                   点击元素
 *   input <selector> <text>          输入文字
 *   logs [seconds]                   监听控制台日志(默认5秒)
 *   watch <url> [seconds]            跳转页面并监听日志(默认5秒)
 *   callwx <method> [argsJson]       调用 wx.* API
 *   eval <jsCode>                    在小程序中执行 JS
 *   pagestack                        获取页面栈
 *   setdata <jsonData>               设置页面数据
 *   scrollto <top>                   滚动到指定位置
 *   storage                          查看本地存储
 *   diagnose [url]                   主动诊断：废弃API、网络连通、页面异常
 *   diagnose-action tap <selector>   监听后点击，捕获短暂提示与扩展通道并保存证据
 *   test-all [url]                   完整自动化检查(可选跳转页面)
 *
 * 环境变量:
 *   MP_WS_ENDPOINT     WebSocket 地址 (默认 ws://localhost:9420)
 *   MP_SCREENSHOT_DIR  截图保存目录 (默认 /tmp)
 */

const { automationErrorMessage, createOfficialAutomation } = require('./mp-official-automation.cjs');
const path = require('path');
const { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } = require('fs');
const { extractBusinessSignals, loadMpDiagnosticConfig, withMpDiagnosticMetadata } = require('./mp-diagnostic-utils.cjs');

const WS_ENDPOINT = process.env.MP_WS_ENDPOINT || 'ws://localhost:9420';
const SCREENSHOT_DIR = process.env.MP_SCREENSHOT_DIR || '/tmp';
const ARTIFACT_DIR = process.env.MP_ARTIFACT_DIR || '/tmp/mp-inspect';
const DISABLE_SCREENSHOT = process.env.MP_DISABLE_SCREENSHOT === '1';
const KEEP_SCREENSHOT = process.env.MP_KEEP_SCREENSHOT === '1';

const SENSITIVE_KEY_PATTERN = /(?:password|passwd|pwd|token|secret|authorization|cookie|session|openid|unionid|phone|mobile|apiKey|accessKey)/i;
const SENSITIVE_TEXT_PATTERNS = [
  [/(["']?(?:token|secret|password|cookie|openid|unionid|phone|mobile|apiKey|accessKey)["']?\s*[:=]\s*["'])[^"']*(["'])/gi, '$1<redacted>$2'],
  [/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, '$1<redacted>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>'],
  [/((?:token|secret|password|cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1<redacted>'],
];

function redactText(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

function redactValue(value, key = '', seen = new WeakSet()) {
  if (SENSITIVE_KEY_PATTERN.test(String(key))) return '<redacted>';
  if (typeof value === 'string') return redactText(value);
  if (!value || typeof value !== 'object') return value;
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, '', seen));
  return Object.fromEntries(Object.entries(value).map(([childKey, childValue]) => [
    childKey,
    redactValue(childValue, childKey, seen),
  ]));
}

function safeJson(value, spacing = 2) {
  return JSON.stringify(redactValue(value), null, spacing);
}

function sanitizeUrl(value) {
  try {
    const url = new URL(String(value || ''));
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return redactText(value);
  }
}

const args = process.argv.slice(2);
const command = args[0];

if (!command || ['--help', '-h', 'help'].includes(command)) {
  console.log('用法: mp-test <command> [options]');
  console.log('命令: connect, info, navigate, relaunch, switchtab, back, screenshot, data, element, elements, tap, input, logs, watch, callwx, eval, pagestack, setdata, scrollto, storage, diagnose, diagnose-action, test-all');
  process.exit(0);
}

// 日志收集器（带去重，多 webview 层会重复触发）
async function setupLogCollector(mini) {
  await mini.startLogs?.();
  const logs = [];
  let lastLogKey = '';
  let lastLogTime = 0;
  mini.on('console', (msg) => {
    const text = redactText(msg.args.join(' '));

    const key = msg.type + ':' + text;
    const now = Date.now();
    // 100ms 内相同内容视为重复
    if (key === lastLogKey && now - lastLogTime < 100) return;
    lastLogKey = key;
    lastLogTime = now;
    const entry = { type: msg.type, args: [text], t: now };
    logs.push(entry);
    const time = new Date().toLocaleTimeString();
    console.log(`  [${time}] [${msg.type.toUpperCase()}] ${text}`);
  });
  let lastExcKey = '';
  let lastExcTime = 0;
  mini.on('exception', (err) => {
    const key = redactText(automationErrorMessage(err));
    const now = Date.now();
    if (key === lastExcKey && now - lastExcTime < 100) return;
    lastExcKey = key;
    lastExcTime = now;
    const entry = { type: 'EXCEPTION', message: key, stack: redactText(err.stack), t: now };
    logs.push(entry);
    const time = new Date().toLocaleTimeString();
    console.log(`  [${time}] [EXCEPTION] ${key}`);
    if (err.stack) console.log(`    ${redactText(err.stack.split('\n')[0])}`);
  });
  return logs;
}

function printLogs(logs) {
  const errors = logs.filter(l => l.type === 'error' || l.type === 'EXCEPTION');
  const warns = logs.filter(l => l.type === 'warn');
  console.log(`\n--- 日志统计: 共 ${logs.length} 条 (错误: ${errors.length}, 警告: ${warns.length}) ---`);
  if (errors.length > 0) {
    console.log('\n错误日志:');
    errors.forEach(l => {
      console.log(`  [${l.type.toUpperCase()}] ${l.args ? l.args.join(' ') : l.message}`);
    });
  }
}

function cleanupScreenshotFile(filepath) {
  if (KEEP_SCREENSHOT || !filepath) return false;
  try {
    if (!existsSync(filepath)) return false;
    unlinkSync(filepath);
    return true;
  } catch {
    return false;
  }
}

function normalizeRoute(route) {
  return String(route || '').replace(/^\/+/, '').split('?')[0];
}

async function waitForRoute(mini, targetRoute, timeoutMs = 5000, intervalMs = 200) {
  const normalizedTarget = normalizeRoute(targetRoute);
  const startedAt = Date.now();
  let currentPage;
  let stack = [];

  while (Date.now() - startedAt <= timeoutMs) {
    try { currentPage = await mini.currentPage(); }
    catch (error) {
      if (!error.channel) throw error;
    }
    if (normalizeRoute(currentPage?.path) === normalizedTarget) {
      return { ok: true, page: currentPage };
    }
    if (!mini.official) stack = await mini.pageStack();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  return { ok: false, page: currentPage, stack };
}

async function invokeWxRoute(mini, method, options = {}) {
  try {
    return {
      result: await mini.callWxMethod(method, options),
      error: null,
    };
  } catch (error) {
    return {
      result: null,
      error,
    };
  }
}

async function installActionCapture(mini) {
  await mini.evaluate(() => {
    if (typeof window.__mpActionCaptureRestore === 'function') window.__mpActionCaptureRestore();
    const startedAt = Date.now();
    const events = [];
    const originals = {
      showToast: wx.showToast,
      hideToast: wx.hideToast,
      showModal: wx.showModal,
      showLoading: wx.showLoading,
      hideLoading: wx.hideLoading,
      request: wx.request,
      uploadFile: wx.uploadFile,
      downloadFile: wx.downloadFile,
      connectSocket: wx.connectSocket,
      requestPayment: wx.requestPayment,
      cloudCallFunction: wx.cloud?.callFunction,
      error: console.error,
      warn: console.warn,
    };
    const add = (type, detail = {}) => events.push({ atMs: Date.now() - startedAt, type, ...detail });
    const compactData = (data) => {
      try {
        const text = JSON.stringify(data);
        return text.length <= 4096 ? data : `${text.slice(0, 4096)}...[truncated ${text.length - 4096} chars]`;
      } catch {
        return String(data).slice(0, 4096);
      }
    };

    wx.showToast = function(options = {}) {
      add('toast', { title: String(options.title || ''), icon: String(options.icon || ''), duration: Number(options.duration || 1500) });
      return originals.showToast.call(wx, options);
    };
    wx.hideToast = function(options = {}) {
      add('toast-hide');
      return originals.hideToast.call(wx, options);
    };
    wx.showModal = function(options = {}) {
      add('modal', { title: String(options.title || ''), content: String(options.content || '') });
      return originals.showModal.call(wx, options);
    };
    wx.showLoading = function(options = {}) {
      add('loading', { title: String(options.title || '') });
      return originals.showLoading.call(wx, options);
    };
    wx.hideLoading = function(options = {}) {
      add('loading-hide');
      return originals.hideLoading.call(wx, options);
    };
    wx.request = function(options = {}) {
      const requestOptions = { ...options };
      const originalSuccess = options.success;
      const originalFail = options.fail;
      add('request', { method: String(options.method || 'GET').toUpperCase(), url: String(options.url || '') });
      requestOptions.success = function(response) {
        add('response', {
          method: String(options.method || 'GET').toUpperCase(),
          url: String(options.url || ''),
          statusCode: Number(response.statusCode || 0),
          data: compactData(response.data),
        });
        if (originalSuccess) originalSuccess.call(this, response);
      };
      requestOptions.fail = function(error) {
        add('request-failed', { method: String(options.method || 'GET').toUpperCase(), url: String(options.url || ''), error: String(error?.errMsg || error || '') });
        if (originalFail) originalFail.call(this, error);
      };
      return originals.request.call(wx, requestOptions);
    };
    const wrapCallbackApi = (name, original) => {
      if (typeof original !== 'function') return original;
      return function(options = {}) {
        const requestOptions = { ...options };
        const originalSuccess = options.success;
        const originalFail = options.fail;
        add(`${name}-start`, {
          url: options.url ? String(options.url) : '',
          name: options.name ? String(options.name) : '',
        });
        requestOptions.success = function(response) {
          const safeResponse = name === 'upload'
            ? response?.data
            : (name === 'cloud-function'
              ? response?.result
              : { statusCode: Number(response?.statusCode || 0), errMsg: String(response?.errMsg || '') });
          add(`${name}-response`, {
            url: options.url ? String(options.url) : '',
            name: options.name ? String(options.name) : '',
            statusCode: Number(response?.statusCode || 0),
            data: compactData(safeResponse),
          });
          if (originalSuccess) originalSuccess.call(this, response);
        };
        requestOptions.fail = function(error) {
          add(`${name}-failed`, {
            url: options.url ? String(options.url) : '',
            name: options.name ? String(options.name) : '',
            error: String(error?.errMsg || error || ''),
          });
          if (originalFail) originalFail.call(this, error);
        };
        return original.call(this, requestOptions);
      };
    };
    wx.uploadFile = wrapCallbackApi('upload', originals.uploadFile);
    wx.downloadFile = wrapCallbackApi('download', originals.downloadFile);
    wx.requestPayment = wrapCallbackApi('payment', originals.requestPayment);
    if (wx.cloud && typeof originals.cloudCallFunction === 'function') {
      wx.cloud.callFunction = wrapCallbackApi('cloud-function', originals.cloudCallFunction);
    }
    if (typeof originals.connectSocket === 'function') {
      wx.connectSocket = function(options = {}) {
        add('websocket-start', { url: String(options.url || '') });
        const socketTask = originals.connectSocket.call(wx, options);
        socketTask?.onOpen?.(() => add('websocket-open', { url: String(options.url || '') }));
        socketTask?.onMessage?.((message) => add('websocket-message', { url: String(options.url || ''), data: compactData(message?.data) }));
        socketTask?.onError?.((error) => add('websocket-failed', { url: String(options.url || ''), error: String(error?.errMsg || error || '') }));
        socketTask?.onClose?.((event) => add('websocket-close', { url: String(options.url || ''), code: Number(event?.code || 0), reason: String(event?.reason || '') }));
        return socketTask;
      };
    }
    console.error = function() {
      add('console-error', { text: Array.from(arguments).map(String).join(' ') });
      return originals.error.apply(console, arguments);
    };
    console.warn = function() {
      add('console-warn', { text: Array.from(arguments).map(String).join(' ') });
      return originals.warn.apply(console, arguments);
    };
    window.__mpActionCapture = { events };
    window.__mpActionCaptureRestore = function() {
      wx.showToast = originals.showToast;
      wx.hideToast = originals.hideToast;
      wx.showModal = originals.showModal;
      wx.showLoading = originals.showLoading;
      wx.hideLoading = originals.hideLoading;
      wx.request = originals.request;
      wx.uploadFile = originals.uploadFile;
      wx.downloadFile = originals.downloadFile;
      wx.connectSocket = originals.connectSocket;
      wx.requestPayment = originals.requestPayment;
      if (wx.cloud && originals.cloudCallFunction) wx.cloud.callFunction = originals.cloudCallFunction;
      console.error = originals.error;
      console.warn = originals.warn;
      delete window.__mpActionCapture;
      delete window.__mpActionCaptureRestore;
    };
  });
}

async function collectActionCapture(mini, action, selector, diagnosticConfig) {
  const raw = await mini.evaluate(() => window.__mpActionCapture?.events);
  if (!Array.isArray(raw)) throw new Error('运行时拦截器返回异常，未完成操作诊断');
  const timeline = (Array.isArray(raw) ? raw : []).map((event) => {
    const item = redactValue(event);
    if (item.url) item.url = sanitizeUrl(item.url);
    if (item.type.endsWith('response') || item.type.endsWith('success') || item.type === 'websocket-message') {
      item.businessSignals = extractBusinessSignals(item.data, diagnosticConfig, redactText);
    }
    return item;
  }).sort((a, b) => Number(a.atMs || 0) - Number(b.atMs || 0));
  return withMpDiagnosticMetadata({
    action,
    selector,
    timeline,
    uiEvents: timeline.filter((event) => ['toast', 'toast-hide', 'modal', 'loading', 'loading-hide'].includes(event.type)).map((event) => JSON.parse(JSON.stringify(event))),
    responses: timeline.filter((event) => /(?:response|success|failed|websocket-(?:open|message|close))$/.test(event.type)).map((event) => JSON.parse(JSON.stringify(event))),
    businessSignals: [...new Set(timeline.flatMap((event) => event.businessSignals || []))],
  }, diagnosticConfig);
}

async function writeActionEvidence(mini, result, args) {
  const outputFlag = args.find((item) => String(item).startsWith('--output='));
  const outputIndex = args.indexOf('--output');
  const requested = outputFlag
    ? String(outputFlag).slice('--output='.length)
    : (outputIndex >= 0 ? args[outputIndex + 1] : '');
  const root = process.env.MP_PROJECT_ROOT || process.cwd();
  const evidenceDir = requested
    ? (path.isAbsolute(requested) ? requested : path.resolve(root, requested))
    : path.join(ARTIFACT_DIR, `mp-action-${Date.now()}`);
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
  try { chmodSync(evidenceDir, 0o700); } catch {}
  const timelinePath = path.join(evidenceDir, 'timeline.json');
  const screenshotPath = path.join(evidenceDir, 'screenshot.png');
  writeFileSync(timelinePath, JSON.stringify(result, null, 2), { mode: 0o600 });
  try { chmodSync(timelinePath, 0o600); } catch {}
  let screenshotSaved = false;
  try {
    await mini.screenshot({ path: screenshotPath });
    chmodSync(screenshotPath, 0o600);
    screenshotSaved = true;
  } catch {}
  return {
    dir: evidenceDir,
    timelinePath,
    screenshotPath: screenshotSaved ? screenshotPath : null,
    persistent: Boolean(requested),
  };
}

async function run() {
  let mini;
  let diagnosticsInjected = false;
  try {
    if (process.env.MP_OFFICIAL_PROJECT) {
      mini = createOfficialAutomation(process.env.MP_OFFICIAL_PROJECT);
      const expected = process.env.MP_EXPECTED_APPID;
      if (expected) {
        const actual = await mini.evaluate(() => wx.getAccountInfoSync?.().miniProgram?.appId);
        if (expected !== actual) throw new Error('项目运行时 AppID 不匹配，已阻止操作，避免串项目');
      }
    } else {
      const automator = require(process.env.MP_AUTOMATOR_MODULE || 'miniprogram-automator');
      mini = await automator.connect({ wsEndpoint: WS_ENDPOINT });
      if (process.env.MP_EXPECTED_APPID) {
        const actual = await mini.evaluate(() => wx.getAccountInfoSync?.().miniProgram?.appId);
        if (process.env.MP_EXPECTED_APPID !== actual) {
          await mini.disconnect();
          throw new Error('旧通道运行时 AppID 不匹配，已阻止操作，避免串项目');
        }
      }
    }
  } catch (e) {
    console.error('连接失败:', redactText(automationErrorMessage(e)));
    console.error(process.env.MP_OFFICIAL_PROJECT
      ? '请检查目标窗口和开发者工具服务端口'
      : '旧 WebSocket 通道，请先运行 mp start <项目路径> --legacy');
    process.exit(1);
  }

  try {
    const page = ['screenshot', 'eval', 'storage', 'pagestack', 'scrollto', 'callwx'].includes(command)
      ? null : await mini.currentPage();

    switch (command) {
      case 'connect': {
        console.log('连接成功');
        console.log('当前页面:', page.path);
        break;
      }

      case 'info': {
        const sysInfo = await mini.systemInfo();
        console.log('=== 系统信息 ===');
        console.log(JSON.stringify(sysInfo, null, 2));
        console.log('\n=== 当前页面 ===');
        console.log('路径:', page.path);
        const data = await page.data();
        console.log('数据:', safeJson(data).substring(0, 2000));
        const stack = await mini.pageStack();
        console.log('\n=== 页面栈 ===');
        stack.forEach((p, i) => console.log(`  [${i}] ${p.path}`));
        break;
      }

      case 'navigate': {
        const url = args[1];
        if (!url) { console.error('请指定页面路径，如: /pages/index/index'); process.exit(1); }
        const currentPath = normalizeRoute(page.path);
        const targetPath = normalizeRoute(url);
        if (currentPath === targetPath) {
          console.log('已在目标页面:', page.path);
          break;
        }

        let navigateError = null;
        try {
          await mini.navigateTo(url);
        } catch (err) {
          navigateError = err;
        }

        const routed = await waitForRoute(mini, url);
        if (!routed.ok) {
          const reason = navigateError === null ? '' : ` (${automationErrorMessage(navigateError)})`;
          throw new Error(`navigateTo 未到达目标页面: ${url}${reason}`);
        }

        console.log('已跳转到:', routed.page.path);
        if (navigateError?.message && /timeout/i.test(navigateError.message)) {
          console.log('提示: navigateTo 返回 timeout，但页面已成功跳转');
        }
        break;
      }

      case 'relaunch': {
        const url = args[1];
        if (!url) { console.error('请指定页面路径'); process.exit(1); }
        const { result, error: relaunchError } = await invokeWxRoute(mini, 'reLaunch', { url });

        const routed = await waitForRoute(mini, url);
        if (!routed.ok) {
          const reason = relaunchError === null ? '' : ` (${automationErrorMessage(relaunchError)})`;
          throw new Error(`reLaunch 未到达目标页面: ${url}${reason}`);
        }

        console.log('已重启到:', routed.page.path);
        if (result?.errMsg) {
          console.log(`提示: ${result.errMsg}`);
        } else if (relaunchError?.message && /timeout/i.test(relaunchError.message)) {
          console.log('提示: reLaunch 返回 timeout，但页面已成功跳转');
        }
        break;
      }

      case 'switchtab': {
        const url = args[1];
        if (!url) { console.error('请指定 tab 页路径'); process.exit(1); }
        const { result, error: switchError } = await invokeWxRoute(mini, 'switchTab', { url });

        const routed = await waitForRoute(mini, url);
        if (!routed.ok) {
          const reason = switchError === null ? '' : ` (${automationErrorMessage(switchError)})`;
          throw new Error(`switchTab 未到达目标页面: ${url}${reason}`);
        }

        console.log('已切换到:', routed.page.path);
        if (result?.errMsg) {
          console.log(`提示: ${result.errMsg}`);
        } else if (switchError?.message && /timeout/i.test(switchError.message)) {
          console.log('提示: switchTab 返回 timeout，但页面已成功跳转');
        }
        break;
      }

      case 'back': {
        const stack = await mini.pageStack();
        if (stack.length <= 1) {
          console.log('已在首个页面，无可返回页面:', stack[0]?.path || page.path);
          break;
        }

        const targetPath = stack[stack.length - 2]?.path;
        let backError = null;
        try {
          await mini.navigateBack();
        } catch (err) {
          backError = err;
        }

        const routed = await waitForRoute(mini, targetPath);
        if (!routed.ok) {
          const reason = backError === null ? '' : ` (${automationErrorMessage(backError)})`;
          throw new Error(`navigateBack 未返回到上一页: ${targetPath}${reason}`);
        }

        console.log('已返回到:', routed.page.path);
        if (backError?.message && /timeout/i.test(backError.message)) {
          console.log('提示: navigateBack 返回 timeout，但页面已成功回退');
        }
        break;
      }

      case 'screenshot': {
        const filename = args[1] || `mp-screenshot-${Date.now()}-${process.pid}.png`;
        const filepath = path.isAbsolute(filename) ? filename : path.join(SCREENSHOT_DIR, filename);
        await mini.screenshot({ path: filepath });
        try { chmodSync(filepath, 0o600); } catch {}
        console.log('截图已保存:', filepath);
        break;
      }

      case 'data': {
        const data = await page.data();
        console.log(safeJson(data));
        break;
      }

      case 'element': {
        const selector = args[1];
        if (!selector) { console.error('请指定选择器'); process.exit(1); }
        const el = await page.$(selector);
        if (!el) { console.log('未找到元素:', selector); break; }
        const elClass = await el.attribute('class');
        const text = await el.text();
        console.log('找到元素:', selector);
        console.log('  class:', elClass);
        console.log('  text:', text);
        break;
      }

      case 'elements': {
        const selector = args[1];
        if (!selector) { console.error('请指定选择器'); process.exit(1); }
        const els = await page.$$(selector);
        console.log(`找到 ${els.length} 个元素 (${selector}):`);
        for (let i = 0; i < els.length; i++) {
          const text = await els[i].text();
          console.log(`  [${i}] ${text?.substring(0, 100) ?? '（官方接口未提供文本）'}`);
        }
        break;
      }

      case 'tap':
      case 'longpress': {
        const coordinates = {};
        const selectors = [];
        for (let index = 1; index < args.length; index++) {
          const flag = args[index].match(/^--([xy])(?:=(.*))?$/);
          if (flag) {
            if (Object.hasOwn(coordinates, flag[1])) throw new Error('坐标参数重复');
            coordinates[flag[1]] = flag[2] ?? args[++index] ?? '';
          } else {
            selectors.push(args[index]);
          }
        }
        const { x, y } = coordinates;
        const byPosition = Object.keys(coordinates).length > 0;
        const [selector] = selectors;
        if (byPosition && (!x?.trim() || !y?.trim() || !Number.isFinite(Number(x)) || !Number.isFinite(Number(y)) || selectors.length)) {
          throw new Error('坐标操作需要同时指定 --x 和 --y，且不能同时传选择器');
        }
        if (!byPosition && !selector) { console.error('请指定选择器'); process.exit(1); }
        if (byPosition && !mini.official) throw new Error('坐标触控需要官方通道，请用 mp start 打开项目');

        const el = byPosition ? null : await page.$(selector);
        if (!byPosition && !el) { console.error('未找到元素:', selector); process.exit(1); }
        const logs = await setupLogCollector(mini);
        if (byPosition) await mini.touch(command, Number(x), Number(y));
        else if (command === 'tap') await el.tap();
        else if (mini.official) await mini.longpress(selector);
        else await el.longpress();
        console.log(command === 'tap' ? '已点击:' : '已长按:', byPosition ? `(${x}, ${y})` : selector);
        await page.waitFor(2000);
        const newPage = await mini.currentPage();
        console.log('当前页面:', newPage.path);
        await mini.flushLogs?.();
        printLogs(logs);
        break;
      }

      case 'diagnose-action': {
        const action = String(args[1] || '');
        const selector = args[2];
        const durationFlag = args.find((item) => String(item).startsWith('--duration='));
        const durationIndex = args.indexOf('--duration');
        const durationRaw = durationFlag
          ? String(durationFlag).split('=')[1]
          : (durationIndex >= 0 ? args[durationIndex + 1] : '3000');
        const duration = Math.min(30000, Math.max(100, Number(durationRaw) || 3000));
        const jsonOutput = args.includes('--json');
        const diagnosticConfig = loadMpDiagnosticConfig(args);
        if (action !== 'tap' || !selector) {
          console.error('用法: mp-test diagnose-action tap <selector> [--duration ms] [--output dir] [--json]');
          process.exit(1);
        }

        const actionPage = await mini.currentPage();
        const element = await actionPage.$(selector);
        if (!element) {
          console.error('未找到元素:', selector);
          process.exit(1);
        }

        await installActionCapture(mini);
        let result;
        try {
          await element.tap();
          await new Promise((resolve) => setTimeout(resolve, duration));
          result = await collectActionCapture(mini, action, selector, diagnosticConfig);
        } finally {
          await mini.evaluate(() => window.__mpActionCaptureRestore?.()).catch(() => {});
        }
        const evidence = await writeActionEvidence(mini, result, args);
        result = { ...result, evidence };

        if (jsonOutput) {
          console.log(safeJson(result));
          break;
        }

        console.log('========== 小程序操作诊断 ==========');
        console.log(`操作: ${action} ${selector}`);
        console.log(`监听: ${duration}ms`);
        console.log('\nTimeline:');
        if (!result.timeline.length) console.log('  (none)');
        for (const event of result.timeline) {
          const detail = event.title || event.content || event.text || event.error || '';
          console.log(`  ${event.atMs}ms  ${event.type}${detail ? `  ${detail}` : ''}`);
          if (event.statusCode) console.log(`    ${event.method} ${event.statusCode} ${event.url}`);
          for (const message of event.businessSignals || []) console.log(`    [BUSINESS] ${message}`);
        }
        console.log(`\n短暂提示: ${result.uiEvents.length}`);
        for (const event of result.uiEvents) console.log(`  [${event.type}] ${event.title || event.content || ''}`);
        console.log(`业务提示: ${result.businessSignals.length}`);
        for (const message of result.businessSignals) console.log(`  [BUSINESS] ${message}`);
        console.log(`证据目录: ${result.evidence.dir}`);
        console.log('====================================');
        break;
      }

      case 'input': {
        const selector = args[1];
        const text = args[2];
        if (!selector || args.length < 3) { console.error('用法: mp-test input <selector> <text>'); process.exit(1); }
        const el = await page.$(selector);
        if (!el) { console.error('未找到元素:', selector); process.exit(1); }
        await el.input(text);
        console.log('已输入: <redacted> 到', selector);
        break;
      }

      case 'logs': {
        const seconds = parseInt(args[1]) || 5;
        console.log(`=== 监听控制台日志 (${seconds}秒) ===`);
        const logs = await setupLogCollector(mini);
        await new Promise(r => setTimeout(r, seconds * 1000));
        await mini.flushLogs?.();
        printLogs(logs);
        break;
      }

      case 'watch': {
        const url = args[1];
        const seconds = parseInt(args[2]) || 5;
        if (!url) { console.error('请指定页面路径'); process.exit(1); }
        console.log(`=== 跳转 ${url} 并监听日志 (${seconds}秒) ===\n`);
        const logs = await setupLogCollector(mini);
        await mini.reLaunch(url);
        await new Promise(r => setTimeout(r, seconds * 1000));
        const newPage = await mini.currentPage();
        console.log('\n当前页面:', newPage.path);
        const data = await newPage.data();
        console.log('页面数据:', safeJson(data).substring(0, 1000));
        await mini.flushLogs?.();
        printLogs(logs);
        // 截图
        if (!DISABLE_SCREENSHOT) {
          const filepath = path.join(SCREENSHOT_DIR, `mp-watch-${Date.now()}.png`);
          await mini.screenshot({ path: filepath });
          try { chmodSync(filepath, 0o600); } catch {}
          console.log('截图:', filepath);
          if (cleanupScreenshotFile(filepath)) {
            console.log('截图: 测试完成后已清理');
          }
        } else {
          console.log('截图: 已跳过(MP_DISABLE_SCREENSHOT=1)');
        }
        break;
      }

      case 'callwx': {
        const method = args[1];
        const argsJson = args[2] || '{}';
        if (!method) { console.error('请指定 wx 方法名'); process.exit(1); }
        const result = await mini.callWxMethod(method, JSON.parse(argsJson));
        console.log(`wx.${method} 返回:`);
        console.log(safeJson(result));
        break;
      }

      case 'eval': {
        const code = args[1];
        if (!code) { console.error('请指定 JS 代码'); process.exit(1); }
        const result = mini.official
          ? await mini.evaluateCode(code)
          : await mini.evaluate((c) => { return eval(c); }, code);
        if (args.slice(2).includes('--json')) {
          const output = result === undefined ? { result: null, undefined: true } : { result };
          console.log(safeJson(output));
        } else {
          console.log('执行结果:', safeJson(result));
        }
        break;
      }

      case 'pagestack': {
        const stack = await mini.pageStack();
        console.log('页面栈:');
        stack.forEach((p, i) => console.log(`  [${i}] ${p.path}`));
        break;
      }

      case 'setdata': {
        const jsonData = args[1];
        if (!jsonData) { console.error('请指定 JSON 数据'); process.exit(1); }
        await page.setData(JSON.parse(jsonData));
        console.log('页面数据已更新');
        break;
      }

      case 'scrollto': {
        const top = parseInt(args[1]);
        if (isNaN(top)) { console.error('请指定滚动位置(数字)'); process.exit(1); }
        await mini.pageScrollTo({ scrollTop: top, duration: 300 });
        console.log('已滚动到:', top);
        break;
      }

      case 'storage': {
        const info = await mini.evaluate(() => {
          const info = wx.getStorageInfoSync();
          const data = {};
          info.keys.forEach(key => {
            try { data[key] = wx.getStorageSync(key); } catch(e) { data[key] = '[读取失败]'; }
          });
          return { keys: info.keys, currentSize: info.currentSize + 'KB', limitSize: info.limitSize + 'KB', data };
        });
        console.log('=== 本地存储 ===');
        console.log(safeJson(info));
        break;
      }

      case 'diagnose': {
        const targetUrl = args[1];
        const diagnosticConfig = loadMpDiagnosticConfig(args);
        const logs = await setupLogCollector(mini);

        if (targetUrl) {
          await mini.reLaunch(targetUrl);
          await new Promise(r => setTimeout(r, 3000));
        }

        const diagPage = await mini.currentPage();
        console.log('========== 小程序诊断报告 ==========\n');
        console.log('当前页面:', diagPage.path);

        // 1. 运行时全量错误捕获（注入拦截器，捕获所有 console.error/warn + 未捕获异常 + 网络失败）
        console.log('\n--- 1. 注入运行时拦截器 ---');
        await mini.evaluate(() => {
          if (typeof window.__mpDiagRestore === 'function') window.__mpDiagRestore();
          window.__diagCollected = { errors: [], warns: [], networkFails: [], responses: [], uiEvents: [], uncaught: [] };
          const origError = console.error;
          const origWarn = console.warn;
          const origRequest = wx.request;
          const origShowToast = wx.showToast;
          const origShowModal = wx.showModal;
          const origShowLoading = wx.showLoading;
          const origOnError = window.onerror;
          window.__mpDiagRestore = function restoreMpDiagnostics() {
            console.error = origError;
            console.warn = origWarn;
            wx.request = origRequest;
            wx.showToast = origShowToast;
            wx.showModal = origShowModal;
            wx.showLoading = origShowLoading;
            window.onerror = origOnError;
            delete window.__diagCollected;
            delete window.__mpDiagRestore;
          };
          console.error = function() {
            window.__diagCollected?.errors.push(Array.from(arguments).map(String).join(' '));
            origError.apply(console, arguments);
          };
          console.warn = function() {
            window.__diagCollected?.warns.push(Array.from(arguments).map(String).join(' '));
            origWarn.apply(console, arguments);
          };
          window.onerror = function(message, source, line, column, error) {
            window.__diagCollected?.uncaught.push(String(error?.stack || message || 'unknown error'));
            if (typeof origOnError === 'function') return origOnError.apply(this, arguments);
            return false;
          };
          wx.showToast = function(options = {}) {
            window.__diagCollected?.uiEvents.push({ type: 'toast', title: String(options.title || ''), duration: Number(options.duration || 1500) });
            return origShowToast.call(wx, options);
          };
          wx.showModal = function(options = {}) {
            window.__diagCollected?.uiEvents.push({ type: 'modal', title: String(options.title || ''), content: String(options.content || '') });
            return origShowModal.call(wx, options);
          };
          wx.showLoading = function(options = {}) {
            window.__diagCollected?.uiEvents.push({ type: 'loading', title: String(options.title || '') });
            return origShowLoading.call(wx, options);
          };
          wx.request = function(opts) {
            const requestOptions = { ...(opts || {}) };
            const origFail = opts?.fail;
            const origSuccess = opts?.success;
            requestOptions.fail = function(err) {
              window.__diagCollected?.networkFails.push({ url: requestOptions.url, error: err.errMsg });
              if (origFail) origFail.call(this, err);
            };
            requestOptions.success = function(res) {
              let data = res.data;
              try {
                const serialized = JSON.stringify(data);
                if (serialized.length > 4096) data = `${serialized.slice(0, 4096)}...[truncated ${serialized.length - 4096} chars]`;
              } catch { data = String(data).slice(0, 4096); }
              window.__diagCollected?.responses.push({ url: requestOptions.url, method: String(requestOptions.method || 'GET').toUpperCase(), status: res.statusCode, data });
              if (res.statusCode >= 400) {
                window.__diagCollected?.networkFails.push({ url: requestOptions.url, status: res.statusCode, data });
              }
              if (origSuccess) origSuccess.call(this, res);
            };
            return origRequest.call(wx, requestOptions);
          };
        });
        diagnosticsInjected = true;
        console.log('  拦截器已注入，等待 5 秒收集运行时数据...');

        // 触发页面重新加载以收集数据
        if (targetUrl) {
          await mini.reLaunch(targetUrl);
        } else {
          const curPath = diagPage.path;
          await mini.reLaunch('/' + curPath);
        }
        await new Promise(r => setTimeout(r, 5000));

        // 2. 收集拦截到的数据
        const collectedRaw = await mini.evaluate(() => {
          return window.__diagCollected;
        });
        if (!collectedRaw || !Array.isArray(collectedRaw.errors)) throw new Error('运行时拦截器返回异常，未完成诊断');
        const collected = {
          errors: Array.isArray(collectedRaw?.errors) ? collectedRaw.errors : [],
          warns: Array.isArray(collectedRaw?.warns) ? collectedRaw.warns : [],
          networkFails: Array.isArray(collectedRaw?.networkFails) ? collectedRaw.networkFails : [],
          responses: Array.isArray(collectedRaw?.responses) ? collectedRaw.responses.map((item) => redactValue(item)) : [],
          uiEvents: Array.isArray(collectedRaw?.uiEvents) ? collectedRaw.uiEvents.map((item) => redactValue(item)) : [],
          uncaught: Array.isArray(collectedRaw?.uncaught) ? collectedRaw.uncaught : [],
        };

        console.log('\n--- 2. 运行时错误 ---');
        if (collected.errors.length > 0) {
          collected.errors.forEach((e, i) => console.log(`  [ERROR ${i}] ${redactText(e).substring(0, 300)}`));
        } else {
          console.log('  (无)');
        }

        console.log('\n--- 3. 运行时警告 ---');
        if (collected.warns.length > 0) {
          collected.warns.forEach((w, i) => console.log(`  [WARN ${i}] ${redactText(w).substring(0, 300)}`));
        } else {
          console.log('  (无)');
        }

        console.log('\n--- 4. 网络请求失败 ---');
        if (collected.networkFails.length > 0) {
          collected.networkFails.forEach((n, i) => {
            if (n.status) {
              console.log(`  [HTTP ${n.status}] ${sanitizeUrl(n.url)}`);
              if (n.data) console.log(`    响应: ${redactText(n.data)}`);
            } else {
              console.log(`  [FAIL] ${sanitizeUrl(n.url)} -> ${redactText(n.error)}`);
            }
          });
        } else {
          console.log('  (无)');
        }

        console.log('\n--- 5. 未捕获异常 ---');
        if (collected.uncaught.length > 0) {
          collected.uncaught.forEach((u, i) => console.log(`  [UNCAUGHT ${i}] ${redactText(u)}`));
        } else {
          console.log('  (无)');
        }

        console.log('\n--- 5.1 短暂提示与弹窗 ---');
        if (collected.uiEvents.length > 0) {
          collected.uiEvents.forEach((event) => console.log(`  [${event.type.toUpperCase()}] ${event.title || event.content || ''}`));
        } else {
          console.log('  (无)');
        }

        console.log('\n--- 5.2 业务响应 ---');
        let businessCount = 0;
        for (const response of collected.responses) {
          const messages = extractBusinessSignals(response.data, diagnosticConfig, redactText);
          if (!messages.length) continue;
          businessCount += messages.length;
          console.log(`  ${response.method} ${response.status} ${sanitizeUrl(response.url)}`);
          messages.forEach((message) => console.log(`    [BUSINESS] ${message}`));
        }
        if (businessCount === 0) console.log('  (无)');

        // 6. 页面数据检查（通用，不写死字段名）
        console.log('\n--- 6. 页面数据检查 ---');
        const currentDiagPage = await mini.currentPage();
        const pageData = await currentDiagPage.data();
        const dataStr = safeJson(pageData);
        console.log(`  字段数: ${Object.keys(pageData).length}`);
        // 自动扫描所有字段，报告可疑值
        const suspicious = [];
        Object.entries(pageData).forEach(([key, val]) => {
          if (val === null) suspicious.push(`${key} = null`);
          if (val === undefined) suspicious.push(`${key} = undefined`);
          if (typeof val === 'object' && val !== null && val.errMsg) suspicious.push(`${key}.errMsg = ${val.errMsg}`);
          if (typeof val === 'object' && val !== null && val.error) suspicious.push(`${key}.error = ${safeJson(val.error, 0).substring(0, 100)}`);
        });
        if (suspicious.length > 0) {
          suspicious.forEach(s => console.log(`  [WARN] ${s}`));
        }
        console.log('  完整数据:');
        console.log(dataStr.substring(0, 2000));
        if (dataStr.length > 2000) console.log('  ...(截断)');

        // 7. 存储快照
        console.log('\n--- 7. 存储快照 ---');
        const storageSnap = await mini.evaluate(() => {
          const info = wx.getStorageInfoSync();
          const data = {};
          info.keys.forEach(key => {
            try { data[key] = wx.getStorageSync(key); } catch(e) { data[key] = '[读取失败]'; }
          });
          return { keys: info.keys, size: info.currentSize + 'KB', data };
        });
        console.log(`  大小: ${storageSnap.size}, 键: ${storageSnap.keys.join(', ')}`);
        Object.entries(redactValue(storageSnap.data)).forEach(([k, v]) => console.log(`  ${k}: ${safeJson(v, 0)}`));

        // 8. SDK console 日志
        console.log('\n--- 8. SDK 日志 ---');
        await mini.flushLogs?.();
        printLogs(logs);

        // 9. 完整恢复运行时，避免诊断命令改变后续业务行为
        await mini.evaluate(() => window.__mpDiagRestore?.());
        diagnosticsInjected = false;

        // 10. 截图
        if (!DISABLE_SCREENSHOT) {
          const diagScreenshot = path.join(SCREENSHOT_DIR, `mp-diagnose-${Date.now()}.png`);
          await mini.screenshot({ path: diagScreenshot });
          try { chmodSync(diagScreenshot, 0o600); } catch {}
          console.log('\n截图:', diagScreenshot);
          if (cleanupScreenshotFile(diagScreenshot)) {
            console.log('截图: 测试完成后已清理');
          }
        } else {
          console.log('\n截图: 已跳过(MP_DISABLE_SCREENSHOT=1)');
        }

        console.log('\n========== 诊断完成 ==========');
        break;
      }

      case 'test-all': {
        const targetUrl = args[1];
        const logs = await setupLogCollector(mini);

        console.log('========== 小程序自动化测试 ==========\n');

        // 0. 如果指定了页面则先跳转
        if (targetUrl) {
          console.log('--- 0. 跳转目标页面 ---');
          await mini.reLaunch(targetUrl);
          await new Promise(r => setTimeout(r, 2000));
          console.log('已跳转到:', targetUrl);
        }

        const currentPage = await mini.currentPage();

        // 1. 系统信息
        console.log('\n--- 1. 系统信息 ---');
        const sysInfo = await mini.systemInfo();
        console.log('平台:', sysInfo.platform);
        console.log('系统:', sysInfo.system);
        console.log('SDK:', sysInfo.SDKVersion);
        console.log('窗口:', sysInfo.windowWidth + 'x' + sysInfo.windowHeight);

        // 2. 页面栈
        console.log('\n--- 2. 页面栈 ---');
        const stack = await mini.pageStack();
        stack.forEach((p, i) => console.log(`  [${i}] ${p.path}`));

        // 3. 当前页面
        console.log('\n--- 3. 当前页面 ---');
        console.log('路径:', currentPage.path);
        const data = await currentPage.data();
        const dataStr = safeJson(data);
        console.log('数据:', dataStr.substring(0, 1500));
        if (dataStr.length > 1500) console.log('  ...(截断)');

        // 4. 页面元素
        console.log('\n--- 4. 页面元素 ---');
        const views = await currentPage.$$('view');
        console.log('view:', views.length);
        const buttons = await currentPage.$$('button');
        console.log('button:', buttons.length);
        for (let i = 0; i < buttons.length; i++) {
          const text = await buttons[i].text();
          console.log(`  [${i}] ${text?.substring(0, 50) ?? '（官方接口未提供文本）'}`);
        }
        const images = await currentPage.$$('image');
        console.log('image:', images.length);
        const inputs = await currentPage.$$('input');
        console.log('input:', inputs.length);
        const texts = await currentPage.$$('text');
        console.log('text:', texts.length);

        // 5. 本地存储
        console.log('\n--- 5. 本地存储 ---');
        try {
          const storageInfo = await mini.evaluate(() => {
            const info = wx.getStorageInfoSync();
            const data = {};
            info.keys.forEach(key => {
              try {
                const val = wx.getStorageSync(key);
                data[key] = val;
              } catch(e) { data[key] = '[读取失败]'; }
            });
            return { keys: info.keys, size: info.currentSize + 'KB', data };
          });
          console.log('存储键:', storageInfo.keys.join(', '));
          console.log('大小:', storageInfo.size);
          Object.entries(redactValue(storageInfo.data)).forEach(([k, v]) => {
            console.log(`  ${k}: ${safeJson(v, 0).substring(0, 200)}`);
          });
        } catch(e) {
          console.log('读取存储失败:', e.message);
        }

        // 6. 截图
        console.log('\n--- 6. 截图 ---');
        if (!DISABLE_SCREENSHOT) {
          const screenshotPath = path.join(SCREENSHOT_DIR, `mp-test-${Date.now()}.png`);
          await mini.screenshot({ path: screenshotPath });
          try { chmodSync(screenshotPath, 0o600); } catch {}
          console.log('截图:', screenshotPath);
          if (cleanupScreenshotFile(screenshotPath)) {
            console.log('截图: 测试完成后已清理');
          }
        } else {
          console.log('截图: 已跳过(MP_DISABLE_SCREENSHOT=1)');
        }

        // 7. 等待收集更多日志
        console.log('\n--- 7. 日志收集(等待3秒) ---');
        await new Promise(r => setTimeout(r, 3000));
        await mini.flushLogs?.();
        printLogs(logs);

        console.log('\n========== 测试完成 ==========');
        break;
      }

      default:
        console.error('未知命令:', command);
        process.exit(1);
    }
  } catch (e) {
    console.error('执行失败:', redactText(automationErrorMessage(e)));
    process.exitCode = 1;
  } finally {
    if (diagnosticsInjected) {
      try { await mini.evaluate(() => window.__mpDiagRestore?.()); } catch {}
    }
    await mini.disconnect();
  }
}

run();
