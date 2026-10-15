"""
TOKEN 效率基准：SeedLang vs Python vs JavaScript
用真 tokenizer（tiktoken）量化，而不是按空格数词。

设计原则：
  - 每个任务三语言各写一遍，**都用各自的惯用写法**（不故意把 Python 写臃肿）
  - 同时报告字符数，便于区分"字符少"和"token 少"（这两者可以不一致）
"""
import tiktoken

ENCS = {
    "cl100k_base (GPT-4)": tiktoken.get_encoding("cl100k_base"),
    "o200k_base (GPT-4o)": tiktoken.get_encoding("o200k_base"),
}

TASKS = {}

# ---------- 任务 1：斐波那契 + 打印前 10 项 ----------
TASKS["fib"] = {
    "seed": '''fn fib(n) {
    if n < 2 { return n }
    return fib(n - 1) + fib(n - 2)
}
for i in range(10) {
    print(fib(i))
}
''',
    "python": '''def fib(n):
    if n < 2:
        return n
    return fib(n - 1) + fib(n - 2)

for i in range(10):
    print(fib(i))
''',
    "js": '''function fib(n) {
  if (n < 2) return n;
  return fib(n - 1) + fib(n - 2);
}

for (let i = 0; i < 10; i++) {
  console.log(fib(i));
}
''',
}

# ---------- 任务 2：词频统计（取前 3）----------
TASKS["wordfreq"] = {
    "seed": '''text = "the quick brown fox the lazy dog the fox"
words = split(text " ")
freq = {}
for w in words {
    if freq[w] == null { freq[w] = 0 }
    freq[w] = freq[w] + 1
}
keys = keysOf(freq)
for k in keys {
    print(k + "=" + toString(freq[k]))
}
''',
    "python": '''text = "the quick brown fox the lazy dog the fox"
words = text.split(" ")
freq = {}
for w in words:
    freq[w] = freq.get(w, 0) + 1
for k, v in freq.items():
    print(f"{k}={v}")
''',
    "js": '''const text = "the quick brown fox the lazy dog the fox";
const words = text.split(" ");
const freq = {};
for (const w of words) {
  freq[w] = (freq[w] || 0) + 1;
}
for (const [k, v] of Object.entries(freq)) {
  console.log(`${k}=${v}`);
}
''',
}

# ---------- 任务 3：类 + 排序 ----------
TASKS["classsort"] = {
    "seed": '''class Point {
    init(x y) {
        self.x = x
        self.y = y
    }
    dist() {
        return sqrt(self.x * self.x + self.y * self.y)
    }
}
pts = []
push(pts Point(3 4))
push(pts Point(1 1))
push(pts Point(5 12))
for p in pts {
    print(p.dist())
}
''',
    "python": '''import math


class Point:
    def __init__(self, x, y):
        self.x = x
        self.y = y

    def dist(self):
        return math.sqrt(self.x * self.x + self.y * self.y)


pts = [Point(3, 4), Point(1, 1), Point(5, 12)]
for p in pts:
    print(p.dist())
''',
    "js": '''class Point {
  constructor(x, y) {
    this.x = x;
    this.y = y;
  }
  dist() {
    return Math.sqrt(this.x * this.x + this.y * this.y);
  }
}

const pts = [new Point(3, 4), new Point(1, 1), new Point(5, 12)];
for (const p of pts) {
  console.log(p.dist());
}
''',
}

# ---------- 任务 4：JSON 解析 + 过滤 ----------
TASKS["jsonfilter"] = {
    "seed": '''data = parseJSON("[{\\"n\\":1,\\"ok\\":true},{\\"n\\":2,\\"ok\\":false}]")
out = []
for item in data {
    if item["ok"] == true { push(out item["n"]) }
}
print(toString(out))
''',
    "python": '''import json

data = json.loads('[{"n":1,"ok":true},{"n":2,"ok":false}]')
out = [item["n"] for item in data if item["ok"]]
print(out)
''',
    "js": '''const data = JSON.parse('[{"n":1,"ok":true},{"n":2,"ok":false}]');
const out = data.filter((item) => item.ok).map((item) => item.n);
console.log(out);
''',
}


def count(text, enc):
    return len(enc.encode(text))


def main():
    print("=" * 78)
    print("TOKEN 效率基准：SeedLang vs Python vs JavaScript（真 tokenizer）")
    print("=" * 78)
    grand = {k: [0, 0, 0] for k in ENCS}
    for task, langs in TASKS.items():
        print(f"\n### 任务：{task}")
        header = f"{'语言':<10}" + "".join(f"{n:>22}" for n in ENCS) + f"{'字符':>9}"
        print(header)
        for lang in ("seed", "python", "js"):
            code = langs[lang]
            row = f"{lang:<10}"
            for i, (n, enc) in enumerate(ENCS.items()):
                t = count(code, enc)
                grand[n][i if False else ("seed", "python", "js").index(lang)] += t
                row += f"{t:>22}"
            row += f"{len(code):>9}"
            print(row)
        # 相对 python 的节省
        for n, enc in ENCS.items():
            s = count(langs["seed"], enc)
            p = count(langs["python"], enc)
            j = count(langs["js"], enc)
            print(f"    [{n}] seed vs python: {(1 - s / p) * 100:+.1f}%   seed vs js: {(1 - s / j) * 100:+.1f}%")

    print("\n" + "=" * 78)
    print("四任务合计")
    print(f"{'语言':<10}" + "".join(f"{n:>22}" for n in ENCS))
    for idx, lang in enumerate(("seed", "python", "js")):
        row = f"{lang:<10}"
        for n in ENCS:
            row += f"{grand[n][idx]:>22}"
        print(row)
    for n in ENCS:
        s, p, j = grand[n]
        print(f"    [{n}] seed/python = {s / p:.3f}   seed/js = {s / j:.3f}")


if __name__ == "__main__":
    main()
