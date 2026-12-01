// 把 MNIST 的 idx.gz 转成 float32 二进制（train_x/train_y/test_x/test_y）。
// 用法: node bench/nn/prepare_mnist.js <idx目录> <输出目录> [训练条数] [测试条数]
const fs = require('fs');
const zlib = require('zlib');
const path = require('path');

function readImages(p) {
  const b = zlib.gunzipSync(fs.readFileSync(p));
  return { n: b.readUInt32BE(4), r: b.readUInt32BE(8), c: b.readUInt32BE(12), d: b.subarray(16) };
}
function readLabels(p) {
  const b = zlib.gunzipSync(fs.readFileSync(p));
  return { n: b.readUInt32BE(4), d: b.subarray(8) };
}
function dump(im, lb, cnt, xPath, yPath) {
  const px = im.r * im.c;
  const x = Buffer.alloc(cnt * px * 4);
  const y = Buffer.alloc(cnt * 4);
  for (let i = 0; i < cnt; i++) {
    for (let j = 0; j < px; j++) x.writeFloatLE(im.d[i * px + j] / 255, (i * px + j) * 4);
    y.writeFloatLE(lb.d[i], i * 4);
  }
  fs.writeFileSync(xPath, x);
  fs.writeFileSync(yPath, y);
  console.log(`${path.basename(xPath)}: ${cnt} × ${px} (${(x.length / 1048576).toFixed(1)} MB)`);
}

const src = process.argv[2];
const dst = process.argv[3];
const nTrain = parseInt(process.argv[4] || '10000', 10);
const nTest = parseInt(process.argv[5] || '2000', 10);
const trI = readImages(path.join(src, 'train-images-idx3-ubyte.gz'));
const trL = readLabels(path.join(src, 'train-labels-idx1-ubyte.gz'));
const teI = readImages(path.join(src, 't10k-images-idx3-ubyte.gz'));
const teL = readLabels(path.join(src, 't10k-labels-idx1-ubyte.gz'));
dump(trI, trL, nTrain, path.join(dst, 'train_x.f32'), path.join(dst, 'train_y.f32'));
dump(teI, teL, nTest, path.join(dst, 'test_x.f32'), path.join(dst, 'test_y.f32'));
console.log('done');
