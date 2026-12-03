import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import {
  compareRegistrySnapshot, compareToolContracts, getRegistryCompatibility,
  normalizeToolRegistry, projectArgumentPolicy, readContractBaseline,
} from '../scripts/wechatide-contract.mjs';

const mpPath = fileURLToPath(new URL('../scripts/mp.mjs', import.meta.url));
const tool = (id = 'fixture_tool') => ({
  id, inputSchema: {
    action: { type: 'string', required: false, enum: ['read', 'check'], default: 'read' },
  },
  execution: { transport: 'skill_call', toolName: id },
});
const registry = (...tools) => ({ tools });

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mp-contract-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const skill = path.join(root, 'skill');
  const registryFile = path.join(skill, 'wechatide-tools/references/tools.yaml');
  fs.mkdirSync(path.dirname(registryFile), { recursive: true });
  const original = registry(tool());
  fs.writeFileSync(registryFile, JSON.stringify(original));
  fs.writeFileSync(path.join(skill, 'skill.yaml'), 'version: 0.3.11\n');
  const baseline = path.join(root, 'baseline.json');
  fs.writeFileSync(baseline, JSON.stringify({
    schemaVersion: 1, reviewedVersion: '0.3.11', reviewScope: 'registry-contract-only',
    toolContracts: normalizeToolRegistry(original),
  }));
  const state = path.join(root, 'state');
  return {
    root, skill, registryFile, baseline, state,
    snapshot: path.join(state, '.mp-wechatide-tools-snapshot.json'),
    cli(args, extraEnv = {}) {
      return spawnSync(process.execPath, [mpPath, ...args], {
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          MP_STATE_DIR: state,
          MP_WECHATIDE_SKILL_DIR: skill,
          MP_WECHATIDE_BASELINE_FILE: baseline,
          MP_WECHATIDE_BIN: path.join(root, 'no-real-wechatide'),
          MP_DEVTOOLS_CLI: path.join(root, 'no-real-devtools'),
          MP_SCREENSHOT_DIR: path.join(root, 'screenshots'),
          MP_ARTIFACT_DIR: path.join(root, 'inspect'),
          MP_UPLOAD_EVIDENCE_DIR: path.join(root, 'evidence'),
          ...extraEnv,
        },
      });
    },
  };
}

test('仅新增工具保持已有契约兼容，不依赖固定数量', () => {
  const before = normalizeToolRegistry(registry(tool()));
  const current = normalizeToolRegistry(registry(tool(), tool('new_fixture_tool')));
  assert.deepEqual(compareToolContracts(before, current), {
    added: ['new_fixture_tool'], removed: [], changed: [], compatible: true,
  });
});

test('相同数量下的工具改名仍能检出', () => {
  const diff = compareToolContracts(normalizeToolRegistry(registry(tool())),
    normalizeToolRegistry(registry(tool('renamed_fixture_tool'))));
  assert.deepEqual(diff.removed, ['fixture_tool']);
  assert.deepEqual(diff.added, ['renamed_fixture_tool']);
  assert.equal(diff.compatible, false);
});

for (const [label, mutate] of [
  ['必填项', (t) => { t.inputSchema.action.required = true; }],
  ['类型', (t) => { t.inputSchema.action.type = 'number'; }],
  ['枚举', (t) => { t.inputSchema.action.enum = ['read']; }],
  ['默认值', (t) => { t.inputSchema.action.default = 'check'; }],
  ['固定值', (t) => { t.inputSchema.action.fixed = true; }],
  ['调用目标', (t) => { t.execution.toolName = 'other_fixture_tool'; }],
  ['传输方式', (t) => { t.execution.transport = 'other_transport'; }],
]) {
  test(`${label}变化不能被相同工具数量掩盖`, () => {
    const changed = tool();
    mutate(changed);
    const diff = compareToolContracts(normalizeToolRegistry(registry(tool())),
      normalizeToolRegistry(registry(changed)));
    assert.deepEqual(diff.changed, ['fixture_tool']);
    assert.equal(diff.compatible, false);
  });
}

test('文案、属性顺序和枚举顺序变化不误报接口变化', () => {
  const changed = tool();
  changed.name = '新文案';
  changed.inputSchema.action.description = '补充说明';
  changed.inputSchema.action.enum.reverse();
  changed.execution = { toolName: changed.id, transport: 'skill_call' };
  assert.deepEqual(normalizeToolRegistry(registry(changed)), normalizeToolRegistry(registry(tool())));
});

test('空注册表、重复 ID、非法参数和缺失调用目标均拒绝', () => {
  for (const input of [
    {}, registry(), registry(tool(), tool()),
    registry({ ...tool(), id: '__proto__' }),
    registry({ ...tool(), inputSchema: { action: { type: 'string', required: 'yes' } } }),
    registry({ ...tool(), execution: {} }),
  ]) assert.throws(() => normalizeToolRegistry(input));
});

test('旧名称快照明确标记无法对比历史参数', () => {
  const current = normalizeToolRegistry(registry(tool(), tool('added_fixture_tool')));
  const diff = compareRegistrySnapshot({ tools: ['fixture_tool'] }, current);
  assert.deepEqual(diff.added, ['added_fixture_tool']);
  assert.equal(diff.changed, null);
  assert.equal(diff.schemaComparison, 'unavailable_legacy_snapshot');
});

test('无效或名称与指纹不一致的本地快照不能参与比较', () => {
  const contracts = normalizeToolRegistry(registry(tool()));
  for (const snapshot of [
    { tools: ['fixture_tool', 'fixture_tool'] },
    { tools: ['other_fixture_tool'], toolContracts: contracts },
    { tools: ['fixture_tool'], toolContracts: { fixture_tool: 'bad-hash' } },
  ]) assert.throws(() => compareRegistrySnapshot(snapshot, contracts));
});

test('doctor 和首次 diff 只读，不创建状态、截图、诊断或快照目录', (context) => {
  const f = fixture(context);
  for (const args of [['--help'], ['doctor', '--json'], ['doctor', '--diff', '--json']]) {
    const result = f.cli(args);
    assert.equal(result.status, 0, result.stderr);
  }
  for (const name of ['state', 'screenshots', 'inspect', 'evidence']) {
    assert.equal(fs.existsSync(path.join(f.root, name)), false, name);
  }
  const report = JSON.parse(f.cli(['doctor', '--diff', '--json']).stdout);
  assert.equal(report.snapshotSaved, false);
  assert.equal(report.baselineSource, 'bundled_reviewed_contracts');
  assert.equal(report.compatibility.runtimeVerified, false);
});

test('只读 doctor 不改变既有状态目录权限', (context) => {
  const f = fixture(context);
  const sessions = path.join(f.state, '.mp-sessions');
  fs.mkdirSync(sessions, { recursive: true, mode: 0o755 });
  fs.chmodSync(sessions, 0o755);
  assert.equal(f.cli(['doctor', '--json']).status, 0);
  assert.equal(fs.statSync(sessions).mode & 0o777, 0o755);
});

test('只有显式 --save 保存快照，保留参数指纹并使用私有权限', (context) => {
  const f = fixture(context);
  const result = f.cli(['doctor', '--diff', '--save', '--json']);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).snapshotSaved, true);
  const saved = JSON.parse(fs.readFileSync(f.snapshot, 'utf8'));
  assert.deepEqual(saved.tools, ['fixture_tool']);
  assert.deepEqual(saved.toolContracts, normalizeToolRegistry(registry(tool())));
  assert.equal(fs.statSync(f.snapshot).mode & 0o777, 0o600);
  assert.equal(fs.existsSync(path.join(f.root, 'screenshots')), false);
});

test('新版增加工具不误报失败，也不声称已做运行时验证', (context) => {
  const f = fixture(context);
  fs.writeFileSync(f.registryFile, JSON.stringify(registry(tool(), tool('new_fixture_tool'))));
  fs.writeFileSync(path.join(f.skill, 'skill.yaml'), 'version: 0.3.12\n');
  const result = f.cli(['doctor', '--json']);
  assert.equal(result.status, 0, result.stderr);
  const compatibility = JSON.parse(result.stdout).compatibility;
  assert.equal(compatibility.versionChanged, true);
  assert.equal(compatibility.contractStatus, 'compatible_with_additions');
  assert.equal(compatibility.runtimeVerified, false);
});

test('doctor 对参数变化返回非零退出码并定位工具', (context) => {
  const f = fixture(context);
  const changed = tool();
  changed.inputSchema.action.required = true;
  fs.writeFileSync(f.registryFile, JSON.stringify(registry(changed)));
  const result = f.cli(['doctor', '--json']);
  assert.equal(result.status, 1);
  const compatibility = JSON.parse(result.stdout).compatibility;
  assert.deepEqual(compatibility.changes.changed, ['fixture_tool']);
  assert.equal(compatibility.needsCompatibilityReview, true);
});

test('损坏注册表或基线不能假报兼容', (context) => {
  const f = fixture(context);
  fs.writeFileSync(f.registryFile, '{bad-json');
  const result = f.cli(['doctor', '--json']);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).compatibility.contractStatus, 'unavailable');
  const report = getRegistryCompatibility({
    skillDir: f.skill, baselineFile: f.baseline, version: '0.3.11',
  });
  assert.equal(report.needsCompatibilityReview, true);
  fs.writeFileSync(f.baseline, '{}');
  assert.throws(() => readContractBaseline(f.baseline));
});

test('无法解析的本地快照保留原样，不因 --save 覆盖', (context) => {
  const f = fixture(context);
  fs.mkdirSync(f.state);
  fs.writeFileSync(f.snapshot, '{incomplete');
  assert.notEqual(f.cli(['doctor', '--diff', '--save', '--json']).status, 0);
  assert.equal(fs.readFileSync(f.snapshot, 'utf8'), '{incomplete');
});

test('项目参数策略来自声明，不依赖工具名称或强制当前项目', () => {
  const cases = [
    [{ inputSchema: { appid: {} } }, ['--appid', 'fixture-app'], false, 'none'],
    [{ inputSchema: { project: { required: true } } }, [], false, 'required'],
    [{ inputSchema: { project: {}, appid: {} } }, ['--appid=fixture-app'], false, 'none'],
    [{ inputSchema: { project: {}, appid: {} } }, [], false, 'optional'],
    [{ inputSchema: { project: {} } }, ['--project', '/fixture'], false, 'required'],
    [{ inputSchema: { project: { required: true } } }, [], true, 'none'],
  ];
  for (const [schema, args, noProject, expected] of cases) {
    assert.equal(projectArgumentPolicy(schema, args, noProject), expected);
  }
});

test('新增云接口不需要本地项目，显式 appid 不被当前项目绑架', (context) => {
  const f = fixture(context);
  const cloud = {
    id: 'cloud_query_msg_push',
    inputSchema: { appid: { type: 'string', required: true } },
    execution: { transport: 'skill_call', toolName: 'cloud_query_msg_push' },
  };
  fs.writeFileSync(f.registryFile, JSON.stringify(registry(cloud)));
  const fake = path.join(f.root, 'fake-wechatide.cjs');
  const calls = path.join(f.root, 'calls.jsonl');
  fs.writeFileSync(fake, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FIXTURE_CALLS, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ok:true,result:args.includes('check_wechatide_status')
  ? {loginUser:{openid:'fixture-login'},skillVersion:'0.3.11',versionRelation:'equal'}
  : {success:true}}));
`, { mode: 0o700 });
  const result = f.cli(['ide', cloud.id, '--appid', 'fixture-app'], {
    MP_WECHATIDE_BIN: fake, FIXTURE_CALLS: calls,
  });
  assert.equal(result.status, 0, result.stderr);
  const invoked = fs.readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse);
  const actual = invoked.find((args) => args.includes(cloud.id));
  assert.ok(actual);
  assert.equal(actual.includes('--project'), false);
  assert.ok(actual.includes('fixture-app'));
});

test('upload 的帮助仅展示参数，不进入上传分支或创建状态目录', (context) => {
  const f = fixture(context);
  fs.writeFileSync(f.registryFile, JSON.stringify(registry(tool('upload'))));
  const result = f.cli(['ide', 'upload', '--help']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /工具: upload/);
  assert.equal(fs.existsSync(f.state), false);
});
