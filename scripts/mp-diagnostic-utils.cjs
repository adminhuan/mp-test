const fs = require('node:fs');
const path = require('node:path');

const MP_SCHEMA_VERSION = '1.0';
const MP_TOOL_VERSION = '2.2.0';
const DEFAULT_MESSAGE_FIELDS = ['message', 'msg', 'error', 'errorMessage', 'reason', 'description', 'detail'];

function listValue(value, fallback) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean);
  return fallback;
}

function readFlag(args, name) {
  const prefix = `${name}=`;
  const exact = args.find((item) => String(item).startsWith(prefix));
  if (exact) return String(exact).slice(prefix.length);
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : '';
}

function loadMpDiagnosticConfig(args = [], env = process.env) {
  const projectRoot = env.MP_PROJECT_ROOT || process.cwd();
  const requestedPath = readFlag(args, '--config') || env.MP_DIAGNOSTIC_CONFIG || '';
  const configPath = requestedPath
    ? (path.isAbsolute(requestedPath) ? requestedPath : path.resolve(projectRoot, requestedPath))
    : path.join(projectRoot, 'mp-test.config.json');
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    try { fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch (error) {
      throw new Error(`诊断配置不是有效 JSON: ${configPath} (${error.message})`);
    }
  }
  return {
    successCodes: listValue(readFlag(args, '--success-codes') || env.MP_SUCCESS_CODES || fileConfig.successCodes, ['0', '200']),
    messageFields: listValue(readFlag(args, '--message-fields') || env.MP_MESSAGE_FIELDS || fileConfig.messageFields, DEFAULT_MESSAGE_FIELDS),
    configPath: fs.existsSync(configPath) ? configPath : null,
  };
}

function extractBusinessSignals(input, config = {}, redact = (value) => String(value ?? '')) {
  let value = input;
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return []; }
  }
  const messages = [];
  const seen = new Set();
  const successCodes = new Set((config.successCodes || ['0', '200']).map(String));
  const messageFields = new Set((config.messageFields || DEFAULT_MESSAGE_FIELDS).map((item) => String(item).toLowerCase()));
  const codeKeys = /^(?:code|errorCode|errCode|status)$/i;
  const add = (item) => {
    const text = redact(String(item ?? '')).trim();
    if (!text || text.length > 500 || seen.has(text)) return;
    seen.add(text);
    messages.push(text);
  };
  const visit = (item, depth = 0) => {
    if (!item || typeof item !== 'object' || depth > 4) return;
    for (const [key, child] of Object.entries(item)) {
      if (messageFields.has(String(key).toLowerCase()) && ['string', 'number'].includes(typeof child)) add(child);
      const numericCode = typeof child === 'number' || /^-?\d+$/.test(String(child));
      if (codeKeys.test(key) && numericCode && !successCodes.has(String(child))) add(`${key}=${child}`);
      if (key === 'success' && child === false) add('success=false');
      if (child && typeof child === 'object') visit(child, depth + 1);
    }
  };
  visit(value);
  return messages;
}

function withMpDiagnosticMetadata(result, config = {}) {
  return {
    schemaVersion: MP_SCHEMA_VERSION,
    toolVersion: MP_TOOL_VERSION,
    createdAt: new Date().toISOString(),
    diagnosticConfig: {
      successCodes: config.successCodes || ['0', '200'],
      messageFields: config.messageFields || DEFAULT_MESSAGE_FIELDS,
      configPath: config.configPath || null,
    },
    ...result,
  };
}

module.exports = {
  MP_SCHEMA_VERSION,
  MP_TOOL_VERSION,
  extractBusinessSignals,
  loadMpDiagnosticConfig,
  withMpDiagnosticMetadata,
};
