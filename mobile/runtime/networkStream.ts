export type NativeNetworkEvent = { type: 'headers'; status: number; headers: Record<string, string> }
  | { type: 'chunk'; data: string } | { type: 'end' } | { type: 'error'; error?: string }
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** Preserve byte boundaries until the provider's TextDecoder consumes the stream. */
export function streamedNativeResponse(start: (emit: (event: NativeNetworkEvent) => void) => void,
  cancel: () => void, signal?: AbortSignal | null): Promise<Response> {
  return new Promise((resolve, reject) => {
    let controller: ReadableStreamDefaultController<Uint8Array>, headed = false, ended = false, bytes = 0
    const cleanup = () => signal?.removeEventListener('abort', abort)
    const fail = (error: Error) => {
      if (ended) return
      ended = true; cleanup(); cancel()
      if (headed) controller.error(error); else reject(error)
    }
    const abort = () => fail(new DOMException('已取消模型请求', 'AbortError'))
    const stream = new ReadableStream<Uint8Array>({ start(c) { controller = c }, cancel() { if (!ended) { ended = true; cleanup(); cancel() } } })
    const emit = (event: NativeNetworkEvent) => {
      if (ended) return
      try {
        if (event.type === 'headers') {
          if (headed || !Number.isInteger(event.status) || event.status < 200 || event.status > 599) throw new Error('模型响应格式不正确')
          if (event.status >= 300 && event.status < 400) throw new Error('模型服务重定向被拒绝')
          // These statuses cannot have a Response body.
          const response = new Response([204, 205, 304].includes(event.status) ? null : stream, { status: event.status, headers: event.headers })
          headed = true; resolve(response)
        } else if (event.type === 'chunk') {
          if (!headed || event.data.length > Math.ceil(MAX_RESPONSE_BYTES / 3) * 4) throw new Error('模型响应过大或顺序不正确')
          const binary = atob(event.data)
          bytes += binary.length
          if (bytes > MAX_RESPONSE_BYTES) throw new Error('模型回复内容过多，请重试')
          controller.enqueue(Uint8Array.from(binary, char => char.charCodeAt(0)))
        } else if (event.type === 'end') {
          if (!headed) throw new Error('模型没有返回响应头')
          ended = true; cleanup(); controller.close()
        } else fail(new Error(event.error || '模型连接中断，请重试'))
      } catch (error) { fail(error instanceof Error ? error : new Error('模型响应格式不正确')) }
    }
    if (signal?.aborted) { abort(); return }
    signal?.addEventListener('abort', abort, { once: true })
    try { start(emit) } catch (error) { fail(error instanceof Error ? error : new Error('模型连接失败')) }
  })
}
