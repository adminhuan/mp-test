import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { projectKey } from '../scripts/mp-session-utils.mjs';
import { normalizeToolRegistry } from '../scripts/wechatide-contract.mjs';

const execFileAsync = promisify(execFile);
const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mpPath = path.join(projectDir, 'scripts', 'mp');

function writeExecutable(filepath, content) {
  fs.writeFileSync(filepath, content, { mode: 0o700 });
  fs.chmodSync(filepath, 0o700);
}

async function runMp(args, env, timeout = 20000) {
  assert.ok(env.MP_STATE_DIR, 'CLI 测试必须隔离 mp 状态目录');
  const fakeBin = path.join(env.MP_STATE_DIR, 'fixture-bin');
  const fakeAutomator = path.join(env.MP_STATE_DIR, 'fixture-offline-automator.cjs');
  fs.mkdirSync(fakeBin, { recursive: true });
  writeExecutable(path.join(fakeBin, 'pgrep'), '#!/bin/sh\nexit 1\n');
  writeExecutable(path.join(fakeBin, 'lsof'), `#!/usr/bin/env node
const fs=require('node:fs');
if(process.argv.includes('-iTCP:23572') && fs.existsSync(process.env.MP_FIXTURE_IDE_READY)) {
  console.log('12345'); process.exit(0);
}
process.exit(1);
`);
  fs.writeFileSync(fakeAutomator, 'module.exports={async connect(){throw Error("fixture offline")}};');
  return await execFileAsync(mpPath, args, {
    cwd: projectDir,
    env: {
      ...process.env,
      MP_WECHATIDE_BIN: path.join(fakeBin, 'no-real-wechatide'),
      MP_WECHATIDE_SKILL_DIR: fileURLToPath(new URL('./fixtures/wechatide-skill/', import.meta.url)),
      MP_DEVTOOLS_CLI: path.join(fakeBin, 'no-real-devtools'),
      MP_SCREENSHOT_DIR: path.join(env.MP_STATE_DIR, 'screenshots'),
      MP_ARTIFACT_DIR: path.join(env.MP_STATE_DIR, 'inspect'),
      MP_UPLOAD_EVIDENCE_DIR: path.join(env.MP_STATE_DIR, '.mp-upload-evidence'),
      MP_AUTOMATOR_MODULE: fakeAutomator,
      MP_FIXTURE_IDE_READY: path.join(env.MP_STATE_DIR, 'fixture-ide-ready'),
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`,
      ...env,
    },
    timeout,
  });
}

test('安装后的旧版命令可离线查看帮助', async () => {
  const legacyEntry = path.join(projectDir, 'scripts', 'mp-test.cjs');
  const { stdout } = await execFileAsync(process.execPath, [legacyEntry, '--help'], {
    env: { ...process.env, MP_OFFICIAL_PROJECT: '', MP_AUTOMATOR_MODULE: 'missing-fixture-automator' },
  });
  assert.match(stdout, /用法: mp-test/);
});

async function waitForCliCalls(filepath, pattern, count) {
  let text = '';
  for (let attempt = 0; attempt < 40; attempt++) {
    text = fs.existsSync(filepath) ? fs.readFileSync(filepath, 'utf8') : '';
    if ((text.match(pattern) || []).length >= count) return text;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return text;
}

function createUploadFixture(root) {
  const targetDir = path.join(root, 'dist', 'dev', 'mp-weixin');
  const fakeCli = path.join(root, 'fake-upload-cli.cjs');
  const argsFile = path.join(root, 'upload-args.json');
  const evidenceDir = path.join(root, 'upload-evidence');
  const projectAppid = `wx${'0'.repeat(16)}`;
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(targetDir, 'app.js'), 'App({})');
  fs.writeFileSync(path.join(targetDir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
  fs.writeFileSync(path.join(targetDir, 'project.config.json'), JSON.stringify({ appid: projectAppid }));
  writeExecutable(fakeCli, `#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
fs.writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args));
const mode = process.env.FAKE_UPLOAD_MODE || 'success';
if (mode === 'cli-failure') {
  process.stderr.write('upload failed by fake cli\\n');
  process.exit(7);
}
const infoIndex = args.indexOf('--info-output');
const infoPath = infoIndex >= 0 ? args[infoIndex + 1] : '';
if (mode !== 'missing-info' && infoPath) {
  fs.writeFileSync(infoPath, mode === 'invalid-info' ? '{bad json' : JSON.stringify({ subPackageInfo: [{ name: '__APP__', size: 128 }] }));
}
const projectIndex = args.indexOf('--project');
const projectConfig = JSON.parse(fs.readFileSync(path.join(args[projectIndex + 1], 'project.config.json'), 'utf8'));
const appid = mode === 'appid-mismatch' ? 'wx' + 'f'.repeat(16) : projectConfig.appid;
if (mode !== 'missing-signal') process.stderr.write('\\u001b[2K\\u001b[1G✔ upload\\n');
process.stdout.write('appid: ' + appid + '\\n');
`);
  return {
    targetDir,
    projectAppid,
    argsFile,
    evidenceDir,
    env: {
      MP_STATE_DIR: root,
      MP_DEVTOOLS_CLI: fakeCli,
      MP_UPLOAD_EVIDENCE_DIR: evidenceDir,
      MP_IDE_PORT: '65529',
      FAKE_ARGS_FILE: argsFile,
    },
  };
}

async function runFakeUpload(fixture, mode = 'success', flags = []) {
  return await runMp([
    'upload', '--version', '1.0.0', '--desc', '上传测试',
    '--project', fixture.targetDir, '--online-version', 'none', '--skip-check', ...flags,
  ], { ...fixture.env, FAKE_UPLOAD_MODE: mode });
}

test('upload 只有完成信号、info-output 与目标 AppID 都通过才记账', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upload-success-'));
  const fixture = createUploadFixture(root);
  try {
    const result = await runFakeUpload(fixture);
    assert.match(result.stdout, /开发版本上传成功并完成本地证据校验/);
    assert.match(result.stdout, /将它选为体验版/);
    assert.doesNotMatch(result.stdout, /体验版提交成功/);

    const cliArgs = JSON.parse(fs.readFileSync(fixture.argsFile, 'utf8'));
    const infoIndex = cliArgs.indexOf('--info-output');
    assert.ok(infoIndex >= 0);
    assert.equal(cliArgs.includes('--lang'), true);
    assert.equal(fs.existsSync(cliArgs[infoIndex + 1]), true);

    const ledger = JSON.parse(fs.readFileSync(path.join(root, '.mp-upload-history.json'), 'utf8'));
    const record = Object.values(ledger)[0];
    assert.equal(record.version, '1.0.0');
    assert.equal(fs.existsSync(record.evidence), true);
    assert.equal(fs.statSync(record.evidence).mode & 0o777, 0o600);
    const audit = JSON.parse(fs.readFileSync(record.evidence, 'utf8'));
    assert.equal(audit.status, 'verified');
    assert.equal(audit.completionSignal, true);
    assert.doesNotMatch(JSON.stringify(audit), new RegExp(fixture.projectAppid));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('size 与 upload --file-size 输出本地产物体积前 20 项，发布参数不传给开发者 CLI', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-size-'));
  const fixture = createUploadFixture(root);
  try {
    const assets = path.join(fixture.targetDir, 'assets');
    fs.mkdirSync(assets);
    for (let index = 0; index < 22; index += 1) {
      fs.writeFileSync(path.join(assets, `file-${index}.bin`), Buffer.alloc(100 + index));
    }
    const { stdout } = await runMp(['size', '--project', fixture.targetDir], fixture.env);
    const rows = stdout.split('文件大小前 20 项:')[1].trim().split('\n');
    assert.equal(rows.length, 20);
    assert.match(rows[0], /121 B  assets\/file-21\.bin/);
    assert.match(rows[19], /102 B  assets\/file-2\.bin/);
    assert.equal(fs.existsSync(fixture.argsFile), false);
    const uploaded = await runFakeUpload(fixture, 'success', ['--file-size']);
    assert.match(uploaded.stdout, /121 B  assets\/file-21\.bin/);
    assert.equal(JSON.parse(fs.readFileSync(fixture.argsFile, 'utf8')).includes('--file-size'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function createEnvCheckFixture(prefix, productSubdir, envFiles) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const fixture = createUploadFixture(root);
  const mpDir = path.join(root, 'mp');
  const targetDir = path.join(mpDir, 'dist', productSubdir, 'mp-weixin');
  fs.mkdirSync(path.join(root, '.git'));
  fs.mkdirSync(path.join(targetDir, 'pages', 'index'), { recursive: true });
  for (const name of ['app.js', 'app.json', 'project.config.json']) fs.copyFileSync(path.join(fixture.targetDir, name), path.join(targetDir, name));
  fs.writeFileSync(path.join(targetDir, 'pages', 'index', 'index.js'), 'Page({})');
  fs.writeFileSync(path.join(targetDir, 'config.js'), 'module.exports="https://api.example.com"');
  for (const [name, text] of Object.entries(envFiles)) fs.writeFileSync(path.join(mpDir, name), text);
  return { root, fixture: { ...fixture, targetDir } };
}

async function runCheckedUpload(fixture) {
  try {
    return { code: 0, ...(await runMp(['upload', '--version', '1.0.0', '--desc', '上传测试', '--online-version', 'none', '--project', fixture.targetDir], fixture.env)) };
  } catch (error) {
    return { code: error.code ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

test('upload 前置检查：build 产物不因开发专用 .env 的本机地址被拦，正式 .env 仍拦', async () => {
  const ok = createEnvCheckFixture('mp-envcheck-ok-', 'build', { '.env.development': 'VITE_API_BASE=http://127.0.0.1:3800\n', '.env.production': 'VITE_API_BASE=https://api.example.com\n' });
  const bad = createEnvCheckFixture('mp-envcheck-bad-', 'build', { '.env.production': 'VITE_API_BASE=http://127.0.0.1:3800?token=fixture-env-value\n' });
  const dev = createEnvCheckFixture('mp-envcheck-dev-', 'dev', { '.env.development': 'VITE_API_BASE=http://127.0.0.1:3800\n' });
  try {
    const okResult = await runCheckedUpload(ok.fixture);
    assert.match(okResult.stdout, /发版前置检查: 通过/);
    assert.match(okResult.stdout, /开发专用 \.env/);
    assert.match(okResult.stdout, /\.env\.development: VITE_API_BASE=http:\/\/127\.0\.0\.1:3800/);
    const badResult = await runCheckedUpload(bad.fixture);
    assert.notEqual(badResult.code, 0);
    assert.match(badResult.stderr, /发版前置检查未通过/);
    assert.match(badResult.stderr, /\.env\.production: VITE_API_BASE=http:\/\/127\.0\.0\.1:3800\?token=<redacted>/);
    assert.doesNotMatch(badResult.stdout + badResult.stderr, /fixture-env-value/);

    fs.writeFileSync(path.join(bad.root, 'mp', '.env.production'), 'VITE_API_BASE=https://api.example.com\n');
    fs.writeFileSync(path.join(bad.fixture.targetDir, 'config.js'),
      'module.exports="http://127.0.0.1:3800?token=fixture-build-value"');
    const badBuild = await runCheckedUpload(bad.fixture);
    assert.notEqual(badBuild.code, 0);
    assert.match(badBuild.stderr, /config\.js: http:\/\/127\.0\.0\.1:3800\?token=<redacted>/);
    assert.doesNotMatch(badBuild.stdout + badBuild.stderr, /fixture-build-value/);
    const devResult = await runCheckedUpload(dev.fixture);
    assert.notEqual(devResult.code, 0);
    assert.match(devResult.stderr, /\.env\.development/);
  } finally {
    for (const item of [ok, bad, dev]) fs.rmSync(item.root, { recursive: true, force: true });
  }
});

test('upload 前置检查显示截断的 .env 地址并整值遮盖敏感变量', async (context) => {
  const longAddress = `http://192.168.1.20:8080/${'a'.repeat(60)}`;
  const { root, fixture } = createEnvCheckFixture('mp-envcheck-sensitive-', 'build', {
    '.env.production': [
      `VITE_API_BASE=${longAddress}`,
      'VITE_API_TOKEN_URL=http://127.0.0.1/token-fixture',
      'VITE_API_SECRET=http://localhost/secret-fixture',
      'VITE_API_PASSWORD=http://localhost/password-fixture',
      'VITE_API_KEY=http://localhost/key-fixture',
      'HTTP_ENDPOINT=http://api.example.test/v1',
    ].join('\n'),
  });
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const result = await runCheckedUpload(fixture);
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.includes(`.env.production: VITE_API_BASE=${longAddress.slice(0, 60)}\n`));
  for (const key of ['VITE_API_TOKEN_URL', 'VITE_API_SECRET', 'VITE_API_PASSWORD', 'VITE_API_KEY']) {
    assert.ok(result.stderr.includes(`.env.production: ${key}=<redacted>`));
  }
  assert.match(result.stdout, /\.env\.production: HTTP_ENDPOINT=http:\/\/api\.example\.test\/v1/);
  assert.doesNotMatch(result.stdout + result.stderr, /(?:token|secret|password|key)-fixture/);
  assert.equal(fs.existsSync(fixture.argsFile), false);
});

test('upload 前置检查显示产物中的地址或行片段，同时遮盖凭据', async (context) => {
  const { root, fixture } = createEnvCheckFixture('mp-productcheck-sensitive-', 'build', {});
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const fallback = 'const API_HOST = "172.16.0.8";';
  fs.writeFileSync(path.join(fixture.targetDir, 'host.js'), fallback);
  fs.writeFileSync(path.join(fixture.targetDir, 'mixed.js'), 'const API_HOST="10.0.0.8", API_KEY="mixed-fixture";');
  fs.writeFileSync(path.join(fixture.targetDir, 'secret.js'), 'const API_SECRET="http://localhost/secret-fixture";');
  fs.writeFileSync(path.join(fixture.targetDir, 'config.js'),
    'module.exports="http://user:password-fixture@192.168.1.20:8080/api?mode=test&api_key=query-fixture"');

  const result = await runCheckedUpload(fixture);
  assert.notEqual(result.code, 0);
  assert.ok(result.stderr.includes(`host.js: ${fallback}`));
  assert.match(result.stderr, /mixed\.js: 10\.0\.0\.8/);
  assert.match(result.stderr, /secret\.js: <redacted>/);
  assert.match(result.stderr, /config\.js: http:\/\/<redacted>@192\.168\.1\.20:8080\/api\?mode=test&api_key=<redacted>/);
  assert.doesNotMatch(result.stdout + result.stderr, /(?:mixed|secret|password|query)-fixture/);
  assert.equal(fs.existsSync(fixture.argsFile), false);
});

test('upload 拒绝 CLI 报告的目标 AppID 与产物不一致', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upload-appid-'));
  const fixture = createUploadFixture(root);
  try {
    const failure = await runFakeUpload(fixture, 'appid-mismatch').then(() => null, (error) => error);
    assert.ok(failure);
    assert.match(failure.stderr, /目标 AppID 与产物 project\.config\.json 不一致/);
    assert.equal(fs.existsSync(path.join(root, '.mp-upload-history.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upload 没有明确完成信号时不误报成功', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upload-signal-'));
  const fixture = createUploadFixture(root);
  try {
    const failure = await runFakeUpload(fixture, 'missing-signal').then(() => null, (error) => error);
    assert.ok(failure);
    assert.match(failure.stderr, /未输出明确的上传完成信号/);
    assert.equal(fs.existsSync(path.join(root, '.mp-upload-history.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upload 不把旧版无证据账本当成已上传，并支持同版本重新校验', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upload-legacy-ledger-'));
  const fixture = createUploadFixture(root);
  fs.writeFileSync(path.join(root, '.mp-upload-history.json'), JSON.stringify({
    [fixture.targetDir]: {
      version: '1.0.0',
      desc: '旧记录',
      project: fixture.targetDir,
      at: '2026-09-07 10:00',
    },
  }));
  try {
    const last = await runMp(['upload', '--last', '--project', fixture.targetDir], fixture.env);
    assert.match(last.stdout, /历史本地记录（未经上传证据校验）/);
    assert.match(last.stdout, /不能证明微信公众平台已收到代码/);

    const retried = await runFakeUpload(fixture);
    assert.match(retried.stderr, /可重新上传并校验/);
    assert.match(retried.stdout, /开发版本上传成功并完成本地证据校验/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const [mode, expected] of [
  ['missing-info', /未生成 --info-output 结果文件/],
  ['invalid-info', /info-output 不是有效 JSON/],
]) {
  test(`upload 拒绝${mode === 'missing-info' ? '缺失' : '非法'}的 info-output`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `mp-upload-${mode}-`));
    const fixture = createUploadFixture(root);
    try {
      const failure = await runFakeUpload(fixture, mode).then(() => null, (error) => error);
      assert.ok(failure);
      assert.match(failure.stderr, expected);
      assert.equal(fs.existsSync(path.join(root, '.mp-upload-history.json')), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

test('upload 传播开发者 CLI 失败且不写发版账本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-upload-cli-failure-'));
  const fixture = createUploadFixture(root);
  try {
    const failure = await runFakeUpload(fixture, 'cli-failure').then(() => null, (error) => error);
    assert.ok(failure);
    assert.match(failure.stderr, /开发版本上传失败（退出码 7）/);
    assert.equal(fs.existsSync(path.join(root, '.mp-upload-history.json')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('透传参数不经过 shell，底层失败会返回非零', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-cli-test-'));
  const fakeRunner = path.join(root, 'fake-mp-test.cjs');
  const argsFile = path.join(root, 'args.json');
  const sentinel = path.join(root, 'should-not-exist');
  fs.writeFileSync(fakeRunner, `const fs=require('fs');fs.writeFileSync(process.env.ARGS_FILE,JSON.stringify(process.argv.slice(2)));if(process.argv[2]==='fail'){console.error('执行失败: fake');process.exit(7)}console.log('OK');`);
  const env = { MP_STATE_DIR: root, MP_TEST_SCRIPT: fakeRunner, ARGS_FILE: argsFile };
  try {
    await runMp(['noop;touch', sentinel, '$(touch x)'], env);
    assert.deepEqual(JSON.parse(fs.readFileSync(argsFile, 'utf8')), ['noop;touch', sentinel, '$(touch x)']);
    assert.equal(fs.existsSync(sentinel), false);
    const failure = await runMp(['fail'], env).then(() => null, (error) => error);
    assert.ok(failure);
    assert.notEqual(failure.code, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('生产 build 默认硬拦截', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-build-test-'));
  const buildDir = path.join(root, 'dist', 'build', 'mp-weixin');
  const fakeCli = path.join(root, 'fake-cli');
  fs.mkdirSync(buildDir, { recursive: true });
  for (const name of ['app.js', 'app.json', 'project.config.json']) fs.writeFileSync(path.join(buildDir, name), name === 'project.config.json' ? '{"appid":"wx-test"}' : '{}');
  writeExecutable(fakeCli, '#!/bin/sh\nexit 0\n');
  try {
    const failure = await runMp(['start', root], { MP_STATE_DIR: root, MP_DEVTOOLS_CLI: fakeCli }).then(() => null, (error) => error);
    assert.ok(failure);
    assert.match(failure.stderr, /只找到生产构建包/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('冷启动 fallback 必须显式授权', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-restart-test-'));
  const devDir = path.join(root, 'dist', 'dev', 'mp-weixin');
  const fakeCli = path.join(root, 'fake-cli');
  const cliCalls = path.join(root, 'cli-calls.txt');
  fs.mkdirSync(devDir, { recursive: true });
  fs.writeFileSync(path.join(devDir, 'app.js'), '{}');
  fs.writeFileSync(path.join(devDir, 'app.json'), '{"pages":["pages/index/index"]}');
  fs.writeFileSync(path.join(devDir, 'project.config.json'), '{"appid":"wx-test"}');
  writeExecutable(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${cliCalls}"\nif [ "$1" = open ]; then touch "$MP_FIXTURE_IDE_READY"; fi\nexit 0\n`);
  const env = {
    MP_STATE_DIR: root,
    MP_DEVTOOLS_CLI: fakeCli,
    MP_CONNECT_TIMEOUT_MS: '100',
    MP_INITIAL_CONNECT_ROUNDS: '1',
    MP_COLD_CONNECT_ROUNDS: '1',
    MP_SKIP_IDE_PORT_VERIFY: '1',
  };
  try {
    const withoutApproval = await runMp(['start', root, '--legacy'], env).then(() => null, (error) => error);
    assert.ok(withoutApproval);
    assert.doesNotMatch(fs.readFileSync(cliCalls, 'utf8'), /quit/);

    fs.writeFileSync(cliCalls, '');
    const sessionsDir = path.join(root, '.mp-sessions');
    const otherTarget = path.join(root, 'other', 'dist', 'dev', 'mp-weixin');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const otherSessionFile = path.join(sessionsDir, `${projectKey(otherTarget)}.json`);
    fs.writeFileSync(otherSessionFile, JSON.stringify({ targetDir: otherTarget, projectRoot: path.join(root, 'other'), wsEndpoint: 'ws://127.0.0.1:65531', autoPort: 65531 }));
    const withApproval = await runMp(['start', root, '--legacy', '--restart-ide'], env, 30000).then(() => null, (error) => error);
    assert.ok(withApproval);
    const calls = await waitForCliCalls(cliCalls, /^auto /gm, 1);
    assert.match(calls, /quit --port/);
    assert.equal((calls.match(/^auto /gm) || []).length, 1);
    assert.match(calls.split('\n')[0], /^quit --port/);
    const invalidated = JSON.parse(fs.readFileSync(otherSessionFile, 'utf8'));
    assert.equal(invalidated.wsEndpoint, null);
    assert.equal(invalidated.invalidReason, 'restart-ide');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('diagnose-action 能捕获 300ms Toast、HTTP 200 业务错误并脱敏', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-action-test-'));
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  fs.writeFileSync(fakeAutomator, `
global.window=globalThis;
global.wx={
  showToast(){},hideToast(){},showModal(){},showLoading(){},hideLoading(){},
  request(options){options.success({statusCode:200,data:{code:40101,message:'账号或密码错误',token:'must-not-leak'}})}
};
const page={path:'pages/login/login',async $(selector){return selector==='#login'?{async tap(){wx.request({url:'https://example.test/login?token=hidden',method:'POST',success(res){wx.showToast({title:res.data.message,duration:300})}})}}:null}};
const mini={async currentPage(){return page},async evaluate(fn,...args){return await fn(...args)},async disconnect(){}};
module.exports={async connect(){return mini}};
`);
  try {
    const failure = await runMp(
      ['diagnose-action', 'tap', '#login', '--duration=100', '--json'],
      { MP_STATE_DIR: root, MP_AUTOMATOR_MODULE: fakeAutomator, MP_ARTIFACT_DIR: root },
      10000,
    ).then(() => null, (error) => error);
    assert.ok(failure, '业务错误应传播非零退出码');
    const result = JSON.parse(failure.stdout);
    assert.equal(result.schemaVersion, '1.0');
    assert.equal(result.toolVersion, '2.2.0');
    assert.ok(result.uiEvents.some((item) => item.type === 'toast' && item.title === '账号或密码错误'), JSON.stringify(result));
    assert.ok(result.businessSignals.includes('code=40101'));
    assert.ok(result.businessSignals.includes('账号或密码错误'));
    assert.doesNotMatch(JSON.stringify(result), /must-not-leak|token=hidden/);
    assert.equal(fs.existsSync(result.evidence.timelinePath), true);
    assert.equal(fs.statSync(result.evidence.timelinePath).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('diagnose-action 覆盖上传、下载、云函数、WebSocket 和支付且不记录敏感参数', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-action-channels-'));
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  fs.writeFileSync(fakeAutomator, `
const fs=require('fs');
global.window=globalThis;
const ok=(options,data)=>options.success?.(data);
global.wx={
  showToast(){},hideToast(){},showModal(){},showLoading(){},hideLoading(){},
  request(options){ok(options,{statusCode:200,data:{code:0,message:'请求成功'}})},
  uploadFile(options){ok(options,{statusCode:200,data:JSON.stringify({code:0,message:'上传成功'})})},
  downloadFile(options){ok(options,{statusCode:200,tempFilePath:'/tmp/private-download'})},
  requestPayment(options){ok(options,{errMsg:'requestPayment:ok'})},
  connectSocket(){return {
    onOpen(callback){callback({})},
    onMessage(callback){callback({data:JSON.stringify({code:0,message:'消息成功'})})},
    onError(){},
    onClose(callback){callback({code:1000,reason:'normal'})}
  }},
  cloud:{callFunction(options){ok(options,{result:{code:0,message:'云函数成功'}})}}
};
const page={path:'pages/tools/index',async $(selector){return selector==='#run'?{async tap(){
  wx.uploadFile({url:'https://example.test/upload?token=hidden',filePath:'/tmp/private-upload',name:'file',success(){}});
  wx.downloadFile({url:'https://example.test/download?token=hidden',success(){}});
  wx.cloud.callFunction({name:'profile-sync',data:{token:'must-not-leak'},success(){}});
  wx.connectSocket({url:'wss://example.test/socket?token=hidden'});
  wx.requestPayment({timeStamp:'1',nonceStr:'secret-nonce',package:'prepay_id=secret',paySign:'secret-sign',success(){}});
}}:null}};
const mini={async currentPage(){return page},async evaluate(fn,...args){return await fn(...args)},async screenshot({path}){fs.writeFileSync(path,'png')},async disconnect(){}};
module.exports={async connect(){return mini}};
`);
  try {
    const result = JSON.parse((await runMp(
      ['diagnose-action', 'tap', '#run', '--duration=100', '--json'],
      { MP_STATE_DIR: root, MP_AUTOMATOR_MODULE: fakeAutomator, MP_ARTIFACT_DIR: root },
      10000,
    )).stdout);
    const types = new Set(result.timeline.map((item) => item.type));
    for (const type of ['upload-start', 'upload-response', 'download-start', 'download-response', 'cloud-function-start', 'cloud-function-response', 'websocket-start', 'websocket-open', 'websocket-message', 'websocket-close', 'payment-start', 'payment-response']) {
      assert.equal(types.has(type), true, `缺少事件 ${type}`);
    }
    assert.equal(fs.existsSync(result.evidence.screenshotPath), true);
    assert.equal(fs.statSync(result.evidence.screenshotPath).mode & 0o777, 0o600);
    assert.doesNotMatch(JSON.stringify(result), /private-upload|private-download|must-not-leak|secret-nonce|prepay_id=secret|secret-sign|token=hidden/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('start 会在成功前同步运行时 AppID，并且 Session 只保存指纹', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-appid-test-'));
  const devDir = path.join(root, 'dist', 'dev', 'mp-weixin');
  const fakeCli = path.join(root, 'fake-cli');
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  const cliCalls = path.join(root, 'cli-calls.txt');
  fs.mkdirSync(devDir, { recursive: true });
  fs.writeFileSync(path.join(devDir, 'app.js'), '{}');
  fs.writeFileSync(path.join(devDir, 'app.json'), '{"pages":["pages/index/index"]}');
  fs.writeFileSync(path.join(devDir, 'project.config.json'), '{"appid":"wx-test-appid"}');
  writeExecutable(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${cliCalls}"\nexit 0\n`);
  fs.writeFileSync(fakeAutomator, `
global.window=globalThis;
let runtimeAppid='touristappid';
global.wx={getAccountInfoSync(){return {miniProgram:{appId:runtimeAppid}}}};
const page={path:'pages/index/index'};
module.exports={async connect(){return {
  async currentPage(){return page},
  async evaluate(fn,...args){return await fn(...args)},
  async reLaunch(){runtimeAppid='wx-test-appid'},
  async disconnect(){}
}}};
`);
  try {
    const result = await runMp(['start', root, '--legacy'], {
      MP_STATE_DIR: root,
      MP_DEVTOOLS_CLI: fakeCli,
      MP_AUTOMATOR_MODULE: fakeAutomator,
      MP_CONNECT_TIMEOUT_MS: '100',
      MP_INITIAL_CONNECT_ROUNDS: '1',
      MP_COLD_CONNECT_ROUNDS: '1',
    }, 10000);
    assert.match(result.stdout, /AppID 运行时同步: 成功/);
    assert.equal(((await waitForCliCalls(cliCalls, /^auto /gm, 1)).match(/^auto /gm) || []).length, 1);
    const session = JSON.parse(fs.readFileSync(path.join(root, '.mp-session.json'), 'utf8'));
    assert.equal(session.appidSynced, true);
    assert.match(session.appidFingerprint, /^[a-f0-9]{12}$/);
    assert.equal('appid' in session, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AppID 重载仍未同步时只关闭并重开当前项目一次', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-appid-reopen-'));
  const devDir = path.join(root, 'dist', 'dev', 'mp-weixin');
  const fakeCli = path.join(root, 'fake-cli');
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  const cliCalls = path.join(root, 'cli-calls.txt');
  fs.mkdirSync(devDir, { recursive: true });
  fs.writeFileSync(path.join(devDir, 'app.js'), '{}');
  fs.writeFileSync(path.join(devDir, 'app.json'), '{"pages":["pages/index/index"]}');
  fs.writeFileSync(path.join(devDir, 'project.config.json'), '{"appid":"wx-test-appid"}');
  writeExecutable(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${cliCalls}"\nexit 0\n`);
  fs.writeFileSync(fakeAutomator, `
global.window=globalThis;
let connectCount=0;
global.wx={getAccountInfoSync(){return {miniProgram:{appId:connectCount>=4?'wx-test-appid':'touristappid'}}}};
const page={path:'pages/index/index'};
module.exports={async connect(){connectCount+=1;return {
  async currentPage(){return page},
  async evaluate(fn,...args){return await fn(...args)},
  async reLaunch(){},
  async disconnect(){}
}}};
`);
  try {
    const result = await runMp(['start', root, '--legacy'], {
      MP_STATE_DIR: root,
      MP_DEVTOOLS_CLI: fakeCli,
      MP_AUTOMATOR_MODULE: fakeAutomator,
      MP_CONNECT_TIMEOUT_MS: '100',
      MP_INITIAL_CONNECT_ROUNDS: '1',
      MP_COLD_CONNECT_ROUNDS: '1',
    }, 10000);
    assert.match(result.stdout, /自动关闭并重开当前项目一次/);
    assert.match(result.stdout, /AppID 运行时同步: 成功/);
    const calls = await waitForCliCalls(cliCalls, /^auto /gm, 2);
    assert.equal((calls.match(/^auto /gm) || []).length, 2);
    assert.equal((calls.match(/^close --project /gm) || []).length, 1);
    assert.doesNotMatch(calls, /^quit /m);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop 失败保留 Session，且项目根目录能解析到已登记产物', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-stop-test-'));
  const projectRoot = path.join(root, 'project');
  const targetDir = path.join(projectRoot, 'dist', 'dev', 'mp-weixin');
  const sessionsDir = path.join(root, '.mp-sessions');
  const fakeCli = path.join(root, 'fake-cli');
  const callsFile = path.join(root, 'calls.txt');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  const session = { projectRoot, targetDir, wsEndpoint: 'ws://127.0.0.1:65530', autoPort: 65530, idePort: 23572 };
  fs.writeFileSync(path.join(root, '.mp-session.json'), JSON.stringify(session));
  const projectSession = path.join(sessionsDir, `${projectKey(targetDir)}.json`);
  fs.writeFileSync(projectSession, JSON.stringify(session));
  writeExecutable(fakeCli, `#!/bin/sh\nprintf '%s\\n' "$*" >> "${callsFile}"\nexit 9\n`);
  try {
    const failure = await runMp(['stop', projectRoot], { MP_STATE_DIR: root, MP_DEVTOOLS_CLI: fakeCli }).then(() => null, (error) => error);
    assert.ok(failure);
    assert.match(failure.stderr, /Session 已保留/);
    assert.equal(fs.existsSync(projectSession), true);
    assert.match(fs.readFileSync(callsFile, 'utf8'), new RegExp(`close --project ${targetDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop 成功并确认连接离线后才清除 Session', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-stop-success-test-'));
  const projectRoot = path.join(root, 'project');
  const targetDir = path.join(projectRoot, 'dist', 'dev', 'mp-weixin');
  const sessionsDir = path.join(root, '.mp-sessions');
  const fakeCli = path.join(root, 'fake-cli');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(sessionsDir, { recursive: true });
  const session = { projectRoot, targetDir, wsEndpoint: 'ws://127.0.0.1:65530', autoPort: 65530, idePort: 23572 };
  const projectSession = path.join(sessionsDir, `${projectKey(targetDir)}.json`);
  fs.writeFileSync(path.join(root, '.mp-session.json'), JSON.stringify(session));
  fs.writeFileSync(projectSession, JSON.stringify(session));
  writeExecutable(fakeCli, '#!/bin/sh\nexit 0\n');
  try {
    const result = await runMp(['stop', projectRoot], { MP_STATE_DIR: root, MP_DEVTOOLS_CLI: fakeCli });
    assert.match(result.stdout, /OK: 已停止/);
    assert.equal(fs.existsSync(path.join(root, '.mp-session.json')), false);
    assert.equal(fs.existsSync(projectSession), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('doctor 输出官方技能兼容状态且不要求自动化连接', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-doctor-test-'));
  try {
    const skill = path.join(root, 'fake-skill');
    fs.mkdirSync(path.join(skill, 'wechatide-tools/references'), { recursive: true });
    const registry = { tools: [{
      id: 'fixture_tool', inputSchema: {},
      execution: { transport: 'skill_call', toolName: 'fixture_tool' },
    }] };
    fs.writeFileSync(path.join(skill, 'wechatide-tools/references/tools.yaml'), JSON.stringify(registry));
    fs.writeFileSync(path.join(skill, 'skill.yaml'), 'version: 0.3.11\n');
    const baseline = path.join(root, 'baseline.json');
    const toolContracts = normalizeToolRegistry(registry);
    fs.writeFileSync(baseline, JSON.stringify({
      schemaVersion: 1, reviewedVersion: '0.3.11', reviewScope: 'registry-contract-only', toolContracts,
    }));
    const result = JSON.parse((await runMp(['doctor', '--json'], {
      MP_STATE_DIR: root, MP_WECHATIDE_SKILL_DIR: skill, MP_WECHATIDE_BASELINE_FILE: baseline,
    })).stdout);
    assert.equal(result.schemaVersion, '1.0');
    assert.equal(result.toolVersion, '2.2.0');
    assert.equal(result.compatibility.version, '0.3.11');
    assert.equal(result.compatibility.toolCount, Object.keys(toolContracts).length);
    assert.equal(result.compatibility.needsCompatibilityReview, false);
    assert.equal(result.compatibility.runtimeVerified, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('多项目 list/use 支持项目根目录并兼容旧 Session 文件名', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-multi-test-'));
  const sessionsDir = path.join(root, '.mp-sessions');
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(fakeAutomator, `module.exports={async connect(){return {async currentPage(){return {path:'pages/index/index'}},async disconnect(){}}}};`);
  const projectA = path.join(root, 'project-a');
  const targetA = path.join(projectA, 'dist', 'dev', 'mp-weixin');
  const projectB = path.join(root, 'project-b');
  const targetB = path.join(projectB, 'dist', 'dev', 'mp-weixin');
  const sessionA = { projectRoot: projectA, targetDir: targetA, wsEndpoint: 'ws://127.0.0.1:9420', ts: 10 };
  const sessionB = { projectRoot: projectB, targetDir: targetB, wsEndpoint: 'ws://127.0.0.1:9421', ts: 20 };
  fs.writeFileSync(path.join(sessionsDir, 'legacy-base64-name.json'), JSON.stringify(sessionA));
  fs.writeFileSync(path.join(sessionsDir, `${projectKey(targetB)}.json`), JSON.stringify(sessionB));
  const env = { MP_STATE_DIR: root, MP_AUTOMATOR_MODULE: fakeAutomator, MP_CONNECT_TIMEOUT_MS: '100' };
  try {
    const list = JSON.parse((await runMp(['list', '--json'], env)).stdout);
    assert.equal(list.schemaVersion, '1.0');
    assert.equal(list.toolVersion, '2.2.0');
    assert.equal(list.sessions.length, 2);
    assert.equal(list.sessions.every((item) => item.online), true);
    assert.match((await runMp(['use', projectA], env)).stdout, new RegExp(targetA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.mp-session.json'), 'utf8')).targetDir, targetA);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('console 与 inspect 的 JSON 和证据文件包含协议版本', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-json-schema-'));
  const targetDir = path.join(root, 'dist', 'dev', 'mp-weixin');
  const fakeRunner = path.join(root, 'fake-mp-test.cjs');
  const fakeAutomator = path.join(root, 'fake-automator.cjs');
  const inspectDir = path.join(root, 'inspect-output');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(path.join(root, '.mp-session.json'), JSON.stringify({
    projectRoot: root,
    targetDir,
    wsEndpoint: 'ws://127.0.0.1:9420',
    autoPort: 9420,
  }));
  fs.writeFileSync(fakeRunner, `
const command=process.argv[2];
if(command==='connect') console.log('连接成功');
else if(command==='info') console.log('路径: pages/index/index');
else if(command==='data') console.log('{}');
else if(command==='storage') console.log('存储为空');
else if(command==='diagnose') console.log('诊断正常');
else if(command==='screenshot') console.log('截图: 已跳过');
else console.log('OK');
`);
  fs.writeFileSync(fakeAutomator, `module.exports={async connect(){return {
    on(){},removeListener(){},async reLaunch(){},async disconnect(){}
  }}};`);
  const env = {
    MP_STATE_DIR: root,
    MP_TEST_SCRIPT: fakeRunner,
    MP_AUTOMATOR_MODULE: fakeAutomator,
  };
  try {
    const consoleResult = JSON.parse((await runMp(['console', '1', '--json'], env)).stdout);
    assert.equal(consoleResult.schemaVersion, '1.0');
    assert.equal(consoleResult.toolVersion, '2.2.0');

    const inspectResult = JSON.parse((await runMp([
      'inspect', '/pages/index/index', '--console-seconds=1', '--output', inspectDir, '--json',
    ], env)).stdout);
    assert.equal(inspectResult.schemaVersion, '1.0');
    assert.equal(inspectResult.toolVersion, '2.2.0');
    const inspectFile = JSON.parse(fs.readFileSync(path.join(inspectDir, 'inspect.json'), 'utf8'));
    const consoleFile = JSON.parse(fs.readFileSync(path.join(inspectDir, 'console.json'), 'utf8'));
    assert.equal(inspectFile.schemaVersion, '1.0');
    assert.equal(consoleFile.schemaVersion, '1.0');
    assert.equal(fs.statSync(path.join(inspectDir, 'inspect.json')).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

for (const lateRegistration of [false, true]) test(`start CLI ${lateRegistration ? '冷启动服务就绪后补登记' : '先导入未登记项目'}，不退出其他项目`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-register-start-'));
  const devDir = path.join(root, 'dist/dev/mp-weixin');
  const fakeCli = path.join(root, 'fake-cli');
  const official = path.join(root, 'fake-wechatide');
  const automator = path.join(root, 'automator.cjs');
  const callsFile = path.join(root, 'calls');
  const registration = path.join(root, 'registered');
  fs.mkdirSync(devDir, { recursive: true });
  fs.writeFileSync(path.join(devDir, 'app.js'), 'App({})');
  fs.writeFileSync(path.join(devDir, 'app.json'), JSON.stringify({pages:['pages/home/home']}));
  fs.writeFileSync(path.join(devDir, 'project.config.json'), JSON.stringify({appid:'test-fixture-identity'}));
  writeExecutable(official, `#!/usr/bin/env node
const fs=require('fs');const a=process.argv.slice(2);const tool=a[a.indexOf('-t')+1];
fs.appendFileSync(process.env.CALLS,tool+'\\n');
let result;
if(tool==='check_wechatide_status')result={success:true,openid:'fixture-user'};
if(tool==='project_list') {
  if(process.env.LATE_REGISTRATION==='1' && !fs.existsSync(process.env.REGISTRATION+'.queried')) {
    fs.writeFileSync(process.env.REGISTRATION+'.queried','1'); result={success:false};
  } else result={success:true,projects:fs.existsSync(process.env.REGISTRATION)?[{projectPath:process.env.TARGET,appId:'test-fixture-identity'}]:[]};
}
if(tool==='project_import'){fs.writeFileSync(process.env.REGISTRATION,'ok');result={success:true};}
console.log(JSON.stringify({ok:true,result}));
`);
  writeExecutable(fakeCli, `#!/usr/bin/env node
require('fs').appendFileSync(process.env.CALLS,process.argv.slice(2).join(' ')+'\\n');
`);
  fs.writeFileSync(automator, `const fs=require('fs');global.wx={getAccountInfoSync(){return {miniProgram:{appId:'test-fixture-identity'}}}};
module.exports={async connect(){if(!fs.existsSync(process.env.REGISTRATION))throw Error('not registered');return {
async currentPage(){return {path:'pages/home/home'}},async evaluate(fn){return fn()},async disconnect(){}
}}};`);
  try {
    const result = await runMp(['start', devDir, '--legacy'], { MP_STATE_DIR:root, MP_DEVTOOLS_CLI:fakeCli, MP_WECHATIDE_BIN:official,
      MP_AUTOMATOR_MODULE:automator, MP_CONNECT_TIMEOUT_MS:'100', MP_INITIAL_CONNECT_ROUNDS:'1',
      CALLS:callsFile, REGISTRATION:registration, TARGET:devDir, LATE_REGISTRATION:lateRegistration ? '1' : '0', MP_COLD_CONNECT_ROUNDS:'1' });
    assert.match(result.stdout,lateRegistration ? /服务就绪后已补齐项目登记/ : /已补齐开发者工具项目登记/);
    assert.match(result.stdout,/AppID 运行时同步: 成功/);
    for (let i=0; i<20 && !fs.readFileSync(callsFile,'utf8').includes('auto --project'); i++) await new Promise(r=>setTimeout(r,50));
    const calls = fs.readFileSync(callsFile,'utf8');
    if (lateRegistration) {
      assert.ok(calls.indexOf('project_import') > calls.indexOf('auto --project'));
      assert.equal((calls.match(/close --project/g) || []).length, 1);
      assert.doesNotMatch(calls,/quit/);
    } else {
      assert.ok(calls.indexOf('project_import') < calls.indexOf('auto --project'));
      assert.doesNotMatch(calls,/quit|close --project/);
    }
    const saved=JSON.parse(fs.readFileSync(path.join(root,'.mp-session.json')));
    assert.equal(saved.currentPage,'pages/home/home');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

for (const mode of ['appid-missing', 'page-null', 'page-hang']) {
  test(`start ${mode} 不再误报端口未启动，也不写入成功 Session`, async () => {
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'mp-start-phase-'));
    const devDir=path.join(root,'dist/dev/mp-weixin');
    fs.mkdirSync(devDir,{recursive:true});
    fs.writeFileSync(path.join(devDir,'app.js'),'App({})');
    fs.writeFileSync(path.join(devDir,'app.json'),'{"pages":["pages/home/home"]}');
    fs.writeFileSync(path.join(devDir,'project.config.json'),'{"appid":"test-fixture-identity"}');
    const cli=path.join(root,'cli'), fake=path.join(root,'automator.cjs');
    writeExecutable(cli,'#!/bin/sh\nexit 0\n');
    fs.writeFileSync(fake,`module.exports={async connect(){return {
async currentPage(){${mode==='page-hang'?'return new Promise(()=>{})':mode==='page-null'?'return null':"throw Error('rawPath is null')"}},
async evaluate(){return ${mode==='appid-missing'?"''":"'test-fixture-identity'"}}, async disconnect(){}
}}};`);
    try {
      const error=await runMp(['start',devDir,'--legacy'],{MP_STATE_DIR:root,MP_DEVTOOLS_CLI:cli,MP_AUTOMATOR_MODULE:fake,MP_CONNECT_TIMEOUT_MS:'100',MP_INITIAL_CONNECT_ROUNDS:'1'}).then(()=>null,e=>e);
      assert.ok(error);assert.match(error.stderr,mode==='appid-missing'?/appid missing/:/页面尚未初始化/);
      assert.doesNotMatch(error.stderr,/自动化端口未生效/);
      assert.equal(fs.existsSync(path.join(root,'.mp-session.json')),false);
    } finally {fs.rmSync(root,{recursive:true,force:true});}
  });
}
