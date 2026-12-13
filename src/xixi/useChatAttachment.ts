import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChatAttachment } from './types'
import { readChatAttachment } from './chatAttachments'
import { documentFormat } from './documentAttachment'
import { chatAttachmentBatchError } from './chatAttachmentLimits'
import type { ChatAttachmentBatchEntry, ChatAttachmentKind } from './chatAttachmentLimits'

function kindOfAttachment(attachment: ChatAttachment): ChatAttachmentKind {
  return attachment.kind === 'document' ? 'document' : 'image'
}

/** Mirrors readChatAttachment's own document sniffing so limits are checked first. */
function kindOfFile(file: File): ChatAttachmentKind {
  return documentFormat(file.name) || file.name.toLowerCase().endsWith('.doc') ? 'document' : 'image'
}

function batchEntries(attachments: readonly ChatAttachment[]): ChatAttachmentBatchEntry[] {
  return attachments.map(attachment => ({ kind: kindOfAttachment(attachment), size: attachment.size }))
}

/** File selection and dropping share batch validation and one owned read. */
export function useChatAttachment(disabled: boolean) {
  const [attachments, updateAttachments] = useState<ChatAttachment[]>([])
  const [error, setError] = useState('')
  const [reading, setReading] = useState(false)
  const [readingLabel, setReadingLabel] = useState('正在读取附件…')
  // Async continuations plan against this ref so a stale draft is never extended.
  const latest = useRef<ChatAttachment[]>([])
  const reader = useRef<AbortController | null>(null)
  const pending = useRef(false)
  const generation = useRef(0)
  const blocked = useRef(disabled)
  blocked.current = disabled
  /** Own the draft: any newer write cancels the read that predates it. */
  const invalidate = useCallback(() => {
    generation.current++
    reader.current?.abort(); reader.current = null
    pending.current = false
    setReading(false)
  }, [])
  useEffect(() => () => { generation.current++; pending.current = false; reader.current?.abort() }, [])
  const setAttachments = useCallback((value: ChatAttachment[]) => {
    invalidate()
    latest.current = value
    updateAttachments(value)
    setError('')
  }, [invalidate])
  const removeAttachment = useCallback((index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= latest.current.length) return
    invalidate()
    const next = latest.current.filter((_, position) => position !== index)
    latest.current = next
    updateAttachments(next)
  }, [invalidate])
  const cancelReading = useCallback(() => { invalidate() }, [invalidate])
  const selectFiles = useCallback(async (files: File[]) => {
    if (!files.length) return
    if (blocked.current) { setError('请等当前消息处理完，再添加附件'); return }
    // A running read owns the draft; a second selection must not cancel it.
    if (pending.current) { setError('正在读取附件，请稍候再添加'); return }
    // Reject an impossible composition before spending time on any file.
    const planned = [...batchEntries(latest.current), ...files.map(file => ({ kind: kindOfFile(file), size: file.size }))]
    const planError = chatAttachmentBatchError(planned)
    if (planError) { setError(planError); return }
    const request = ++generation.current
    reader.current?.abort()
    const controller = new AbortController()
    reader.current = controller
    pending.current = true
    setReading(true)
    setReadingLabel('正在读取附件…')
    setError('')
    try {
      // Read the whole batch before touching state: a message never grows half a batch.
      const batch: ChatAttachment[] = []
      for (const file of files) {
        if (request !== generation.current) return
        const item = await readChatAttachment(file, { signal: controller.signal, onProgress: title => { if (request === generation.current) setReadingLabel(title) } })
        if (request !== generation.current) return
        batch.push(item)
      }
      if (blocked.current) { setError('当前消息正在处理，请稍后重新添加附件'); return }
      const next = [...latest.current, ...batch]
      // The decoded files, not the declared ones, decide the final composition.
      const batchError = chatAttachmentBatchError(batchEntries(next))
      if (batchError) { setError(batchError); return }
      latest.current = next
      updateAttachments(next)
      setError('')
    } catch (reason) {
      if (request === generation.current) setError(reason instanceof Error ? reason.message : '附件读取失败，请重新选择')
    } finally {
      if (request === generation.current) { reader.current = null; pending.current = false; setReading(false) }
    }
  }, [])
  return { attachments, setAttachments, removeAttachment, cancelReading, selectFiles, error, reading, readingLabel, isReading: () => pending.current }
}
