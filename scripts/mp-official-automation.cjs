const { execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { inspect, promisify } = require('node:util');

const exec = promisify(execFile);
const CHANNEL_ERROR = /timeout|超时|ETIMEDOUT|ECONN(?:RESET|REFUSED)|EPIPE|websocket|disconnect|cant find runtimeid|rawPath.*null|页面尚未初始化|服务端口.*(?:关闭|未开启|不可用)|模拟器.*(?:未就绪|未初始化|无响应)/i;
const COLLAPSED_ERROR = /^(?:Uncaught\s+)?\[object Object\]$/i;

function readErrorMessage(error, seen = new Set()) {
  if (typeof error === 'string') return COLLAPSED_ERROR.test(error.trim()) ? '' : error.trim();
  if (!error || typeof error !== 'object' || seen.has(error)) return '';
  seen.add(error);
  for (const field of ['message', 'errMsg', 'error']) {
    const message = readErrorMessage(error[field], seen);
    if (message) return message;
  }
  return '';
}

function automationErrorMessage(error) {
  return readErrorMessage(error) || inspect(error, { depth: 2, breakLength: Infinity });
}

function officialError(tool, error, response) {
  const details = [response?.result, response?.detail?.rawResult, response];
  const detail = details.map((item) => readErrorMessage(item)).find(Boolean);
  const message = detail || (response ? '官方工具未返回异常详情'
    : error?.killed ? '调用超时' : error?.code === 'ENOENT' ? '找不到 wechatide 命令' : '返回非 JSON 或解析失败');
  const result = new Error(`${tool}: ${message}`);
  result.channel = CHANNEL_ERROR.test(message) || response?.errorType === 'CONNECT_ERROR';
  result.response = response;
  return result;
}

async function callOfficial(project, tool, flags = [], { timeout = 15000 } = {}) {
  const bin = process.env.MP_WECHATIDE_BIN || 'wechatide';
  const client = process.env.MP_WECHATIDE_CLIENT || 'Codex';
  let stdout, error;
  try {
    ({ stdout } = await exec(bin, ['-c', client, '-t', tool, '--project', project, ...flags], {
      timeout, maxBuffer: 16 * 1024 * 1024,
    }));
  } catch (caught) {
    error = caught;
    stdout = caught.stdout || '';
  }
  let response;
  try { response = JSON.parse(stdout.slice(stdout.indexOf('{'))); } catch {}
  if (error || !response || response.ok === false || response.result?.success === false) {
    throw officialError(tool, error, response);
  }
  return Object.hasOwn(response, 'result') ? response.result : response;
}

function parseConsoleBuffer(raw) {
  return String(raw ?? '').split('\n').flatMap((line) => {
    const text = line.trim().replace(/^\d+:/, '');
    if (!text || text === '--') return [];
    try {
      const [tag, ...args] = JSON.parse(text);
      const level = String(tag).match(/^\[(log|info|warn|warning|error|exception|debug)\]$/i)?.[1].toLowerCase();
      if (level) return [{ type: level === 'warning' ? 'warn' : level, args }];
    } catch {}
    return [{ type: 'log', args: [text] }];
  });
}

function newConsoleEntries(before, after) {
  const key = (entry) => JSON.stringify(entry);
  const old = before.map(key);
  const current = after.map(key);
  // 缓冲区满后会淘汰旧行，行号可能重新编号。
  for (let count = Math.min(old.length, current.length); count > 0; count -= 1) {
    if (old.slice(-count).every((entry, index) => entry === current[index])) return after.slice(count);
  }
  return after;
}

function createOfficialAutomation(project) {
  const call = (tool, ...flags) => callOfficial(project, tool, flags);
  const runtime = (action) => call('automation_runtime_info', '--action', action);
  const evaluateSource = async (fnSource) => {
    // 在官方工具序列化结果前保留返回值和异常。undefined 只会省略 value 字段。
    const wrappedSource = `function() {
      const success = value => ({ value });
      const failure = error => ({ failed: true, error: error?.message || error?.errMsg || error });
      return Promise.resolve().then(() => (${fnSource})()).then(success, failure);
    }`;
    const result = await call('automation_evaluate', `--fn-source=${wrappedSource}`);
    const payload = Object.hasOwn(result?.result ?? {}, 'result') ? result.result.result : result?.result;
    if (payload?.failed) {
      throw officialError('automation_evaluate', null, { message: automationErrorMessage(payload.error) });
    }
    return payload?.value;
  };
  const evaluate = (fn, ...args) => {
    // v0.3.16 的 CLI 把 --args 保留给旧调用入口。参数作为 JSON 字面量传入函数。
    return evaluateSource(`function(){ return (${fn.toString()})(...${JSON.stringify(args)}) }`);
  };
  // 官方导航会把 wx 的失败对象转成字符串。通过运行时回调保留错误消息。
  const navigate = (action, url) => evaluate((method, options) => new Promise((resolve, reject) => {
    wx[method]({ ...options, success: () => resolve(), fail: reject });
  }), action, url ? { url } : {});
  const relaunch = async (url) => {
    await navigate('reLaunch', url);
    const route = (value) => String(value || '').replace(/^\/+/, '').split('?')[0];
    const expected = route(url);
    const deadline = Date.now() + 5000;
    let path;
    do {
      try { path = (await runtime('currentPage')).currentPage?.path; }
      catch (error) {
        if (!error.channel) throw error;
        if (Date.now() >= deadline) throw error;
      }
      if (path && route(path) === expected) return;
      await delay(200);
    } while (Date.now() < deadline);
    throw new Error(`reLaunch 未到达目标页面: ${url}（当前页面：${path || '未知'}）`);
  };
  const pageAction = (action, ...flags) => call('automation_page_action', '--action', action, ...flags);
  const elementAction = (action, selector, ...flags) => call('automation_element_action', '--action', action, `--selector=${selector}`, ...flags);
  const element = (selector) => ({
    tap: () => elementAction('tap', selector),
    input: (value) => elementAction('input', selector, `--value=${value}`),
    text: async () => String((await elementAction('text', selector)) ?? ''),
    attribute: (name) => elementAction('attribute', selector, `--name=${name}`),
  });
  const select = async (action, selector) => {
    try {
      return await pageAction(action, `--selector=${selector}`);
    } catch (error) {
      if (/no such element/i.test(error.message)) return null;
      throw error;
    }
  };
  const page = (current) => ({
    ...current,
    data: async () => (await pageAction('getData')).data,
    setData: (data) => pageAction('setData', `--patch=${JSON.stringify(data)}`),
    $: async (selector) => (await select('querySelector', selector))?.element ? element(selector) : null,
    $$: async (selector) => {
      const result = await select('querySelectorAll', selector);
      // 查询结果只提供元素 ID 和标签，详情接口只接受单个选择器。
      return (result?.elements || []).map((item, index) => ({
        text: () => typeof item.text === 'string' ? item.text
          : index === 0 ? element(selector).text() : null,
      }));
    },
    waitFor: delay,
  });

  const mini = new EventEmitter();
  let consoleBefore;
  const readConsole = async () => parseConsoleBuffer(await call('get_simulator_console', '--command', 'grep -n .'));
  return Object.assign(mini, {
    official: true,
    currentPage: async () => {
      const result = (await runtime('currentPage')).currentPage;
      if (!result?.path) throw new Error('页面尚未初始化');
      return page(result);
    },
    pageStack: async () => (await runtime('pageStack')).pageStack,
    systemInfo: async () => {
      const { systemInfo } = await runtime('systemInfo');
      return systemInfo?.result ?? systemInfo;
    },
    navigateTo: (url) => navigate('navigateTo', url),
    navigateBack: () => navigate('navigateBack'),
    reLaunch: relaunch,
    callWxMethod: (method, options) => {
      if (['reLaunch', 'switchTab'].includes(method)) return navigate(method, options.url);
      return mini.evaluate((name, args) => wx[name](args), method, options);
    },
    pageScrollTo: ({ scrollTop }) => call('automation_viewport_action', '--action', 'pageScrollTo', '--scroll-top', String(scrollTop)),
    evaluate,
    evaluateCode: (source) => {
      const expression = `return (${source}\n);`;
      let body = expression;
      try {
        // 在本机只解析语法，用户代码由小程序运行时执行。
        new Function(expression);
      } catch {
        body = source;
      }
      return evaluateSource(`function(){ ${body}\n }`);
    },
    screenshot: ({ path }) => call('simulator_screenshot', '--path', path, '--wait', '0', '--optimize', 'false'),
    touch: (action, x, y) => call('automation_element_action', '--action', action, '--x', String(x), '--y', String(y)),
    longpress: (selector) => elementAction('longpress', selector),
    startLogs: async () => { consoleBefore = await readConsole(); },
    flushLogs: async () => {
      if (!consoleBefore) return;
      const after = await readConsole();
      for (const entry of newConsoleEntries(consoleBefore, after)) {
        if (entry.type === 'exception') mini.emit('exception', { message: entry.args.map(automationErrorMessage).join(' ') });
        else mini.emit('console', entry);
      }
      consoleBefore = after;
    },
    disconnect: () => mini.removeAllListeners(),
  });
}

module.exports = { automationErrorMessage, callOfficial, createOfficialAutomation, isChannelError: (message) => CHANNEL_ERROR.test(String(message)) };
