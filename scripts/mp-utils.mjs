import { chmodSync, mkdirSync, writeFileSync } from 'fs';
import { dirname } from 'path';

const SENSITIVE_KEY_PATTERN = /(?:password|passwd|pwd|token|secret|authorization|cookie|session|openid|unionid|phone|mobile|apiKey|accessKey)/i;
const SENSITIVE_TEXT_PATTERNS = [
  [/(["']?(?:token|secret|password|cookie|openid|unionid|phone|mobile|apiKey|accessKey)["']?\s*[:=]\s*["'])[^"']*(["'])/gi, '$1<redacted>$2'],
  [/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/gi, '$1<redacted>'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer <redacted>'],
  [/((?:token|secret|password|cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1<redacted>'],
];

export function redactText(value) {
  let text = String(value ?? '');
  for (const [pattern, replacement] of SENSITIVE_TEXT_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return text;
}

export function redactValue(value, key = '', seen = new WeakSet()) {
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

export function sanitizeUrl(value) {
  try {
    const url = new URL(String(value || ''));
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return redactText(value);
  }
}

export function secureWriteFile(filepath, data) {
  mkdirSync(dirname(filepath), { recursive: true, mode: 0o700 });
  writeFileSync(filepath, data, { mode: 0o600 });
  chmodSync(filepath, 0o600);
}

export function isProdBuildDir(dir) {
  return /\/(?:dist|unpackage\/dist)\/build\/mp-weixin\/?$/.test(String(dir));
}

export function outputHasIssue(output = '') {
  const text = String(output);
  try {
    const data = JSON.parse(text);
    if (Array.isArray(data?.businessSignals) && data.businessSignals.some((item) => (
      /^(?:success=false|(?:code|errorCode|errCode|status)=(?!0$)-?\d+)$/i.test(String(item))
    ))) return true;
  } catch {}
  if (/连接失败|执行失败|FATAL:|\[UNCAUGHT|\[FAIL\]|\[HTTP\s+[45]\d{2}\]/i.test(text)) return true;
  if (/\[BUSINESS\]\s+(?:success=false|(?:code|errorCode|errCode|status)=(?!0(?:\s|$))-?\d+)/i.test(text)) return true;
  if (/日志统计:\s*共\s*\d+\s*条\s*\(错误:\s*[1-9]\d*|错误日志:/i.test(text)) return true;
  return false;
}

export function buildGrepCommand(keyword = '', level = '') {
  const selected = String(level || keyword || '').trim();
  if (!selected) return 'grep -n .';
  const safe = selected.replace(/[^a-zA-Z0-9_./:@-]+/g, ' ').trim();
  if (!safe) return 'grep -n .';
  return `grep -i -F -- ${JSON.stringify(safe)}`;
}
