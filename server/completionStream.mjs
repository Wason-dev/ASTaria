// OpenAI-compatible SSE decoding. Tool arguments are accumulated privately and
// are never executable until both a finish reason and the stream terminator arrive.
export async function readCompletionStream(response, { maxBytes, onDelta, onProgress }) {
  const reader = response.body.getReader(), decoder = new TextDecoder()
  const message = { role: 'assistant', content: '' }, calls = new Map()
  let pending = '', data = [], bytes = 0, ended = false, finishReason = null, usage
  let rawContent = '', rawOffset = 0, thinkingMarkup = false, protocolText = false
  let lastProgress = 0, hasOutput = false
  const snapshot = () => ({ choices: [{ index: 0, message: { ...message,
    ...(calls.size ? { tool_calls: [...calls.values()] } : {}) }, finish_reason: finishReason }], ...(usage ? { usage } : {}) })
  const progress = (force = false) => {
    if (!onProgress || !hasOutput && !usage || !force && Date.now() - lastProgress < 500) return
    lastProgress = Date.now()
    try { onProgress(snapshot()) } catch { /* Optional telemetry cannot interrupt decoding. */ }
  }
  const emitVisible = value => {
    if (!value) return
    message.content += value
    if (/(?:DSML|<\|(?:tool|function)|<｜(?:tool|function))/iu.test(message.content)) protocolText = true
    if (!protocolText) onDelta?.({ type: 'content', delta: value })
  }
  const emitReasoning = value => {
    if (!value) return
    message.reasoning_content = (message.reasoning_content ?? '') + value
    onDelta?.({ type: 'reasoning', delta: value })
  }
  const tagPrefix = (value, tags) => tags.some(tag => tag.startsWith(value.toLowerCase()))
  // Qwen/Ollama commonly places thinking in <think>...</think> inside the
  // ordinary content stream. Keep the tags private and expose their body via
  // the same reasoning channel used by DeepSeek-compatible providers.
  const consumeContent = (delta, final = false) => {
    rawContent += delta
    const openTags = ['<think>', '<thinking>'], closeTags = ['</think>', '</thinking>']
    let cursor = rawOffset
    while (cursor < rawContent.length) {
      if (thinkingMarkup) {
        const lower = rawContent.toLowerCase()
        const matches = closeTags.map(tag => lower.indexOf(tag, cursor)).filter(index => index >= 0)
        const close = matches.length ? Math.min(...matches) : -1
        if (close < 0) {
          const suffix = rawContent.slice(cursor)
          const possibleTag = suffix.slice(Math.max(0, suffix.lastIndexOf('<')))
          const safeEnd = final || !tagPrefix(possibleTag, closeTags)
            ? rawContent.length : rawContent.length - Math.min(9, suffix.length)
          if (safeEnd > cursor) emitReasoning(rawContent.slice(cursor, safeEnd))
          rawOffset = safeEnd
          return
        }
        emitReasoning(rawContent.slice(cursor, close))
        cursor = close + closeTags.find(tag => lower.startsWith(tag, close)).length
        thinkingMarkup = false
        continue
      }
      const lower = rawContent.toLowerCase()
      const matches = openTags.map(tag => lower.indexOf(tag, cursor)).filter(index => index >= 0)
      const open = matches.length ? Math.min(...matches) : -1
      if (open >= 0) {
        emitVisible(rawContent.slice(cursor, open))
        cursor = open + openTags.find(tag => lower.startsWith(tag, open)).length
        thinkingMarkup = true
        continue
      }
      if (final) { emitVisible(rawContent.slice(cursor)); rawOffset = rawContent.length; return }
      const lastOpen = rawContent.lastIndexOf('<')
      const suffix = lastOpen >= cursor ? rawContent.slice(lastOpen) : ''
      const safeEnd = lastOpen >= cursor && tagPrefix(suffix, openTags) ? lastOpen : rawContent.length
      if (safeEnd > cursor) emitVisible(rawContent.slice(cursor, safeEnd))
      rawOffset = safeEnd
      return
    }
    rawOffset = cursor
  }
  const emitContent = (final = false) => consumeContent('', final)
  const event = () => {
    if (!data.length) return
    const raw = data.join('\n'); data = []
    if (raw === '[DONE]') { ended = true; return }
    if (ended) return
    const chunk = JSON.parse(raw)
    if (chunk.error) throw new Error('UPSTREAM_STREAM_ERROR')
    if (chunk.usage) usage = chunk.usage
    const choice = chunk.choices?.find(item => item.index === 0 || item.index === undefined)
    if (!choice) { if (chunk.usage) progress(true); return }
    const delta = choice.delta ?? {}
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content
      : typeof delta.reasoning === 'string' ? delta.reasoning
        : typeof delta.thinking === 'string' ? delta.thinking : ''
    if (reasoning || delta.content || delta.tool_calls?.length) hasOutput = true
    // A terminal reason closes this choice. In particular, a later chunk must
    // never upgrade a truncated `length` result into executable `tool_calls`.
    // Usage-only frames (with no choice) remain valid after termination.
    if (finishReason && (Object.keys(delta).length || choice.finish_reason)) throw new Error('AFTER_CHOICE_FINISH')
    if (reasoning) emitReasoning(reasoning)
    if (typeof delta.content === 'string') consumeContent(delta.content)
    for (const part of delta.tool_calls ?? []) {
      if (!Number.isInteger(part.index) || part.index < 0 || part.index > 63) throw new Error('INVALID_TOOL_INDEX')
      const call = calls.get(part.index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } }
      if (part.id !== undefined && typeof part.id !== 'string') throw new Error('INVALID_TOOL_ID')
      if (part.function !== undefined && (!part.function || typeof part.function !== 'object' || Array.isArray(part.function))) throw new Error('INVALID_TOOL_FUNCTION')
      for (const key of ['name', 'arguments']) {
        if (part.function?.[key] !== undefined && typeof part.function[key] !== 'string') throw new Error('INVALID_TOOL_FUNCTION_FIELD')
      }
      if (part.id) call.id += part.id
      if (part.type !== undefined && part.type !== 'function') throw new Error('INVALID_TOOL_TYPE')
      if (part.function?.name) call.function.name += part.function.name
      if (part.function?.arguments) call.function.arguments += part.function.arguments
      calls.set(part.index, call)
    }
    if (choice.finish_reason) finishReason = choice.finish_reason
    progress(Boolean(chunk.usage))
  }
  const line = value => {
    if (value === '') event()
    else if (value.startsWith('data:')) data.push(value.slice(5).replace(/^ /u, ''))
  }
  try {
    while (!ended) {
      const { value, done } = await reader.read()
      if (done) { pending += decoder.decode(); break }
      bytes += value.byteLength
      if (bytes > maxBytes) throw new Error('RESPONSE_LIMIT')
      pending += decoder.decode(value, { stream: true })
      let newline
      while (!ended && (newline = pending.indexOf('\n')) >= 0) {
        line(pending.slice(0, newline).replace(/\r$/u, ''))
        pending = pending.slice(newline + 1)
      }
    }
    if (!ended) {
      if (pending) line(pending.replace(/\r$/u, ''))
      event()
    }
    if (!ended || !finishReason) throw new Error('INCOMPLETE_STREAM')
    if (calls.size) message.tool_calls = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)
    if (finishReason === 'stop' && !calls.size) emitContent(true)
    return { choices: [{ index: 0, message, finish_reason: finishReason }], ...(usage ? { usage } : {}) }
  } finally { progress(true); await reader.cancel().catch(() => {}) }
}

/** Normalize non-streaming local responses and provider-specific reasoning keys. */
export function normalizeReasoningMessage(message) {
  if (!message || typeof message !== 'object') return message
  const next = { ...message }
  const aliases = [message.reasoning_content, message.reasoning, message.thinking].filter(value => typeof value === 'string' && value)
  let content = typeof message.content === 'string' ? message.content : ''
  let embedded = ''
  content = content.replace(/<(?:think|thinking)>([\s\S]*?)(?:<\/(?:think|thinking)>|$)/giu, (_match, value) => { embedded += value; return '' })
  if (aliases.length || embedded) next.reasoning_content = [...aliases, embedded].join('')
  if (typeof message.content === 'string') next.content = content
  delete next.reasoning
  delete next.thinking
  return next
}
