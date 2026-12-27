/**
 * Parses streamed AI / LLM SSE or WebSocket chunks from OpenAI, Anthropic, and Gemini
 * into assembled text deltas for live TTFT & token-throughput inspection.
 */

export interface LlmDelta {
  provider: 'openai' | 'anthropic' | 'gemini'
  text: string
  done?: boolean
}

export function extractLlmDelta(rawData: string): LlmDelta | null {
  const trimmed = rawData.trim()
  if (!trimmed) return null
  if (trimmed === '[DONE]') {
    return { provider: 'openai', text: '', done: true }
  }
  if (!trimmed.startsWith('{')) return null

  let obj: Record<string, unknown>
  try {
    obj = JSON.parse(trimmed) as Record<string, unknown>
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object') return null

  // 1. OpenAI Chat Completions: { choices: [{ delta: { content | reasoning_content }, finish_reason }] }
  if (Array.isArray(obj.choices) && obj.choices.length > 0) {
    const first = obj.choices[0] as {
      delta?: { content?: unknown; reasoning_content?: unknown }
      text?: unknown
      finish_reason?: unknown
    }
    if (first?.delta && typeof first.delta === 'object') {
      const piece =
        typeof first.delta.content === 'string' && first.delta.content
          ? first.delta.content
          : typeof first.delta.reasoning_content === 'string' && first.delta.reasoning_content
            ? first.delta.reasoning_content
            : ''
      const done = typeof first.finish_reason === 'string' && first.finish_reason.length > 0
      if (piece || done) return { provider: 'openai', text: piece, done }
    }
    if (typeof first?.text === 'string') {
      return { provider: 'openai', text: first.text, done: Boolean(first.finish_reason) }
    }
  }

  // 2. OpenAI Responses API: { type: 'response.output_text.delta', delta: '...' }
  if (obj.type === 'response.output_text.delta' && typeof obj.delta === 'string') {
    return { provider: 'openai', text: obj.delta }
  }
  if (obj.type === 'response.completed') {
    return { provider: 'openai', text: '', done: true }
  }

  // 3. Anthropic Messages SSE: { type: 'content_block_delta', delta: { type: 'text_delta', text: '...' } }
  if (obj.type === 'content_block_delta' && obj.delta && typeof obj.delta === 'object') {
    const d = obj.delta as { text?: unknown; thinking?: unknown; partial_json?: unknown }
    const piece =
      typeof d.text === 'string' && d.text
        ? d.text
        : typeof d.thinking === 'string' && d.thinking
          ? d.thinking
          : typeof d.partial_json === 'string' && d.partial_json
            ? d.partial_json
            : ''
    if (piece) return { provider: 'anthropic', text: piece }
  }
  if (obj.type === 'message_stop') {
    return { provider: 'anthropic', text: '', done: true }
  }

  // 4. Google Gemini SSE: { candidates: [{ content: { parts: [{ text: '...' }] }, finishReason }] }
  if (Array.isArray(obj.candidates) && obj.candidates.length > 0) {
    const cand = obj.candidates[0] as {
      content?: { parts?: { text?: unknown }[] }
      finishReason?: unknown
    }
    const parts = cand?.content?.parts
    if (Array.isArray(parts)) {
      const piece = parts
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('')
      const done = typeof cand.finishReason === 'string' && cand.finishReason.length > 0
      if (piece || done) return { provider: 'gemini', text: piece, done }
    }
  }

  return null
}
