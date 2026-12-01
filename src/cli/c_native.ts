/**
 * C 原生互操作（CLC-only）。
 *
 * 这里只负责“声明收集 + C 代码生成”，不参与解释器/VM。设计目标：
 * - 类型与布局完全由显式标注决定，不进入 SlValue/SlArray 运行时；
 * - extern 符号保持原名，用户原生函数保持 `sl_` 前缀；
 * - 既有 Seed 语料不触发任何新代码路径。
 */

import {
  StatementNode,
  TypeNode,
  FunctionDef,
  ExternFnDecl,
  StructDef,
  EnumDef,
  ExternInterfaceDef,
  ExpressionNode,
} from '../core/ast';

export class CNativeError extends Error {
  constructor(message: string, public line?: number) {
    super(line ? `[C native] line ${line}: ${message}` : `[C native] ${message}`);
    this.name = 'CNativeError';
  }
}

export interface CNativeField {
  name: string;
  cname: string;
  type: TypeNode;
  ctype: string;
  arrayLength?: number;
}

export interface CNativeStruct {
  name: string;
  cname: string;
  fields: CNativeField[];
  isUnion: boolean;
}

export interface CNativeEnumMember {
  name: string;
  value: number;
  cname: string;
}

export interface CNativeEnum {
  name: string;
  cname: string;
  members: CNativeEnumMember[];
  byName: Map<string, CNativeEnumMember>;
}

export interface CNativeParam {
  name: string;
  cname: string;
  type: TypeNode;
  ctype: string;
}

export interface CNativeExternFn {
  name: string;
  linkName: string;
  params: CNativeParam[];
  returnType?: TypeNode;
  returnCtype: string;
}

export interface CNativeMethod extends CNativeExternFn {
  owner: string;
  /** 从子接口访问该方法的 vtable 路径，例如 `['base']`。 */
  vtablePath: string[];
}

export interface CNativeInterface {
  name: string;
  cname: string;
  vtableName: string;
  superName?: string;
  methods: CNativeMethod[];
  allMethods: Map<string, CNativeMethod>;
}

export interface CNativeFunctionInfo {
  name: string;
  cname: string;
  def: FunctionDef;
  params: CNativeParam[];
  returnType?: TypeNode;
  returnCtype: string;
}

export interface CNativeContext {
  structs: Map<string, CNativeStruct>;
  enums: Map<string, CNativeEnum>;
  externFns: Map<string, CNativeExternFn>;
  interfaces: Map<string, CNativeInterface>;
  nativeFns: Map<string, CNativeFunctionInfo>;
  imports: string[];
  linkLibs: string[];
  errors: string[];
}

export function createCNativeContext(): CNativeContext {
  return {
    structs: new Map(),
    enums: new Map(),
    externFns: new Map(),
    interfaces: new Map(),
    nativeFns: new Map(),
    imports: [],
    linkLibs: [],
    errors: [],
  };
}

const C_KEYWORDS = new Set([
  'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double',
  'else', 'enum', 'extern', 'float', 'for', 'goto', 'if', 'inline', 'int', 'long',
  'register', 'restrict', 'return', 'short', 'signed', 'sizeof', 'static', 'struct',
  'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', 'bool',
]);

function cFieldName(name: string): string {
  return C_KEYWORDS.has(name) ? `${name}_` : name;
}

export function cLocalName(name: string): string {
  return `sl_${name.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

function cEnumName(enumName: string, member: string): string {
  return `SlE_${enumName}_${member}`;
}

export function isCNativeTypeNode(node: TypeNode | undefined | null, ctx: CNativeContext): boolean {
  if (!node) return false;
  switch (node.kind) {
    case 'cnum':
    case 'pointer':
    case 'fixed-array':
      return true;
    case 'named':
    case 'generic': {
      const name = (node as any).name;
      return ctx.structs.has(name) || ctx.enums.has(name) || ctx.interfaces.has(name);
    }
    default:
      return false;
  }
}

export function cTypeOf(node: TypeNode | undefined | null, ctx: CNativeContext): string | null {
  if (!node) return null;
  switch (node.kind) {
    case 'primitive': {
      switch (node.name) {
        case 'void': return 'void';
        case 'string': return 'char*';
        case 'number': return 'long long';
        case 'boolean': return 'int';
        default: return null;
      }
    }
    case 'cnum': {
      const n = (node as any).name as string;
      if ((node as any).isFloat) {
        return n === 'f32' ? 'float' : 'double';
      }
      const unsigned = !!(node as any).isUnsigned;
      const bits = (node as any).bits as number;
      return `uint${bits}_t`.replace('uint', unsigned ? 'uint' : 'int');
    }
    case 'pointer': {
      const base = cTypeOf((node as any).to, ctx);
      if (!base) return null;
      return base.endsWith('*') ? `${base}*` : `${base}*`;
    }
    case 'fixed-array': {
      return cTypeOf((node as any).elementType, ctx);
    }
    case 'function': {
      const ret = cTypeOf((node as any).returnType, ctx) || 'void';
      const params = ((node as any).params || []).map((p: TypeNode) => cTypeOf(p, ctx) || 'void');
      return `${ret} (*)(${params.join(', ')})`;
    }
    case 'named':
    case 'generic': {
      const name = (node as any).name as string;
      const st = ctx.structs.get(name);
      if (st) return st.cname;
      const en = ctx.enums.get(name);
      if (en) return en.cname;
      const iface = ctx.interfaces.get(name);
      if (iface) return iface.cname;
      if (name === 'void') return 'void';
      if (name === 'string') return 'char*';
      if (name === 'number') return 'long long';
      if (name === 'boolean') return 'int';
      return null;
    }
    default:
      return null;
  }
}

/** 生成带变量名的 C 声明，处理函数指针与定长数组。 */
export function cDecl(node: TypeNode | undefined | null, name: string, ctx: CNativeContext): string | null {
  if (!node) return null;
  if (node.kind === 'fixed-array') {
    const elem = cTypeOf((node as any).elementType, ctx);
    if (!elem) return null;
    return `${elem} ${name}[${(node as any).length}]`;
  }
  if (node.kind === 'function') {
    const ret = cTypeOf((node as any).returnType, ctx) || 'void';
    const params = ((node as any).params || []).map((p: TypeNode) => cTypeOf(p, ctx) || 'void');
    return `${ret} (*${name})(${params.join(', ')})`;
  }
  const t = cTypeOf(node, ctx);
  return t ? `${t} ${name}` : null;
}

function allocStruct(name: string, isUnion: boolean): CNativeStruct {
  return {
    name,
    cname: isUnion ? `SlU_${name}` : `SlS_${name}`,
    fields: [],
    isUnion,
  };
}

export function collectCNative(statements: StatementNode[], ctx: CNativeContext): void {
  // 第一遍：登记所有类型名，允许前向引用。
  for (const stmt of statements) {
    switch (stmt.type) {
      case 'CImport':
        for (const h of (stmt as any).headers || []) ctx.imports.push(String(h));
        break;
      case 'CLink':
        for (const l of (stmt as any).libs || []) ctx.linkLibs.push(String(l));
        break;
      case 'StructDef': {
        const sd = stmt as unknown as StructDef;
        if (ctx.structs.has(sd.name)) {
          ctx.errors.push(`重复的结构体/联合声明: ${sd.name}`);
        } else {
          ctx.structs.set(sd.name, allocStruct(sd.name, !!sd.isUnion));
        }
        break;
      }
      case 'EnumDef': {
        const ed = stmt as unknown as EnumDef;
        if (ctx.enums.has(ed.name)) {
          ctx.errors.push(`重复的枚举声明: ${ed.name}`);
        } else {
          const members: CNativeEnumMember[] = [];
          let next = 0;
          for (const m of ed.members) {
            const value = typeof m.value === 'number' ? m.value : next;
            members.push({ name: m.name, value, cname: cEnumName(ed.name, m.name) });
            next = value + 1;
          }
          const byName = new Map(members.map(m => [m.name, m]));
          ctx.enums.set(ed.name, { name: ed.name, cname: `SlE_${ed.name}`, members, byName });
        }
        break;
      }
      case 'ExternInterfaceDef': {
        const id = stmt as unknown as ExternInterfaceDef;
        if (ctx.interfaces.has(id.name)) {
          ctx.errors.push(`重复的 extern interface 声明: ${id.name}`);
        } else {
          ctx.interfaces.set(id.name, {
            name: id.name,
            cname: `SlI_${id.name}`,
            vtableName: `SlI_${id.name}Vtbl`,
            superName: id.superName,
            methods: [],
            allMethods: new Map(),
          });
        }
        break;
      }
      default:
        break;
    }
  }

  // 第二遍：结构体字段、接口方法、原生函数签名。
  for (const stmt of statements) {
    if (stmt.type === 'StructDef') {
      const sd = stmt as unknown as StructDef;
      const target = ctx.structs.get(sd.name);
      if (!target) continue;
      const seen = new Set<string>();
      for (const f of sd.fields) {
        if (seen.has(f.name)) ctx.errors.push(`结构体 ${sd.name} 字段重复: ${f.name}`);
        seen.add(f.name);
        const ctype = cTypeOf(f.typeExpr, ctx);
        if (!ctype) {
          ctx.errors.push(`结构体 ${sd.name} 字段 ${f.name} 的类型无法映射到 C: ${typeNodeLabel(f.typeExpr)}`);
          continue;
        }
        target.fields.push({
          name: f.name,
          cname: cFieldName(f.name),
          type: f.typeExpr,
          ctype,
          arrayLength: f.typeExpr.kind === 'fixed-array' ? (f.typeExpr as any).length : undefined,
        });
      }
    } else if (stmt.type === 'ExternBlock') {
      for (const fn of (stmt as any).fns || []) addExternFn(fn as ExternFnDecl, ctx);
    } else if (stmt.type === 'ExternFn') {
      addExternFn(stmt as unknown as ExternFnDecl, ctx);
    } else if (stmt.type === 'ExternInterfaceDef') {
      const id = stmt as unknown as ExternInterfaceDef;
      const target = ctx.interfaces.get(id.name);
      if (!target) continue;
      if (id.superName && !ctx.interfaces.has(id.superName)) {
        ctx.errors.push(`interface ${id.name} 的父接口不存在: ${id.superName}`);
      }
      for (const m of id.methods) {
        const sig = makeExternSignature(m, ctx);
        if (!sig) continue;
        target.methods.push({ ...sig, owner: id.name, vtablePath: [] });
      }
    } else if (stmt.type === 'FunctionDef') {
      const fd = stmt as unknown as FunctionDef;
      const paramsNative = (fd.paramTypes || []).some(t => isCNativeTypeNode(t, ctx));
      const retNative = isCNativeTypeNode(fd.returnType, ctx);
      if (!paramsNative && !retNative) continue;
      const params: CNativeParam[] = [];
      if (fd.params.length > 0 && (!fd.paramTypes || fd.paramTypes.length !== fd.params.length)) {
        ctx.errors.push(`原生函数 ${fd.name} 的每个形参都必须标注原生类型`);
        continue;
      }
      let bad = false;
      const ptypes = fd.paramTypes || [];
      for (let i = 0; i < fd.params.length; i++) {
        const t = ptypes[i];
        const ctype = cTypeOf(t, ctx);
        if (!ctype || !isCNativeTypeNode(t, ctx)) {
          ctx.errors.push(`原生函数 ${fd.name} 的形参 ${fd.params[i]} 必须是原生类型`);
          bad = true;
          continue;
        }
        params.push({ name: fd.params[i], cname: cLocalName(fd.params[i]), type: t, ctype });
      }
      if (bad) continue;
      let returnCtype = 'void';
      if (fd.returnType) {
        const rt = cTypeOf(fd.returnType, ctx);
        if (!rt || !isCNativeTypeNode(fd.returnType, ctx)) {
          ctx.errors.push(`原生函数 ${fd.name} 的返回类型必须是原生类型或 void`);
          continue;
        }
        returnCtype = rt;
      }
      if (ctx.nativeFns.has(fd.name) || ctx.externFns.has(fd.name)) {
        ctx.errors.push(`原生函数名与已有声明冲突: ${fd.name}`);
        continue;
      }
      ctx.nativeFns.set(fd.name, {
        name: fd.name,
        cname: cLocalName(fd.name),
        def: fd,
        params,
        returnType: fd.returnType,
        returnCtype,
      });
    }
  }

  resolveInterfaces(ctx);
}

function typeNodeLabel(node: any): string {
  if (!node) return '<missing>';
  if (node.kind === 'generic' || node.kind === 'named') return node.name;
  if (node.kind === 'cnum') return node.name;
  if (node.kind === 'pointer') return `*${typeNodeLabel(node.to)}`;
  if (node.kind === 'fixed-array') return `[${typeNodeLabel(node.elementType)}; ${node.length}]`;
  return node.kind;
}

function addExternFn(fn: ExternFnDecl, ctx: CNativeContext): void {
  const sig = makeExternSignature(fn, ctx);
  if (!sig) return;
  if (ctx.externFns.has(fn.name)) {
    ctx.errors.push(`重复的 extern 函数声明: ${fn.name}`);
    return;
  }
  if (ctx.nativeFns.has(fn.name)) {
    ctx.errors.push(`extern 函数与原生函数重名: ${fn.name}`);
    return;
  }
  ctx.externFns.set(fn.name, sig);
}

function makeExternSignature(fn: ExternFnDecl, ctx: CNativeContext): CNativeExternFn | null {
  const params: CNativeParam[] = [];
  for (let i = 0; i < fn.params.length; i++) {
    const t = fn.paramTypes[i];
    if (!t) {
      ctx.errors.push(`extern 函数 ${fn.name} 的形参 ${fn.params[i]} 缺少类型标注`);
      return null;
    }
    const ctype = cTypeOf(t, ctx);
    if (!ctype) {
      ctx.errors.push(`extern 函数 ${fn.name} 的形参 ${fn.params[i]} 类型无法映射到 C: ${typeNodeLabel(t)}`);
      return null;
    }
    params.push({ name: fn.params[i], cname: cLocalName(fn.params[i]), type: t, ctype });
  }
  let returnCtype = 'void';
  if (fn.returnType) {
    const rt = cTypeOf(fn.returnType, ctx);
    if (!rt) {
      ctx.errors.push(`extern 函数 ${fn.name} 的返回类型无法映射到 C: ${typeNodeLabel(fn.returnType)}`);
      return null;
    }
    returnCtype = rt;
  }
  return {
    name: fn.name,
    linkName: fn.linkName || fn.name,
    params,
    returnType: fn.returnType,
    returnCtype,
  };
}

function resolveInterfaces(ctx: CNativeContext): void {
  const resolved = new Set<string>();
  const visiting = new Set<string>();

  const resolveOne = (name: string): void => {
    if (resolved.has(name)) return;
    if (visiting.has(name)) {
      ctx.errors.push(`interface 继承出现环: ${name}`);
      return;
    }
    visiting.add(name);
    const iface = ctx.interfaces.get(name);
    if (iface) {
      if (iface.superName) {
        resolveOne(iface.superName);
        const parent = ctx.interfaces.get(iface.superName);
        if (parent) {
          for (const [, m] of parent.allMethods) {
            iface.allMethods.set(m.name, { ...m, vtablePath: ['base', ...m.vtablePath] });
          }
        }
      }
      for (const m of iface.methods) {
        if (iface.allMethods.has(m.name)) ctx.errors.push(`interface ${name} 方法重复: ${m.name}`);
        iface.allMethods.set(m.name, m);
      }
    }
    visiting.delete(name);
    resolved.add(name);
  };

  for (const name of ctx.interfaces.keys()) resolveOne(name);
}

export function nativeDeclarations(ctx: CNativeContext): string {
  if (ctx.structs.size === 0 && ctx.enums.size === 0 && ctx.interfaces.size === 0 && ctx.externFns.size === 0) {
    return '';
  }
  const out: string[] = [];
  out.push('/* ===== Seed C native interop ===== */');
  out.push('#include <stdint.h>');
  out.push('#include <stddef.h>');
  out.push('#include <stdlib.h>');
  out.push('#include <string.h>');
  out.push('#include <stdio.h>');
  out.push('#include <math.h>');
  for (const h of ctx.imports) out.push(`#include "${h}"`);
  out.push('');

  for (const en of ctx.enums.values()) {
    const body = en.members.map(m => `  ${m.cname} = ${m.value}`).join(',\n');
    out.push(`typedef enum ${en.cname} {\n${body}\n} ${en.cname};`);
  }
  if (ctx.enums.size) out.push('');

  for (const st of ctx.structs.values()) {
    out.push(`typedef ${st.isUnion ? 'union' : 'struct'} ${st.cname} ${st.cname};`);
  }
  for (const st of ctx.structs.values()) {
    const fields = st.fields.map(f => {
      const decl = cDecl(f.type, f.cname, ctx) || `${f.ctype} ${f.cname}`;
      return `  ${decl};`;
    }).join('\n');
    out.push(`${st.isUnion ? 'union' : 'struct'} ${st.cname} {\n${fields}\n};`);
  }
  if (ctx.structs.size) out.push('');

  for (const iface of ctx.interfaces.values()) {
    out.push(`typedef struct ${iface.cname} ${iface.cname};`);
    out.push(`typedef struct ${iface.vtableName} ${iface.vtableName};`);
  }
  for (const iface of ctx.interfaces.values()) {
    const lines: string[] = [];
    if (iface.superName) {
      const parent = ctx.interfaces.get(iface.superName);
      if (parent) lines.push(`  ${parent.vtableName} base;`);
    }
    for (const m of iface.methods) {
      const paramList = [`${iface.cname}* self`, ...m.params.map(p => cDecl(p.type, p.cname, ctx) || `${p.ctype} ${p.cname}`)].join(', ');
      lines.push(`  ${m.returnCtype} (*${cFieldName(m.name)})(${paramList});`);
    }
    out.push(`struct ${iface.vtableName} {\n${lines.join('\n')}\n};`);
    out.push(`struct ${iface.cname} { ${iface.vtableName}* lpVtbl; };`);
  }
  if (ctx.interfaces.size) out.push('');

  for (const fn of ctx.externFns.values()) {
    const params = fn.params.length
      ? fn.params.map(p => cDecl(p.type, p.cname, ctx) || `${p.ctype} ${p.cname}`).join(', ')
      : 'void';
    out.push(`${fn.returnCtype} ${fn.linkName}(${params});`);
  }
  if (ctx.externFns.size) out.push('');
  return out.join('\n');
}

interface FnEnv {
  ctx: CNativeContext;
  vars: Map<string, TypeNode>;
}

function lookupVar(env: FnEnv, name: string): TypeNode | undefined {
  return env.vars.get(name);
}

function numericResultType(a: TypeNode | null, b: TypeNode | null): TypeNode | null {
  if (!a) return b;
  if (!b) return a;
  if (a.kind === 'cnum' && b.kind === 'cnum') {
    if ((a as any).isFloat || (b as any).isFloat) {
      const bits = Math.max((a as any).bits || 0, (b as any).bits || 0);
      return { kind: 'cnum', name: bits >= 64 ? 'f64' : 'f32', isFloat: true, isUnsigned: false, bits } as any;
    }
    const bits = Math.max((a as any).bits || 0, (b as any).bits || 0);
    const unsigned = !!(a as any).isUnsigned && !!(b as any).isUnsigned;
    return { kind: 'cnum', name: `${unsigned ? 'u' : 'i'}${bits}`, isFloat: false, isUnsigned: unsigned, bits } as any;
  }
  return a;
}

export function exprNativeType(expr: ExpressionNode | undefined | null, env: FnEnv): TypeNode | null {
  if (!expr) return null;
  const e = expr as any;
  switch (e.type) {
    case 'NumberLiteral':
      return (typeof e.raw === 'string' && /[.eE]/.test(e.raw))
        ? { kind: 'cnum', name: 'f64', isFloat: true, isUnsigned: false, bits: 64 } as any
        : { kind: 'cnum', name: 'i64', isFloat: false, isUnsigned: false, bits: 64 } as any;
    case 'TextLiteral':
      return { kind: 'primitive', name: 'string' } as any;
    case 'BooleanLiteral':
      return { kind: 'cnum', name: 'i32', isFloat: false, isUnsigned: false, bits: 32 } as any;
    case 'NullLiteral':
      return { kind: 'pointer', to: { kind: 'primitive', name: 'void' } } as any;
    case 'Identifier': {
      const v = lookupVar(env, e.name);
      if (v) return v;
      const en = env.ctx.enums.get(e.name);
      if (en) return { kind: 'generic', name: en.name } as any;
      return null;
    }
    case 'Cast':
      return e.typeExpr || null;
    case 'Sizeof':
    case 'Offsetof':
      return { kind: 'cnum', name: 'u64', isFloat: false, isUnsigned: true, bits: 64 } as any;
    case 'Unary': {
      const inner = exprNativeType(e.operand, env);
      if (e.operator === '&' && inner) return { kind: 'pointer', to: inner } as any;
      if (e.operator === '*' && inner && inner.kind === 'pointer') return (inner as any).to;
      return inner;
    }
    case 'BinaryOp': {
      const l = exprNativeType(e.left, env);
      const r = exprNativeType(e.right, env);
      if (['==', '!=', '<', '>', '<=', '>=', '&&', '||'].includes(e.operator)) {
        return { kind: 'cnum', name: 'i32', isFloat: false, isUnsigned: false, bits: 32 } as any;
      }
      if (l && l.kind === 'pointer') return l;
      return numericResultType(l, r);
    }
    case 'Member': {
      const objT = exprNativeType(e.object, env);
      if (!objT) return null;
      if (e.computed) {
        const idxT = exprNativeType(e.property, env);
        if (objT.kind === 'pointer') return (objT as any).to;
        if (objT.kind === 'fixed-array') return (objT as any).elementType;
        return idxT;
      }
      const st = structOfType(objT, env.ctx);
      if (st) {
        const f = st.fields.find(x => x.name === e.property || x.cname === e.property);
        return f ? f.type : null;
      }
      return null;
    }
    case 'Call':
    case 'FunctionCall': {
      const callee = e.callee;
      if (callee?.type === 'Identifier') {
        const ext = env.ctx.externFns.get(callee.name);
        if (ext) return ext.returnType || null;
        const nf = env.ctx.nativeFns.get(callee.name);
        if (nf) return nf.returnType || null;
        if (callee.name === 'c_alloc') return { kind: 'pointer', to: { kind: 'primitive', name: 'void' } } as any;
        if (callee.name === 'toInt') return { kind: 'cnum', name: 'i64', isFloat: false, isUnsigned: false, bits: 64 } as any;
        if (callee.name === 'toFloat') return { kind: 'cnum', name: 'f64', isFloat: true, isUnsigned: false, bits: 64 } as any;
        return null;
      }
      if (callee?.type === 'Member') {
        const objT = exprNativeType(callee.object, env);
        const iface = interfaceOfType(objT, env.ctx);
        if (iface) {
          const m = iface.allMethods.get(callee.property);
          if (m) return m.returnType || null;
        }
        const st = structOfType(objT, env.ctx);
        if (st) {
          const f = st.fields.find(x => x.name === callee.property);
          if (f && f.type.kind === 'function') return (f.type as any).returnType;
        }
      }
      return null;
    }
    case 'StructLiteral': {
      const st = env.ctx.structs.get(e.typeName);
      return st ? { kind: 'generic', name: st.name } as any : null;
    }
    case 'ArrayLiteral': {
      return null;
    }
    default:
      return null;
  }
}

function structOfType(t: TypeNode | null, ctx: CNativeContext): CNativeStruct | undefined {
  if (!t) return undefined;
  if (t.kind === 'pointer') return structOfType((t as any).to, ctx);
  if (t.kind === 'generic' || t.kind === 'named') return ctx.structs.get((t as any).name);
  return undefined;
}

function interfaceOfType(t: TypeNode | null, ctx: CNativeContext): CNativeInterface | undefined {
  if (!t || t.kind !== 'pointer') return undefined;
  const inner = (t as any).to;
  if (!inner || (inner.kind !== 'generic' && inner.kind !== 'named')) return undefined;
  return ctx.interfaces.get(inner.name);
}

function cExprNative(expr: ExpressionNode | undefined | null, env: FnEnv, _expected?: TypeNode | null): string {
  if (!expr) return '0';
  const e = expr as any;
  switch (e.type) {
    case 'NumberLiteral':
      return e.raw || String(e.value);
    case 'BooleanLiteral':
      return e.value ? '1' : '0';
    case 'NullLiteral':
      return 'NULL';
    case 'TextLiteral': {
      if (e.wide) return `L"${escapeCString(e.value)}"`;
      return `"${escapeCString(e.value)}"`;
    }
    case 'Identifier': {
      const v = lookupVar(env, e.name);
      if (v) return cLocalName(e.name);
      const ext = env.ctx.externFns.get(e.name);
      if (ext) return ext.linkName;
      const en = env.ctx.enums.get(e.name);
      if (en && en.members.length === 1) return en.members[0].cname;
      for (const candidate of env.ctx.enums.values()) {
        const m = candidate.byName.get(e.name);
        if (m) return m.cname;
      }
      return cLocalName(e.name);
    }
    case 'Unary': {
      const inner = cExprNative(e.operand, env);
      if (e.operator === '&') return `(&(${inner}))`;
      if (e.operator === '*') return `(*(${inner}))`;
      return `(${e.operator}(${inner}))`;
    }
    case 'BinaryOp':
      return `((${cExprNative(e.left, env)}) ${e.operator} (${cExprNative(e.right, env)}))`;
    case 'Cast': {
      const t = cTypeOf(e.typeExpr, env.ctx);
      if (!t) throw new CNativeError(`无法映射转换目标类型: ${typeNodeLabel(e.typeExpr)}`, e.line);
      return `((${t})(${cExprNative(e.expression, env)}))`;
    }
    case 'Sizeof': {
      const t = cTypeOf(e.typeExpr, env.ctx);
      if (t) return `sizeof(${t})`;
      const named = e.typeExpr?.name;
      return named ? `sizeof(${cLocalName(named)})` : '0';
    }
    case 'Offsetof': {
      const st = env.ctx.structs.get(e.typeName);
      if (!st) throw new CNativeError(`offsetof 的目标不是结构体/联合: ${e.typeName}`, e.line);
      const f = st.fields.find(x => x.name === e.field || x.cname === e.field);
      if (!f) throw new CNativeError(`offsetof 字段不存在: ${e.typeName}.${e.field}`, e.line);
      return `offsetof(${st.cname}, ${f.cname})`;
    }
    case 'Member': {
      const objT = exprNativeType(e.object, env);
      if (!e.computed && e.object?.type === 'Identifier') {
        const enumType = env.ctx.enums.get(e.object.name);
        if (enumType) {
          const member = enumType.byName.get(String(e.property));
          if (member) return member.cname;
        }
      }
      const obj = cExprNative(e.object, env);
      if (e.computed) return `(${obj})[${cExprNative(e.property, env)}]`;
      const st = structOfType(objT, env.ctx);
      let fieldName = String(e.property);
      if (st) {
        const f = st.fields.find(x => x.name === e.property);
        if (f) fieldName = f.cname;
      }
      const arrow = !!e.arrow || !!(objT && objT.kind === 'pointer');
      return arrow ? `(${obj})->${fieldName}` : `(${obj}).${fieldName}`;
    }
    case 'StructLiteral': {
      const st = env.ctx.structs.get(e.typeName);
      if (!st) throw new CNativeError(`未知结构体字面量: ${e.typeName}`, e.line);
      const parts: string[] = [];
      for (const f of e.fields) {
        const field = st.fields.find(x => x.name === f.name || x.cname === f.name);
        if (!field) throw new CNativeError(`结构体 ${st.name} 没有字段 ${f.name}`, e.line);
        parts.push(`.${field.cname} = ${cExprNative(f.value, env, field.type)}`);
      }
      return `(${st.cname}){ ${parts.join(', ')} }`;
    }
    case 'ArrayLiteral': {
      const elems = (e.elements || []).map((x: ExpressionNode) => cExprNative(x, env));
      return `{ ${elems.join(', ')} }`;
    }
    case 'Call':
    case 'FunctionCall':
      return cCallNative(e, env);
    case 'Assignment':
      throw new CNativeError('赋值表达式不能直接嵌套在原生表达式中，请拆成独立语句', e.line);
    default:
      throw new CNativeError(`原生上下文中暂不支持的表达式: ${e.type}`, e.line);
  }
}

function cCallNative(e: any, env: FnEnv): string {
  const callee = e.callee;
  const args: ExpressionNode[] = e.args || e.arguments || [];
  if (callee?.type === 'Identifier') {
    const name = callee.name;
    if (name === 'c_alloc') return `malloc((size_t)(${cExprNative(args[0], env)}))`;
    if (name === 'c_free') return `free(${cExprNative(args[0], env)})`;
    if (name === 'print') return cPrintNative(args, env);
    if (name === 'toInt') return `((long long)(${cExprNative(args[0], env)}))`;
    if (name === 'toFloat') return `((double)(${cExprNative(args[0], env)}))`;
    const mathFns = new Set(['sqrt', 'fabs', 'floor', 'ceil', 'sin', 'cos', 'tan', 'pow', 'exp', 'log']);
    if (mathFns.has(name)) {
      return `${name}(${args.map(a => cExprNative(a, env)).join(', ')})`;
    }
    const nf = env.ctx.nativeFns.get(name);
    if (nf) {
      return `${nf.cname}(${args.map((a, i) => cExprNative(a, env, nf.params[i]?.type)).join(', ')})`;
    }
    const ext = env.ctx.externFns.get(name);
    if (ext) {
      return `${ext.linkName}(${args.map((a, i) => cExprNative(a, env, ext.params[i]?.type)).join(', ')})`;
    }
    throw new CNativeError(`原生上下文中未知函数: ${name}`, e.line);
  }

  if (callee?.type === 'Member') {
    const methodName = typeof callee.property === 'string' ? callee.property : null;
    if (!methodName) throw new CNativeError('原生成员调用只能使用静态方法名', e.line);
    const objT = exprNativeType(callee.object, env);
    const iface = interfaceOfType(objT, env.ctx);
    if (iface) {
      const m = iface.allMethods.get(methodName);
      if (!m) throw new CNativeError(`接口 ${iface.name} 没有方法 ${methodName}`, e.line);
      const obj = cExprNative(callee.object, env);
      let access = `${obj}->lpVtbl`;
      if (m.vtablePath.length === 0) {
        access += `->${cFieldName(m.name)}`;
      } else {
        for (const seg of m.vtablePath) access += `->${seg}`;
        access += `.${cFieldName(m.name)}`;
      }
      const owner = env.ctx.interfaces.get(m.owner)!;
      const callArgs = [
        `(${owner.cname}*)(${obj})`,
        ...args.map((a, i) => cExprNative(a, env, m.params[i]?.type)),
      ].join(', ');
      return `${access}(${callArgs})`;
    }
    const st = structOfType(objT, env.ctx);
    if (st) {
      const field = st.fields.find(x => x.name === methodName || x.cname === methodName);
      if (field && field.type.kind === 'function') {
        const obj = cExprNative(callee.object, env);
        const arrow = !!(objT && objT.kind === 'pointer');
        const fieldAccess = arrow ? `(${obj})->${field.cname}` : `(${obj}).${field.cname}`;
        return `${fieldAccess}(${args.map(a => cExprNative(a, env)).join(', ')})`;
      }
    }
    throw new CNativeError(`原生上下文中无法解析成员调用: ${methodName}`, e.line);
  }

  throw new CNativeError('原生上下文只支持标识符或接口成员作为调用目标', e.line);
}

function cPrintNative(args: ExpressionNode[], env: FnEnv): string {
  if (args.length === 0) return 'printf("\\n")';
  const formats: string[] = [];
  const values: string[] = [];
  for (const a of args) {
    const t = exprNativeType(a, env);
    const ct = t ? cTypeOf(t, env.ctx) : null;
    if (ct === 'float' || ct === 'double') {
      formats.push('%g');
      values.push(`(double)(${cExprNative(a, env)})`);
    } else if (ct && ct.endsWith('*') && ct !== 'char*') {
      formats.push('%p');
      values.push(`(void*)(${cExprNative(a, env)})`);
    } else if (ct === 'char*') {
      formats.push('%s');
      values.push(cExprNative(a, env));
    } else {
      formats.push('%lld');
      values.push(`(long long)(${cExprNative(a, env)})`);
    }
  }
  return `printf("${formats.join(' ')}\\n", ${values.join(', ')})`;
}

function escapeCString(s: string): string {
  return String(s)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
}

function cStmtNative(stmt: StatementNode | undefined | null, env: FnEnv, indent: string): string {
  if (!stmt) return '';
  const s = stmt as any;
  switch (s.type) {
    case 'VarDecl': {
      const name = s.name;
      let type = s.typeExpr as TypeNode | undefined;
      if (!type && s.value) type = exprNativeType(s.value, env) || undefined;
      if (!type) throw new CNativeError(`原生局部变量 ${name} 需要显式类型标注`, s.line);
      env.vars.set(name, type);
      const decl = cDecl(type, cLocalName(name), env.ctx);
      if (!decl) throw new CNativeError(`无法映射局部变量 ${name} 的类型`, s.line);
      const value = s.value ? cExprNative(s.value, env, type) : null;
      return `${indent}${decl}${value ? ` = ${value}` : ' = {0}'};\n`;
    }
    case 'Action': {
      if (s.action === 'expr') {
        const target = s.target;
        if (target?.type === 'Assignment') {
          return `${indent}${cAssignNative(target, env)};\n`;
        }
        return `${indent}${cExprNative(target, env)};\n`;
      }
      return '';
    }
    case 'Return': {
      if (!s.value) return `${indent}return;\n`;
      return `${indent}return ${cExprNative(s.value, env)};\n`;
    }
    case 'If': {
      const cond = cExprNative(s.condition, env);
      let out = `${indent}if (${cond}) {\n`;
      out += cStmtsNative(s.thenBranch || [], env, indent + '  ');
      out += `${indent}}`;
      if (s.elseBranch && s.elseBranch.length) {
        out += ` else {\n${cStmtsNative(s.elseBranch, env, indent + '  ')}${indent}}`;
      }
      return out + '\n';
    }
    case 'While': {
      const cond = cExprNative(s.condition, env);
      return `${indent}while (${cond}) {\n${cStmtsNative(s.body || [], env, indent + '  ')}${indent}}\n`;
    }
    case 'Block':
      return `${indent}{\n${cStmtsNative(s.statements || [], env, indent + '  ')}${indent}}\n`;
    case 'Break':
      return `${indent}break;\n`;
    case 'Continue':
      return `${indent}continue;\n`;
    default:
      throw new CNativeError(`原生上下文暂不支持的语句: ${s.type}`, s.line);
  }
}

function cAssignNative(assign: any, env: FnEnv): string {
  const target = assign.target;
  const value = cExprNative(assign.value, env);
  if (target?.type === 'Identifier') {
    if (!env.vars.has(target.name)) {
      throw new CNativeError(`原生变量 ${target.name} 未声明，请先使用 let 并标注类型`, assign.line);
    }
    return `${cLocalName(target.name)} = ${value}`;
  }
  return `${cExprNative(target, env)} = ${value}`;
}

function cStmtsNative(stmts: StatementNode[], env: FnEnv, indent: string): string {
  return stmts.map(s => cStmtNative(s, env, indent)).join('');
}

export function emitNativeFunction(info: CNativeFunctionInfo, ctx: CNativeContext): { proto: string; def: string } {
  const env: FnEnv = { ctx, vars: new Map() };
  for (const p of info.params) env.vars.set(p.name, p.type);
  const params = info.params.length
    ? info.params.map(p => cDecl(p.type, p.cname, ctx) || `${p.ctype} ${p.cname}`).join(', ')
    : 'void';
  const proto = `${info.returnCtype} ${info.cname}(${params});`;
  const body = cStmtsNative(info.def.body || [], env, '  ');
  const def = `${info.returnCtype} ${info.cname}(${params}) {\n${body}}`;
  return { proto, def };
}
