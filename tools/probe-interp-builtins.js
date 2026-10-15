// 探测：CLC 支持但**解释器缺失**的内置名。
// 做法：对每个名字生成 `x = <name>` 的最小程序，跑解释器，看是否报 Undefined variable。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-builtins-'));

const NAMES = [
  // 数组
  'push', 'pop', 'shift', 'unshift', 'slice', 'concat', 'unique', 'find', 'findIndex',
  'every', 'some', 'forEach', 'flat', 'fill', 'sort', 'reverse', 'indexOf', 'includes',
  'join', 'sum', 'avg', 'lastIndexOf', 'range', 'rangeRev', 'withCapacity', 'reserve',
  // 字符串
  'upper', 'lower', 'trim', 'replace', 'substring', 'split', 'charAt', 'startsWith',
  'endsWith', 'repeat', 'padStart', 'padEnd', 'replaceAll', 'format',
  // 类型 / 转换
  'type', 'typeof', 'toString', 'str', 'num', 'int', 'float', 'toFloat', 'toInt',
  'parseInt', 'parseFloat', 'toBool', 'isString', 'isNumber', 'isMap', 'isArray',
  'len', 'abs', 'sqrt', 'floor', 'ceil', 'round', 'pow', 'min', 'max', 'clamp', 'random',
  // 映射 / 集合
  'map', 'set', 'mapSet', 'mapGet', 'mapHas', 'mapKeys', 'mapValues', 'mapEntries',
  'mapSize', 'mapDelete', 'mapClear', 'keys', 'values', 'entries', 'has',
  'setAdd', 'setHas', 'setSize', 'setToArray', 'setDelete',
  // 文件 / 系统 / 时间
  'readFile', 'writeFile', 'exists', 'mkdir', 'remove', 'listDir', 'date', 'time',
  'timestamp', 'sleep', 'args', 'exit', 'getEnv', 'setEnv',
  // JSON
  'jsonParse', 'jsonStringify',
];

const missing = [];
const present = [];
for (const n of NAMES) {
  const f = path.join(tmp, `${n}.seed`);
  fs.writeFileSync(f, `x = ${n}\n`);
  const r = spawnSync(process.execPath, [CLI, f], {
    cwd: ROOT, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const text = `${r.stdout || ''}${r.stderr || ''}`;
  if (new RegExp(`Undefined variable:\\s*${n}\\b`).test(text)) missing.push(n);
  else present.push(n);
}
fs.rmSync(tmp, { recursive: true, force: true });

console.log('解释器缺失（CLC 有）:');
console.log('  ' + missing.join(' '));
console.log('');
console.log(`合计：缺失 ${missing.length} / 探测 ${NAMES.length}`);
