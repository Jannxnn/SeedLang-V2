'use strict';
// VM 内置：llmChat(url, payload, options?)
//
// 与解释器 / Agent 共用 `dist/core/llm_chat.js` 的双路径：
//   1. 能力栈 mock 优先（同步值或 Promise 均可）
//   2. 未处理时回落内置 HTTP POST（OpenAI 兼容形状，含本地 Ollama）
//   3. 统一返回 `{ status, ok, body, json }`
//
// 能力名与同步前门 `cap("llm.chat", ...)` 共用 CAPABILITIES.llmChat。

const { llmChatRequest, streamLlmChatRequest } = require('../../../../dist/core/llm_chat.js');

function createLlmBuiltins(vmContext) {
    return {
        llmChat: async (args) => {
            const url = args[0];
            if (typeof url !== 'string') {
                throw new Error('llmChat(url, payload) 的 url 必须是字符串');
            }
            return llmChatRequest(
                vmContext.capabilityRegistry,
                url,
                args[1] ?? null,
                args[2] ?? null
            );
        },
        /** SSE 版本：额外返回 streamed / chunks（已拼接的增量数组）。 */
        llmChatStream: async (args) => {
            const url = args[0];
            if (typeof url !== 'string') {
                throw new Error('llmChatStream(url, payload) 的 url 必须是字符串');
            }
            return streamLlmChatRequest(
                vmContext.capabilityRegistry,
                url,
                args[1] ?? null,
                args[2] ?? null
            );
        }
    };
}

module.exports = {
    createLlmBuiltins
};
