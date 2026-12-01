// AST 哈希原语：内容哈希（own）与子树哈希（subtree）
//
// 拆成独立模块的原因是 ast_store 与 ast_patch 都要用，
// 放在任何一边都会形成循环依赖。

import { createHash } from 'crypto';

export function stablePayload(payload: Record<string, unknown>): string {
  return JSON.stringify(
    Object.keys(payload)
      .sort()
      .map(key => [key, payload[key]])
  );
}

/** 自身内容哈希：只看类型与 payload，不含行号，也不含子节点。 */
export function hashOwnContent(kind: string, payload: Record<string, unknown>): string {
  return createHash('sha1').update(kind).update('\u0000').update(stablePayload(payload)).digest('hex');
}

/** 子树哈希：自身哈希 + 子节点哈希。行号变化不会影响它。 */
export function hashSubtree(ownHash: string, childHashes: string[]): string {
  const hash = createHash('sha1');
  hash.update(ownHash);
  for (const childHash of childHashes) {
    hash.update('\u0000');
    hash.update(childHash);
  }
  return hash.digest('hex');
}
