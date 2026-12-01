'use strict';
/**
 * VM 自举 Phase 4 — 运行时原生 R2：const_fold.seed 的常驻进程桥接。
 *
 * 为什么不是一调用一进程：`optimizeExpr` / `evalConstant` / `isConstant`
 * 在一次编译里会被调用几十次，每次 spawn 约 80ms，成本不可接受。
 * 这里让原生 exe 常驻，用文件做请求/响应通道：
 *
 *   JS: 写 req.json -> 写 req.ready(id)
 *   exe: 看到 req.ready -> 读 req.json -> 调 const_fold.seed
 *        -> 写 resp.json -> 写 resp.ready(id)
 *   JS: 轮询 resp.ready，读到自己的 id 后解析 resp.json
 *
 * 这是进程级原型，不是共享库/FFI；默认关闭，只有设置
 * SEED_VM_COMPILER_NATIVE=constant-fold|const-fold|1|all 时启用。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..', '..');
const CLI = path.join(ROOT, 'dist', 'cli.js');
const SEED_FILE = path.join(ROOT, 'selfhost', 'vm', 'const_fold.seed');
const CACHE_ROOT = path.join(ROOT, 'tmp', 'vm_native_fold');

const liveServers = new Set();
let cleanupRegistered = false;
let seq = 0;

function importPath(fromDir, target) {
  const rel = path.relative(fromDir, target).replace(/\\/g, '/');
  return rel.startsWith('.') ? rel : './' + rel;
}

function wrapperSource(wrapperDir) {
  const imp = importPath(wrapperDir, SEED_FILE);
  return `import ${JSON.stringify(imp)} as cf

fn abiDec(s: string): string {
  abiDecS = replace(s, "&amp;", "&")
  abiDecS = replace(abiDecS, "&lt;", "<")
  abiDecS = replace(abiDecS, "&gt;", ">")
  abiDecS = replace(abiDecS, "&quot;", "\\"")
  abiDecS = replace(abiDecS, "&#39;", "'")
  abiDecS = replace(abiDecS, "&#x27;", "'")
  abiDecS = replace(abiDecS, "&#x2F;", "/")
  return abiDecS
}

fn abiMap(v: value): map { return v }

fn abiEvalResponse(node: map, dec): string {
  // CLC 证据锚点：dec 只被转发给 evalSeed，没有直接调用时会被推成 long long，
  // 于是 sl_evalSeed 的闭包形参拿到整数。死代码分支仍参与类型推断，运行时零副作用。
  if false { dec("") }
  abiEV = cf.evalSeed(node, dec)
  if abiEV == undefined {
    return "{\\"ok\\":true,\\"kind\\":\\"undefined\\"}"
  }
  return "{\\"ok\\":true,\\"kind\\":\\"value\\",\\"value\\":" + jsonStringify(abiEV) + "}"
}

a = args()
if len(a) < 2 { exit(0) }
abiDir = a[1]
abiReqPath = abiDir + "/req.json"
abiReadyPath = abiDir + "/req.ready"
abiRespPath = abiDir + "/resp.json"
abiRespReadyPath = abiDir + "/resp.ready"
abiStopPath = abiDir + "/stop"
abiIdle = 0

while true {
  if fileExists(abiStopPath) { exit(0) }
  if fileExists(abiReadyPath) {
    abiIdle = 0
    foldId = readFile(abiReadyPath)
    abiReq = jsonParse(readFile(abiReqPath))
    if abiReq.id == foldId {
      remove(abiReadyPath)
      abiMode = abiReq.mode
      abiNode = abiMap(cf.dynGet(abiReq, "node"))
      // 响应统一拼成字符串再写：不能把异构结果放进局部变量再塞 map，
      // CLC 会把 : value 标注的调用结果先转 long long（字符串/布尔/null 全变整数）。
      abiOut = "{\\"ok\\":false,\\"error\\":\\"unknown mode\\"}"
      if abiMode == "isConstant" {
        if cf.isConstantSeed(abiNode) {
          abiOut = "{\\"ok\\":true,\\"kind\\":\\"bool\\",\\"value\\":true}"
        } else {
          abiOut = "{\\"ok\\":true,\\"kind\\":\\"bool\\",\\"value\\":false}"
        }
      } else if abiMode == "eval" {
        abiOut = abiEvalResponse(abiNode, abiDec)
      } else if abiMode == "optimize" {
        abiRes = { ok: true, kind: "value", value: cf.optimizeSeed(abiNode, abiDec) }
        abiOut = jsonStringify(abiRes)
      }
      writeFile(abiRespPath, abiOut)
      writeFile(abiRespReadyPath, foldId)
    }
  } else {
    abiIdle = abiIdle + 1
    if abiIdle > 60000 { exit(0) }
  }
  sleep(1)
}
`;
}

function cacheKey(source) {
  const seed = fs.readFileSync(SEED_FILE, 'utf8');
  const cliStat = fs.statSync(CLI);
  return crypto.createHash('sha1')
    .update(seed)
    .update(source)
    .update(String(cliStat.mtimeMs))
    .digest('hex')
    .slice(0, 12);
}

function ensureExe() {
  // 先用固定目录算 key，再按最终目录生成 import 相对路径；
  // wrapper 模板变化也会改变 key，避免复用旧 exe。
  const keySource = wrapperSource(CACHE_ROOT);
  const dir = path.join(CACHE_ROOT, 'fold_' + cacheKey(keySource));
  fs.mkdirSync(dir, { recursive: true });
  const source = wrapperSource(dir);
  const wrapperPath = path.join(dir, 'fold_server.seed');
  const cPath = path.join(dir, 'fold_server.c');
  const exe = cPath.replace(/\.c$/i, process.platform === 'win32' ? '.exe' : '');

  if (fs.existsSync(wrapperPath) && fs.readFileSync(wrapperPath, 'utf8') !== source) {
    fs.writeFileSync(wrapperPath, source, 'utf8');
  } else if (!fs.existsSync(wrapperPath)) {
    fs.writeFileSync(wrapperPath, source, 'utf8');
  }
  if (fs.existsSync(exe) && fs.statSync(exe).mtimeMs >= fs.statSync(wrapperPath).mtimeMs) return exe;

  const out = execFileSync(process.execPath, [CLI, wrapperPath, '--compile-c', '-o', cPath], {
    cwd: ROOT,
    env: { ...process.env, SEED_CLC_STRICT_BUILD: '1' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000,
  });
  if (!/Native:/.test(out)) {
    throw new Error(`strict CLC did not produce native fold server:\n${out}`);
  }
  if (!fs.existsSync(exe)) throw new Error(`native fold server missing: ${exe}`);
  return exe;
}

function registerCleanup() {
  if (cleanupRegistered) return;
  cleanupRegistered = true;
  process.on('exit', () => {
    for (const server of liveServers) {
      // 不在 exit 钩子里 kill：Windows 上 kill 子进程会把父进程的退出状态
      // 标成 SIGTERM。写 stop 文件让服务自己退出；runDir 留在 tmp 下由下次清理。
      try { fs.writeFileSync(path.join(server._runDir, 'stop'), '1', 'utf8'); } catch (e) {}
    }
  });
}

function startServer(exe) {
  const runDir = fs.mkdtempSync(path.join(CACHE_ROOT, 'run-'));
  for (const name of ['req.json', 'req.ready', 'resp.json', 'resp.ready']) {
    try { fs.rmSync(path.join(runDir, name), { force: true }); } catch (e) {}
  }
  const child = spawn(exe, [runDir], {
    cwd: ROOT,
    stdio: 'ignore',
    windowsHide: true,
    // detached + unref：父进程退出时不要把子进程算进同一个 job，
    // 否则工具/终端会把父进程的退出状态标成 SIGTERM。
    detached: true,
  });
  child.unref();
  child._runDir = runDir;
  child._alive = true;
  child.on('exit', () => { child._alive = false; liveServers.delete(child); });
  child.on('error', () => { child._alive = false; liveServers.delete(child); });
  liveServers.add(child);
  registerCleanup();
  return child;
}

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepMs(ms) {
  Atomics.wait(sleepBuf, 0, 0, ms);
}

function createNativeFold() {
  const stats = { compileMs: 0, requestMs: 0, calls: 0, maxRequestMs: 0, restarts: 0, cacheHits: 0 };
  const cache = new Map();
  let exe = null;
  let server = null;
  let runDir = null;

  function ensureServer() {
    if (!exe) {
      const t0 = Date.now();
      exe = ensureExe();
      stats.compileMs = Date.now() - t0;
    }
    if (!server || !server._alive) {
      server = startServer(exe);
      runDir = server._runDir;
      stats.restarts++;
    }
  }

  function request(mode, node) {
    let cacheKey = null;
    try { cacheKey = mode + '\0' + JSON.stringify(node); } catch (e) {}
    if (cacheKey && cache.has(cacheKey)) {
      stats.cacheHits++;
      return JSON.parse(cache.get(cacheKey));
    }
    ensureServer();
    const id = `${process.pid}_${++seq}`;
    const reqPath = path.join(runDir, 'req.json');
    const readyPath = path.join(runDir, 'req.ready');
    const respPath = path.join(runDir, 'resp.json');
    const respReadyPath = path.join(runDir, 'resp.ready');
    const t0 = Date.now();
    try {
      fs.writeFileSync(reqPath, JSON.stringify({ id, mode, node }), 'utf8');
      fs.writeFileSync(readyPath, id, 'utf8');

      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        if (fs.existsSync(respReadyPath)) {
          const got = fs.readFileSync(respReadyPath, 'utf8').trim();
          if (got === id) {
            const text = fs.readFileSync(respPath, 'utf8');
            // 不在热路径删文件：Windows 上每次 rmSync 可能被扫描拖到数百 ms。
            // req/resp 都是固定文件名，下一请求直接覆盖；runDir 在进程退出时整体清理。
            const res = JSON.parse(text);
            if (!res || res.ok !== true) {
              throw new Error(`native fold error: ${res && res.error ? res.error : text}`);
            }
            if (cacheKey && cache.size < 4096) cache.set(cacheKey, text);
            stats.calls++;
            const dt = Date.now() - t0;
            stats.requestMs += dt;
            if (dt > stats.maxRequestMs) stats.maxRequestMs = dt;
            return res;
          }
        }
        sleepMs(1);
      }
      throw new Error(`native fold timeout after 30000ms (mode=${mode})`);
    } catch (e) {
      try { fs.rmSync(readyPath, { force: true }); } catch (err) {}
      try { fs.rmSync(reqPath, { force: true }); } catch (err) {}
      try { server.kill(); } catch (err) {}
      server = null;
      throw e;
    }
  }

  function isConstant(node) {
    return request('isConstant', node).value;
  }

  function evalConstant(node) {
    const res = request('eval', node);
    return res.kind === 'undefined' ? undefined : res.value;
  }

  function optimizeExpr(node) {
    return request('optimize', node).value;
  }

  const api = { isConstant, evalConstant, optimizeExpr };
  api.native = true;
  api.stats = stats;
  return api;
}

module.exports = { createNativeFold };
