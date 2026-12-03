import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = (value) => typeof value === 'string' && /^[a-z][a-z0-9_]*$/.test(value);
const validHash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function normalizeToolRegistry(registry) {
  if (!isObject(registry) || !Array.isArray(registry.tools) || registry.tools.length === 0) {
    throw new Error('官方工具注册表缺少非空 tools 数组');
  }
  const contracts = Object.create(null);
  for (const tool of registry.tools) {
    if (!isObject(tool) || !validId(tool.id) || Object.hasOwn(contracts, tool.id)) {
      throw new Error('官方工具注册表包含非法或重复 ID');
    }
    if (!isObject(tool.inputSchema ?? {}) || !isObject(tool.execution)
      || typeof tool.execution.transport !== 'string'
      || typeof tool.execution.toolName !== 'string') {
      throw new Error(`工具 ${tool.id} 的参数或调用契约不完整`);
    }
    const inputSchema = {};
    for (const [name, spec] of Object.entries(tool.inputSchema ?? {})) {
      if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(name) || !isObject(spec)
        || typeof spec.type !== 'string' || !spec.type
        || (Object.hasOwn(spec, 'required') && typeof spec.required !== 'boolean')
        || (Object.hasOwn(spec, 'enum') && !Array.isArray(spec.enum))) {
        throw new Error(`工具 ${tool.id} 的参数定义无效`);
      }
      const projected = { type: spec.type, required: spec.required === true };
      for (const key of ['default', 'fixed', 'enum']) {
        if (Object.hasOwn(spec, key)) {
          projected[key] = key === 'enum'
            ? [...spec[key]].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
            : spec[key];
        }
      }
      inputSchema[name] = projected;
    }
    // 文案不参与接口指纹；参数约束、默认值、固定值和实际调用目标参与。
    const payload = JSON.stringify(canonical({ inputSchema, execution: tool.execution }));
    contracts[tool.id] = createHash('sha256').update(payload).digest('hex');
  }
  return Object.fromEntries(Object.entries(contracts).sort(([a], [b]) => a.localeCompare(b)));
}

function validateContracts(contracts) {
  if (!isObject(contracts) || Object.keys(contracts).length === 0
    || Object.entries(contracts).some(([id, hash]) => !validId(id) || !validHash(hash))) {
    throw new Error('工具契约快照格式无效');
  }
  return contracts;
}

export function compareToolContracts(before, current) {
  validateContracts(before);
  validateContracts(current);
  const added = Object.keys(current).filter((id) => !Object.hasOwn(before, id)).sort();
  const removed = Object.keys(before).filter((id) => !Object.hasOwn(current, id)).sort();
  const changed = Object.keys(before)
    .filter((id) => Object.hasOwn(current, id) && before[id] !== current[id]).sort();
  return { added, removed, changed, compatible: removed.length === 0 && changed.length === 0 };
}

export function readToolRegistry(skillDir) {
  let registry;
  try {
    registry = JSON.parse(readFileSync(
      join(skillDir, 'wechatide-tools/references/tools.yaml'), 'utf8'));
  } catch {
    throw new Error('官方工具注册表不存在或无法解析');
  }
  return { registry, contracts: normalizeToolRegistry(registry) };
}

export function readContractBaseline(filepath) {
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(filepath, 'utf8'));
  } catch {
    throw new Error('随附的工具契约基线不存在或无法解析');
  }
  if (!isObject(baseline) || baseline.schemaVersion !== 1
    || typeof baseline.reviewedVersion !== 'string'
    || baseline.reviewScope !== 'registry-contract-only') {
    throw new Error('工具契约基线格式无效');
  }
  validateContracts(baseline.toolContracts);
  return baseline;
}

export function getRegistryCompatibility({ skillDir, baselineFile, version = null, versionSource = 'unknown' }) {
  let current;
  let baseline;
  try {
    current = readToolRegistry(skillDir);
    baseline = readContractBaseline(baselineFile);
    const changes = compareToolContracts(baseline.toolContracts, current.contracts);
    return {
      installed: true,
      version,
      versionSource,
      toolCount: Object.keys(current.contracts).length,
      testedVersion: baseline.legacyTestedVersion ?? null,
      reviewedVersion: baseline.reviewedVersion,
      expectedToolCount: Object.keys(baseline.toolContracts).length,
      versionChanged: Boolean(version && version !== baseline.reviewedVersion),
      contractStatus: changes.compatible
        ? (changes.added.length ? 'compatible_with_additions' : 'compatible')
        : 'changed',
      needsCompatibilityReview: !changes.compatible,
      changes,
      reviewScope: baseline.reviewScope,
      runtimeVerified: false,
      skillDir,
    };
  } catch (error) {
    return {
      installed: Boolean(current),
      version,
      versionSource,
      toolCount: current ? Object.keys(current.contracts).length : 0,
      reviewedVersion: baseline?.reviewedVersion ?? null,
      testedVersion: baseline?.legacyTestedVersion ?? null,
      contractStatus: 'unavailable',
      needsCompatibilityReview: true,
      reviewScope: 'registry-contract-only',
      runtimeVerified: false,
      skillDir,
      error: error.message,
    };
  }
}

export function compareRegistrySnapshot(snapshot, current) {
  validateContracts(current);
  if (!isObject(snapshot) || !Array.isArray(snapshot.tools)
    || snapshot.tools.some((id) => !validId(id))
    || new Set(snapshot.tools).size !== snapshot.tools.length) {
    throw new Error('本地工具快照格式无效，已保留原文件');
  }
  if (snapshot.toolContracts) {
    validateContracts(snapshot.toolContracts);
    if (JSON.stringify([...snapshot.tools].sort())
      !== JSON.stringify(Object.keys(snapshot.toolContracts).sort())) {
      throw new Error('本地快照的工具名称与契约清单不一致');
    }
    return { ...compareToolContracts(snapshot.toolContracts, current), schemaComparison: 'available' };
  }
  return {
    added: Object.keys(current).filter((id) => !snapshot.tools.includes(id)).sort(),
    removed: snapshot.tools.filter((id) => !Object.hasOwn(current, id)).sort(),
    changed: null,
    schemaComparison: 'unavailable_legacy_snapshot',
  };
}

export function projectArgumentPolicy(tool, args = [], noProject = false) {
  const schema = tool?.inputSchema ?? {};
  if (noProject || !Object.hasOwn(schema, 'project')) return 'none';
  const provided = (name) => args.some((arg) => arg === `--${name}` || String(arg).startsWith(`--${name}=`));
  if (provided('project') || schema.project.required === true) return 'required';
  if (Object.hasOwn(schema, 'appid') && provided('appid')) return 'none';
  return 'optional';
}
