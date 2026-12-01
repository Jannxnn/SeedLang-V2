#!/usr/bin/env node
/**
 * Win32 交互式 UI 冒烟：编译 examples/clc/win32_ui_demo.seed → .exe → 跑 0.7s →
 * 用 SEED_WIN32_DUMP_BMP 导出最后一帧，再对像素做结构性断言。
 *
 * 断言的是「画面确实是这套 UI」而不是「和某张基准图逐像素相同」：
 *   - 尺寸 640x480、32bpp（与 SL_WIN32_FB_W/H 一致）
 *   - 暗色像素占比在合理区间（说明布局被画满，不是黑屏/花屏）
 *   - 面板色 / 强调色 / 亮文字像素都出现足够多像素
 *   - 颜色种类数 >= 300（说明有渐变、抗锯齿文字与多种控件，而不是纯色块）
 *
 * 需要 Windows + gcc；非 Windows 或无编译器直接 skip（退出码 0）。
 * 没有交互桌面（CreateWindow 失败）也按 skip 处理，避免 CI 假失败。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { resolveGcc, WIN_DEFAULT_GCC, isUsableGcc, envWithCompilerOnPath } = require('./resolve-gcc.js');

const W = 640;
const H = 480;

function irgb(r, g, b) {
  return (0xff000000 + b + g * 256 + r * 65536) >>> 0;
}

const PANEL = irgb(10, 12, 18); /* 侧栏/顶栏底色 */
const ACCENT = irgb(34, 211, 238); /* 七段数码管与高亮条 */

function readBmp(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  const off = buf.readUInt32LE(10);
  const w = buf.readInt32LE(18);
  const h = buf.readInt32LE(22);
  const bpp = buf.readUInt16LE(28);
  return { buf, off, w, h, bpp };
}

function analyze(bmp) {
  const { buf, off, w, h } = bmp;
  const counts = new Map();
  const total = w * h;
  let accent = 0;
  let bright = 0;
  let panel = 0;
  let dark = 0;
  for (let i = 0; i < total; i++) {
    const p = off + i * 4;
    const b = buf[p];
    const g = buf[p + 1];
    const r = buf[p + 2];
    const c = ((buf[p + 3] << 24) | (r << 16) | (g << 8) | b) >>> 0;
    if (c === ACCENT) accent++;
    if (c === PANEL) panel++;
    /* 这套界面是暗底 + 面板 + 渐变，判“画满”用亮度比判底色更稳。 */
    if (r * 0.299 + g * 0.587 + b * 0.114 < 46) dark++;
    /* GDI 文字带 CLEARTYPE 次像素抗锯齿，不会等于纯文字色；按“亮像素”统计更稳。 */
    if (r >= 120 && g >= 120 && b >= 120) bright++;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  return { total, distinct: counts.size, panel, accent, bright, dark };
}

function skip(msg) {
  console.log(`verify:clc-win32-ui: skip (${msg})`);
  process.exit(0);
}

function main() {
  if (process.platform !== 'win32') skip('not Windows');

  const repoRoot = path.join(__dirname, '..');
  const distCli = path.join(repoRoot, 'dist', 'cli.js');
  if (!fs.existsSync(distCli)) {
    console.error('verify:clc-win32-ui: run `npm run build` first (missing dist/cli.js)');
    process.exit(1);
  }

  let gcc = resolveGcc();
  if (gcc) gcc = gcc.replace(/^"|"$/g, '');
  if (!gcc) gcc = WIN_DEFAULT_GCC;
  if (!isUsableGcc(gcc)) skip('no C compiler (set SEED_GCC or install MinGW)');
  const gccEnv = envWithCompilerOnPath(gcc);

  const seedPath = path.join(repoRoot, 'examples', 'clc', 'win32_ui_demo.seed');
  const rtPath = path.join(repoRoot, 'tools', 'clc', 'sl_win32_rt.c');
  const incPath = path.join(repoRoot, 'tools', 'clc');
  const tmp = path.join(os.tmpdir(), 'seed-clc-win32-ui');
  fs.mkdirSync(tmp, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const cFile = path.join(tmp, `ui-${stamp}.c`);
  const exeFile = path.join(tmp, `ui-${stamp}.exe`);
  const bmpFile = path.join(tmp, `ui-${stamp}.bmp`);

  const cli = require(distCli);
  const source = fs.readFileSync(seedPath, 'utf8');
  fs.writeFileSync(cFile, cli.compileToC(source, { clcSubsystem: 'windows' }), 'utf8');

  const sfx = '-mwindows -municode -luser32 -lgdi32 -lcomdlg32 -lwinmm';
  const qgcc = `"${String(gcc).replace(/"/g, '')}"`;
  execSync(`${qgcc} -O1 -I"${incPath}" -o "${exeFile}" "${cFile}" "${rtPath}" ${sfx}`, {
    stdio: 'pipe',
    timeout: 180000,
    env: gccEnv
  });

  const runEnv = { ...(gccEnv || process.env), SEED_WIN32_AUTOCLOSE: '1', SEED_WIN32_AUTOCLOSE_MS: '700', SEED_WIN32_DUMP_BMP: bmpFile };
  let exitCode = 0;
  try {
    execSync(`"${exeFile}"`, { stdio: 'pipe', timeout: 30000, env: runEnv });
  } catch (e) {
    exitCode = typeof e.status === 'number' ? e.status : 1;
  }

  const cleanup = () => {
    for (const f of [cFile, exeFile, bmpFile]) {
      try {
        fs.unlinkSync(f);
      } catch (e) {}
    }
  };

  // 2/3 = 窗口或 DIB 创建失败 → 没有交互桌面，按 skip 处理
  if (exitCode === 2 || exitCode === 3) {
    cleanup();
    skip(`no interactive desktop (exe exit ${exitCode})`);
  }
  if (exitCode !== 0) {
    cleanup();
    console.error(`verify:clc-win32-ui: exe exit ${exitCode}`);
    process.exit(1);
  }
  if (!fs.existsSync(bmpFile)) {
    cleanup();
    console.error('verify:clc-win32-ui: no BMP dump (SEED_WIN32_DUMP_BMP ignored?)');
    process.exit(1);
  }

  const bmp = readBmp(bmpFile);
  if (!bmp || bmp.w !== W || bmp.h !== H || bmp.bpp !== 32) {
    cleanup();
    console.error(`verify:clc-win32-ui: unexpected BMP header ${bmp ? `${bmp.w}x${bmp.h}x${bmp.bpp}` : 'null'}`);
    process.exit(1);
  }

  const s = analyze(bmp);
  cleanup();

  const checks = [
    ['distinct colors >= 300', s.distinct >= 300, `distinct=${s.distinct}`],
    ['dark pixels cover 55%..98%', s.dark / s.total >= 0.55 && s.dark / s.total <= 0.98, `dark=${(s.dark / s.total * 100).toFixed(1)}%`],
    ['panel fill present', s.panel / s.total >= 0.08, `panel=${(s.panel / s.total * 100).toFixed(1)}%`],
    ['accent (seven-seg) present', s.accent >= 600, `accent=${s.accent}`],
    ['bright text pixels present', s.bright >= 500, `bright=${s.bright}`]
  ];

  let bad = 0;
  for (const [name, ok, detail] of checks) {
    if (!ok) bad++;
    console.log(`  ${ok ? 'ok  ' : 'FAIL'}  ${name}  (${detail})`);
  }
  if (bad) {
    console.error(`verify:clc-win32-ui: ${bad} check(s) failed`);
    process.exit(1);
  }
  console.log('verify:clc-win32-ui: OK');
}

main();
