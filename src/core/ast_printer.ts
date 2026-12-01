// SeedLang AST → 源码打印器
//
// 目标：把内存里的 AST（包括合并后的 AST）还原成能被 parser 再次接受的源码。
// 正确性不靠肉眼，靠 tools/ast-db.js 的 --print 往返校验：
//   parse(print(ast)) 的结构必须与 ast 一致（忽略行号/列号）。
//
// 语法细节一律以 src/core/parser.ts 为准；遇到未覆盖的节点类型直接抛错，
// 不做「猜一个大概的写法」——宁可报错，也不产生语义漂移的源码。

import {
  ExpressionNode,
  InterfaceDef,
  MatchCase,
  Pattern,
  ProgramNode,
  StatementNode,
  TypeNode
} from './ast';

export interface PrintOptions {
  indentSize?: number;
  /**
   * 语句级替换钩子：返回非 null 时用返回值替换该语句的打印结果。
   * 合并冲突标记就挂在这里——printer 本身不需要知道冲突概念。
   */
  replaceStatement?: (node: StatementNode, text: string, level: number) => string | null;
}

const PREC = {
  assignment: 1,
  conditional: 2,
  or: 3,
  and: 4,
  bitOr: 5,
  bitXor: 6,
  bitAnd: 7,
  equality: 8,
  comparison: 9,
  shift: 10,
  additive: 11,
  multiplicative: 12,
  unary: 13,
  postfix: 14,
  primary: 15
};

const BINARY_PREC: Record<string, number> = {
  '|': PREC.bitOr,
  '^': PREC.bitXor,
  '&': PREC.bitAnd,
  '==': PREC.equality,
  '!=': PREC.equality,
  '===': PREC.equality,
  '!==': PREC.equality,
  '<': PREC.comparison,
  '>': PREC.comparison,
  '<=': PREC.comparison,
  '>=': PREC.comparison,
  '<<': PREC.shift,
  '>>': PREC.shift,
  '>>>': PREC.shift,
  '+': PREC.additive,
  '-': PREC.additive,
  '*': PREC.multiplicative,
  '/': PREC.multiplicative,
  '%': PREC.multiplicative
};

const IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// 转义规则必须与 lexer 的 readString 保持一致（它只认 \0 而不认 \u0000）
function quote(value: string): string {
  let out = '"';
  for (const char of value) {
    switch (char) {
      case '\\':
        out += '\\\\';
        break;
      case '"':
        out += '\\"';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\t':
        out += '\\t';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\0':
        out += '\\0';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      default:
        out += char;
    }
  }
  return `${out}"`;
}

function propertyKey(key: string): string {
  return IDENTIFIER_RE.test(key) ? key : quote(key);
}

function indent(level: number, size: number): string {
  return ' '.repeat(Math.max(0, level) * size);
}

class AstPrinter {
  private readonly unit: number;
  private readonly replaceStatement?: PrintOptions['replaceStatement'];

  constructor(options: PrintOptions = {}) {
    this.unit = options.indentSize ?? 2;
    this.replaceStatement = options.replaceStatement;
  }

  printProgram(program: ProgramNode): string {
    const body = program.statements
      .map(statement => this.statement(statement, 0))
      .filter(text => text.length > 0)
      .join('\n');
    return body.length > 0 ? `${body}\n` : '';
  }

  private pad(level: number): string {
    return indent(level, this.unit);
  }

  private block(statements: StatementNode[], level: number): string {
    if (!statements || statements.length === 0) {
      return `{\n${this.pad(level)}}`;
    }
    const body = statements
      .map(statement => `${this.pad(level + 1)}${this.statement(statement, level + 1)}`)
      .join('\n');
    return `{\n${body}\n${this.pad(level)}}`;
  }

  statement(statement: StatementNode, level: number): string {
    const text = this.renderStatement(statement, level);
    return this.replaceStatement ? this.replaceStatement(statement, text, level) ?? text : text;
  }

  private renderStatement(statement: StatementNode, level: number): string {
    const node = statement as unknown as Record<string, any>;
    switch (node.type) {
      case 'Action':
        if (node.action !== 'expr') {
          throw new Error(`ast_printer: 不支持的 Action 类型 "${node.action}"（第 ${node.line ?? '?'} 行）`);
        }
        return this.expression(node.target, 0, level);

      case 'Block':
        return this.block(node.statements ?? [], level);

      case 'VarDecl':
        return node.value === undefined
          ? `let ${node.name}`
          : `let ${node.name} = ${this.expression(node.value, PREC.assignment, level)}`;

      case 'FunctionDef':
        return this.functionDef(node, level, false);

      case 'AsyncFunctionDef':
        return `async fn ${node.name}(${node.params.join(' ')}) ${this.block(node.body, level)}`;

      case 'CoroutineDef':
        return `coro ${node.name}(${node.params.join(' ')}) ${this.block(node.body, level)}`;

      case 'MacroDef':
        return `macro ${node.name}(${node.params.join(' ')}) ${this.block(node.body, level)}`;

      case 'ProcMacroDef':
        return `proc_macro ${node.name}(${node.params.join(' ')}) ${this.block(node.body, level)}`;

      case 'Return':
        return node.value === undefined
          ? 'return'
          : `return ${this.expression(node.value, 0, level)}`;

      case 'Yield':
        return node.value === undefined
          ? 'yield'
          : `yield ${this.expression(node.value, 0, level)}`;

      case 'Break':
        return 'break';

      case 'Continue':
        return 'continue';

      case 'Throw':
        return `throw ${this.expression(node.value, 0, level)}`;

      case 'If':
        return this.ifStatement(node, level);

      case 'While':
        return `while ${this.expression(node.condition, 0, level)} ${this.block(node.body, level)}`;

      case 'For':
        return this.forStatement(node, level);

      case 'ForIn':
        return `for ${node.variable} in ${this.expression(node.iterable, 0, level)} ${this.block(
          node.body,
          level
        )}`;

      case 'Question':
        return this.questionStatement(node, level);

      case 'Try': {
        let text = `try ${this.block(node.body, level)}`;
        if (node.catchClause) {
          const param = node.catchClause.param ? ` (${node.catchClause.param})` : '';
          text += ` catch${param} ${this.block(node.catchClause.body, level)}`;
        }
        if (node.finallyBlock) {
          text += ` finally ${this.block(node.finallyBlock, level)}`;
        }
        return text;
      }

      case 'Switch':
        return this.switchStatement(node, level);

      case 'Import': {
        let text = `import ${quote(node.module)}`;
        if (node.alias) text += ` as ${node.alias}`;
        if (node.items && node.items.length > 0) text += ` { ${node.items.join(' ')} }`;
        return text;
      }

      case 'Export':
        return `export ${this.statement(node.declaration, level)}`;

      case 'ClassDef':
        return this.classDef(node, level);

      case 'InterfaceDef':
        return this.interfaceDef(node, level);

      case 'TypeAlias': {
        const generics = node.genericParams?.length ? `<${node.genericParams.join(' ')}>` : '';
        return `type ${node.name}${generics} = ${this.type(node.typeExpr)}`;
      }

      case 'WebDirective': {
        const args = [
          ...(node.args ?? []).map((arg: ExpressionNode) => this.expression(arg, 0, level)),
          ...((node.namedArgs ?? []) as Array<{ key: string; value: ExpressionNode }>).map(
            entry => `${entry.key} = ${this.expression(entry.value, 0, level)}`
          )
        ];
        return `@${node.namespace}.${node.name}(${args.join(' ')})`;
      }

      case 'WebDirectiveBlock': {
        const body = (node.directives as any[])
          .map(directive => `${this.pad(level + 1)}${this.statement(directive, level + 1)}`)
          .join('\n');
        return `@${node.namespace} {\n${body}\n${this.pad(level)}}`;
      }

      default:
        throw new Error(`ast_printer: 未实现语句类型 "${node.type}"（第 ${node.line ?? '?'} 行）`);
    }
  }

  private functionDef(node: any, level: number, isStatic: boolean = false): string {
    const keyword = isStatic ? 'fn static ' : 'fn ';
    const generics = node.genericParams?.length ? `<${node.genericParams.join(' ')}>` : '';
    const params = (node.params as string[])
      .map((name, index) => {
        const paramType = node.paramTypes?.[index] as TypeNode | undefined;
        return paramType ? `${name}: ${this.type(paramType)}` : name;
      })
      .join(' ');
    const returns = node.returnType ? `: ${this.type(node.returnType)}` : '';
    return `${keyword}${node.name}${generics}(${params})${returns} ${this.block(node.body, level)}`;
  }

  private ifStatement(node: any, level: number): string {
    const head = `if ${this.expression(node.condition, 0, level)} ${this.block(node.thenBranch, level)}`;
    const elseBranch = node.elseBranch as StatementNode[] | undefined;
    if (!elseBranch || elseBranch.length === 0) return head;
    if (elseBranch.length === 1 && (elseBranch[0] as any).type === 'If') {
      return `${head} else ${this.statement(elseBranch[0], level)}`;
    }
    return `${head} else ${this.block(elseBranch, level)}`;
  }

  private questionStatement(node: any, level: number): string {
    const condition = this.expression(node.condition, 0, level);
    const thenBranch = node.thenBranch as StatementNode[] | undefined;
    const elseBranch = node.elseBranch as StatementNode[] | undefined;
    let text = `? ${condition}`;
    if (thenBranch && thenBranch.length > 0) text += ` ${this.block(thenBranch, level)}`;
    if (elseBranch && elseBranch.length > 0) text += ` else ${this.block(elseBranch, level)}`;
    return text;
  }

  private forStatement(node: any, level: number): string {
    const init = node.init ? this.statement(node.init, level) : '';
    const condition = node.condition ? this.expression(node.condition, 0, level) : '';
    const update = node.update ? this.statement(node.update, level) : '';
    return `for (${init}; ${condition}; ${update}) ${this.block(node.body, level)}`;
  }

  private switchStatement(node: any, level: number): string {
    const lines: string[] = [];
    for (const clause of node.cases ?? []) {
      lines.push(`${this.pad(level + 1)}case ${this.expression(clause.value, 0, level + 1)}:`);
      for (const statement of clause.body as StatementNode[]) {
        lines.push(`${this.pad(level + 2)}${this.statement(statement, level + 2)}`);
      }
    }
    if (node.defaultCase) {
      lines.push(`${this.pad(level + 1)}default:`);
      for (const statement of node.defaultCase as StatementNode[]) {
        lines.push(`${this.pad(level + 2)}${this.statement(statement, level + 2)}`);
      }
    }
    return `switch (${this.expression(node.expression, 0, level)}) {\n${lines.join('\n')}\n${this.pad(level)}}`;
  }

  private classDef(node: any, level: number): string {
    const generics = node.genericParams?.length ? `<${node.genericParams.join(' ')}>` : '';
    const extendsClause = node.superClass ? ` extends ${node.superClass}` : '';
    const lines: string[] = [];

    for (const property of node.properties as Array<{ name: string; value?: ExpressionNode }>) {
      lines.push(
        property.value === undefined
          ? `${this.pad(level + 1)}${property.name}`
          : `${this.pad(level + 1)}${property.name} = ${this.expression(property.value, PREC.assignment, level + 1)}`
      );
    }
    for (const method of node.methods as any[]) {
      lines.push(`${this.pad(level + 1)}${this.functionDef(method, level + 1, Boolean(method.isStatic))}`);
    }

    return `class ${node.name}${generics}${extendsClause} {\n${lines.join('\n')}\n${this.pad(level)}}`;
  }

  private interfaceDef(node: any, level: number): string {
    const generics = node.genericParams?.length ? `<${node.genericParams.join(' ')}>` : '';
    const lines: string[] = [];
    for (const property of node.properties as Array<{ name: string; typeExpr: TypeNode }>) {
      lines.push(`${this.pad(level + 1)}${property.name}: ${this.type(property.typeExpr)}`);
    }
    for (const method of (node as InterfaceDef).methods as any[]) {
      lines.push(`${this.pad(level + 1)}${this.functionDef(method, level + 1, false)}`);
    }
    return `interface ${node.name}${generics} {\n${lines.join('\n')}\n${this.pad(level)}}`;
  }

  private expression(node: ExpressionNode, minPrec: number, level: number): string {
    const { text, prec } = this.expressionInfo(node, level);
    return prec < minPrec ? `(${text})` : text;
  }

  private expressionInfo(node: ExpressionNode, level: number): { text: string; prec: number } {
    const value = node as unknown as Record<string, any>;
    switch (value.type) {
      case 'TextLiteral':
        return { text: quote(String(value.value)), prec: PREC.primary };
      case 'NumberLiteral':
        return {
          text: typeof value.raw === 'string' && value.raw.length > 0 ? value.raw : String(value.value),
          prec: PREC.primary
        };
      case 'BooleanLiteral':
        return { text: value.value ? 'true' : 'false', prec: PREC.primary };
      case 'NullLiteral':
        return { text: 'null', prec: PREC.primary };
      case 'Identifier':
        return { text: value.name, prec: PREC.primary };
      case 'NounRef':
        return { text: `#n${value.index}`, prec: PREC.primary };

      case 'BinaryOp': {
        const prec = BINARY_PREC[value.operator] ?? PREC.additive;
        const left = this.expression(value.left, prec, level);
        const right = this.expression(value.right, prec + 1, level);
        return { text: `${left} ${value.operator} ${right}`, prec };
      }

      case 'Logical': {
        const prec = value.operator === 'or' ? PREC.or : PREC.and;
        const left = this.expression(value.left, prec, level);
        const right = this.expression(value.right, prec + 1, level);
        return { text: `${left} ${value.operator} ${right}`, prec };
      }

      case 'Unary': {
        const operand = this.expression(value.operand, PREC.unary, level);
        const separator =
          (value.operator === '-' && operand.startsWith('-')) ||
          (value.operator === '+' && operand.startsWith('+'))
            ? ' '
            : '';
        return { text: `${value.operator}${separator}${operand}`, prec: PREC.unary };
      }

      case 'Await':
        return { text: `await ${this.expression(value.expression, PREC.unary, level)}`, prec: PREC.unary };

      case 'Assignment': {
        const target = this.expression(value.target, PREC.postfix, level);
        if (typeof value.operator === 'string' && value.operator.endsWith('=')) {
          // 复合赋值在 AST 里存成 Assignment(target, BinaryOp(target, op, right), operator)
          const right = value.value?.right
            ? this.expression(value.value.right, PREC.assignment, level)
            : this.expression(value.value, PREC.assignment, level);
          return { text: `${target} ${value.operator} ${right}`, prec: PREC.assignment };
        }
        return {
          text: `${target} = ${this.expression(value.value, PREC.assignment, level)}`,
          prec: PREC.assignment
        };
      }

      case 'Conditional': {
        const condition = this.expression(value.condition, PREC.or, level);
        const consequent = this.expression(value.consequent, PREC.assignment, level);
        const alternate = this.expression(value.alternate, PREC.conditional, level);
        return { text: `${condition} ? ${consequent} : ${alternate}`, prec: PREC.conditional };
      }

      case 'Member': {
        const object = this.expression(value.object, PREC.postfix, level);
        if (value.computed) {
          return {
            text: `${object}[${this.expression(value.property, 0, level)}]`,
            prec: PREC.postfix
          };
        }
        return { text: `${object}.${value.property}`, prec: PREC.postfix };
      }

      case 'Call': {
        const callee = this.expression(value.callee, PREC.postfix, level);
        const args = (value.args as ExpressionNode[])
          .map(arg => this.expression(arg, 0, level))
          .join(' ');
        return { text: `${callee}(${args})`, prec: PREC.postfix };
      }

      case 'GenericCall': {
        const callee = this.expression(value.callee, PREC.postfix, level);
        const typeArgs = (value.typeArgs as TypeNode[]).map(arg => this.type(arg)).join(' ');
        const args = (value.args as ExpressionNode[])
          .map(arg => this.expression(arg, 0, level))
          .join(' ');
        return { text: `${callee}<${typeArgs}>(${args})`, prec: PREC.postfix };
      }

      case 'SuperCallExpression': {
        const args = (value.args as ExpressionNode[])
          .map(arg => this.expression(arg, 0, level))
          .join(' ');
        return {
          text: value.method === 'init' ? `super(${args})` : `super.${value.method}(${args})`,
          prec: PREC.postfix
        };
      }

      case 'MacroCall': {
        const args = (value.args as ExpressionNode[])
          .map(arg => this.expression(arg, 0, level))
          .join(' ');
        return { text: `${value.name}!(${args})`, prec: PREC.postfix };
      }

      case 'NewExpression': {
        const args = (value.args as ExpressionNode[])
          .map(arg => this.expression(arg, 0, level))
          .join(' ');
        return { text: `new ${value.className}(${args})`, prec: PREC.postfix };
      }

      case 'ArrayLiteral': {
        const elements = (value.elements as ExpressionNode[])
          .map(element => this.expression(element, 0, level))
          .join(' ');
        return { text: `[${elements}]`, prec: PREC.primary };
      }

      case 'ObjectLiteral': {
        const entries = (value.entries ?? []) as Array<Record<string, any>>;
        if (entries.length === 0) {
          const properties = value.properties as Map<string, ExpressionNode> | undefined;
          const fallback = properties
            ? [...properties.entries()].map(
                ([key, item]) => `${propertyKey(key)}: ${this.expression(item, 0, level)}`
              )
            : [];
          return { text: `{ ${fallback.join(' ')} }`, prec: PREC.primary };
        }
        const parts = entries.map(entry => {
          if (entry.kind === 'spread') return `...${this.expression(entry.value, 0, level)}`;
          if (entry.kind === 'computed') {
            return `[${this.expression(entry.key, 0, level)}]: ${this.expression(entry.value, 0, level)}`;
          }
          return `${propertyKey(entry.key)}: ${this.expression(entry.value, 0, level)}`;
        });
        return { text: `{ ${parts.join(' ')} }`, prec: PREC.primary };
      }

      case 'ArrowFunction': {
        const params = (value.params as string[]).join(' ');
        const body =
          value.body?.type === 'Block'
            ? this.block(value.body.statements ?? [], level)
            : this.expression(value.body, PREC.assignment, level);
        return { text: `(${params}) => ${body}`, prec: PREC.assignment };
      }

      case 'YieldExpr':
        return {
          text: value.value === undefined ? 'yield' : `yield ${this.expression(value.value, 0, level)}`,
          prec: PREC.unary
        };

      case 'Block':
        return { text: this.block(value.statements ?? [], level), prec: PREC.primary };

      case 'Match':
        return { text: this.matchExpression(value, level), prec: PREC.primary };

      case 'FunctionDef':
        // `fn(a b) { ... }` 匿名函数字面量：parser 产出 ArrowFunction，这里只做兜底
        return {
          text: `${this.functionDef(value, level, false)}`,
          prec: PREC.primary
        };

      default:
        throw new Error(`ast_printer: 未实现表达式类型 "${value.type}"（第 ${value.line ?? '?'} 行）`);
    }
  }

  private matchExpression(node: any, level: number): string {
    const subjectType = node.expression?.type;
    const needsParens =
      subjectType !== 'Identifier' &&
      subjectType !== 'NumberLiteral' &&
      subjectType !== 'TextLiteral' &&
      subjectType !== 'BooleanLiteral' &&
      subjectType !== 'NullLiteral' &&
      subjectType !== 'ArrayLiteral' &&
      subjectType !== 'ObjectLiteral';
    const subject = needsParens
      ? `(${this.expression(node.expression, 0, level)})`
      : this.expression(node.expression, 0, level);

    const cases = (node.cases as MatchCase[])
      .map(matchCase => {
        const guard = matchCase.guard ? ` if ${this.expression(matchCase.guard, 0, level + 1)}` : '';
        const body = this.block(matchCase.body, level + 1);
        return `${this.pad(level + 1)}${this.pattern(matchCase.pattern)}${guard} => ${body}`;
      })
      .join('\n');

    return `match ${subject} {\n${cases}\n${this.pad(level)}}`;
  }

  private pattern(pattern: Pattern): string {
    const value = pattern as unknown as Record<string, any>;
    switch (value.kind) {
      case 'literal':
        return typeof value.value === 'string' ? quote(value.value) : String(value.value);
      case 'identifier':
        return value.name;
      case 'wildcard':
        return '_';
      case 'or':
        return (value.patterns as Pattern[]).map(item => this.pattern(item)).join(' | ');
      case 'range':
        return `${value.start}..${value.end}`;
      case 'array': {
        const elements = (value.elements as Pattern[]).map(item => this.pattern(item));
        // parser 把 rest 存成标识符字符串；类型定义里写的是区间对象，这里两种都兼容
        if (typeof value.rest === 'string') elements.push(`...${value.rest}`);
        else if (value.rest) elements.push('...');
        return `[${elements.join(' ')}]`;
      }
      case 'object': {
        const parts = (value.properties as Array<{ key: string; pattern: Pattern; default?: ExpressionNode }>).map(
          property => {
            const nested = this.pattern(property.pattern);
            const key = propertyKey(property.key);
            const core = nested === property.key ? key : `${key}: ${nested}`;
            return property.default === undefined
              ? core
              : `${core} = ${this.expression(property.default, 0, 0)}`;
          }
        );
        if (value.rest) parts.push(`...${value.rest}`);
        return `{ ${parts.join(' ')} }`;
      }
      case 'type': {
        const nested = value.pattern ? this.pattern(value.pattern) : '';
        const name = value.typeName;
        return nested && nested !== '_' ? `${nested} is ${name}` : `_ is ${name}`;
      }
      default:
        throw new Error(`ast_printer: 未实现模式类型 "${value.kind}"`);
    }
  }

  type(typeNode: TypeNode): string {
    const value = typeNode as unknown as Record<string, any>;
    switch (value.kind) {
      case 'primitive':
        return value.name;
      case 'generic':
        return value.name;
      case 'named': {
        const args = (value.typeArgs as TypeNode[] | undefined)?.map(arg => this.type(arg)) ?? [];
        return args.length > 0 ? `${value.name}<${args.join(' ')}>` : value.name;
      }
      case 'array':
        return `${this.type(value.elementType)}[]`;
      case 'union':
        return (value.types as TypeNode[]).map(item => this.type(item)).join(' | ');
      case 'object': {
        const properties = value.properties as Map<string, TypeNode>;
        const parts = [...properties.entries()].map(([key, item]) => `${propertyKey(key)}: ${this.type(item)}`);
        return `{ ${parts.join(' ')} }`;
      }
      case 'function': {
        const params = (value.params as TypeNode[]).map(item => this.type(item)).join(' ');
        return `(${params}) -> ${this.type(value.returnType)}`;
      }
      default:
        throw new Error(`ast_printer: 未实现类型节点 "${value.kind}"`);
    }
  }
}

export function printProgram(program: ProgramNode, options?: PrintOptions): string {
  return new AstPrinter(options).printProgram(program);
}

export function printType(typeNode: TypeNode, options?: PrintOptions): string {
  return new AstPrinter(options).type(typeNode);
}

/** 打印单条语句（用于合并冲突里展示某一侧的语句） */
export function printStatement(statement: StatementNode, level: number = 0, options?: PrintOptions): string {
  return new AstPrinter(options).statement(statement, level);
}

export function printIndent(level: number, options?: PrintOptions): string {
  return indent(level, options?.indentSize ?? 2);
}
