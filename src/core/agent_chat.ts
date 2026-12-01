// Agent 多轮工具调用闭环
//
// 一次对话 = 若干轮「请求 → 执行 tool_calls → 追加 tool 消息 → 再请求」，
// 直到模型给出不带 tool_calls 的最终回答或达到 maxRounds。
//
// 工具执行走能力栈：`tool.<name>`，因此宿主既可以注册真实实现，也可以在测试里
// 用 mock 整体替换。请求复用 `llm_chat.ts` 的双路径（capability mock / 内置 HTTP）。

import { CAPABILITIES, CAP_UNHANDLED } from './capabilities';
import type { CapabilityRegistry } from './capabilities';
import { llmChatRequest } from './llm_chat';
import type { LlmResponse } from './llm_chat';

export interface AgentToolDefinition {
  type?: string;
  function?: { name: string; description?: string; parameters?: unknown };
  /** 扁平写法也接受：{ name, description, parameters } */
  name?: string;
  description?: string;
  parameters?: unknown;
}

export interface AgentToolCallRecord {
  id: string;
  name: string;
  args: unknown;
  result?: unknown;
  error?: string;
}

export interface AgentChatRound {
  round: number;
  response: LlmResponse;
  toolCalls: AgentToolCallRecord[];
}

export interface AgentChatOptions {
  /** 最多几轮（含最终回答轮），默认 5 */
  maxRounds?: number;
  /** 透传给 HTTP 请求的 headers（也作为 llmChat options） */
  headers?: Record<string, string>;
  /** 方便直接指定模型；不传则由调用方把 model 放进 messages/payload */
  model?: string;
}

export interface AgentChatResult {
  /** 完整对话（含追加的 assistant / tool 消息） */
  messages: Array<Record<string, unknown>>;
  final: { role: 'assistant'; content: string; message: Record<string, unknown> } | null;
  rounds: AgentChatRound[];
  stopped: 'final' | 'maxRounds' | 'error';
  error?: string;
}

function normalizeTools(tools?: AgentToolDefinition[]): unknown[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map(tool => {
    if (tool && typeof tool === 'object' && tool.function && typeof tool.function.name === 'string') {
      return tool;
    }
    return {
      type: 'function',
      function: {
        name: typeof tool.name === 'string' ? tool.name : '',
        description: tool.description ?? '',
        parameters: tool.parameters ?? { type: 'object', properties: {} }
      }
    };
  });
}

function parseToolArguments(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw ?? {};
  const text = raw.trim();
  if (text === '') return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { __raw: text };
  }
}

async function executeTool(
  registry: CapabilityRegistry | null,
  name: string,
  args: unknown
): Promise<unknown> {
  if (!registry || typeof registry.perform !== 'function') {
    throw new Error(`工具 "${name}" 没有可用的能力注册表`);
  }
  const handled = registry.perform(CAPABILITIES.tool(name), [args]);
  if (handled === CAP_UNHANDLED) {
    throw new Error(`工具 "${name}" 没有处理器（capability: tool.${name}）`);
  }
  return handled instanceof Promise ? await handled : handled;
}

/**
 * 跑一次多轮工具调用闭环。
 *
 * `messages` 不会被原地修改；返回值里的 `messages` 是包含追加消息的完整副本。
 */
export async function runChatLoop(
  registry: CapabilityRegistry | null,
  url: string,
  messages: Array<Record<string, unknown>>,
  tools?: AgentToolDefinition[],
  options: AgentChatOptions = {}
): Promise<AgentChatResult> {
  const maxRounds = Number.isFinite(options.maxRounds) && (options.maxRounds as number) > 0
    ? Math.floor(options.maxRounds as number)
    : 5;
  const transcript: Array<Record<string, unknown>> = messages.map(message => ({ ...message }));
  const normalizedTools = normalizeTools(tools);
  const requestOptions = options.headers ? { headers: options.headers } : undefined;
  const rounds: AgentChatRound[] = [];

  for (let round = 1; round <= maxRounds; round++) {
    const payload: Record<string, unknown> = { messages: transcript };
    if (normalizedTools) payload.tools = normalizedTools;
    if (options.model) payload.model = options.model;

    const response = await llmChatRequest(registry, url, payload, requestOptions);
    const json = response.json as Record<string, any> | null;
    const message = json && Array.isArray(json.choices) && json.choices[0]
      ? json.choices[0].message
      : null;

    if (!message || typeof message !== 'object') {
      return {
        messages: transcript,
        final: null,
        rounds,
        stopped: 'error',
        error: response.ok
          ? 'LLM 响应缺少 choices[0].message'
          : `LLM 请求失败: HTTP ${response.status} ${response.body}`.trim()
      };
    }

    transcript.push({ role: 'assistant', ...message });
    const rawCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (rawCalls.length === 0) {
      const content = typeof message.content === 'string' ? message.content : '';
      return {
        messages: transcript,
        final: { role: 'assistant', content, message },
        rounds,
        stopped: 'final'
      };
    }

    const records: AgentToolCallRecord[] = [];
    for (let index = 0; index < rawCalls.length; index++) {
      const call = rawCalls[index] as Record<string, any>;
      const id = typeof call.id === 'string' && call.id ? call.id : `call_${round}_${index}`;
      const fn = call.function && typeof call.function === 'object' ? call.function : null;
      const name = fn && typeof fn.name === 'string' ? fn.name : '';
      const args = parseToolArguments(fn ? fn.arguments : undefined);

      const record: AgentToolCallRecord = { id, name, args };
      try {
        const result = await executeTool(registry, name, args);
        record.result = result;
        transcript.push({
          role: 'tool',
          tool_call_id: id,
          content: typeof result === 'string' ? result : JSON.stringify(result ?? null)
        });
      } catch (error) {
        record.error = error instanceof Error ? error.message : String(error);
        transcript.push({
          role: 'tool',
          tool_call_id: id,
          content: JSON.stringify({ error: record.error })
        });
      }
      records.push(record);
    }
    rounds.push({ round, response, toolCalls: records });
  }

  return { messages: transcript, final: null, rounds, stopped: 'maxRounds' };
}
