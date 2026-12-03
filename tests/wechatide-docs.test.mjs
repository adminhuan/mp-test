import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readContractBaseline } from '../scripts/wechatide-contract.mjs';

const baseline = readContractBaseline(new URL('../references/wechatide-contract-baseline.json', import.meta.url));

test('文档中的官方工具示例与随包契约基线一致', () => {
  const tools = new Set(Object.keys(baseline.toolContracts));
  const docs = ['README.md', 'SKILL.md'];
  const examples = docs.flatMap((file) => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    return [...text.matchAll(/\bmp ide ([a-z][a-z0-9_]*)\b/g)].map(([, id]) => ({ file, id }));
  });
  assert.ok(examples.length > 0, '至少保留一条官方工具调用示例');
  for (const { file, id } of examples) {
    assert.ok(tools.has(id), `${file} 中的 ${id} 不在随包基线中`);
  }
});
