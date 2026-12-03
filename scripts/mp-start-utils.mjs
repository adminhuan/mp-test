import { resolve } from 'node:path';

export function ensureProjectRegistered(targetDir, identity, call) {
  const listing = call('project_list', [], { noProject: true, timeout: 15000 });
  const projects = listing?.result?.projects;
  if (!listing?.ok || listing.result?.success !== true || !Array.isArray(projects)) {
    return { status: 'unavailable' };
  }
  const registered = projects.find((project) => typeof project.projectPath === 'string'
    && resolve(project.projectPath) === resolve(targetDir));
  if (registered) {
    if (registered.appId !== identity.appid) {
      throw new Error('开发者工具登记的 AppID 与 project.config.json 不一致。请在开发者工具确认该项目身份；未修改登记或启动项目。');
    }
    return { status: 'registered' };
  }
  const imported = call('project_import', ['--project', targetDir], { timeout: 15000 });
  if (imported?.result?.status === 'pending' || imported?.status === 'pending') {
    throw new Error('项目导入等待开发者工具确认，请完成确认后重试；本次未继续启动。');
  }
  if (!imported?.ok || imported.result?.success !== true) {
    throw new Error('项目未登记，自动导入未成功。请在开发者工具导入当前目录后重试；本次未继续启动。');
  }
  const verified = call('project_list', [], { noProject: true, timeout: 15000 });
  const entry = verified?.ok && verified.result?.success === true
    && verified.result.projects?.find((project) => typeof project.projectPath === 'string'
      && resolve(project.projectPath) === resolve(targetDir));
  if (!entry || entry.appId !== identity.appid) {
    throw new Error('项目导入后未能确认登记的 AppID，未将导入视为成功；请检查开发者工具项目列表。');
  }
  return { status: 'imported' };
}

export function startupFailureMessage(probe, portListening, projectRoot) {
  if (probe?.transportConnected) {
    if (probe.runtimeAppidMissing) {
      return '自动化连接已建立，但运行时 AppID 为空（appid missing），页面尚未初始化。请核对项目登记和开发者工具中的 AppID；这不是端口未启动。';
    }
    return '自动化连接已建立，但页面尚未初始化或页面查询失败。请查看开发者工具控制台；这不是端口未启动。';
  }
  if (portListening) {
    return '自动化端口已监听，但 WebSocket 连接未就绪。请检查开发者工具加载状态和该端口对应项目；不能据此认定端口未启动。';
  }
  return `自动化端口未监听，开发者 CLI 尚未成功启动该端口。请先查看 mp logs 30；确认可关闭其他项目窗口后，可使用 mp start ${projectRoot} --restart-ide。`;
}
