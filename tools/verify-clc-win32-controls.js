#!/usr/bin/env node
/**
 * Win32 标准控件 / 对话框 / 字体 / 音频 / 缩放 门禁（2026-11-26）。
 * 编译并运行 examples/clc/win32_controls_probe.seed，统计顶行绿色块数量。
 * 与 verify:clc-win32-api 的区别：这个探针最后调用了 win32.resize(800,600)，
 * 所以 BMP 尺寸断言是 800x600 —— 顺带验证 resize 真的重建了帧缓冲。
 *
 * 需要 Windows + gcc；非 Windows / 无编译器 / 无交互桌面直接 skip。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { resolveGcc, WIN_DEFAULT_GCC, isUsableGcc, envWithCompilerOnPath } = require('./resolve-gcc.js');

const W = 800;
const H = 600;
const EXPECTED_MARKS = 10;

function readBmp(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  return {
    buf,
    off: buf.readUInt32LE(10),
    w: buf.readInt32LE(18),
    h: buf.readInt32LE(22),
    bpp: buf.readUInt16LE(28)
  };
}

function skip(msg) {
  console.log(`verify:clc-win32-controls: skip (${msg})`);
  process.exit(0);
}

function main() {
  if (process.platform !== 'win32') skip('not Windows');
  const repoRoot = path.join(__dirname, '..');
  const distCli = path.join(repoRoot, 'dist', 'cli.js');
  if (!fs.existsSync(distCli)) {
    console.error('verify:clc-win32-controls: run `npm run build` first');
    process.exit(1);
  }
  let gcc = resolveGcc();
  if (gcc) gcc = gcc.replace(/^"|"$/g, '');
  if (!gcc) gcc = WIN_DEFAULT_GCC;
  if (!isUsableGcc(gcc)) skip('no C compiler');
  const gccEnv = envWithCompilerOnPath(gcc);

  const seedPath = path.join(repoRoot, 'examples', 'clc', 'win32_controls_probe.seed');
  const tmp = path.join(os.tmpdir(), 'seed-clc-win32-controls');
  fs.mkdirSync(tmp, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const cFile = path.join(tmp, `ctl-${stamp}.c`);
  const exeFile = path.join(tmp, `ctl-${stamp}.exe`);
  const bmpFile = path.join(tmp, `ctl-${stamp}.bmp`);

  const cli = require(distCli);
  fs.writeFileSync(cFile, cli.compileToC(fs.readFileSync(seedPath, 'utf8'), { clcSubsystem: 'windows' }), 'utf8');
  const rtPath = path.join(repoRoot, 'tools', 'clc', 'sl_win32_rt.c');
  const incPath = path.join(repoRoot, 'tools', 'clc');
  const qgcc = `"${String(gcc).replace(/"/g, '')}"`;
  execSync(`${qgcc} -O1 -I"${incPath}" -o "${exeFile}" "${cFile}" "${rtPath}" -mwindows -municode -luser32 -lgdi32 -lcomdlg32 -lwinmm`, {
    stdio: 'pipe', timeout: 180000, env: gccEnv
  });

  const runEnv = {
    ...(gccEnv || process.env),
    SEED_WIN32_AUTOCLOSE: '1',
    SEED_WIN32_AUTOCLOSE_MS: '500',
    SEED_WIN32_DUMP_BMP: bmpFile
  };
  let exitCode = 0;
  try { execSync(`"${exeFile}"`, { stdio: 'pipe', timeout: 30000, env: runEnv }); }
  catch (e) { exitCode = typeof e.status === 'number' ? e.status : 1; }
  const cleanup = () => { for (const f of [cFile, exeFile, bmpFile]) { try { fs.unlinkSync(f); } catch (_) {} } };
  if (exitCode === 2 || exitCode === 3) { cleanup(); skip(`no interactive desktop (exe exit ${exitCode})`); }
  if (exitCode !== 0) { cleanup(); console.error(`verify:clc-win32-controls: exe exit ${exitCode}`); process.exit(1); }
  if (!fs.existsSync(bmpFile)) { cleanup(); console.error('verify:clc-win32-controls: no BMP dump'); process.exit(1); }

  const bmp = readBmp(bmpFile);
  if (!bmp || bmp.w !== W || bmp.h !== H || bmp.bpp !== 32) {
    cleanup();
    console.error(`verify:clc-win32-controls: BMP ${bmp ? `${bmp.w}x${bmp.h}x${bmp.bpp}` : 'null'} != ${W}x${H}x32 (resize 未生效?)`);
    process.exit(1);
  }
  const { buf, off, w } = bmp;
  const topY = H - 1 - 4;
  let marks = 0;
  for (let n = 1; n <= EXPECTED_MARKS; n++) {
    const x = n * 10 + 4;
    if (x >= w) break;
    const p = off + (topY * w + x) * 4;
    if (buf[p + 2] === 0 && buf[p + 1] > 200 && buf[p] === 0) marks++;
  }
  cleanup();
  if (marks !== EXPECTED_MARKS) {
    console.error(`verify:clc-win32-controls: marks ${marks}/${EXPECTED_MARKS}`);
    process.exit(1);
  }
  console.log(`  ok    resize -> ${W}x${H}, ${marks}/${EXPECTED_MARKS} control marks present`);
  console.log('verify:clc-win32-controls: OK');
}

main();
