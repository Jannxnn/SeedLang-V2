#!/usr/bin/env node
/**
 * Win32 即时模式控件门禁（2026-11-26）。
 * 编译 win32_widgets_probe.seed，启动后用 PostMessage 注入三次点击，
 * AUTOCLOSE 导出的 BMP 里三个绿块都应点亮 —— 验证按钮/菜单/列表框的
 * 绘制与命中链路。非 Windows / 无编译器 / 无交互桌面直接 skip。
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, execSync, spawn } = require('child_process');
const { resolveGcc, WIN_DEFAULT_GCC, isUsableGcc, envWithCompilerOnPath } = require('./resolve-gcc.js');

const MARKS = [[10, 40], [20, 40], [30, 40]];

function readBmp(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 54 || buf[0] !== 0x42 || buf[1] !== 0x4d) return null;
  return { buf, off: buf.readUInt32LE(10), w: buf.readInt32LE(18), h: buf.readInt32LE(22), bpp: buf.readUInt16LE(28) };
}

function skip(msg) {
  console.log(`verify:clc-win32-widgets: skip (${msg})`);
  process.exit(0);
}

function pythonCmd(script, env) {
  for (const exe of ['python3', 'python', 'py']) {
    try {
      return execFileSync(exe, [script], { stdio: 'pipe', timeout: 20000, env });
    } catch (_) { /* try next */ }
  }
  return null;
}

async function main() {
  if (process.platform !== 'win32') skip('not Windows');
  const repoRoot = path.join(__dirname, '..');
  const distCli = path.join(repoRoot, 'dist', 'cli.js');
  if (!fs.existsSync(distCli)) {
    console.error('verify:clc-win32-widgets: run `npm run build` first');
    process.exit(1);
  }
  let gcc = resolveGcc();
  if (gcc) gcc = gcc.replace(/^"|"$/g, '');
  if (!gcc) gcc = WIN_DEFAULT_GCC;
  if (!isUsableGcc(gcc)) skip('no C compiler');
  const gccEnv = envWithCompilerOnPath(gcc);

  const seedPath = path.join(repoRoot, 'examples', 'clc', 'win32_widgets_probe.seed');
  const tmp = path.join(os.tmpdir(), 'seed-clc-win32-widgets');
  fs.mkdirSync(tmp, { recursive: true });
  const stamp = `${process.pid}-${Date.now()}`;
  const cFile = path.join(tmp, `wg-${stamp}.c`);
  const exeFile = path.join(tmp, `wg-${stamp}.exe`);
  const bmpFile = path.join(tmp, `wg-${stamp}.bmp`);
  const cleanup = () => { for (const f of [cFile, exeFile, bmpFile]) { try { fs.unlinkSync(f); } catch (_) {} } };

  const cli = require(distCli);
  fs.writeFileSync(cFile, cli.compileToC(fs.readFileSync(seedPath, 'utf8'), { clcSubsystem: 'windows' }), 'utf8');
  const rtPath = path.join(repoRoot, 'tools', 'clc', 'sl_win32_rt.c');
  const incPath = path.join(repoRoot, 'tools', 'clc');
  const qgcc = `"${String(gcc).replace(/"/g, '')}"`;
  execSync(`${qgcc} -O1 -I"${incPath}" -o "${exeFile}" "${cFile}" "${rtPath}" ` +
    '-mwindows -municode -luser32 -lgdi32 -lcomdlg32 -lwinmm',
  { stdio: 'pipe', timeout: 180000, env: gccEnv });

  const runEnv = {
    ...(gccEnv || process.env),
    SEED_WIN32_AUTOCLOSE: '1',
    SEED_WIN32_AUTOCLOSE_MS: '3000',
    SEED_WIN32_DUMP_BMP: bmpFile
  };
  const proc = spawn(exeFile, [], { stdio: 'ignore', env: runEnv });
  const clickScript = path.join(repoRoot, 'tools', 'win32_widgets_click.py');
  const clickErr = pythonCmd(clickScript, runEnv);

  let exitCode = 0;
  try {
    exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { proc.kill(); } catch (_) {} reject(new Error('timeout')); }, 25000);
      proc.on('close', (code) => { clearTimeout(timer); resolve(code === null ? 1 : code); });
      proc.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
  } catch (e) {
    cleanup();
    console.error(`verify:clc-win32-widgets: ${e.message}`);
    process.exit(1);
  }
  if (!clickErr) { cleanup(); console.error('verify:clc-win32-widgets: no Python for PostMessage'); process.exit(1); }
  if (exitCode === 2 || exitCode === 3) { cleanup(); skip(`no interactive desktop (exe exit ${exitCode})`); }
  if (exitCode !== 0) { cleanup(); console.error(`verify:clc-win32-widgets: exe exit ${exitCode}`); process.exit(1); }
  if (!fs.existsSync(bmpFile)) { cleanup(); console.error('verify:clc-win32-widgets: no BMP dump'); process.exit(1); }

  const bmp = readBmp(bmpFile);
  if (!bmp || bmp.bpp === undefined) { cleanup(); console.error('verify:clc-win32-widgets: bad BMP'); process.exit(1); }
  const { buf, off, w, h } = bmp;
  let lit = 0;
  for (const [x, y] of MARKS) {
    const p = off + ((h - 1 - y) * w + x) * 4;
    if (buf[p + 2] === 0 && buf[p + 1] > 200 && buf[p] === 0) lit++;
    else console.error(`  miss mark at (${x},${y})`);
  }
  cleanup();
  if (lit !== MARKS.length) {
    console.error(`verify:clc-win32-widgets: ${lit}/${MARKS.length} widget marks lit`);
    process.exit(1);
  }
  console.log(`  ok    ${lit}/${MARKS.length} widget clicks captured via PostMessage`);
  console.log('verify:clc-win32-widgets: OK');
}

main().catch((e) => { console.error(`verify:clc-win32-widgets: ${e.message}`); process.exit(1); });
