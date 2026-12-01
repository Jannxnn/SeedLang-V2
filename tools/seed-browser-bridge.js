// SeedLang 浏览器能力桥：把 Playwright 异步操作桥成 cap() 需要的同步返回。
//
//   node tools/seed-browser-bridge.js examples/browser/agent_browser.seed
//
// 分层（编译器 / 运行时一行不改）：
//   .seed  --cap("browser.*", ...)->  capabilityRegistry handler（主线程）
//          --SharedArrayBuffer + Atomics.wait-->  worker 线程（Playwright 真异步）
//          --> 系统 Chrome / Edge
//
// llm.chat 默认用确定性 mock（离线可跑）；设置 SEEDED_LLM_URL 时可改接真实 API。
'use strict';

const fs = require('fs');
const path = require('path');
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

const ROOT = path.join(__dirname, '..');
const CTRL_SLOTS = 4;
const HEADER = CTRL_SLOTS * 4;
const BUF_SIZE = 4 * 1024 * 1024;
const TIMEOUT_MS = 60000;

function findBrowser() {
  if (process.env.SEED_BROWSER_CHROME) return process.env.SEED_BROWSER_CHROME;
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('未找到 Chrome / Edge，请设置 SEED_BROWSER_CHROME');
}

// ---------------- worker 线程：持有 Playwright，异步执行 ----------------
if (!isMainThread) {
  const { chromium } = require('playwright-core');
  const ctrl = new Int32Array(workerData.sab, 0, CTRL_SLOTS);
  const buf = Buffer.from(workerData.sab, HEADER, BUF_SIZE - HEADER);
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  let browser = null;
  let page = null;

  async function ensurePage() {
    if (page) return page;
    browser = await chromium.launch({
      executablePath: findBrowser(),
      headless: true,
      args: ['--no-sandbox']
    });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    page = await ctx.newPage();
    return page;
  }

  async function run(op, args) {
    if (op === 'close') {
      if (browser) await browser.close();
      browser = null;
      page = null;
      return { ok: true };
    }
    const p = await ensurePage();
    switch (op) {
      case 'navigate': {
        let target = String(args[0]);
        // 本地相对路径 -> file:// URL，方便不依赖网络的 agent 演示
        if (!/^https?:\/\//i.test(target) && !/^file:\/\//i.test(target)) {
          target = 'file:///' + path.resolve(ROOT, target).replace(/\\/g, '/');
        }
        const res = await p.goto(target, { waitUntil: 'domcontentloaded', timeout: 30000 });
        return { url: p.url(), status: res ? res.status() : 0, title: await p.title() };
      }
      case 'snapshot': {
        const maxChars = Number(args[0] || 6000);
        const body = await p.evaluate(() => document.body ? document.body.innerText : '');
        const title = await p.title();
        const links = await p.evaluate(() =>
          Array.from(document.querySelectorAll('a[href]')).slice(0, 60).map(a => ({
            text: (a.innerText || '').trim().slice(0, 80),
            href: a.href
          }))
        );
        const inputs = await p.evaluate(() =>
          Array.from(document.querySelectorAll('input, textarea')).slice(0, 40).map(el => ({
            name: el.name || el.id || '',
            type: el.type || 'text',
            value: el.value || '',
            placeholder: el.placeholder || ''
          }))
        );
        return { url: p.url(), title, text: String(body).slice(0, maxChars), links, inputs };
      }
      case 'click': {
        await p.click(String(args[0]), { timeout: 15000 });
        return { ok: true, url: p.url(), title: await p.title() };
      }
      case 'fill': {
        await p.fill(String(args[0]), String(args[1] == null ? '' : args[1]), { timeout: 15000 });
        return { ok: true };
      }
      case 'press': {
        await p.keyboard.press(String(args[0]));
        return { ok: true };
      }
      case 'eval': {
        const value = await p.evaluate(String(args[0]));
        return { value: value === undefined ? null : value };
      }
      case 'screenshot': {
        const out = path.resolve(ROOT, String(args[0]));
        await p.screenshot({ path: out, fullPage: false });
        return { ok: true, path: out };
      }
      case 'back': {
        await p.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
        return { url: p.url(), title: await p.title() };
      }
      case 'viewport': {
        await p.setViewportSize({ width: Number(args[0]), height: Number(args[1]) });
        return { ok: true };
      }
      case 'llmCall': {
        // 真实 LLM：OpenAI 兼容 POST，在 worker 里跑，不阻塞主线程事件循环。
        // 关键工程约束：不让模型自由生成 CSS selector（小模型会幻觉出不存在的元素），
        // 改成「做选择题」——候选带编号，模型只返回 target 索引，宿主翻译并校验。
        const url = String(args[0]);
        const goal = String(args[1]);
        const snap = JSON.parse(String(args[2]));
        const links = Array.isArray(snap.links) ? snap.links : [];
        const inputs = Array.isArray(snap.inputs) ? snap.inputs : [];
        const t0 = Date.now();
        parentPort.postMessage('[llm] start ' + url);

        const candidateLines = [];
        inputs.forEach((inp, i) => candidateLines.push(
          'INPUT ' + i + ': name=' + (inp.name || '(无名)') + ' type=' + (inp.type || 'text') + ' value=' + JSON.stringify(inp.value || '')
        ));
        links.forEach((l, i) => candidateLines.push(
          'LINK ' + i + ': ' + JSON.stringify(l.text || '') + ' -> ' + JSON.stringify(l.href || '')
        ));
        const system = '你是浏览器操作代理。只输出一个 JSON 对象，不要 markdown、不要解释。'
          + '格式：{"action":"fill|press|click|stop","target":<候选编号整数>,"value":"填入值(仅fill)","key":"按键(仅press)","reason":"中文理由"}。'
          + '严格按当前状态选动作，不要重复已完成的动作：'
          + '1) 页面文本含 QUERY_RESULT= 时，必须 stop；'
          + '2) 目标关键词已出现在某个 INPUT 的 value 里时，必须 press 提交（key=Enter），不要再 fill；'
          + '3) 只有输入框还空着时才 fill。'
          + 'fill 的 target 必须是 INPUT 编号；click 的 target 必须是 LINK 编号；press/stop 不需要 target。'
          + '只能从给定候选中选编号，禁止编造元素或 selector。';
        const userText = '目标（也是要填入关键词）: ' + goal
          + '\n页面文本:\n' + String(snap.text || '').slice(0, 3000)
          + '\n候选元素:\n' + candidateLines.join('\n');
        const apiKey = process.env.SEED_LLM_API_KEY || process.env.SEED_LLM_KEY
          || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
        const headers = { 'content-type': 'application/json' };
        if (apiKey) headers.authorization = 'Bearer ' + apiKey;
        const res = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: process.env.SEED_LLM_MODEL || 'local-model',
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: userText }
            ],
            temperature: 0,
            format: 'json'
          })
        });
        parentPort.postMessage('[llm] response ' + res.status + ' in ' + (Date.now() - t0) + 'ms');
        const data = await res.json();
        const choices = data && data.choices;
        if (!choices || !choices.length) throw new Error('LLM 返回无 choices: ' + JSON.stringify(data).slice(0, 200));

        // 翻译 + 校验：模型只给编号，selector 由宿主生成，杜绝幻觉元素
        let decision;
        try {
          const raw = String(choices[0].message.content).replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
          decision = JSON.parse(raw);
        } catch (e) {
          throw new Error('LLM 输出不是合法 JSON: ' + String(choices[0].message.content).slice(0, 200));
        }
        const target = Number(decision.target);
        if (decision.action === 'fill') {
          if (!(target >= 0 && target < inputs.length)) throw new Error('LLM 给了非法 INPUT 编号: ' + decision.target);
          const inp = inputs[target];
          decision.selector = inp.name ? 'input[name="' + inp.name + '"]' : 'input';
          if (!decision.value) decision.value = goal;
        } else if (decision.action === 'click') {
          if (!(target >= 0 && target < links.length)) throw new Error('LLM 给了非法 LINK 编号: ' + decision.target);
          decision.selector = 'a[href="' + links[target].href + '"]';
        }
        // 确定性护栏：小模型对「填完要提交」「何时停」判断不稳，
        // 宿主按页面真实状态校验模型输出，非法动作就地纠正 —— 模型给建议，宿主掌舵。
        const hasResult = String(snap.text || '').indexOf('QUERY_RESULT=') >= 0;
        const hasFilled = inputs.some(i => String(i.value || '').trim());
        const hasEmpty = inputs.some(i => !String(i.value || '').trim());
        const before = decision.action;
        if (hasResult && decision.action !== 'stop') {
          decision = { action: 'stop', reason: '护栏：结果已出现，强制停止' };
        } else if (!hasResult && decision.action === 'stop' && hasFilled) {
          decision = { action: 'press', key: 'Enter', reason: '护栏：关键词已填但未提交，强制回车' };
        } else if (!hasResult && decision.action === 'stop' && hasEmpty) {
          const idx = inputs.findIndex(i => !String(i.value || '').trim());
          const inp = inputs[idx];
          decision = { action: 'fill', target: idx, value: goal,
            selector: inp.name ? 'input[name="' + inp.name + '"]' : 'input', reason: '护栏：输入框还空着，强制填入' };
        } else if (decision.action === 'fill' && !hasEmpty && hasFilled) {
          decision = { action: 'press', key: 'Enter', reason: '护栏：已填过，强制提交而非重填' };
        }
        if (before !== decision.action) parentPort.postMessage('[llm] guardrail ' + before + ' -> ' + decision.action);
        parentPort.postMessage('[llm] decision ' + JSON.stringify(decision).slice(0, 160));
        return { text: JSON.stringify(decision) };
      }
      default:
        throw new Error('未知浏览器操作: ' + op);
    }
  }

  function reply(state, text) {
    const bytes = enc.encode(text);
    buf.set(bytes, 0);
    Atomics.store(ctrl, 2, bytes.length);
    Atomics.store(ctrl, 0, state);
    Atomics.notify(ctrl, 0);
  }

  async function loop() {
    while (true) {
      const w = Atomics.waitAsync(ctrl, 0, 0);
      if (w.async) await w.value;
      const state = Atomics.load(ctrl, 0);
      if (state === 3) break; // 宿主要求退出
      if (state !== 1) {
        await new Promise(r => setImmediate(r));
        continue;
      }
      const len = Atomics.load(ctrl, 1);
      let req;
      try {
        req = JSON.parse(dec.decode(buf.subarray(0, len)));
        const value = await run(req.op, req.args || []);
        reply(2, JSON.stringify({ value }));
      } catch (e) {
        reply(2, JSON.stringify({ error: String((e && e.message) || e) }));
      }
    }
    parentPort.postMessage('exited');
  }

  loop().catch(e => parentPort.postMessage('fatal: ' + String(e)));
}

// ---------------- 主线程：注册 capability，跑 Seed 脚本 ----------------
if (isMainThread) {
  const { parse } = require(path.join(ROOT, 'dist', 'core', 'parser.js'));
  const { Interpreter } = require(path.join(ROOT, 'dist', 'core', 'interpreter.js'));
  const { CAP_UNHANDLED } = require(path.join(ROOT, 'dist', 'core', 'capabilities.js'));
  const { drainInterpretStatementResults } = require(path.join(ROOT, 'dist', 'cli', 'cli_async_drain.js'));

  const seedPath = path.resolve(ROOT, process.argv[2] || 'examples/browser/agent_browser.seed');
  const sab = new SharedArrayBuffer(BUF_SIZE);
  const ctrl = new Int32Array(sab, 0, CTRL_SLOTS);
  const buf = Buffer.from(sab, HEADER, BUF_SIZE - HEADER);
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const worker = new Worker(__filename, { workerData: { sab } });

  worker.on('error', e => console.error('[browser worker] ' + String(e)));
  worker.on('message', m => console.error('[worker] ' + String(m)));

  function syncCall(op, args) {
    const bytes = enc.encode(JSON.stringify({ op, args }));
    if (bytes.length > buf.length) throw new Error('能力请求过大');
    buf.set(bytes, 0);
    Atomics.store(ctrl, 1, bytes.length);
    Atomics.store(ctrl, 0, 1);
    Atomics.notify(ctrl, 0);
    const timeout = op === 'llmCall' ? 180000 : TIMEOUT_MS;
    const r = Atomics.wait(ctrl, 0, 1, timeout);
    if (r === 'timed-out') throw new Error('浏览器操作超时: ' + op);
    const len = Atomics.load(ctrl, 2);
    const res = JSON.parse(dec.decode(buf.subarray(0, len)));
    Atomics.store(ctrl, 0, 0);
    Atomics.notify(ctrl, 0);
    if (res.error) throw new Error(res.error);
    return res.value;
  }

  // 确定性 mock 规划器（状态机）：读整个 snapshot，离线可跑。
  // 顺序：页面已含目标 -> stop；有空输入框 -> fill；有已填输入框 -> press；否则按 goal 挑链接。
  // 接真实 LLM 时把这里换成 HTTP 调用，seed 脚本一行不用改。
  function mockLlm(goal, snapJson) {
    const snap = JSON.parse(snapJson);
    const kw = String(goal).toLowerCase();
    const text = String(snap.text || '');
    const inputs = Array.isArray(snap.inputs) ? snap.inputs : [];
    const links = Array.isArray(snap.links) ? snap.links : [];

    // 表单完成态：结果标记已出现
    if (text.indexOf('QUERY_RESULT=') >= 0) {
      return JSON.stringify({ action: 'stop', reason: '目标达成：页面已出现查询结果' });
    }
    // 空输入框 -> 填入 goal（约定 goal 就是要输入的关键词）
    const empty = inputs.find(i => !String(i.value || '').trim());
    if (empty) {
      const sel = empty.name ? 'input[name="' + empty.name + '"]' : 'input';
      return JSON.stringify({ action: 'fill', selector: sel, value: String(goal), reason: '发现空输入框，填入关键词' });
    }
    // 已填但未提交 -> 回车
    if (inputs.length) {
      return JSON.stringify({ action: 'press', key: 'Enter', reason: '关键词已填，回车提交表单' });
    }
    // 链接匹配
    for (const l of links) {
      if ((l.text || '').toLowerCase().includes(kw) || (l.href || '').toLowerCase().includes(kw)) {
        return JSON.stringify({ action: 'click', selector: 'a[href="' + l.href + '"]', reason: 'goal 匹配: ' + goal });
      }
    }
    if (links.length) {
      return JSON.stringify({ action: 'click', selector: 'a', reason: '无关键词匹配，回退首个链接' });
    }
    return JSON.stringify({ action: 'stop', reason: '页面既无输入框也无链接，无从行动' });
  }

  const interpreter = new Interpreter({ mirrorPrintToConsole: false, sourcePath: seedPath });
  interpreter.capabilityRegistry.push((name, args) => {
    if (name.indexOf('browser.') === 0) {
      const op = name.slice('browser.'.length);
      console.error('[cap] ' + name + ' ' + JSON.stringify(args).slice(0, 140));
      return syncCall(op, args);
    }
    if (name === 'llm.chat') {
      if (process.env.SEED_LLM_URL) {
        console.error('[cap] llm.chat -> ' + process.env.SEED_LLM_URL);
        return syncCall('llmCall', [process.env.SEED_LLM_URL, args[0], args[1]]).text;
      }
      console.error('[cap] llm.chat (mock 规划器)');
      return mockLlm(args[0], args[1]);
    }
    return CAP_UNHANDLED;
  });

  (async () => {
    try {
      const source = fs.readFileSync(seedPath, 'utf8');
      const results = interpreter.interpret(parse(source));
      await drainInterpretStatementResults(results);
      for (const line of interpreter.getOutput()) console.log(line);
    } catch (e) {
      console.error('Runtime Error: ' + ((e && e.message) || e));
      process.exitCode = 1;
    } finally {
      try { syncCall('close', []); } catch (_) { /* 忽略清理阶段错误 */ }
      Atomics.store(ctrl, 0, 3);
      Atomics.notify(ctrl, 0);
      await worker.terminate();
    }
  })();
}
