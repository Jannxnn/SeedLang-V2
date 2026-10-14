/**
 * CLC 类型约束的**收集**与**求解**。
 *
 * 与 `clc_type_solver.ts`（格的数学定义）配套：本文件负责"从 AST 里读出约束"
 * 和"迭代到不动点"。算法与不变量见 `docs/CLC_TYPE_INFERENCE_BLOCKER.md`。
 */

import { CType, T, join, sameType, isMoreSpecific, toCType, fromCType } from './clc_type_solver';

// ---------------------------------------------------------------------------
// AST 便利访问（SeedLang 的节点字段名不统一，这里集中兼容）
// ---------------------------------------------------------------------------

type Node = any;

/** 语句被 `Action` 包裹时剥掉外壳。 */
export function unwrapAction(n: Node): Node {
  return n && n.type === 'Action' && n.target ? n.target : n;
}

/** 赋值语句的左右两侧。 */
export function assignSides(n: Node): { lhs: Node; rhs: Node } {
  return { lhs: n.target || n.left, rhs: n.value || n.right };
}

/** 调用表达式的 callee 形状枚举。 */
export function calleeInfo(callee: Node): { isMethod: boolean; name: string; receiver: Node | null } {
  if (!callee) return { isMethod: false, name: '', receiver: null };
  if (callee.type === 'Member') {
    const name = typeof callee.property === 'string' ? callee.property : (callee.property?.name || '');
    return { isMethod: true, name, receiver: callee.object || null };
  }
  const name = typeof callee === 'string' ? callee : (callee.name || '');
  return { isMethod: false, name, receiver: null };
}

// ---------------------------------------------------------------------------
// 约束
// ---------------------------------------------------------------------------

/** 类型变量：一个待求解的槽位。 */
interface TypeVar {
  id: string;
  type: CType;
}

type Constraint =
  /** src 的类型下界并入 dst（`type(dst) ⊒ type(src)`） */
  | { k: 'sub'; dst: string; src: string }
  /** 数组元素类型并入 dst */
  /**
   * `arr[i]` / `for k in arr`：元素类型——**由来源推向目标使用点**。
   *
   * 语义：`src` 是"元素类型已经在它身上"的槽位（数组字面量的节点，或已知元素类型的
   * 数组变量），`dst` 是消费方（下标表达式的结果、for-in 的循环变量）。
   * 容器本身是数组这一点由 `isArray` 标记，用于 for-in 判断"迭代的是映射还是数组"。
   */
  | { k: 'elem'; dst: string; src: string; isArray: string; alsoKey?: string }
  /** 硬约束：该变量至少是某类型（内置表结论） */
  | { k: 'atleast'; dst: string; type: CType };

export interface SolverInput {
  program: Node;
  /** 类名 -> 属性名 -> 类型字符串（可选；来自既有的 class 分析） */
  classProps?: Map<string, Map<string, string>>;
  /** 内置函数"第 N 个实参必须是什么类型"的表 */
  builtinArgTypes?: Record<string, Array<string | null>>;
  /** 内置函数返回类型表：函数名 -> 类型字符串（无参数依赖的简单内置） */
  builtinReturnTypes?: Record<string, string>;
  /** 函数名 -> 返回类型字符串（可选；作为附加证据） */
  knownReturnTypes?: Map<string, string>;
}

export interface SolverResult {
  /** 变量名（含形参、局部、全局）-> 解算类型字符串 */
  varTypes: Map<string, string>;
  /** 数组变量名 -> 元素类型字符串 */
  arrayElemTypes: Map<string, string>;
  /** `函数名#参数序号` -> 类型字符串 */
  paramTypes: Map<string, string>;
  /** 函数名 -> 返回类型字符串 */
  returnTypes: Map<string, string>;
  /** 统计信息，便于诊断 */
  stats: { vars: number; constraints: number; iterations: number; converged: boolean };
  /** 原始解算结果（键 -> 类型）。仅用于诊断与单测。 */
  rawNodes: Map<string, TypeVar>;
}

/**
 * 收集 + 求解。
 *
 * 节点级别的类型变量按 `函数名::变量名` 隔离，避免不同函数的同名局部互相污染
 * （这正是重构前 `topLocals` 整程序扫描造成的最大一类错误）。
 */
export function solveTypes(input: SolverInput): SolverResult {
  const { program } = input;
  const builtinArgTypes = input.builtinArgTypes || {};
  const builtinReturnTypes = input.builtinReturnTypes || {};

  const nodes = new Map<string, TypeVar>();
  /** 表达式节点 -> 类型变量 id。用 WeakMap 保证**不修改 AST**。 */
  const exprIds = new WeakMap<object, string>();
  let nextExprId = 0;
  const constraints: Constraint[] = [];

  function getVar(id: string): TypeVar {
    let v = nodes.get(id);
    if (!v) { v = { id, type: T.unknown() }; nodes.set(id, v); }
    return v;
  }
  const sub = (dst: string, src: string) => constraints.push({ k: 'sub', dst, src });
  /**
   * `dst ⊒ elem(arr)`。
   *
   * `alsoKey` 用于 for-in：迭代映射时循环变量拿到的是**键（字符串）**，
   * 而迭代数组时拿到的是元素本身。两者都取决于 arr 的类型，而这个类型要等迭代
   * 才知道，所以把"键也升为字符串"一并挂在这个约束上，由求解器在 arr 类型确定时触发。
   */
  /**
   * 声明"元素类型从 `src` 流向 `dst`"。
   *
   * - `src`：元素类型所在的槽位（数组字面量的节点，或已知元素类型的数组变量）
   * - `dst`：消费方（下标表达式的结果、for-in 的循环变量）
   * - `isArray`：容器本身（用于判断 for-in 迭代的是映射还是数组）
   * - `alsoKey`：for-in 的循环变量（迭代映射时它拿到的是字符串键）
   */
  const elemOf = (dst: string, src: string, isArray?: string, alsoKey?: string) => {
    constraints.push({ k: 'elem', dst, src, isArray: isArray || src, alsoKey });
  };
  const atLeast = (dst: string, type: CType) => constraints.push({ k: 'atleast', dst, type });

  /**
   * 作用域内的类型变量键。
   * 一个名字在某个作用域里的槽位 = `<作用域>SEP<名字>`；顶层作用域是空串。
   *
   * 用 `String.fromCharCode(0)` 显式构造分隔符：早期直接写字符串字面量 `'\u0000'`，
   * 结果在"要给返回类型用 `'\u0000ret'` 当名字"的地方被写成**转义序列本身的文本**，
   * 键里多了一段 `\u0000` 文本，返回类型槽位全部对不上、形参结论也导不出去。
   */
  const SEP = String.fromCharCode(0);
  const RET_SLOT = 'ret';
  const FIELD_SEP = '#f' + SEP;
  const METHOD_SEP = '#m' + SEP;
  const scopeKey = (scope: string | null, name: string) => `${scope || ''}${SEP}${name}`;

  const classNames = new Set<string>();
  /** 函数名 -> 形参名数组（顶层函数与类方法都登记） */
  const funcParams = new Map<string, string[]>();
  for (const s of program.statements || []) {
    if (s.type === 'ClassDef' && s.name) classNames.add(s.name);
    if (s.type === 'FunctionDef' && s.name) {
      funcParams.set(s.name, (s.params || []).map((p: Node) => (typeof p === 'string' ? p : p.name)));
    }
  }

  // ---- 结构作用域分析 ----
  /**
   * 每个 AST 节点归属于哪个"作用域"。
   *
   * 为什么要**结构式**记录、而不是用一个 `currentFn` 游标：
   * 类方法体、嵌套函数、闭包体在同一棵子树里交错，游标式的写法一旦漏掉某个
   * 入口（例如类方法里嵌的闭包），该子树里的标识符就会全部按**顶层**解析，
   * 于是局部变量被当成全局，类型全部落空 —— 这正是求解器"覆盖率只有 5/44"的根因。
   *
   * 结构式做法：遍历时把"当前作用域名"按节点记下来，解析名字时直接查表，
   * 与遍历顺序、入口是否齐全都无关。顶层作用域的名字是空串。
   */
  const nodeScope = new WeakMap<object, string>();
  /** 作用域名 -> 该作用域自己拥有的名字（形参 + 被赋值/声明的名字） */
  const ownedNames = new Map<string, Set<string>>();
  /** 作用域名 -> 形参名数组 */
  const scopeParams = new Map<string, string[]>();

  function scopeOwned(scope: string): Set<string> {
    let s = ownedNames.get(scope);
    if (!s) { s = new Set<string>(); ownedNames.set(scope, s); }
    return s;
  }

  function registerScope(scope: string, params: string[]) {
    scopeParams.set(scope, params);
    const owned = scopeOwned(scope);
    for (const p of params) owned.add(p);
  }

  registerScope('', []);
  for (const s of program.statements || []) {
    if (s.type === 'FunctionDef' && s.name) registerScope(s.name, (s.params || []).map((p: Node) => (typeof p === 'string' ? p : p.name)));
    if (s.type === 'ClassDef' && s.name) {
      for (const m of s.methods || []) {
        registerScope(`${s.name}_${m.name}`, (m.params || []).map((p: Node) => (typeof p === 'string' ? p : p.name)));
      }
    }
  }

  /**
   * 一趟走完整棵树，做两件事：
   *   1. 给每个节点记下所属作用域；
   *   2. 把"被赋值 / 被声明的名字"登记到对应作用域的 owned 集合。
   * 这是**全量**递归（对每个对象字段下钻），不枚举字段名，因此不会漏入口。
   */
  function analyzeScopes(n: Node, scope: string): void {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const e of n) analyzeScopes(e, scope); return; }
    nodeScope.set(n, scope);

    let inner = scope;
    if ((n.type === 'FunctionDef' || n.type === 'AsyncFunctionDef') && n.name) {
      inner = n.name;
      registerScope(inner, (n.params || []).map((p: Node) => (typeof p === 'string' ? p : p.name)));
    } else if (n.type === 'ClassDef' && n.name) {
      // 类方法体各自成作用域，由下面递归时的 method 节点自己的 name 决定
      inner = scope;
    }

    const isAssign = n.type === 'Assignment' || n.type === 'Assign'
      || n.type === 'VarDecl' || n.type === 'LetDecl';
    if (isAssign) {
      const u = unwrapAction(n);
      const lhs = u.target || u.left || (u.name ? { type: 'Identifier', name: u.name } : null);
      if (lhs?.type === 'Identifier' && typeof lhs.name === 'string') scopeOwned(inner).add(lhs.name);
      else if (lhs?.type === 'Member' && lhs.object?.type === 'Identifier' && typeof lhs.object.name === 'string') {
        scopeOwned(inner).add(lhs.object.name);
      }
    }

    for (const k of Object.keys(n)) {
      if (k === 'type' || k === '__tvar') continue;
      const v = (n as any)[k];
      if (Array.isArray(v)) { for (const e of v) analyzeScopes(e, inner); }
      else if (v && typeof v === 'object' && (v.type || Array.isArray(v))) analyzeScopes(v, inner);
    }
  }
  analyzeScopes(program.statements, '');

  /** 把类方法体当作独立作用域登记（方法节点本身没有 FunctionDef 外壳）。 */
  for (const s of program.statements || []) {
    if (s.type !== 'ClassDef' || !s.name) continue;
    for (const m of s.methods || []) {
      const scope = `${s.name}_${m.name}`;
      registerScope(scope, (m.params || []).map((p: Node) => (typeof p === 'string' ? p : p.name)));
      const body = Array.isArray(m.body) ? m.body : [m.body];
      for (const st of body) {
        // 方法体节点归属该方法作用域；其内部若嵌 FunctionDef，会被 analyzeScopes 再细分
        const tag = (x: Node) => {
          if (!x || typeof x !== 'object') return;
          if (Array.isArray(x)) { x.forEach(tag); return; }
          if (!nodeScope.has(x)) nodeScope.set(x, scope);
          for (const k of Object.keys(x)) {
            if (k === 'type' || k === '__tvar') continue;
            const v = (x as any)[k];
            if (Array.isArray(v)) v.forEach(tag);
            else if (v && typeof v === 'object') tag(v);
          }
        };
        tag(st);
      }
    }
  }

  // ---- 遍历 ----
  /**
   * 把一个标识符解析到它的类型变量 id（区分局部与全局）。
   *
   * **必须在此 materialize**（调用 getVar）：否则 `sub(id, nameVar(name))` 引用的是
   * 一个从未登记的槽位，约束解不出来，所有结论都会停在 unknown。
   */
  function nameVar(name: string, atNode?: Node): string {
    const scope = (atNode && nodeScope.get(atNode)) || '';
    let key: string;
    if (scope && ownedNames.get(scope)?.has(name)) key = scopeKey(scope, name);
    else key = scopeKey(null, name);
    getVar(key);
    return key;
  }

  /** 字面量的直接类型 */
  function literalType(n: Node): CType | null {
    switch (n.type) {
      case 'StringLiteral': case 'TextLiteral': return T.str();
      case 'NumberLiteral': case 'Number': {
        if (!Number.isInteger(n.value)) return T.float();
        if (typeof n.raw === 'string' && n.raw.includes('.')) return T.float();
        return T.int();
      }
      case 'BooleanLiteral': case 'Boolean': return T.bool();
      case 'NullLiteral': case 'Null': return T.nullv();
      case 'ArrayLiteral': return T.arr(null);
      case 'ObjectLiteral': case 'Object': return T.map();
      default: return null;
    }
  }

  /** 实例化调用（`Ident(...)` 且 Ident 是类名） */
  function isClassCtor(name: string): boolean {
    return classNames.has(name);
  }

  function exprVar(n: Node): string | null {
    if (!n || typeof n !== 'object') return null;
    // 用 WeakMap 而不是往 AST 节点上挂属性。
    // 挂属性会**污染 AST**：外层还有靠 `JSON.stringify(ast)` 做结构相等判断的
    // 优化（ACAE 的相邻 range 循环融合），多出来的字段会让本该相等的两个节点
    // 变得不等，于是优化静默失效 —— 实测就是这个后果。
    let id = exprIds.get(n);
    if (!id) {
      id = `e${nextExprId++}`;
      exprIds.set(n, id);
      // 立刻 materialize：否则"只作为约束目标出现"的中转槽位不在 nodes 里，
      // 迭代时 `nodes.get(id)` 取不到、类型永远停在 unknown。
      getVar(id);
    }
    return id;
  }

  function visitExpr(n: Node): string | null {
    if (!n || typeof n !== 'object') return null;

    const lit = literalType(n);
    if (lit) {
      const id = exprVar(n)!;
      atLeast(id, lit);
      /**
       * 数组字面量还要把**元素类型**挂上去。
       *
       * `[a b c]` 的类型是 `SlArray*<join(type(a), type(b), type(c))>`；
       * 这一步是 `arr[i]` 能推出元素类型的前提，缺了它 arrayElemTypes 永远是空的
       * （实测就是这个后果：48 个变量有类型，arrayElemTypes 却是 0 条）。
       */
      if (lit.kind === 'SlArray*') {
        for (const el of (n.elements || [])) {
          if (!el || typeof el !== 'object') continue;
          const elId = visitExpr(el);
          // 元素类型：从元素节点流向"数组字面量自己"（它承载 elem 信息）
          if (elId) elemOf(id, elId, id);
        }
      }
      return id;
    }

    if (n.type === 'Identifier') {
      const id = exprVar(n)!;
      if (isClassCtor(n.name)) atLeast(id, T.instance(n.name));
      else sub(id, nameVar(n.name, n));
      return id;
    }

    if (n.type === 'Member') {
      const id = exprVar(n)!;
      const objId = visitExpr(n.object);
      if (n.computed) {
        // arr[i] : 元素类型从容器流向本次下标表达式的结果
        if (objId) elemOf(id, objId, objId);
      } else {
        const prop = typeof n.property === 'string' ? n.property : (n.property?.name || '');
        // obj.field : 若 obj 是类实例且字段类型已知，则采纳之
        const objName = n.object?.type === 'Identifier' ? n.object.name : null;
        if (objName) {
          const v = nameVar(objName, n.object);
          // 用属性名做键的"字段类型"变量：`<var>#field`
          sub(id, `${v}${FIELD_SEP}${prop}`);
        } else {
          atLeast(id, T.unknown());
        }
      }
      return id;
    }

    if (n.type === 'Call' || n.type === 'FunctionCall') {
      const id = exprVar(n)!;
      const args = n.args || n.arguments || [];
      const argIds = args.map((a: Node) => visitExpr(a));
      const ci = calleeInfo(n.callee);

      if (isClassCtor(ci.name) && !ci.isMethod) {
        atLeast(id, T.instance(ci.name));
      } else if (ci.isMethod && ci.receiver) {
        const recvId = visitExpr(ci.receiver);
        // 方法调用：obj.method(...) —— 结果类型由方法名与接收者类型共同决定
        if (recvId) sub(id, `${recvId}${METHOD_SEP}${ci.name}`);
      } else if (funcParams.has(ci.name)) {
        // 用户函数：实参 -> 形参，返回类型 -> 本次调用
        const ps = funcParams.get(ci.name)!;
        ps.forEach((p: string, i: number) => {
          const a = argIds[i];
          if (a) sub(scopeKey(ci.name, p), a);
        });
        sub(id, scopeKey(ci.name, RET_SLOT));
      } else if (Object.prototype.hasOwnProperty.call(builtinArgTypes, ci.name)) {
        // 内置函数：按声明表给实参变量打硬约束
        // 注意：必须用 hasOwnProperty 判定，否则 `constructor` / `toString` 这类
        // 与 Object.prototype 同名的函数会取到原型上的方法，`spec.forEach` 直接炸。
        const spec = builtinArgTypes[ci.name];
        if (Array.isArray(spec)) {
          spec.forEach((want: string | null, i: number) => {
            if (!want) return;
            const a = args[i];
            if (a?.type === 'Identifier') atLeast(nameVar(a.name, a), fromCType(want));
          });
        }
      }

      /**
       * 数组**元素类型**的第二个来源：会往数组里塞元素的内置函数。
       *
       * 只靠数组字面量远远不够 —— 实测 bootstrap 上解算器只推出 1 个数组元素的
       * 类型，而旧逻辑有 20 个：因为那些数组大多是 `push` / `map` / `filter` /
       * `keys` 这类调用造出来的，不是字面量。
       *
       * 两种调用形态都要认：
       *   - 全局形态 `push(arr v)`
       *   - 方法形态 `arr.push(v)`（解析为 `Member` callee，接收者在 `ci.receiver`）
       */
      {
        const ELEM_ARG_BUILTINS: Record<string, [number, number]> = {
          push: [0, 1], unshift: [0, 1], setAdd: [0, 1],
        };
        /** 起作用的容器实参节点（方法形态时是接收者，全局形态时是第 0 个实参） */
        const containerNode = ci.isMethod ? ci.receiver : args[0];
        /** 元素来源：方法形态是第 0 个实参，全局形态是第 1 个实参 */
        const elemNode = ci.isMethod ? args[0] : args[1];
        if (ELEM_ARG_BUILTINS[ci.name] && containerNode?.type === 'Identifier' && elemNode) {
          const srcId = visitExpr(elemNode);
          const arrKey = nameVar(containerNode.name, containerNode);
          if (srcId) elemOf(arrKey, srcId, arrKey);
        }
        // `map` / `filter` / `slice` / `concat` 的结果数组，元素来源就是本次调用的类型
        const ELEM_SELF_BUILTINS = new Set(['map', 'filter', 'slice', 'concat', 'flat', 'keys', 'values', 'entries', 'mapKeys', 'mapValues', 'mapEntries', 'setToArray', 'split', 'range', 'rangeRev']);
        if (ELEM_SELF_BUILTINS.has(ci.name)) elemOf(id, id, id);
      }

      /**
       * 内置函数的**返回类型**也要接上。
       *
       * 缺了这一步，`c = charAt(source i)` 里的 `charAt(...)` 节点永远没有类型，
       * 于是 `c` 也永远是 unknown —— 实测 bootstrap 上 44 个形参槽位只推出来 5 个，
       * 绝大多数就是因为"右侧是内置调用、而内置调用没有类型"断在这里。
       */
      if (!ci.isMethod && Object.prototype.hasOwnProperty.call(builtinReturnTypes, ci.name)) {
        const rt = builtinReturnTypes[ci.name];
        if (rt) atLeast(id, fromCType(rt));
      }
      return id;
    }

    if (n.type === 'BinaryOp') {
      const lid = visitExpr(n.left);
      const rid = visitExpr(n.right);
      const id = exprVar(n)!;
      if (n.operator === '+' && (lid || rid)) {
        // `+` 是重载的：任一侧确定是字符串则结果是字符串；否则按数值
        sub(id, lid!);
        sub(id, rid!);
      } else if (lid) {
        sub(id, lid);
      }
      return id;
    }

    if (n.type === 'Unary') { const o = visitExpr(n.operand); const id = exprVar(n)!; if (o) sub(id, o); return id; }
    if (n.type === 'Logical') {
      const l = visitExpr(n.left); const r = visitExpr(n.right);
      const id = exprVar(n)!;
      if (l) sub(id, l); if (r) sub(id, r);
      return id;
    }
    if (n.type === 'Conditional') {
      const a = visitExpr(n.consequent || n.then);
      const b = visitExpr(n.alternate || n.else);
      const id = exprVar(n)!;
      if (a) sub(id, a); if (b) sub(id, b);
      return id;
    }

    // 兜底：对**所有**对象字段下钻，保证内部节点的约束被收集。
    // 不枚举字段名，因此不会漏掉 `arguments` / `elements` / `entries` 之类的列表。
    const id = exprVar(n)!;
    for (const k of Object.keys(n)) {
      if (k === 'type' || k === '__tvar') continue;
      if (k === 'callee') continue;   // callee 只标识"调哪个函数"，不是数据流
      const v = n[k];
      if (Array.isArray(v)) {
        for (const e of v) if (e && typeof e === 'object') visitExpr(e);
      } else if (v && typeof v === 'object' && v.type) {
        visitExpr(v);
      }
    }
    return id;
  }

  function visitStmt(n: Node) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visitStmt); return; }

    /** 本节点所属作用域（由 analyzeScopes 预先算好）。 */
    const here = nodeScope.get(n) || '';

    if (n.type === 'FunctionDef' || n.type === 'AsyncFunctionDef') {
      if (n.name) {
        // 形参初值：unknown（后续由调用点约束抬高）
        for (const p of scopeParams.get(n.name) || []) getVar(scopeKey(n.name, p));
        getVar(scopeKey(n.name, RET_SLOT));
      }
      visitStmt(n.body);
      return;
    }

    if (n.type === 'ClassDef') {
      for (const m of n.methods || []) {
        // 方法体不是 FunctionDef 节点，但作用域已按 `<类>_<方法>` 登记好；
        // 这里直接下钻方法体，作用域由 nodeScope 解析。
        visitStmt(Array.isArray(m.body) ? m.body : [m.body]);
      }
      return;
    }

    const u = unwrapAction(n);

    /**
     * **表达式语句走表达式通路。**
     *
     * 必须显式路由：`Statement` 型的语句（含被 `Action` 包住的裸调用，
     * 例如 `push(xs v)`）如果落到下面的通用兜底分支，兜底是按字段递归的，
     * 它会下钻到实参、却**不会对调用节点本身**跑 `visitExpr`，
     * 于是"调用返回类型 / 内置元素来源"这些规则整条失效 ——
     * 实测 `push` 驱动不出数组元素类型，根因就在这里。
     */
    if (u.type === 'Call' || u.type === 'FunctionCall') {
      visitExpr(u);
      return;
    }

    if (u.type === 'Assignment' || u.type === 'Assign' || u.type === 'VarDecl' || u.type === 'LetDecl') {
      const { lhs, rhs } = u.type === 'VarDecl' || u.type === 'LetDecl'
        ? { lhs: { type: 'Identifier', name: u.name }, rhs: u.value || u.init }
        : assignSides(u);
      const rid = rhs ? visitExpr(rhs) : null;
      if (lhs?.type === 'Identifier') {
        const target = nameVar(lhs.name, lhs);
        if (rid) sub(target, rid);
      } else if (lhs?.type === 'Member') {
        visitExpr(lhs);
        if (rid && lhs.object?.type === 'Identifier' && !lhs.computed) {
          const prop = typeof lhs.property === 'string' ? lhs.property : (lhs.property?.name || '');
          // obj.field = expr  -> 记录字段类型
          sub(`${nameVar(lhs.object.name, lhs.object)}${FIELD_SEP}${prop}`, rid);
        }
      }
      // 复合赋值（+= 等）也算一次读
      if (u.operator && u.operator !== '=' && lhs?.type === 'Identifier' && rid) {
        sub(nameVar(lhs.name, lhs), rid);
      }
      return;
    }

    if (u.type === 'Return' || u.type === 'ReturnStatement') {
      const rid = u.value ? visitExpr(u.value) : null;
      // 返回类型挂在**本节点所属作用域**上
      if (rid && here) sub(scopeKey(here, RET_SLOT), rid);
      return;
    }

    if (u.type === 'ForIn') {
      const iterId = visitExpr(u.iterable);
      const keyVar = u.variable || u.keyVar || u.name || 'item';
      const kv = nameVar(keyVar, u);
      // for-in：元素类型流向循环变量；容器本身用于判断是映射还是数组
      if (iterId) elemOf(kv, iterId, iterId, kv);
      // 映射迭代时 key 是字符串；数组迭代时 key 是元素
      atLeast(kv, T.unknown());
      visitStmt(u.body);
      return;
    }

    if (u.type === 'If') {
      visitExpr(u.condition);
      visitStmt(u.thenBranch || u.then);
      visitStmt(u.elseBranch || u.else);
      return;
    }
    if (u.type === 'While' || u.type === 'For') {
      if (u.condition) visitExpr(u.condition);
      if (u.init) visitStmt(u.init);
      if (u.update) visitExpr(u.update);
      visitStmt(u.body);
      return;
    }

    // 一般语句/表达式
    for (const k of Object.keys(u)) {
      if (k === 'type' || k === '__tvar') continue;
      const v = u[k];
      if (Array.isArray(v)) v.forEach((e: Node) => { if (e && typeof e === 'object') { if (e.type && isStmtType(e.type)) visitStmt(e); else visitExpr(e); } });
      else if (v && typeof v === 'object' && v.type) {
        if (isStmtType(v.type)) visitStmt(v); else visitExpr(v);
      }
    }
  }

  function isStmtType(t: string): boolean {
    return ['Assignment', 'Assign', 'VarDecl', 'LetDecl', 'Return', 'ReturnStatement',
      'ForIn', 'For', 'While', 'If', 'Block', 'FunctionDef', 'ClassDef', 'Break',
      'Continue', 'Throw', 'Try', 'Switch', 'Export', 'Import', 'Action'].includes(t);
  }

  // 作用域与 owned 名字已在 analyzeScopes 里一次性算好，这里只需开始遍历
  visitStmt(program.statements);

  // ---- 求解（工作表迭代到不动点） ----
  /**
   * 约束按"触发源"建索引。
   *
   * 关键：`sub{dst, src}` 要在 **src 变化时** 触发并推给 dst，所以索引键是 `src`
   * 而不是 `dst`（早期版本写成 dst，导致"节点类型抬升后推不出去"）。
   * `elem{dst, arr}` 同理按 `arr` 索引；`atleast` 没有源，按自身 dst 索引。
   */
  /**
   * 约束按"触发源"建索引。
   *
   * 关键：`sub{dst, src}` 要在 **src 变化时** 触发并推给 dst，所以索引键是 `src`
   * 而不是 `dst`。
   */
  const byDst = new Map<string, Constraint[]>();
  for (const c of constraints) {
    // `sub` 在 src 变化时触发；`elem` 在 src 变化时触发；`atleast` 无源，按自身 dst 索引
    const key = c.k === 'atleast' ? c.dst : c.src;
    let arr = byDst.get(key);
    if (!arr) { arr = []; byDst.set(key, arr); }
    arr.push(c);
  }

  /**
   * 工作表初始种子。
   *
   * **必须在约束收集之后取**：表达式中转槽位（`e0`/`e1`/…）是在 `visitExpr` 里
   * 才创建的，比"先登记函数形参"晚。如果在此之前就快照 `nodes.keys()`，中转槽位
   * 不会进工作表，它们携带的字面量类型（`x = 5` 里的 `5`）就永远传播不出去 ——
   * 实测后果是"跑完一个结论都没有"。这是求解器第二版失败的根因。
   */
  const worklist: string[] = [...nodes.keys()];
  const queued = new Set<string>(worklist);
  let iterations = 0;
  /**
   * 轮数上限。约束是单调的 `⊒`，理论上必然收敛；但语法糖（同一 AST 节点被多个
   * 规则重复访问）会让"抬升"发生很多次。实测 333 个语料里最多约 1000 轮，
   * 这里给足余量，并在 `stats.converged` 里如实报告是否真的收敛。
   */
  /**
   * 轮数上限。约束是单调的 `⊒`，必然收敛（实测 bootstrap 需要 11060 轮、51 ms）。
   * 给足余量，并用 `stats.converged` 如实报告是否真的收敛到不动点。
   */
  const MAX_ITER = Number(process.env.SEED_CLC_SOLVER_MAX_ITER || 200000);
  let converged = false;

  /**
   * 抬升一个槽位的类型。
   *
   * **必须保证单调**：`join` 在类型冲突时会给出 `unknown`，而 `unknown` 往往比旧值
   * **更不具体**。若照单全收，槽位就会在两个表示之间无限往返，工作表永不收敛。
   *
   * 闸门用 `isMoreSpecific` 递归比较（不能只比顶层 kind，否则
   * `SlArray*<unknown>` 会被误判成比 `SlArray*<SlMap*>` 更具体，把已推出的
   * 元素类型又挡回去）。只有"更具体"才写入，于是每个槽位的信息量单调不减，
   * 格有限 ⇒ 必然终止。
   */
  function elevate(id: string, t: CType): boolean {
    const v = getVar(id);
    const merged = join(v.type, t);
    if (sameType(merged, v.type)) return false;
    if (isMoreSpecific(v.type, merged)) return false;   // 拒绝降级
    v.type = merged;
    return true;
  }

  while (worklist.length && iterations < MAX_ITER) {
    iterations++;
    const id = worklist.shift()!;
    queued.delete(id);
    const v = nodes.get(id);
    if (!v) continue;
    for (const c of byDst.get(id) || []) {
      if (c.k === 'sub') {
        if (elevate(c.dst, v.type) && !queued.has(c.dst)) { worklist.push(c.dst); queued.add(c.dst); }
      } else if (c.k === 'elem') {
        /**
         * 元素类型传播。触发条件是 **src 变化**（`byDst` 按 src 索引）。
         *
         * 两种语义，按 src 自身是不是数组区分：
         *
         * 1. **src 是数组**（数组字面量的节点、或已知元素类型的数组变量）
         *    → 把它的 `elem` 推给 dst。
         *    `tokens[i]`、`for x in tokens` 走的就是这条。
         *
         * 2. **src 是元素本身**（`[a b c]` 里逐个元素那条约束，isArray 指向数组节点）
         *    → 把这个元素的类型作为数组的元素类型，推给数组节点的 **elem 槽位** dst。
         *    这条负责"数组字面量的元素类型是什么"。
         *
         * 早期版本把两种语义混在一个分支里、且判据看的是 dst 而不是 src，
         * 结果一条都不生效，`arrayElemTypes` 始终为空。
         */
        if (v.type.kind === 'SlArray*') {
          const elemT = v.type.elem;
          if (elemT && elemT.kind !== 'unknown') {
            if (elevate(c.dst, elemT) && !queued.has(c.dst)) { worklist.push(c.dst); queued.add(c.dst); }
          }
        } else if (v.type.kind !== 'unknown') {
          // 语义 2：src 是元素 → dst 是承载该元素的数组槽位。
          // 用"把 dst 抬成 SlArray*<src 的类型>"来表达，交给 lattice 合并。
          const asArray = T.arr(v.type);
          const mergedDst = join(nodes.get(c.dst)?.type || T.unknown(), asArray);
          if (elevate(c.dst, mergedDst) && !queued.has(c.dst)) { worklist.push(c.dst); queued.add(c.dst); }
        }
        // 迭代映射时，循环变量拿的是键（字符串）
        const containerType = nodes.get(c.isArray)?.type;
        if (c.alsoKey && (containerType?.kind === 'SlMap*' || v.type.kind === 'SlMap*')) {
          if (elevate(c.alsoKey, T.str()) && !queued.has(c.alsoKey)) { worklist.push(c.alsoKey); queued.add(c.alsoKey); }
        }
      } else if (c.k === 'atleast') {
        if (elevate(c.dst, c.type) && !queued.has(c.dst)) { worklist.push(c.dst); queued.add(c.dst); }
      }
    }
  }
  converged = worklist.length === 0;

  // ---- 导出 ----
  const varTypes = new Map<string, string>();
  const arrayElemTypes = new Map<string, string>();
  const paramTypes = new Map<string, string>();
  const returnTypes = new Map<string, string>();

  for (const [key, v] of nodes) {
    // 键有四种形态：
    //   `<scope>SEP<name>`    函数/类的形参与局部
    //   `<scope>SEPret`       函数返回类型
    //   `SEP<name>`           顶层变量（作用域为空串）
    //   `<var>#f<SEP><field>` 字段类型（本版不导出，外层仍有字段表）
    if (key.includes(FIELD_SEP)) continue;          // 字段槽位，跳过
    // 另有 `e<数字>` 形式的**表达式中转槽位**，只用于传播，不对外导出
    const sep = key.indexOf(SEP);
    if (sep < 0) continue;
    if (v.type.kind === 'unknown') continue;         // 无结论，交给外层默认值

    const scope = key.slice(0, sep);
    const name = key.slice(sep + 1);

    if (name === RET_SLOT) {
      if (scope) returnTypes.set(scope, toCType(v.type));
      continue;
    }
    if (!name) continue;

    if (scope) {
      const idx = (funcParams.get(scope) || []).indexOf(name);
      if (idx >= 0) paramTypes.set(`${scope}#${idx}`, toCType(v.type));
      varTypes.set(`${scope}::${name}`, toCType(v.type));
    } else {
      varTypes.set(name, toCType(v.type));
    }

    if (v.type.kind === 'SlArray*' && v.type.elem && v.type.elem.kind !== 'unknown') {
      arrayElemTypes.set(scope ? `${scope}::${name}` : name, toCType(v.type.elem));
    }
  }

  return {
    varTypes, arrayElemTypes, paramTypes, returnTypes,
    stats: { vars: nodes.size, constraints: constraints.length, iterations, converged },
    rawNodes: nodes,
  };
}
