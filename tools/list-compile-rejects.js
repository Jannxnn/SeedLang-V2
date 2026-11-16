// 枚举全语料里 compileToC **生成层失败**的文件并按报错归类（strict 拒绝 /
// 解析错误 / import 缺失），与 `classify-build-fails.js`（gcc 错误层）互补。
// 用法：node tools/list-compile-rejects.js
// 结论参考 notes/clc-gap-audit.md §28： failures 主要是刻意的 strict 拒绝
// （嵌套 fn / 柯里化）与有意的失败夹具，不是待修清单。
const path = require('path');
const fs = require('fs');
const { compileToC } = require(path.join(__dirname, '..', 'dist', 'cli.js'));
function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      walk(full, out);
    } else if (e.isFile() && e.name.endsWith('.seed')) out.push(full);
  }
  return out;
}
const ROOT = path.join(__dirname, '..');
const files = walk(ROOT);
const fails = [];
for (const f of files) {
  try {
    compileToC(fs.readFileSync(f, 'utf8'), { sourcePath: f });
  } catch (err) {
    fails.push([path.relative(ROOT, f).replace(/\\/g, '/'), String(err.message).split('\n')[0].slice(0, 80)]);
  }
}
console.log('TOTAL FAILS:', fails.length);
const byMsg = {};
for (const [f, m] of fails) {
  (byMsg[m] = byMsg[m] || []).push(f);
}
for (const [k, v] of Object.entries(byMsg).sort((a, b) => b[1].length - a[1].length)) {
  console.log('---', v.length, 'x', JSON.stringify(k));
  v.slice(0, 4).forEach((f) => console.log('   ', f));
}
