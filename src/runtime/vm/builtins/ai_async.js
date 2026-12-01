'use strict';
// VM 内置函数 - AI 异步模块：提供 tokens、chat、embed 等 AI 相关异步调用能力

function createAiAsyncBuiltins() {
    return {
        tokens: (args) => {
            const text = String(args[0] ?? '');
            const words = text.trim().split(/\s+/).filter((w) => w.length > 0);
            return words.length;
        },
        prompt: (args) => {
            const template = String(args[0] ?? '');
            const data = args[1] ?? {};
            return template.replace(/\{(\w+)\}/g, (_, k) => data[k] ?? '');
        },
        chunk: (args) => {
            const text = String(args[0] ?? '');
            const size = args[1] ?? 500;
            const chunks = [];
            for (let i = 0; i < text.length; i += size) {
                chunks.push(text.slice(i, i + size));
            }
            return chunks;
        },
        similarity: (args) => {
            const a = String(args[0] ?? '');
            const b = String(args[1] ?? '');
            const setA = new Set(a.toLowerCase().split(/\s+/));
            const setB = new Set(b.toLowerCase().split(/\s+/));
            const intersection = [...setA].filter((x) => setB.has(x));
            const union = new Set([...setA, ...setB]);
            return union.size ? intersection.length / union.size : 0;
        },
        extract: (args) => {
            const text = String(args[0] ?? '');
            const pattern = String(args[1] ?? '.*');
            if (pattern.length > 200) return [];
            const nestedQuantifiers = /\+[*+]|[*+][*+]|\{\d.*,.*\}/.test(pattern);
            if (nestedQuantifiers) return [];
            try {
                const re = new RegExp(pattern, 'g');
                return text.match(re) ?? [];
            } catch {
                return [];
            }
        },
        summarize: (args) => {
            const text = String(args[0] ?? '');
            const maxLen = args[1] ?? 200;
            if (text.length <= maxLen) return text;
            const sentences = text.split(/[.!?]+/);
            let result = '';
            for (const s of sentences) {
                if ((result + s).length > maxLen) break;
                result += s.trim() + '. ';
            }
            return result.trim();
        },
        keywords: (args) => {
            const text = String(args[0] ?? '').toLowerCase();
            const words = text.match(/\b[a-z]{3,}\b/g) ?? [];
            const freq = {};
            for (const w of words) freq[w] = (freq[w] ?? 0) + 1;
            return Object.entries(freq)
                .sort((a, b) => b[1] - a[1])
                .slice(0, args[1] ?? 10)
                .map(([w]) => w);
        },
        format: (args) => {
            /* 与解释器 format 同一口径：`{}` 顺序占位（非整数 toFixed(6)）优先，
             * `$n` 编号占位兜底；第二参是数组时按数组元素展开。
             * 此前只实现 `$n`，`format("{}", 7)` 在 --vm 下原样输出 `{}`。 */
            const template = String(args[0] ?? '');
            const rest = args.slice(1);
            const values = rest.length === 1 && Array.isArray(rest[0]) ? rest[0] : rest;
            const plain = (v) => {
                if (v === null || v === undefined) return 'null';
                if (typeof v === 'number') return String(v);
                if (Array.isArray(v)) return '[' + v.map(plain).join(', ') + ']';
                if (v instanceof Map) return '{' + [...v].map(([k, x]) => String(k) + ': ' + plain(x)).join(', ') + '}';
                if (typeof v === 'object') return '{' + Object.entries(v).map(([k, x]) => k + ': ' + plain(x)).join(', ') + '}';
                return String(v);
            };
            const slot = (v) => (typeof v === 'number' && !Number.isInteger(v)) ? v.toFixed(6) : plain(v);
            let out = '';
            let next = 0;
            for (let i = 0; i < template.length; i++) {
                if (template[i] === '{' && template[i + 1] === '}') {
                    const v = values[next++];
                    if (v !== undefined) out += slot(v);
                    i++;
                } else {
                    out += template[i];
                }
            }
            if (out.includes('$')) {
                out = out.replace(/\$(\d+)/g, (_m, d) => {
                    const v = values[Number(d) - 1];
                    return v === undefined ? '' : plain(v);
                });
            }
            return out;
        },
        escape: (args) => {
            const text = String(args[0] ?? '');
            return text.replace(/[\\\"'\n\r\t]/g, (c) => {
                const map = { '\\': '\\\\', '"': '\\"', "'": "\\'", '\n': '\\n', '\r': '\\r', '\t': '\\t' };
                return map[c] ?? c;
            });
        },
        /**
         * 同步阻塞睡眠。
         *
         * 原实现返回 `new Promise(setTimeout)`，但 VM 的执行路径不会 await 返回值，
         * 于是 `sleep(400)` 实测只耗 ~27ms 就继续执行（静默失效，且拿到的还是 Promise 对象）。
         * 改为同步阻塞，使语义与文档一致：调用后确实等满 ms 毫秒。
         *
         * 优先 Atomics.wait（真正挂起线程，不烧 CPU），不可用时退化为忙等。
         * 注意：解释器侧有一份等价实现（src/core/blocking_sleep.ts），修改时请同步。
         */
        sleep: (args) => {
            const n = Math.max(0, Number(args[0] ?? 0) || 0);
            if (n <= 0) return null;
            try {
                const view = new Int32Array(new SharedArrayBuffer(4));
                let remaining = n;
                while (remaining > 0) {
                    const chunk = Math.min(remaining, 1000);
                    Atomics.wait(view, 0, 0, chunk);
                    remaining -= chunk;
                }
            } catch {
                const deadline = Date.now() + n;
                while (Date.now() < deadline) {
                    /* spin */
                }
            }
            return null;
        },
        fetch: async (args) => {
            const url = args[0] ?? '';
            try {
                const response = await fetch(url);
                const text = await response.text();
                return text;
            } catch (e) {
                return null;
            }
        },
        fetchJson: async (args) => {
            const url = args[0] ?? '';
            try {
                const response = await fetch(url);
                const json = await response.json();
                return json;
            } catch (e) {
                return null;
            }
        }
    };
}

module.exports = {
    createAiAsyncBuiltins
};
