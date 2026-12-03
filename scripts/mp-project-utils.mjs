import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

export function appidFingerprint(appid) {
  return createHash('sha256').update(String(appid || '')).digest('hex').slice(0, 12);
}

export function readProjectIdentity(projectDir) {
  const configPath = join(projectDir, 'project.config.json');
  if (!existsSync(configPath)) throw new Error(`缺少 project.config.json: ${configPath}`);

  let config;
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(`project.config.json 不是有效 JSON: ${configPath}`);
  }

  const appid = String(config.appid || '').trim();
  if (!appid || appid === 'touristappid') {
    throw new Error('project.config.json 缺少有效 AppID，不能启动项目');
  }

  return {
    appid,
    fingerprint: appidFingerprint(appid),
    configPath,
  };
}

export function runtimeAppidMatches(identity, runtimeAppid) {
  return Boolean(identity?.appid && String(runtimeAppid || '').trim() === identity.appid);
}

export function normalizeMiniProgramRoute(route) {
  const normalized = String(route || '').trim().replace(/^\/+/, '').split('?')[0];
  return normalized ? `/${normalized}` : '';
}
