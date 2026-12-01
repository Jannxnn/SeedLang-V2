// LLM 请求公共层（解释器 / VM / AgentRuntime 共用）
//
// 双路径语义与解释器 `setupAiBuiltins` 一致：
//   1. 先用 `perform`（非抛错版）探测能力栈，handler 可以是同步值或 Promise
//   2. 未处理时回落到内置 HTTP POST（OpenAI 兼容形状，含本地 Ollama）
//   3. 两种路径统一返回 `{ status, ok, body, json }`，调用方只有一种读法

import { CAPABILITIES, CAP_UNHANDLED } from './capabilities';
import type { CapabilityRegistry } from './capabilities';

export interface LlmResponse {
  status: number;
  ok: boolean;
  body: string;
  json: unknown;
}

export interface LlmStreamResponse extends LlmResponse {
  /** true 表示走的是 SSE 流（服务端忽略 stream 时为 false，但内容仍可用） */
  streamed: boolean;
  /** 按到达顺序累积的 content 增量 */
  chunks: string[];
}

/** 能力栈 mock 的返回统一包装成与 HTTP 路径相同的形状；完整响应原样透传。 */
export function normalizeLlmResult(result: unknown): LlmResponse {
  if (
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    'status' in result &&
    'json' in result
  ) {
    // 完整响应原样透传（handler 可自行模拟非 200 / 非字符串 body）
    return result as LlmResponse;
  }
  return {
    status: 200,
    ok: true,
    body: result === undefined ? '' : JSON.stringify(result),
    json: result ?? null
  };
}

/**
 * 请求一次 LLM 响应。
 *
 * `payload` / `options` 是普通 JS 值（调用方负责从各自的值模型转换）。
 * 能力 handler 返回 Promise 时会 await，未注册 handler 时走真实 HTTP。
 */
export async function llmChatRequest(
  registry: CapabilityRegistry | null,
  url: string,
  payload: unknown,
  options?: unknown
): Promise<LlmResponse> {
  if (registry && typeof registry.perform === 'function') {
    const handled = registry.perform(CAPABILITIES.llmChat, [url, payload, options ?? null]);
    if (handled !== CAP_UNHANDLED) {
      return normalizeLlmResult(handled instanceof Promise ? await handled : handled);
    }
  }

  const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const optionHeaders =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>).headers
      : null;
  if (optionHeaders && typeof optionHeaders === 'object') {
    for (const [key, value] of Object.entries(optionHeaders as Record<string, unknown>)) {
      headers[key] = String(value);
    }
  }

  const response = await fetch(url, { method: 'POST', headers, body });
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text) as unknown;
  } catch {
    json = null;
  }
  return { status: response.status, ok: response.ok, body: text, json };
}

/** 从 OpenAI 兼容的 chunk / message 里取 content（delta 优先）。 */
function contentOf(json: unknown): string {
  const choice = (json as { choices?: Array<Record<string, any>> } | null)?.choices?.[0];
  if (!choice) return '';
  const delta = choice.delta as Record<string, unknown> | undefined;
  if (delta && typeof delta.content === 'string') return delta.content;
  const message = choice.message as Record<string, unknown> | undefined;
  if (message && typeof message.content === 'string') return message.content;
  return '';
}

function buildStreamJson(chunks: string[], fallback: unknown): unknown {
  if (chunks.length === 0) return fallback ?? null;
  return { choices: [{ message: { role: 'assistant', content: chunks.join('') } }] };
}

/**
 * 流式请求（SSE）：按 `data: {...}` 行解析，累积 `delta.content`。
 *
 * 返回形状与 `llmChatRequest` 一致，额外带 `streamed` / `chunks`；
 * 服务端不支持流（content-type 不是 event-stream）时退化为普通 JSON，
 * `chunks` 里是整段 content，调用方不需要分叉。
 */
export async function streamLlmChatRequest(
  registry: CapabilityRegistry | null,
  url: string,
  payload: unknown,
  options?: unknown,
  onChunk?: (delta: string) => void
): Promise<LlmStreamResponse> {
  if (registry && typeof registry.perform === 'function') {
    const handled = registry.perform(CAPABILITIES.llmChat, [url, payload, options ?? null]);
    if (handled !== CAP_UNHANDLED) {
      const base = normalizeLlmResult(handled instanceof Promise ? await handled : handled);
      const content = contentOf(base.json);
      const chunks = content ? [content] : [];
      if (content && onChunk) onChunk(content);
      return { ...base, streamed: true, chunks };
    }
  }

  const requestPayload =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), stream: true }
      : payload;
  const body =
    typeof requestPayload === 'string' ? requestPayload : JSON.stringify(requestPayload ?? null);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream'
  };
  const optionHeaders =
    options && typeof options === 'object' && !Array.isArray(options)
      ? (options as Record<string, unknown>).headers
      : null;
  if (optionHeaders && typeof optionHeaders === 'object') {
    for (const [key, value] of Object.entries(optionHeaders as Record<string, unknown>)) {
      headers[key] = String(value);
    }
  }

  const response = await fetch(url, { method: 'POST', headers, body });
  const contentType = response.headers.get('content-type') ?? '';
  if (!response.ok) {
    const text = await response.text();
    return { status: response.status, ok: false, body: text, json: null, streamed: true, chunks: [] };
  }

  if (!contentType.includes('text/event-stream') || !response.body) {
    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text) as unknown;
    } catch {
      json = null;
    }
    const content = contentOf(json);
    if (content && onChunk) onChunk(content);
    return {
      status: response.status,
      ok: response.ok,
      body: text,
      json,
      streamed: false,
      chunks: content ? [content] : []
    };
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let buffer = '';
  let bodyText = '';
  let lastJson: unknown = null;

  const consumeEvent = (event: string): void => {
    for (const line of event.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const data = trimmed.slice('data:'.length).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const parsed = JSON.parse(data) as unknown;
        lastJson = parsed;
        const delta = contentOf(parsed);
        if (delta) {
          chunks.push(delta);
          if (onChunk) onChunk(delta);
        }
      } catch {
        // 心跳 / 非 JSON 行忽略
      }
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const text = decoder.decode(value, { stream: true });
    bodyText += text;
    buffer += text;
    let boundary = buffer.indexOf('\n\n');
    while (boundary >= 0) {
      consumeEvent(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf('\n\n');
    }
  }
  if (buffer.trim()) consumeEvent(buffer);

  return {
    status: response.status,
    ok: response.ok,
    body: bodyText,
    json: buildStreamJson(chunks, lastJson),
    streamed: true,
    chunks
  };
}
