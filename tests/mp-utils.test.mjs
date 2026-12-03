import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildGrepCommand, isProdBuildDir, outputHasIssue, redactText, redactValue, sanitizeUrl } from '../scripts/mp-utils.mjs';
import { findRegisteredSession, projectKey } from '../scripts/mp-session-utils.mjs';

const require = createRequire(import.meta.url);
const { extractBusinessSignals, loadMpDiagnosticConfig } = require('../scripts/mp-diagnostic-utils.cjs');

test('敏感字段、日志文本和 URL 会脱敏', () => {
  assert.deepEqual(redactValue({ token: 'abc', nested: { password: 'pw', name: 'ok' } }), {
    token: '<redacted>',
    nested: { password: '<redacted>', name: 'ok' },
  });
  assert.equal(redactText('Authorization: Bearer abc.def'), 'Authorization: <redacted>');
  assert.doesNotMatch(redactText('{"token":"plain-secret"}'), /plain-secret/);
  assert.equal(sanitizeUrl('https://example.com/a?token=abc#x'), 'https://example.com/a');
});

test('生产包识别与失败输出判定准确', () => {
  assert.equal(isProdBuildDir('/tmp/app/dist/build/mp-weixin'), true);
  assert.equal(isProdBuildDir('/tmp/app/dist/dev/mp-weixin'), false);
  assert.equal(outputHasIssue('日志统计: 共 2 条 (错误: 1, 警告: 0)'), true);
  assert.equal(outputHasIssue('日志统计: 共 0 条 (错误: 0, 警告: 0)'), false);
});

test('grep 命令只保留普通过滤文本', () => {
  assert.equal(buildGrepCommand('', ''), 'grep -n .');
  assert.equal(buildGrepCommand('error; rm -rf /'), 'grep -i -F -- "error rm -rf /"');
});

test('项目 Session 使用固定长度哈希并能由项目根目录定位', () => {
  const targetDir = '/tmp/很长的项目路径/dist/dev/mp-weixin';
  assert.match(projectKey(targetDir), /^[a-f0-9]{24}$/);
  const session = { projectRoot: '/tmp/很长的项目路径', targetDir };
  assert.equal(findRegisteredSession([session], session.projectRoot), session);
  assert.equal(findRegisteredSession([session], targetDir), session);
});

test('业务错误输出会返回失败，普通成功提示不会误判', () => {
  assert.equal(outputHasIssue('[BUSINESS] code=40101\n[BUSINESS] 账号或密码错误'), true);
  assert.equal(outputHasIssue('[BUSINESS] code=-1\n[BUSINESS] 请求失败'), true);
  assert.equal(outputHasIssue('[BUSINESS] 登录成功'), false);
});

test('业务成功码和消息字段支持项目配置与命令行覆盖', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-diagnostic-config-'));
  fs.writeFileSync(path.join(root, 'mp-test.config.json'), JSON.stringify({ successCodes: [1], messageFields: ['notice'] }));
  try {
    const fileConfig = loadMpDiagnosticConfig([], { MP_PROJECT_ROOT: root });
    assert.deepEqual(fileConfig.successCodes, ['1']);
    assert.deepEqual(fileConfig.messageFields, ['notice']);
    assert.deepEqual(
      extractBusinessSignals({ code: 1, notice: '处理成功', message: '不应采集' }, fileConfig),
      ['处理成功'],
    );
    assert.deepEqual(extractBusinessSignals({ code: -1, notice: '请求失败' }, fileConfig), ['code=-1', '请求失败']);

    const cliConfig = loadMpDiagnosticConfig(
      ['--success-codes=0,201', '--message-fields', 'reason,tip'],
      { MP_PROJECT_ROOT: root },
    );
    assert.deepEqual(cliConfig.successCodes, ['0', '201']);
    assert.deepEqual(cliConfig.messageFields, ['reason', 'tip']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
