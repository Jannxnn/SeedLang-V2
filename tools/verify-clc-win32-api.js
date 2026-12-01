#!/usr/bin/env node
/**
 * Win32 内建 API 覆盖门禁：编译并运行 examples/clc/win32_api_probe.seed，
 * 从导出的 BMP 统计顶行亮绿色块数量，确认每个被测 API 都真实执行过。
 *
 * 与 verify:clc-win32-ui 的区别：那个验的是「画面像不像那套 UI」，
 * 这个验的是「每个 win32.* 内建都能编译 + 运行 + 写帧缓冲」——
 * 新增/改动内建 API 时，先跑这个确保没有静默退化成 no-op。
 *
 * 断言：
 *   - BMP 尺寸 640x480 / 32bpp
 *   - 顶行（y=0..7）亮绿色块数 == EXPECTED_MARKS（每个 mark() 一块）
 *   - 底部 drawInt 写出的数字与色块数一致（整数文本，人工核对用）
 *
 * 需要 Windows + gcc；非 Windows / 无编译器 / 无交互桌面直接 skip。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { resolveGcc, WIN_DEFAULT_GCC, isUsableGcc, envWithCompilerOnPath } = require('./resolve-gcc.js');

const W = 640;
const H = 480;
const EXPECTED_MARKS = 33; // 与 win32_api_probe.seed 中 mark() 调用次数一致
const GREEN = 0xff00ff00 >>> 0;

function readBmp(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const off = buf.readUInt32LE(10);
  const w = buf.readInt32LE(18);
  const h = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  return { buf, off, w, h, bpp };
}

function countMarks(bmp) {
  const { buf, off, w } = bmp;
  let marks = 0;
  /* 每个 mark() 画 8x8，只看每块中心 (x=n*10+4, y=4) 是否为纯绿。
   * BMP 是 bottom-up（负高度写出的帧缓冲），顶行物理坐标是 h-1-4。 */
  const topY = H - 1 - 4;
  for (let n = 1; n <= EXPECTED_MARKS; n++) {
    const x = n * 10 + 4;
    if (x >= w) break;
    const p = off + (topY * w + x) * 4;
    const c = ((buf[p + 3] << 24) | (buf[p + 2] << 16) | (buf[p + 1] << 8) | buf[p]) >>> 0;
    if (c === GREEN) marks++;
  }
  return marks;
}

function skip(msg) {
  console.log(`verify:clc-win32-api: skip (${msg})`);
  process.exit(0);
}

function main() {
  if (process.platform !== 'win32') skip('not Windows');
  const repoRoot = path.join(__dirname, '..');
  const distCli = path.join(repoRoot, 'dist', 'cli.js');
  if (!fs.existsSync(distCli)) {
    console.error('verify:clc-win32-api: run `npm run build` first');
    process.exit(1);
  }
  let gcc = resolveGcc();
  if (gcc) gcc = gcc.replace(/^"|"$/g, '');
  if (!gcc) gcc = WIN_DEFAULT_GCC;
  if (!isUsableGcc(gcc)) skip('no C compiler (set SEED_GCC or install MinGW)');
  const gccEnv = envWithCompilerOnPath(gcc);

  const seedPath = path.join(repoRoot, 'examples', 'clc', 'win32_api_probe.seed');
  const tmp = path.join(os.tmpdir(), 'seed-clc-win32-api');
  fs.mkdirSync(tmp, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const cFile = path.join(tmp, `api-${stamp}.c`);
  const exeFile = path.join(tmp, `api-${stamp}.exe`);
  const bmpFile = path.join(tmp, `api-${stamp}.bmp`);

  const cli = require(distCli);
  const source = fs.readFileSync(seedPath, 'utf8');
  fs.writeFileSync(cFile, cli.compileToC(source, { clcSubsystem: 'windows' }), 'utf8');

  const rtPath = path.join(repoRoot, 'tools', 'clc', 'sl_win32_rt.c');
  const incPath = path.join(repoRoot, 'tools', 'clc');
  const sfx = '-mwindows -municode -luser32 -lgdi32 -lcomdlg32 -lwinmm';
  const qgcc = `"${String(gcc).replace(/"/g, '')}"`;
  execSync(`${qgcc} -O1 -I"${incPath}" -o "${exeFile}" "${cFile}" "${rtPath}" ${sfx}`, {
    stdio: 'pipe', timeout: 180000, env: gccEnv
  });

  const runEnv = {
    ...(gccEnv || process.env),
    SEED_WIN32_AUTOCLOSE: '1',
    SEED_WIN32_AUTOCLOSE_MS: '500',
    SEED_WIN32_DUMP_BMP: bmpFile
  };
  let exitCode = 0;
  try {
    execSync(`"${exeFile}"`, { stdio: 'pipe', timeout: 30000, env: runEnv });
  } catch (e) {
    exitCode = typeof e.status === 'number' ? e.status : 1;
  }
  const cleanup = () => { for (const f of [cFile, exeFile, bmpFile]) { try { fs.unlinkSync(f); } catch (_) {} } };
  if (exitCode === 2 || exitCode === 3) { cleanup(); skip(`no interactive desktop (exe exit ${exitCode})`); }
  if (exitCode !== 0) { cleanup(); console.error(`verify:clc-win32-api: exe exit ${exitCode}`); process.exit(1); }
  if (!fs.existsSync(bmpFile)) { cleanup(); console.error('verify:clc-win32-api: no BMP dump'); process.exit(1); }

  const bmp = readBmp(bmpFile);
  if (!bmp || bmp.w !== W || bmp.h !== H || bmp.bpp !== 32) {
    cleanup();
    console.error(`verify:clc-win32-api: unexpected BMP header ${bmp ? `${bmp.w}x${bmp.h}x${bmp.bpp}` : 'null'}`);
    process.exit(1);
  }
  const marks = countMarks(bmp);
  cleanup();

  if (marks !== EXPECTED_MARKS) {
    console.error(`verify:clc-win32-api: marks ${marks}/${EXPECTED_MARKS} — 有 win32.* API 未真正执行（编译通过但运行时 no-op 或被跳过）`);
    process.exit(1);
  }
  console.log(`  ok    ${marks}/${EXPECTED_MARKS} Win32 API marks present`);
  console.log('verify:clc-win32-api: OK');
}

main();
