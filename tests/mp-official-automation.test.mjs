import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const mp = fileURLToPath(new URL('../scripts/mp.mjs', import.meta.url));

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-official-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, 'wechatide');
  const statePath = path.join(root, 'windows.json');
  const logPath = path.join(root, 'calls.jsonl');
  const screenshots = path.join(root, 'screenshots');
  const artifacts = path.join(root, 'artifacts');
  const projects = ['first', 'second'].map((name) => {
    const project = path.join(root, name, 'dist/dev/mp-weixin');
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, 'app.js'), 'App({})');
    fs.writeFileSync(path.join(project, 'app.json'), JSON.stringify({ pages: ['pages/home/home'] }));
    fs.writeFileSync(path.join(project, 'project.config.json'), JSON.stringify({ appid: `fixture-${name}` }));
    return project;
  });

  fs.writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const flag = (key) => args.find((arg) => arg.startsWith(key + '='))?.slice(key.length + 1) ?? args[args.indexOf(key) + 1];
const tool = flag('-t');
const project = args.includes('--project') ? flag('--project') : '';
const action = args.includes('--action') ? flag('--action') : '';
const statePath = process.env.FIXTURE_STATE;
const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath)) : {};
const win = state[project];
const emit = (result) => console.log(JSON.stringify({ ok: true, result }));
const fail = (message) => {
  console.log(JSON.stringify({ ok: false, message }));
  process.exit(1);
};
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
fs.appendFileSync(process.env.FIXTURE_LOG, JSON.stringify({ tool, project, action, args }) + '\\n');

if (tool === 'check_wechatide_status') {
  emit({ success: true, loginUser: { openid: 'fake' }, skillVersion: '0.3.16', versionRelation: 'equal' });
} else if (tool === 'open_project_window') {
  if (win) emit({ success: true, type: 'reuse', winId: win.id });
  else {
    if (process.env.FIXTURE_SINGLE_WINDOW === '1' && Object.keys(state).length) {
      emit({ success: true, type: 'reuse', winId: Object.values(state)[0].id });
    } else {
      state[project] = { id: project, mode: flag('--window-mode'), route: 'pages/home/home', logs: [] };
      save();
      emit({ success: true, type: 'newopen', winId: project });
    }
  }
} else if (tool === 'close_project_window') {
  if (win) {
    win.closing = true;
    save();
  }
  emit({ success: true, winId: project });
} else if (tool === 'compile_wxml' || tool === 'compile_wxss') {
  emit({ success: true });
} else if (!win) {
  fail('cant find runtimeid by projectpath ' + project);
} else if (tool === 'automation_evaluate') {
  const config = JSON.parse(fs.readFileSync(path.join(project, 'project.config.json')));
  global.getCurrentPages = () => [{ route: win.route }];
  global.wx = { getAccountInfoSync: () => ({ miniProgram: { appId: config.appid } }) };
  for (const method of ['navigateTo', 'reLaunch', 'switchTab']) {
    wx[method] = ({ url, success, fail }) => {
      if (process.env.FIXTURE_CHANNEL_ERROR === '1') return fail({ errMsg: 'runtime command timeout' });
      if (url.includes('missing')) return fail({ errMsg: method + ':fail page is not found' });
      win.route = url.replace(/^\\//, '');
      save();
      success({ errMsg: method + ':ok' });
    };
  }
  const value = new Function('return (' + flag('--fn-source') + ')')()();
  Promise.resolve(value).then((result) => emit({ success: true, result: { result } }));
} else if (tool === 'automation_runtime_info') {
  const currentPage = { path: win.route };
  if (win.closing) {
    delete state[project];
    save();
  }
  emit({ success: true, currentPage, pageStack: [currentPage] });
} else if (tool === 'automation_page_action') {
  if (action === 'getData') emit({ success: true, data: { project: path.basename(path.resolve(project, '../../..')), page: win.route } });
  else if (action === 'querySelector') emit({ success: true, element: { elementId: '1' } });
  else if (action === 'querySelectorAll') emit({ success: true, elements: [{ elementId: '1', text: 'first' }, { elementId: '2' }] });
} else if (tool === 'automation_element_action') {
  if (process.env.FIXTURE_STRUCTURED_ERROR === '1') {
    console.log(JSON.stringify({
      ok: false,
      message: 'Uncaught [object Object]',
      detail: { rawResult: { success: false, error: { errMsg: 'tap:fail element is disabled' } } }
    }));
    process.exit(1);
  }
  if (['tap', 'longpress'].includes(action)) {
    win.logs.push('[info]', '[log]');
    save();
  }
  emit({ success: true });
} else if (tool === 'get_simulator_console') {
  emit(win.logs.map((tag, index) => (index + 1) + ':' + JSON.stringify([tag, 'project log'])).join('\\n'));
} else if (tool === 'simulator_screenshot') {
  fs.writeFileSync(flag('--path'), 'fake-png-for-' + project);
  emit({ success: true, path: flag('--path') });
} else if (['simulator_get_device', 'simulator_set_device', 'simulator_set_darkmode', 'simulator_popup'].includes(tool)) {
  emit({ success: true });
} else {
  fail('unexpected tool ' + tool);
}
`, { mode: 0o700 });

  const run = (args, overrides = {}) => spawnSync(process.execPath, [mp, ...args], {
    encoding: 'utf8', timeout: 20000,
    env: {
      ...process.env,
      MP_STATE_DIR: root,
      MP_SCREENSHOT_DIR: screenshots,
      MP_ARTIFACT_DIR: artifacts,
      MP_WECHATIDE_BIN: bin,
      MP_WECHATIDE_SKILL_DIR: fileURLToPath(new URL('./fixtures/wechatide-skill/', import.meta.url)),
      MP_DEVTOOLS_CLI: path.join(root, 'forbidden-developer-cli'),
      FIXTURE_STATE: statePath,
      FIXTURE_LOG: logPath,
      ...overrides,
    },
  });
  return {
    run,
    projects,
    screenshots,
    artifacts,
    state: () => JSON.parse(fs.readFileSync(statePath, 'utf8')),
    current: () => JSON.parse(fs.readFileSync(path.join(root, '.mp-session.json'), 'utf8')),
    calls: () => fs.readFileSync(logPath, 'utf8').trim().split('\n').map(JSON.parse),
    useLegacy: (project) => {
      const automator = path.join(root, 'fake-legacy.cjs');
      fs.writeFileSync(automator, `
        exports.connect = async () => ({
          evaluate: (fn, ...args) => fn(...args),
          disconnect: async () => {},
        });
      `);
      fs.writeFileSync(path.join(root, '.mp-session.json'), JSON.stringify({
        projectRoot: project, targetDir: project, wsEndpoint: 'ws://127.0.0.1:9420',
      }));
      return { MP_AUTOMATOR_MODULE: automator };
    },
  };
}

function success(result) {
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
  return result.stdout;
}

test('默认精简窗口，完整窗口切换等旧运行时退出，按路径操作两个项目', (t) => {
  const f = fixture(t);
  const [a, b] = f.projects;
  success(f.run(['start', a]));
  success(f.run(['start', b, '--full']));
  assert.equal(f.state()[a].mode, 'liteMode');
  assert.equal(f.state()[b].mode, 'fullMode');

  assert.match(success(f.run(['window', '--project', a, 'full'])), /已关闭后重开为 完整窗口/);
  assert.equal(f.state()[a].mode, 'fullMode');
  assert.equal(f.current().targetDir, b);

  success(f.run(['navigate', '/pages/detail/detail?x=1', '--project', a]));
  assert.deepEqual(JSON.parse(success(f.run(['data', `--project=${a}`]))), { project: 'first', page: 'pages/detail/detail?x=1' });
  assert.deepEqual(JSON.parse(success(f.run(['data']))), { project: 'second', page: 'pages/home/home' });

  assert.match(success(f.run(['tap', '--x=10', '--project', a, '--y', '22'])), /\[INFO\] project log/);
  success(f.run(['input', '#some-input', 'value', '--project', b]));
  assert.ok(f.calls().some((item) => item.action === 'input' && item.project === b && item.args.includes('--value=value')));
  success(f.run(['longpress', '--project', b, '--x', '1', '--y', '2']));
  for (const [project, name] of [[a, 'a.png'], [b, 'b.png']]) {
    success(f.run(['screenshot', name, '--project', project]));
    assert.equal(fs.readFileSync(path.join(f.screenshots, name), 'utf8'), 'fake-png-for-' + project);
  }

  success(f.run(['device', 'iPhone 16', '--project', b]));
  success(f.run(['dark', 'on', '--project', a]));
  success(f.run(['popup', '--project', a]));
  assert.ok(f.calls().some((item) => item.tool === 'simulator_set_device' && item.project === b && item.args.includes('iPhone 16')));
  assert.ok(f.calls().some((item) => item.tool === 'simulator_set_darkmode' && item.project === a && item.args.includes('dark')));
  assert.ok(f.calls().some((item) => item.tool === 'simulator_popup' && item.project === a));
  assert.equal(f.run(['tap', '--x', '1', '--project', b]).status, 1);
  assert.equal(f.run(['tap', '--x=1', '--y=2', '.selector', '--project', b]).status, 1);

  success(f.run(['window', 'close', '--project', b]));
  assert.equal(f.current().targetDir, a);
  assert.equal(f.state()[b], undefined);
  assert.ok(f.state()[a]);
});

test('官方通道错误保留逐页证据，交叉检查模板和样式并返回 CHANNEL', (t) => {
  const f = fixture(t);
  const [project] = f.projects;
  success(f.run(['start', project]));
  const result = f.run(['run-all', '--project', project], { FIXTURE_CHANNEL_ERROR: '1' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /CHANNEL: 自动化通道异常（服务端口交叉验证：该页编译正常）/);
  const dir = path.join(f.artifacts, fs.readdirSync(f.artifacts).find((entry) => entry.startsWith('mp-run-all-')));
  const [page] = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')).results;
  assert.equal(page.status, 'CHANNEL');
  assert.equal(page.compileOk, true);
  assert.ok(fs.existsSync(page.consolePath));
  assert.ok(fs.existsSync(page.diagnosePath));
  assert.deepEqual(f.calls().filter((item) => item.tool.startsWith('compile_')).map((item) => item.project), [project, project]);
});

test('官方复用第一个项目窗口时拒绝接入第二个，保持原窗口和默认项目', (t) => {
  const f = fixture(t);
  const [a, b] = f.projects;
  success(f.run(['start', a]));
  const second = f.run(['start', b], { FIXTURE_SINGLE_WINDOW: '1' });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /为第二个项目返回了相同的窗口/);
  assert.equal(f.current().targetDir, a);
  assert.deepEqual(Object.keys(f.state()), [a]);
  assert.ok(f.calls().every(({ tool }) => tool !== 'close_project_window'));
});

test('官方和旧通道都根据产物拦截 navigate 到 tabBar 页', (t) => {
  const f = fixture(t);
  const [project, otherProject] = f.projects;
  const route = '/pages/home/home';
  fs.writeFileSync(path.join(project, 'app.json'), JSON.stringify({
    pages: [route.slice(1)],
    tabBar: { list: [{ pagePath: route.slice(1) }] },
  }));
  success(f.run(['start', project]));
  success(f.run(['start', otherProject]));
  const before = f.calls().length;
  const expected = `目标是 tabBar 页（${route}），请用 mp switchtab ${route}`;
  const official = f.run(['navigate', `${route.slice(1)}?from=test`, '--project', project]);
  assert.equal(official.status, 1);
  assert.equal(official.stderr.trim(), expected);
  assert.equal(f.calls().length, before, '应在调用运行时前拦截');
  assert.match(success(f.run(['navigate', route])), /已在目标页面/);
  assert.match(success(f.run(['switchtab', route, '--project', project])), /已切换到/);

  const legacy = f.run(['navigate', route], f.useLegacy(project));
  assert.equal(legacy.status, 1);
  assert.equal(legacy.stderr.trim(), expected);
});

test('官方命令保留运行时异常和结构化工具错误中的消息', (t) => {
  const f = fixture(t);
  const [project] = f.projects;
  success(f.run(['start', project]));
  const failures = [
    [f.run(['switchtab', '/pages/missing/index']), /switchTab:fail page is not found/],
    [f.run(['eval', 'throw { message: "同步执行失败" }']), /同步执行失败/],
    [f.run(['eval', 'Promise.reject({ errMsg: "异步执行失败" })']), /异步执行失败/],
    [f.run(['tap', '#disabled'], { FIXTURE_STRUCTURED_ERROR: '1' }), /tap:fail element is disabled/],
  ];
  for (const [result, pattern] of failures) {
    assert.equal(result.status, 1);
    assert.match(result.stderr, pattern);
    assert.doesNotMatch(result.stderr, /\[object Object\]/);
  }
});

test('eval 在官方和旧通道区分 undefined、null 和对象，支持 JSON 输出', (t) => {
  const f = fixture(t);
  const [project] = f.projects;
  success(f.run(['start', project]));
  const cases = [
    ['undefined', undefined],
    ['null', null],
    ['({})', {}],
    ['({ result: { value: 0 }, failed: true })', { result: { value: 0 }, failed: true }],
    ['[1, null]', [1, null]],
    ['"执行失败"', '执行失败'],
    ['0', 0],
  ];
  const verify = (code, value, env) => {
    assert.equal(success(f.run(['eval', code], env)).trimEnd(), `执行结果: ${JSON.stringify(value, null, 2)}`);
    assert.deepEqual(JSON.parse(success(f.run(['eval', code, '--json'], env))),
      value === undefined ? { result: null, undefined: true } : { result: value });
  };
  for (const [code, value] of cases) verify(code, value);
  verify('Promise.resolve(undefined)', undefined);
  verify('return null;', null);
  const legacy = f.useLegacy(project);
  for (const [code, value] of cases.slice(0, 3)) verify(code, value, legacy);
});
