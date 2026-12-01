// SeedLang Agent 运行时：基于 Interpreter 扩展的智能体运行环境，支持任务管理、记忆系统、工具调用、API 对接等

import { Interpreter, SeedValue } from '../core/interpreter';
import { CAP_UNHANDLED, CAPABILITIES, CapabilityHandler } from '../core/capabilities';
import { runChatLoop } from '../core/agent_chat';
import type { AgentChatOptions, AgentChatResult, AgentToolDefinition } from '../core/agent_chat';
import { parse } from '../core/parser';

export interface AgentConfig {
  name: string;
  role?: string;
  goal?: string;
}

export interface AgentRuntimeOptions extends Partial<AgentConfig> {
  /** 关闭 print 到 console 的镜像，测试用它保持输出干净 */
  mirrorPrintToConsole?: boolean;
  sourcePath?: string;
}

export interface Task {
  id: string;
  type: string;
  description: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'paused';
  priority: number;
  createdAt: number;
  updatedAt: number;
}

export class AgentRuntime extends Interpreter {
  private config: AgentConfig;
  private tasks: Map<string, Task> = new Map();
  private memory: Map<string, SeedValue> = new Map();
  private tools: Map<string, Function> = new Map();

  constructor(options: AgentRuntimeOptions = {}) {
    super({
      mirrorPrintToConsole: options.mirrorPrintToConsole,
      sourcePath: options.sourcePath
    });
    this.config = {
      name: options.name || 'SeedAgent',
      role: options.role || 'AI Assistant',
      goal: options.goal || 'Help users accomplish tasks efficiently'
    };
    this.setupAgentAPIs();
    this.setupCapabilityDefaults();
  }

  /**
   * 默认能力实现：保持 AgentRuntime 原有行为，但全部经过 handler 栈，
   * 因此宿主 push 一个同名 handler 就能整体替换（mock / 沙箱 / 审计）。
   */
  private setupCapabilityDefaults(): void {
    this.capabilityRegistry.push((name, args) => {
      switch (name) {
        case CAPABILITIES.fsRead:
          return this.defaultReadFile(String(args[0]));
        case CAPABILITIES.fsWrite:
          return this.defaultWriteFile(String(args[0]), String(args[1]));
        case CAPABILITIES.processExec:
          return this.defaultExecuteCommand(String(args[0]));
        case CAPABILITIES.netHttp:
          return this.defaultCallAPI(String(args[0]));
        default:
          return CAP_UNHANDLED;
      }
    });
  }

  private defaultReadFile(filePath: string): string {
    console.log(`[File Read] ${filePath}`);
    const fs = require('fs');
    try {
      return fs.readFileSync(filePath, 'utf-8');
    } catch (e) {
      throw new Error(`Failed to read file: ${filePath}`);
    }
  }

  private defaultWriteFile(filePath: string, content: string): boolean {
    const resolved = require('path').resolve(filePath);
    const cwd = process.cwd();
    if (!resolved.startsWith(cwd + require('path').sep) && resolved !== cwd) {
      console.log(`[File Write BLOCKED] ${filePath} (outside working directory)`);
      return false;
    }
    console.log(`[File Write] ${filePath}`);
    const fs = require('fs');
    fs.writeFileSync(resolved, content, 'utf-8');
    return true;
  }

  private defaultWriteFileBytes(filePath: string, bytes: Buffer): boolean {
    const resolved = require('path').resolve(filePath);
    const cwd = process.cwd();
    if (!resolved.startsWith(cwd + require('path').sep) && resolved !== cwd) {
      console.log(`[File Write BLOCKED] ${filePath} (outside working directory)`);
      return false;
    }
    console.log(`[File Write ${bytes.length} bytes] ${filePath}`);
    require('fs').writeFileSync(resolved, bytes);
    return true;
  }

  private defaultExecuteCommand(command: string): Record<string, unknown> {    const allowedCommands = /^(ls|dir|cat|type|echo|pwd|cd|whoami|date|uname|hostname|wc|head|tail|grep|find|sort|uniq|diff|curl|ping|node|python3?|java|gcc|g\+\+|rustc|cargo|npm|npx|yarn|pnpm|git|gh|docker)\b/i;
    if (!allowedCommands.test(command.trim())) {
      console.log(`[Execute Command BLOCKED] ${command}`);
      return { error: 'Command not in allowlist. Only common dev tools are permitted.', code: -1 };
    }
    console.log(`[Execute Command] ${command}`);
    const { execSync } = require('child_process');
    try {
      const output = execSync(command, { encoding: 'utf-8', timeout: 30000 });
      return { stdout: output, code: 0 };
    } catch (e: any) {
      return { stderr: e.stderr || '', code: e.status || 1 };
    }
  }

  private defaultCallAPI(url: string): Record<string, unknown> {
    console.log(`[API Call] GET ${url}`);
    return { url, status: 200 };
  }

  /** 执行能力；能力必须同步返回，未处理时抛错。 */
  private callCapability(name: string, args: unknown[]): SeedValue {
    return this.jsToSeed(this.capabilityRegistry.performOrThrow(name, args));
  }

  /**
   * 注册一个能力处理器。返回卸载函数。
   *
   * Agent 场景下把所有工具调用写成 `cap("tool.search", ...)`，
   * 运行时替换 handler 就能在真实调用 / mock / 只读沙箱之间切换。
   */
  useCapabilities(handler: CapabilityHandler): () => void {
    return this.capabilityRegistry.push(handler);
  }

  /** 为单个能力名注册实现；其他名字自动落到更低层的 handler。 */
  setCapability(name: string, impl: (...args: unknown[]) => unknown): () => void {
    return this.capabilityRegistry.push((requested, args) =>
      requested === name ? impl(...args) : CAP_UNHANDLED
    );
  }

  /**
   * 多轮工具调用闭环：请求 → 执行 tool_calls → 追加 tool 消息 → 再请求，
   * 直到模型给出最终回答或达到 maxRounds。
   *
   * 工具实现走 `tool.<name>` 能力路由（`setCapability(CAPABILITIES.tool('x'), ...)`），
   * LLM 请求复用 llmChat 的双路径（capability mock / 内置 HTTP）。
   */
  chatWithTools(
    url: string,
    messages: Array<Record<string, unknown>>,
    tools?: AgentToolDefinition[],
    options?: AgentChatOptions
  ): Promise<AgentChatResult> {
    return runChatLoop(this.capabilityRegistry, url, messages, tools, options);
  }

  private setupAgentAPIs(): void {
    const agentMethods = new Map<string, SeedValue>();

    agentMethods.set('config', {
      type: 'function',
      value: (configObj: SeedValue) => {
        if (configObj.properties) {
          const nameProp = configObj.properties.get('name');
          const roleProp = configObj.properties.get('role');
          const goalProp = configObj.properties.get('goal');
          if (nameProp) this.config.name = this.stringify(nameProp);
          if (roleProp) this.config.role = this.stringify(roleProp);
          if (goalProp) this.config.goal = this.stringify(goalProp);
          agentMethods.set('name', { type: 'string', value: this.config.name });
          agentMethods.set('role', { type: 'string', value: this.config.role });
          agentMethods.set('goal', { type: 'string', value: this.config.goal });
        }
        console.log(`[Agent Config] ${this.config.name}`);
        return { type: 'null', value: null };
      }
    });

    agentMethods.set('think', {
      type: 'function',
      value: (thought: SeedValue) => {
        const thoughtStr = this.stringify(thought);
        console.log(`[Think] ${thoughtStr}`);
        return { type: 'string', value: thoughtStr };
      }
    });

    // agent.chat(url, messages, tools?, options?) → Promise<AgentChatResult>
    // 与 JS 侧 chatWithTools 同一条闭环；种子代码用 await 取最终回答。
    agentMethods.set('chat', {
      type: 'function',
      value: (url: SeedValue, messages: SeedValue, tools?: SeedValue, options?: SeedValue) => {
        const urlStr = this.stringify(url);
        const messagesJs = this.seedToJs(messages);
        const toolsJs = tools ? this.seedToJs(tools) : null;
        const optionsJs = options ? this.seedToJs(options) : null;
        const promise = this.chatWithTools(
          urlStr,
          Array.isArray(messagesJs) ? (messagesJs as Array<Record<string, unknown>>) : [],
          Array.isArray(toolsJs) ? (toolsJs as AgentToolDefinition[]) : undefined,
          optionsJs && typeof optionsJs === 'object'
            ? (optionsJs as AgentChatOptions)
            : undefined
        ).then(result => this.jsToSeed(result));
        return { type: 'promise', value: promise };
      }
    });

    agentMethods.set('task', {
      type: 'function',
      value: (description: SeedValue, options?: SeedValue) => {
        const taskId = `task_${Date.now()}`;
        const task: Task = {
          id: taskId,
          type: 'general',
          description: this.stringify(description),
          status: 'pending',
          priority: options?.properties?.get('priority')?.value || 5,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        this.tasks.set(taskId, task);
        console.log(`[Task Created] ${taskId}: ${task.description}`);
        return { type: 'string', value: taskId };
      }
    });

    agentMethods.set('remember', {
      type: 'function',
      value: (key: SeedValue, value: SeedValue) => {
        const keyStr = this.stringify(key);
        this.memory.set(keyStr, value);
        console.log(`[Remember] ${keyStr} = ${this.stringify(value)}`);
        return value;
      }
    });

    agentMethods.set('recall', {
      type: 'function',
      value: (key: SeedValue) => {
        const keyStr = this.stringify(key);
        const value = this.memory.get(keyStr);
        if (value) {
          console.log(`[Recall] ${keyStr}`);
          return value;
        }
        return { type: 'null', value: null };
      }
    });

    agentMethods.set('useTool', {
      type: 'function',
      value: (toolName: SeedValue, params?: SeedValue) => {
        const name = this.stringify(toolName);
        const jsParams = params?.properties
          ? Object.fromEntries(
              [...params.properties.entries()].map(([key, value]) => [key, this.seedToJs(value)])
            )
          : {};

        // 与全局 useTool 同一套能力路由：宿主可整体替换工具实现
        const handled = this.capabilityRegistry.perform(CAPABILITIES.tool(name), [jsParams]);
        if (handled !== CAP_UNHANDLED) {
          if (handled instanceof Promise) {
            throw new Error(`Tool capability "${name}" must return synchronously`);
          }
          return this.jsToSeed({ success: true, data: handled });
        }

        console.log(`[Tool Use] ${name}`);
        return { type: 'object', value: null, properties: new Map([
          ['success', { type: 'boolean', value: true }],
          ['result', { type: 'string', value: `Executed ${name}` }]
        ])};
      }
    });

    agentMethods.set('callAPI', {
      type: 'function',
      value: (endpoint: SeedValue, method?: SeedValue) => {
        const url = this.stringify(endpoint);
        const httpMethod = method ? this.stringify(method) : 'GET';
        console.log(`[API Call] ${httpMethod} ${url}`);
        return { type: 'object', value: null, properties: new Map([
          ['status', { type: 'number', value: 200 }],
          ['data', { type: 'string', value: `Response from ${url}` }]
        ])};
      }
    });

    agentMethods.set('measurePerformance', {
      type: 'function',
      value: (name: SeedValue, callback: SeedValue) => {
        console.log(`[Performance] ${this.stringify(name)}`);
        if (callback.type === 'function') {
          callback.value();
        }
        return { type: 'null', value: null };
      }
    });

    agentMethods.set('logActivity', {
      type: 'function',
      value: (activity: SeedValue, _data?: SeedValue) => {
        console.log(`[Activity] ${this.stringify(activity)}`);
        return { type: 'null', value: null };
      }
    });

    agentMethods.set('message', {
      type: 'function',
      value: (target: SeedValue, content: SeedValue) => {
        console.log(`[Message to ${this.stringify(target)}] ${this.stringify(content)}`);
        return { type: 'null', value: null };
      }
    });

    agentMethods.set('saveState', {
      type: 'function',
      value: () => {
        console.log(`[State Saved]`);
        return { type: 'boolean', value: true };
      }
    });

    agentMethods.set('getState', {
      type: 'function',
      value: () => {
        return { type: 'object', value: null, properties: new Map([
          ['tasks', { type: 'number', value: this.tasks.size }],
          ['memories', { type: 'number', value: this.memory.size }]
        ])};
      }
    });

    agentMethods.set('name', { type: 'string', value: this.config.name });
    agentMethods.set('role', { type: 'string', value: this.config.role });
    agentMethods.set('goal', { type: 'string', value: this.config.goal });

    this.globals.define('agent', {
      type: 'object',
      value: null,
      properties: agentMethods
    });

    this.globals.define('task', {
      type: 'function',
      value: (description: SeedValue) => {
        const taskId = `task_${Date.now()}`;
        const task: Task = {
          id: taskId,
          type: 'general',
          description: this.stringify(description),
          status: 'pending',
          priority: 5,
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        this.tasks.set(taskId, task);
        console.log(`[Task Created] ${taskId}: ${task.description}`);
        return { type: 'string', value: taskId };
      }
    });

    this.globals.define('runTask', {
      type: 'function',
      value: async (taskId: SeedValue) => {
        const id = this.stringify(taskId);
        const task = this.tasks.get(id);
        if (!task) throw new Error(`Task not found: ${id}`);

        task.status = 'running';
        console.log(`[Task Running] ${id}`);
        await new Promise(resolve => setTimeout(resolve, 100));

        task.status = 'completed';
        task.updatedAt = Date.now();
        return { type: 'object', value: null, properties: new Map([
          ['id', { type: 'string', value: task.id }],
          ['status', { type: 'string', value: task.status }]
        ])};
      }
    });

    this.globals.define('listTasks', {
      type: 'function',
      value: () => {
        return { type: 'array', value: Array.from(this.tasks.values()).map(task => ({
          type: 'object',
          value: null,
          properties: new Map([
            ['id', { type: 'string', value: task.id }],
            ['description', { type: 'string', value: task.description }],
            ['status', { type: 'string', value: task.status }]
          ])
        }))};
      }
    });

    this.globals.define('think', {
      type: 'function',
      value: (thought: SeedValue) => {
        const thoughtStr = this.stringify(thought);
        console.log(`[Think] ${thoughtStr}`);
        return { type: 'string', value: thoughtStr };
      }
    });

    this.globals.define('remember', {
      type: 'function',
      value: (key: SeedValue, value: SeedValue) => {
        const keyStr = this.stringify(key);
        this.memory.set(keyStr, value);
        console.log(`[Remember] ${keyStr} = ${this.stringify(value)}`);
        return value;
      }
    });

    this.globals.define('recall', {
      type: 'function',
      value: (key: SeedValue) => {
        const keyStr = this.stringify(key);
        const value = this.memory.get(keyStr);
        if (value) {
          console.log(`[Recall] ${keyStr} = ${this.stringify(value)}`);
          return value;
        }
        return { type: 'null', value: null };
      }
    });

    this.globals.define('forget', {
      type: 'function',
      value: (key: SeedValue) => {
        const keyStr = this.stringify(key);
        const deleted = this.memory.delete(keyStr);
        if (deleted) console.log(`[Forget] ${keyStr}`);
        return { type: 'boolean', value: deleted };
      }
    });

    this.globals.define('listMemory', {
      type: 'function',
      value: () => {
        const entries = Array.from(this.memory.entries());
        const result = entries.map(([k, v]) => {
          return {
            type: 'object' as const,
            value: null,
            properties: new Map([
              ['key', { type: 'string', value: k }],
              ['value', v]
            ])
          };
        });
        return { type: 'array' as const, value: result };
      }
    });

    this.globals.define('useTool', {
      type: 'function',
      value: async (toolName: SeedValue, params?: SeedValue) => {
        const name = this.stringify(toolName);
        const jsParams = params?.properties
          ? Object.fromEntries(
              [...params.properties.entries()].map(([key, value]) => [key, this.seedToJs(value)])
            )
          : {};

        // 优先走能力栈：宿主可用 cap 拦截所有工具调用
        const handled = this.capabilityRegistry.perform(CAPABILITIES.tool(name), [jsParams]);
        if (handled !== CAP_UNHANDLED) {
          if (handled instanceof Promise) {
            throw new Error(`Tool capability "${name}" must return synchronously`);
          }
          return this.jsToSeed({ success: true, data: handled });
        }

        // 兼容旧的 registerTool 注册表
        const tool = this.tools.get(name);
        if (!tool) {
          throw new Error(`Tool not found: ${name}`);
        }

        console.log(`[Tool Use] ${name}`);
        const paramObj = params?.properties
          ? Object.fromEntries(params.properties.entries())
          : {};

        const result = await tool(paramObj);
        return { type: 'object', value: null, properties: new Map([
          ['success', { type: 'boolean', value: true }],
          ['data', result || { type: 'null', value: null }]
        ])};
      }
    });

    this.globals.define('registerTool', {
      type: 'function',
      value: (name: SeedValue, description: SeedValue, handler: SeedValue) => {
        const toolName = this.stringify(name);
        this.tools.set(toolName, handler.value);
        console.log(`[Tool Registered] ${toolName}: ${this.stringify(description)}`);
        return { type: 'boolean', value: true };
      }
    });

    this.globals.define('callAPI', {
      type: 'function',
      value: (endpoint: SeedValue) =>
        this.callCapability(CAPABILITIES.netHttp, [this.stringify(endpoint)])
    });

    this.globals.define('readFile', {
      type: 'function',
      value: (path: SeedValue) => this.callCapability(CAPABILITIES.fsRead, [this.stringify(path)])
    });

    this.globals.define('writeFile', {
      type: 'function',
      value: (path: SeedValue, content: SeedValue) =>
        this.callCapability(CAPABILITIES.fsWrite, [this.stringify(path), this.stringify(content)])
    });

    this.globals.define('readFileBytes', {
      type: 'function',
      value: (path: SeedValue) => {
        const buf: Buffer = require('fs').readFileSync(this.stringify(path));
        const out: SeedValue[] = new Array(buf.length);
        for (let i = 0; i < buf.length; i++) {
          out[i] = { type: 'number', value: buf[i] };
        }
        return { type: 'array', value: out };
      }
    });

    this.globals.define('writeFileBytes', {
      type: 'function',
      value: (path: SeedValue, bytes: SeedValue) => {
        const arr = (bytes.type === 'array' ? bytes.value : []) as SeedValue[];
        const buf = Buffer.allocUnsafe(arr.length);
        for (let i = 0; i < arr.length; i++) {
          buf[i] = Number(arr[i].value) & 0xff;
        }
        return { type: 'boolean', value: this.defaultWriteFileBytes(this.stringify(path), buf) };
      }
    });

    this.globals.define('executeCommand', {
      type: 'function',
      value: (command: SeedValue) =>
        this.callCapability(CAPABILITIES.processExec, [this.stringify(command)])
    });

    this.globals.define('logActivity', {
      type: 'function',
      value: (action: SeedValue) => {
        const actionStr = this.stringify(action);
        console.log(`[Activity Log] ${actionStr} - Agent: ${this.config.name}`);
        return { type: 'object', value: null, properties: new Map([
          ['action', { type: 'string', value: actionStr }],
          ['agent', { type: 'string', value: this.config.name }],
          ['timestamp', { type: 'number', value: Date.now() }]
        ])};
      }
    });

    this.globals.define('getState', {
      type: 'function',
      value: () => {
        return { type: 'object', value: null, properties: new Map([
          ['config', { type: 'object', value: null, properties: new Map([
            ['name', { type: 'string', value: this.config.name }],
            ['role', { type: 'string', value: this.config.role }]
          ])}],
          ['taskCount', { type: 'number', value: this.tasks.size }],
          ['memorySize', { type: 'number', value: this.memory.size }],
          ['toolCount', { type: 'number', value: this.tools.size }]
        ])};
      }
    });
  }

  runAgent(source: string): SeedValue[] {
    const program = parse(source);
    return this.interpret(program);
  }

  getConfig(): AgentConfig {
    return this.config;
  }

  getTasks(): Map<string, Task> {
    return this.tasks;
  }

  getMemory(): Map<string, SeedValue> {
    return this.memory;
  }

  getTools(): Map<string, Function> {
    return this.tools;
  }
}
