import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureProjectRegistered, startupFailureMessage } from '../scripts/mp-start-utils.mjs';
const target = '/tmp/mp-start-fixture';
const identity = { appid: 'test-project-identity' };
const listing = (projects) => ({ ok: true, result: { success: true, projects } });
const entry = { projectPath: target, appId: identity.appid };

test('未登记项目先导入并重新核对 AppID，只针对目标目录', () => {
  const calls = []; let registered = false;
  const result = ensureProjectRegistered(target, identity, (tool, args) => {
    calls.push({ tool, args });
    if (tool === 'project_import') { registered = true; return { ok: true, result: { success: true } }; }
    return listing(registered ? [entry] : [{ projectPath: '/tmp/other', appId: identity.appid }]);
  });
  assert.equal(result.status, 'imported');
  assert.deepEqual(calls.map(x => x.tool), ['project_list', 'project_import', 'project_list']);
  assert.deepEqual(calls[1].args, ['--project', target]);
});
test('已有正确登记不重复导入，同目录 AppID 不匹配时不擅自修改', () => {
  let calls = 0;
  assert.equal(ensureProjectRegistered(target, identity, () => { calls++; return listing([entry]); }).status, 'registered');
  assert.equal(calls, 1);
  assert.throws(() => ensureProjectRegistered(target, identity, () => listing([{ ...entry, appId: 'other-identity' }])), /AppID.*不一致/);
});
test('登记查询不可用不是业务错误，也不能据此自动导入', () => {
  for (const response of [{ok:false}, {ok:true,result:{success:true}}, {ok:true,result:{success:false,projects:[]}}]) {
    let calls = 0;
    assert.equal(ensureProjectRegistered(target, identity, () => { calls++; return response; }).status, 'unavailable');
    assert.equal(calls, 1);
  }
});
test('导入失败、待确认、回读身份错误均停止，不能误报完成或重复导入', () => {
  for (const result of [{ ok:false }, { ok:true,result:{status:'pending',taskId:'fixture-task'} }, { ok:true,result:{success:true} }]) {
    let calls = 0;
    assert.throws(() => ensureProjectRegistered(target, identity, tool => {
      calls++;
      return tool==='project_list' ? listing([]) : result;
    }), /导入|登记/);
    assert.ok(calls <= 3);
  }
});
test('错误区分 AppID 缺失、页面初始化失败、端口已监听及未监听', () => {
  assert.match(startupFailureMessage({transportConnected:true,runtimeAppidMissing:true},true,target), /appid missing/);
  assert.match(startupFailureMessage({transportConnected:true},true,target), /页面尚未初始化/);
  assert.match(startupFailureMessage({transportConnected:false},true,target), /端口已监听/);
  assert.match(startupFailureMessage({transportConnected:false},false,target), /端口未监听/);
});
