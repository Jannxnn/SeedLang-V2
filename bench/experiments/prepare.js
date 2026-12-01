/**
 * 生成 flag / 编译器实验所需的 CLC 产物 C 文件（本目录下的 *.c）。
 *
 * 用法：node bench/experiments/prepare.js [--only fib,nested]
 *
 * 生成的 C 文件是本目录实验脚本的共同输入；它们不入库（见 .gitignore），
 * 换机器或改过代码生成后重新跑一次即可。
 */
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SRC = path.join(ROOT, 'bench', 'honest', 'seedlang');

const ALL = ['fib', 'loop', 'array', 'nested', 'string', 'math'];
const onlyArg = process.argv.indexOf('--only');
const TESTS = onlyArg > 0 && process.argv[onlyArg + 1]
  ? process.argv[onlyArg + 1].split(',').map(s => s.trim()).filter(Boolean)
  : ALL;

if (!fs.existsSync(CLI)) {
  console.error(`找不到 ${CLI}，先跑一次 npx tsc（或 npm run build）。`);
  process.exit(1);
}

for (const name of TESTS) {
  const seed = path.join(SRC, `${name}.seed`);
  const out = path.join(__dirname, `${name}.c`);
  if (!fs.existsSync(seed)) {
    console.log(`${name.padEnd(7)} SKIP（无 ${seed}）`);
    continue;
  }
  // 注意：stdio 显式三通道，部分环境下默认管道会 EBUSY。
  execFileSync(process.execPath, [CLI, seed, '--compile-c', '--no-memo', '-o', out], {
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8'
  });
  console.log(`${name.padEnd(7)} → ${path.relative(ROOT, out)}  ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
}
