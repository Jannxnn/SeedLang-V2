// 把任意网页抓成 mini_browser.seed 能读的「一行一个标签」HTML 子集。
// 用法：node tools/fetch_page.js https://example.com [输出路径]
// 只依赖 Node 18+ 内置 fetch；不改动 SeedLang 运行时。
const fs = require('fs');
const path = require('path');

const url = process.argv[2];
const out = process.argv[3] || path.join(__dirname, '..', 'examples', 'browser', 'pages', 'fetched.html');
if (!url) {
  console.error('usage: node tools/fetch_page.js <url> [output.html]');
  process.exit(1);
}

function stripTags(s) {
  return String(s)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function cleanLink(href) {
  try {
    return encodeURI(new URL(href, url).href);
  } catch (e) {
    return '';
  }
}

(async function main() {
  const res = await fetch(url, { headers: { 'User-Agent': 'SeedLangMiniBrowser/0.1' } });
  const html = await res.text();
  const lines = [];

  function pushLine(tag, text) {
    if (lines.length < 60 && text) lines.push('<' + tag + '>' + esc(text) + '</' + tag + '>');
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  pushLine('h1', stripTags(titleMatch ? titleMatch[1] : url));
  pushLine('p', 'Source: ' + url + '  status: ' + res.status);

  for (const m of html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)) pushLine('h2', stripTags(m[1]));
  for (const m of html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)) pushLine('p', stripTags(m[1]));
  for (const m of html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)) pushLine('li', stripTags(m[1]));
  for (const m of html.matchAll(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = cleanLink(m[1]);
    const label = stripTags(m[2]);
    if (href && label && lines.length < 60) {
      lines.push('<a href="' + href + '">' + esc(label) + '</a>');
    }
  }

  lines.push('<a href="examples/browser/pages/home.html">Back: Home</a>');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, lines.join('\n'), 'utf8');
  console.log('wrote ' + out + ' (' + lines.length + ' lines)');
})().catch(function (e) {
  console.error(String(e));
  process.exit(1);
});
