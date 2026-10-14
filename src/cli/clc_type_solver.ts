/**
 * CLC 类型约束求解器。
 *
 * ## 为什么需要它
 *
 * 重构前，CLC 的类型信息由 `compileToC` 里**十几条顺序敏感的 pass** 就地写入全局
 * 类型集合（`stringVars` / `arrayVars` / `arrayElementTypes` / `funcParamTypes` /
 * `funcReturnTypes` …）。这些 pass 之间存在**互为前提**的循环依赖：
 *
 *   - `exprType('arr[i]')` 要先知道 `arr` 是数组，而"它是数组"这个结论又来自
 *     "它的初始化表达式是数组字面量"—— 两条规则谁先跑都拿不到对方的结论；
 *   - 函数返回类型取决于函数体，函数体的推断又取决于被调函数的返回类型；
 *   - 形参类型只能由调用点的实参得知，而调用点的推断又依赖形参类型。
 *
 * 实测结果就是：每补一条规则，错误只是在不同类别之间搬家（详见
 * `docs/CLC_TYPE_INFERENCE_BLOCKER.md`）。本模块把"就地写结论"换成
 * **收集约束 + 工作表迭代到不动点**，从根上消除顺序依赖。
 *
 * ## 设计
 *
 * 1. **格（lattice）**：类型按"具体程度"排序，`join` 取上确界。所有约束都是
 *    单调的 `⊒`，因此工作表迭代必然收敛（这是正确性的关键）。
 * 2. **约束收集**：一次 AST 遍历，产出五类约束（赋值 / 实参 / 下标 / 返回 / 内置表）。
 * 3. **求解**：工作表算法，每次某节点类型升高就把它推回工作表。
 * 4. **导出**：把解算结果转回 CLC 需要的形态（`char*` / `SlArray*` / `SlMap*` /
 *    `SlSet*` / `double` / `long long` / `Sl<Class>*`，以及数组元素类型）。
 *
 * 本模块**不依赖** `src/cli.ts`，便于单测与复用。
 */

/** 内部类型。`kind` 是类型名；`elem` 仅对数组有意义；`cls` 仅对实例指针有意义。 */
export interface CType {
  kind: string;
  elem?: CType | null;
  cls?: string;
}

export const T = {
  unknown: (): CType => ({ kind: 'unknown' }),
  int: (): CType => ({ kind: 'long long' }),
  float: (): CType => ({ kind: 'double' }),
  str: (): CType => ({ kind: 'char*' }),
  bool: (): CType => ({ kind: 'bool' }),
  nullv: (): CType => ({ kind: 'null' }),
  map: (): CType => ({ kind: 'SlMap*' }),
  set: (): CType => ({ kind: 'SlSet*' }),
  closure: (): CType => ({ kind: 'SlClosure' }),
  closure2: (): CType => ({ kind: 'SlClosure2' }),
  arr: (elem: CType | null): CType => ({ kind: 'SlArray*', elem: elem || null }),
  instance: (cls: string): CType => ({ kind: 'SlClass*', cls }),
};

/**
 * 具体程度：数值越大越具体。`join` 在两者间取**较小**的那个（更保守），
 * 这样一旦出现冲突就退化成 `unknown`，而不是猜一个方向。
 */
const SPECIFICITY: Record<string, number> = {
  unknown: -1,
  null: 0,
  'long long': 1,
  bool: 1,
  double: 2,
  'char*': 3,
  SlClosure: 3,
  SlClosure2: 3,
  SlMap: 4,
  SlSet: 4,
  SlArray: 4,
  SlClass: 5,
};

export function specificity(t: CType | null | undefined): number {
  if (!t) return -1;
  if (t.kind === 'SlMap*') return SPECIFICITY.SlMap;
  if (t.kind === 'SlSet*') return SPECIFICITY.SlSet;
  if (t.kind === 'SlArray*') return SPECIFICITY.SlArray;
  if (t.kind === 'SlClass*') return SPECIFICITY.SlClass;
  return SPECIFICITY[t.kind] ?? -1;
}

/**
 * 结构化的"更具体"判定：`a` 是否比 `b` 更具体（信息更多）。
 *
 * 必须**递归**比较，不能只看顶层 `kind`：`SlArray*<SlMap*>` 与
 * `SlArray*<unknown>` 顶层 kind 相同，但前者信息更多。早期版本只比顶层，
 * 于是底层的"拒绝降级"闸门会把 `SlArray*<unknown>` 误判成"更具体"，
 * 把已经推出来的元素类型又挡回去 —— 实测后果就是数组元素类型永远是空的。
 */
export function isMoreSpecific(a: CType | null | undefined, b: CType | null | undefined): boolean {
  const au = !a || a.kind === 'unknown';
  const bu = !b || b.kind === 'unknown';
  if (au) return false;           // a 没有信息，不可能更具体
  if (bu) return true;            // b 没有信息，a 有信息
  if (a!.kind !== b!.kind) return false;
  if (a!.kind === 'SlClass*') return false;
  if (a!.kind === 'SlArray*') {
    return isMoreSpecific(a!.elem, b!.elem);
  }
  return false;
}

/** 该类型是否表示"还没有信息"。`null` 与 `{kind:'unknown'}` 等价。 */
function isUnknownish(t: CType | null | undefined): boolean {
  return !t || t.kind === 'unknown';
}

export function sameType(a: CType | null | undefined, b: CType | null | undefined): boolean {
  if (a === b) return true;
  // `null`（元素类型未知）与 `unknown` 语义相同，必须视为相等，
  // 否则 `join` 会把 `SlArray*<null>` "合并"成 `SlArray*<unknown>` 而被当成升高，
  // 槽位在两个表示之间无限往返、工作表不收敛。
  if (isUnknownish(a) && isUnknownish(b)) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind) return false;
  if (a.kind === 'SlClass*') return a.cls === b.cls;
  if (a.kind === 'SlArray*') return sameType(a.elem, b.elem);
  return true;
}

/**
 * 取上确界（least upper bound）。
 *
 * - 任一侧 `unknown` → 取另一侧（`unknown` 表示"还没有信息"，不是"和谁都不兼容"）；
 * - 两侧都已知且相同 → 取该类型（数组则递归 join 元素类型）；
 * - 两侧都已知但不同 → `unknown`（保守：宁可退回默认整数，也不猜错方向）。
 */
export function join(a: CType | null | undefined, b: CType | null | undefined): CType {
  if (!a || a.kind === 'unknown') return b || T.unknown();
  if (!b || b.kind === 'unknown') return a;
  // 数组：元素类型单独合并。`elem` 为 null 表示"元素类型未知"，不是"和谁都不等"，
  // 所以必须在这里先合并再比，否则 `T.arr(null)` join `T.arr(int)` 会退化成 unknown，
  // 数组字面量的元素类型就永远带不出去。
  if (a.kind === 'SlArray*' && b.kind === 'SlArray*') {
    return T.arr(join(a.elem, b.elem));
  }
  if (sameType(a, b)) {
    if (a.kind === 'SlArray*') return T.arr(join(a.elem, b.elem));
    return a;
  }
  // 数值之间：整数和浮点统一成浮点（更宽，不丢信息）
  const isNum = (t: CType) => t.kind === 'long long' || t.kind === 'double';
  if (isNum(a) && isNum(b)) return T.float();
  return T.unknown();
}

/**
 * 解算结果 → CLC 使用的类型字符串。
 *
 * - `unknown` / `null` 一律回落到默认整数：CLC 里没有独立的 null 类型，
 *   把它们当"没有结论"处理，避免生成无法编译的 C（曾经导出过 `null`，
 *   gcc 直接报未知类型名）。
 * - `bool` 映射为 `long long`：CLC 用整数表示布尔，`bool` 只是个中间标签，
 *   不是合法的 C 类型名。
 */
export function toCType(t: CType | null | undefined): string {
  if (!t || t.kind === 'unknown' || t.kind === 'null') return 'long long';
  if (t.kind === 'bool') return 'long long';
  if (t.kind === 'SlClass*') return `Sl${t.cls}*`;
  return t.kind;
}

/** CLC 类型字符串 → 内部类型。用于把既有结论（内置表等）喂进求解器。 */
export function fromCType(s: string | null | undefined): CType {
  if (!s) return T.unknown();
  if (s === 'SlArray*') return T.arr(null);
  if (s === 'SlMap*') return T.map();
  if (s === 'SlSet*') return T.set();
  if (s === 'char*') return T.str();
  if (s === 'double') return T.float();
  if (s === 'bool') return T.bool();
  if (s === 'long long' || s === 'int') return T.int();
  if (s === 'SlClosure') return T.closure();
  if (s === 'SlClosure2') return T.closure2();
  const m = /^Sl(.+)\*$/.exec(s);
  if (m) return T.instance(m[1]);
  return T.unknown();
}
