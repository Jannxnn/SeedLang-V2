/**
 * 二进制文件 IO 测试：readFileBytes / writeFileBytes
 * 这两个内建让 Seed 能读写出 0x00–0xFF 的任意字节（zip / 图片 / 字体等）。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`[PASS] ${name}`);
    passed++;
  } catch (e) {
    console.log(`[FAIL] ${name}: ${e.message}`);
    failed++;
  }
}

function runSeed(source) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'seed-io-'));
  const file = path.join(dir, 'probe.seed');
  fs.writeFileSync(file, source, 'utf-8');
  const out = execFileSync(process.execPath, [CLI, file], { cwd: ROOT, encoding: 'utf-8' });
  return out;
}

test('writeFileBytes 写出的就是给定字节（含 0x00 / 0x80 / 0xFF）', () => {
  const target = path.join(os.tmpdir(), `seed-bytes-${process.pid}.bin`);
  if (fs.existsSync(target)) fs.unlinkSync(target);
  const src = [
    'vals = [0 1 65 127 128 200 255]',
    `writeFileBytes("${target.replace(/\\/g, '/')}" vals)`,
    'print("done")'
  ].join('\n');
  runSeed(src);
  const got = Array.from(fs.readFileSync(target));
  assert.deepStrictEqual(got, [0, 1, 65, 127, 128, 200, 255]);
  fs.unlinkSync(target);
});

test('readFileBytes 能把任意字节读成 0..255 数组', () => {
  const target = path.join(os.tmpdir(), `seed-read-${process.pid}.bin`);
  const payload = Buffer.from([0, 255, 128, 13, 10, 0, 7]);
  fs.writeFileSync(target, payload);
  const src = [
    `data = readFileBytes("${target.replace(/\\/g, '/')}")`,
    'print("len=" + toString(len(data)))',
    'print("first=" + toString(data[0]) + " second=" + toString(data[1]) + " last=" + toString(data[len(data) - 1]))'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /len=7/);
  assert.match(out, /first=0 second=255 last=7/);
  fs.unlinkSync(target);
});

test('utf8 文本仍走原 readFile / writeFile 不受影响', () => {
  const target = path.join(os.tmpdir(), `seed-text-${process.pid}.txt`);
  const src = [
    `writeFile("${target.replace(/\\/g, '/')}" "中文 ok")`,
    `back = readFile("${target.replace(/\\/g, '/')}")`,
    'print("back=" + back)'
  ].join('\n');
  const out = runSeed(src);
  assert.match(out, /back=中文 ok/);
  assert.strictEqual(fs.readFileSync(target, 'utf-8'), '中文 ok');
  fs.unlinkSync(target);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
