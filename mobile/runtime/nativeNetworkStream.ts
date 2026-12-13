import { Capacitor, registerPlugin } from '@capacitor/core'
import { assertNativeNetworkRequest } from './network'
import type { NetworkInput } from './network'
import type { NativeNetworkEvent } from './networkStream'

const streaming = registerPlugin<{
  request(input: NetworkInput & { id: string }, callback: (event: NativeNetworkEvent | null, error?: { message?: string }) => void): Promise<string>
  cancel(input: { id: string }): Promise<void>
}>('ASTariaNetwork')

/** The returned promise resolves at the end, but chunks are forwarded immediately. */
export async function nativeStreamRequest(input: NetworkInput, emit: (event: NativeNetworkEvent) => void, signal: AbortSignal) {
  assertNativeNetworkRequest(input)
  if (!Capacitor.isPluginAvailable('ASTariaNetwork')) throw new Error('请更新 App 以启用实时模型回复')
  const id = crypto.randomUUID()
  await new Promise<void>((resolve, reject) => {
    let done = false
    const abort = () => { if (done) return; done = true; signal.removeEventListener('abort', abort); void streaming.cancel({ id }).catch(() => {}); reject(new DOMException('已取消', 'AbortError')) }
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true })
    void streaming.request({ ...input, id }, (event, error) => {
      if (done) return
      if (error || !event) { done = true; signal.removeEventListener('abort', abort); reject(new Error('模型连接暂不可用')); return }
      emit(event)
      if (event.type === 'end' || event.type === 'error') { done = true; signal.removeEventListener('abort', abort); resolve() }
    }).then(() => { if (signal.aborted) void streaming.cancel({ id }).catch(() => {}) }).catch(() => {
      if (!done) { done = true; signal.removeEventListener('abort', abort); reject(new Error('模型连接暂不可用')) }
    })
  })
}
