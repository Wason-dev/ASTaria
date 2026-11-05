import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import * as React from 'react'
import { chatApi, localApi } from './api'
import type { ChatAttachment, ChatMessage, ChatStreamDraft, ConversationState, ConversationSummary, LocalStatus, Operation, SavedReasoning } from './types'
import type { ResponsePhase } from '../prototype/responseEffects'
import { mergeConversation, mergeOperationReceipt, completedChatRequests } from './conversationTimeline'
import { advanceChatStream, restoreChatReasoning, streamHasVisibleProgress } from './stream'
import { sameSnapshot } from '../stores/sameSnapshot.ts'
import { startVisiblePolling } from '../stores/visiblePolling.ts'
import { isReceiptEstimateRequest } from './receiptTaskSettings'
import { pendingChatRequests, requestRecord } from './pendingChatRequest'
import type { PendingChatContext, PendingChatRequest, PendingChatRequestStore } from './pendingChatRequest'

export type XixiContext = PendingChatContext
type PendingMessage = PendingChatRequest
type OutgoingMessage = PendingMessage & { delivery: 'sending' | 'failed' }
const SELECTED_KEY = 'astaria-xixi-conversation-v1'
const MODEL_NOT_CONNECTED = '先在设置里连接 API 或本地模型，写下的内容会留在这里'

function selectedConversation() { try { return sessionStorage.getItem(SELECTED_KEY) || null } catch { return null } }
function sameAttachments(left: ChatAttachment[] | undefined, right: ChatAttachment[] | undefined) {
  return JSON.stringify(left ?? []) === JSON.stringify(right ?? [])
}

type DraftOwner = { text: string; attachments: ChatAttachment[]; revision: number; currentRevision: { current: number }; instance: object; version: object; clear?: () => void }
// One window can unmount and reopen a focus composer while a request is being
// reconciled. Its completion must reach the current owner of that draft key.
const draftOwners = new Map<string, DraftOwner>()
export function useChatDraftCompletion(key: string, text: string, attachments: ChatAttachment[], currentRevision: { current: number }, clear: () => void) {
  const instance = useRef({})
  const latest = useRef({ key, text, attachments, revision: currentRevision.current, currentRevision, clear })
  latest.current = { key, text, attachments, revision: currentRevision.current, currentRevision, clear }
  const register = (capture = false) => {
    const value = latest.current
    const previous = draftOwners.get(value.key)
    const sameDraftAttachments = previous && (previous.attachments === value.attachments
      || (previous.attachments?.length === 0 && value.attachments?.length === 0))
    const unchanged = previous && previous.text === value.text && sameDraftAttachments
      && (previous.instance !== instance.current || previous.revision === value.revision)
    if (!unchanged && !capture) { draftOwners.delete(value.key); return undefined }
    const owner = { ...value, instance: instance.current, version: unchanged ? previous.version : {} }
    draftOwners.set(value.key, owner)
    return owner
  }
  React.useLayoutEffect(() => {
    register()
    return () => {
      const owner = draftOwners.get(key)
      if (owner?.instance === instance.current) {
        if (latest.current.key === key && owner.currentRevision.current !== owner.revision) draftOwners.delete(key)
        else owner.clear = undefined
      }
    }
  })
  return () => {
    const { version, text: sent } = register(true)!, storageKey = latest.current.key
    return () => {
      const owner = draftOwners.get(storageKey)
      if (!owner || owner.version !== version) return
      // Input handlers advance this ref synchronously, including when React
      // has not yet committed the changed text/attachment to the composer.
      if (owner.clear && owner.currentRevision.current !== owner.revision) { draftOwners.delete(storageKey); return }
      // Consume before notifying React: duplicate completion reads
      // and explicit retries must not clear a newly composed identical message.
      draftOwners.delete(storageKey)
      try {
        if (sessionStorage.getItem(storageKey) === sent) sessionStorage.removeItem(storageKey)
      } catch { /* The mounted composer can still clear its in-memory draft. */ }
      owner.clear?.()
    }
  }
}

export function useXixiConversation(onTasksChanged: () => void, onNotice: (message: string) => void, pendingStore: PendingChatRequestStore = pendingChatRequests) {
  const [conversation, setConversation] = useState<ConversationState | null>(null)
  const [outgoing, setOutgoing] = useState<OutgoingMessage[]>([])
  const [status, setStatus] = useState<LocalStatus | null>(null)
  const currentStatus = useRef<LocalStatus | null>(null)
  const statusRevision = useRef(0)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [error, setError] = useState('')
  const [waitingNotice, setWaitingNotice] = useState('')
  const [sending, setSending] = useState(false)
  const [preparingSend, setPreparingSend] = useState(false)
  const preparation = useRef<object | null>(null)
  const restorationRevision = useRef(0)
  const pendingRestoration = useRef<Promise<void>>(Promise.resolve())
  const [stream, setStream] = useState<ChatStreamDraft | null>(null)
  const [interruptedReasoning, setInterruptedReasoning] = useState<Record<string, ChatStreamDraft>>({})
  const [responsePhase, setResponsePhase] = useState<ResponsePhase>('idle')
  const activeTransport = useRef<{ requestId: string; controller: AbortController } | null>(null)
  const [changingTopic, setChangingTopic] = useState(false)
  const [topics, setTopics] = useState<ConversationSummary[]>([])
  const [topicsLoading, setTopicsLoading] = useState(false)
  const [topicsError, setTopicsError] = useState('')
  const [topicActionError, setTopicActionError] = useState('')
  const [olderLoading, setOlderLoading] = useState(false)
  const [olderError, setOlderError] = useState('')
  const [undoing, setUndoing] = useState<string | null>(null)
  const [retracting, setRetracting] = useState<string | null>(null)
  const mounted = useRef(true)
  const busy = useRef(false)
  const revision = useRef(0)
  const topicsRevision = useRef(0)
  const selectedId = useRef(selectedConversation())
  const readingOlder = useRef(false)
  const activeRequest = useRef<string | null>(null)
  const cancelledRequests = useRef(new Set<string>())
  const completedRequests = useRef(new Set<string>())
  const completionCallbacks = useRef(new Map<string, Set<() => void>>())
  const terminalCleanup = useRef(new Set<string>())
  const deliveryError = useRef<{ requestId: string; text: string } | null>(null)
  const retractInFlight = useRef(false)
  const changed = useRef(onTasksChanged)
  const notice = useRef(onNotice)
  changed.current = onTasksChanged
  notice.current = onNotice

  const acceptRetractions = useCallback((next: ConversationState) => {
    const withdrawn = new Set(next.messages.filter(item => item.retractedAt && item.requestId).map(item => item.requestId!))
    // A transport can disconnect just before the final reply is saved. Once
    // that reply arrives through refresh, its durable transcript owns the UI.
    const settled = completedChatRequests(next)
    for (const id of settled) {
      if (!completedRequests.current.has(id)) terminalCleanup.current.add(id)
      completedRequests.current.add(id)
      const callbacks = completionCallbacks.current.get(id)
      completionCallbacks.current.delete(id)
      callbacks?.forEach(complete => complete())
    }
    if (settled.size) {
      if (terminalCleanup.current.size) {
        const ids = [...terminalCleanup.current].filter(id => settled.has(id))
        void (pendingStore.removeConfirmed ? pendingStore.removeConfirmed(next.conversationId, ids) : pendingStore.remove(ids)).then(() => { ids.forEach(id => terminalCleanup.current.delete(id)) })
          .catch(() => { /* The next refresh retries durable cleanup. */ })
      }
      setOutgoing(items => {
        const retained = items.filter(item => !settled.has(item.requestId))
        return retained.length === items.length ? items : retained
      })
      const previousError = deliveryError.current
      if (previousError && settled.has(previousError.requestId)) {
        deliveryError.current = null
        setError(current => current === previousError.text ? '' : current)
      }
    }
    if (withdrawn.size || settled.size) setInterruptedReasoning(current => {
      const retained = Object.entries(current).filter(([id]) => !withdrawn.has(id) && !settled.has(id))
      return retained.length === Object.keys(current).length ? current : Object.fromEntries(retained)
    })
    if (!withdrawn.size) return
    for (const id of withdrawn) { cancelledRequests.current.add(id); completionCallbacks.current.delete(id) }
    if (activeTransport.current && withdrawn.has(activeTransport.current.requestId)) {
      activeTransport.current.controller.abort()
      activeTransport.current = null
      activeRequest.current = null
      busy.current = false
      setStream(null); setSending(false); setWaitingNotice(''); setResponsePhase('idle')
    }
    void (pendingStore.removeConfirmed ? pendingStore.removeConfirmed(next.conversationId, withdrawn) : pendingStore.remove(withdrawn)).catch(() => { /* A later refresh retries cleanup; the server also blocks retry. */ })
    setOutgoing(items => {
      const retained = items.filter(item => !withdrawn.has(item.requestId))
      return retained.length === items.length ? items : retained
    })
  }, [pendingStore])

  const refreshStatus = useCallback(async () => {
    const requestRevision = ++statusRevision.current
    try {
      const next = await localApi<LocalStatus>('/status')
      if (!mounted.current || requestRevision !== statusRevision.current) return
      currentStatus.current = next
      setStatus(current => sameSnapshot(current, next) ? current : next)
      if (next.configured) setError(previous => previous === MODEL_NOT_CONNECTED ? '' : previous)
    } catch {
      if (!mounted.current || requestRevision !== statusRevision.current) return
      currentStatus.current = null
      setStatus(null)
    }
  }, [])

  const refresh = useCallback(async () => {
    if (busy.current || retractInFlight.current) return
    const currentRevision = ++revision.current
    try {
      const id = selectedId.current
      const next = await localApi<ConversationState>(`/conversation${id ? `?id=${encodeURIComponent(id)}` : ''}`)
      if (!mounted.current || busy.current || revision.current !== currentRevision) return
      selectedId.current = next.conversationId
      try {
        if (sessionStorage.getItem(SELECTED_KEY) !== next.conversationId) sessionStorage.setItem(SELECTED_KEY, next.conversationId)
      } catch { /* Pending writes have a separate checked persistence step. */ }
      acceptRetractions(next)
      setConversation(current => mergeConversation(current, next))
      setLoadError('')
    } catch (reason) {
      if (mounted.current && revision.current === currentRevision) setLoadError(message(reason, '暂时无法读取对话，请重试'))
    } finally {
      if (mounted.current && revision.current === currentRevision) setLoading(false)
    }
  }, [acceptRetractions])

  useEffect(() => {
    mounted.current = true
    const currentRestoration = ++restorationRevision.current
    pendingRestoration.current = pendingStore.list().then(items => {
      if (!mounted.current || currentRestoration !== restorationRevision.current) return
      setOutgoing(current => {
        const known = new Set(current.map(item => item.requestId))
        return [...current, ...items.filter(item => !known.has(item.requestId) && !cancelledRequests.current.has(item.requestId) && !completedRequests.current.has(item.requestId)).map(item => ({ ...item, delivery: 'failed' as const }))]
      })
    }).catch(() => {
      if (mounted.current && currentRestoration === restorationRevision.current) setError('暂时无法读取本机发送记录，请保留原文后重试')
    })
    void refreshStatus()
    const stopPolling = startVisiblePolling(() => { void refresh() }, 5000)
    const visible = () => {
      if (document.visibilityState === 'visible') void refreshStatus()
    }
    document.addEventListener('visibilitychange', visible)
    return () => {
      mounted.current = false
      restorationRevision.current += 1
      preparation.current = null
      revision.current += 1
      statusRevision.current += 1
      stopPolling()
      activeTransport.current?.controller.abort()
      activeTransport.current = null
      activeRequest.current = null
      busy.current = false
      document.removeEventListener('visibilitychange', visible)
    }
  }, [refresh, refreshStatus, pendingStore])

  const send = useCallback(async (text: string, context: XixiContext | null, attachments?: ChatAttachment[], retryId?: string, onCompleted?: () => void) => {
    const content = text.trim()
    if ((!retryId && ((!content && !attachments?.length) || !context)) || busy.current || retractInFlight.current) return false
    if (!conversation) { setError('先连接本机服务，读取对话后再发给我'); return false }
    const preparing = {}
    preparation.current = preparing
    busy.current = true
    setPreparingSend(true)
    const stillPreparing = () => mounted.current && preparation.current === preparing && selectedId.current === conversation.conversationId
    let request: PendingMessage
    let retrying = false
    let prepared = false
    try {
      if (!currentStatus.current?.configured) {
        // A provider switch or a temporary status failure must not make a cached
        // "not configured" result block chat until the app is restarted.
        await refreshStatus()
        if (!stillPreparing()) return false
        if (!currentStatus.current?.configured) {
          setError(currentStatus.current ? MODEL_NOT_CONNECTED : '本机服务暂时无法连接，请稍后重试，写下的内容会留在这里')
          return false
        }
      }
      await pendingRestoration.current
      const pending = await pendingStore.list()
      if (!stillPreparing()) return false
      let previous = pending.find(item => !cancelledRequests.current.has(item.requestId) && !completedRequests.current.has(item.requestId) && item.conversationId === conversation.conversationId && (retryId ? item.requestId === retryId : item.text === content && sameAttachments(item.attachments, attachments) && item.context.page === context!.page && item.context.taskId === context!.taskId && item.context.wishId === context!.wishId && item.context.freeTimeGoalId === context!.freeTimeGoalId && item.context.date === context!.date && item.context.timezone === context!.timezone))
      if (retryId) {
        const entry = conversation.messages.find(item => item.role === 'user' && item.requestId === retryId)
        if (cancelledRequests.current.has(retryId) || completedRequests.current.has(retryId) || entry?.retractedAt || entry?.requestStatus === 'completed') return false
        if (!previous && entry?.requestStatus === 'failed') {
          try {
            previous = await pendingStore.find(conversation.conversationId, retryId) ?? undefined
            if (!previous) {
              // The server must return the original persisted input, never a
              // reconstruction from the currently selected page or transcript.
              const recovered = requestRecord(await localApi<PendingChatRequest>(`/conversation/retry?conversationId=${encodeURIComponent(conversation.conversationId)}&requestId=${encodeURIComponent(retryId)}`))
              if (recovered.requestId !== retryId || recovered.conversationId !== conversation.conversationId) throw new Error('原请求身份不匹配')
              previous = recovered
            }
          } catch (reason) {
            if (stillPreparing()) setError(message(reason, '暂时无法恢复原发送记录，请重新读取对话后重试'))
            return false
          }
        }
        if (!stillPreparing()) return false
        if (!previous) { setError('这条消息的发送记录已更新，请先重新读取对话'); return false }
      }
      request = previous ?? { requestId: crypto.randomUUID(), conversationId: conversation.conversationId, text: content, ...(attachments?.length ? { attachments } : {}), context: context!, createdAt: new Date().toISOString(), seq: Math.max(0, ...conversation.messages.map(item => item.seq), ...pending.filter(item => item.conversationId === conversation.conversationId).map(item => item.seq ?? 0)) + 1 }
      retrying = Boolean(previous)
      await pendingStore.save(request)
      if (!stillPreparing() || cancelledRequests.current.has(request.requestId)) return false
      if (onCompleted) {
        const callbacks = completionCallbacks.current.get(request.requestId) ?? new Set<() => void>()
        callbacks.add(onCompleted)
        completionCallbacks.current.set(request.requestId, callbacks)
      }
      prepared = true
    } catch {
      if (stillPreparing()) setError('暂时无法保存本机发送记录，输入还在，请重试')
      return false
    } finally {
      if (preparation.current === preparing) {
        preparation.current = null
        if (!prepared) busy.current = false
        if (mounted.current) setPreparingSend(false)
      }
    }
    busy.current = true
    activeRequest.current = request.requestId
    const transport = { requestId: request.requestId, controller: new AbortController() }
    activeTransport.current = transport
    const isCurrent = () => mounted.current && activeTransport.current === transport && !cancelledRequests.current.has(request.requestId) && selectedId.current === request.conversationId
    revision.current += 1
    setSending(true)
    let currentDraft: ChatStreamDraft = { requestId: request.requestId, conversationId: request.conversationId, round: -1, reasoningContent: '', content: '', phase: 'thinking' }
    const previousDraft = interruptedReasoning[request.requestId]
    if (retrying && previousDraft) currentDraft = restoreChatReasoning(currentDraft, { reasoningContent: previousDraft.reasoningContent, rounds: previousDraft.reasoningRounds })
    setStream(currentDraft)
    setResponsePhase('thinking')
    deliveryError.current = null
    setError('')
    setWaitingNotice('')
    setOutgoing(items => [...items.filter(item => item.requestId !== request.requestId), { ...request, delivery: 'sending' }])
    // Some isolated test environments stub `window` without timers; fall
    // back to the ambient setTimeout/clearTimeout so the guard stays safe.
    const scheduleTimeout: typeof globalThis = typeof window.setTimeout === 'function' ? window : globalThis
    const progressTimer = scheduleTimeout.setTimeout(() => {
      if (mounted.current && activeTransport.current === transport && !streamHasVisibleProgress(currentDraft)) {
        setWaitingNotice('析熙还在整理思路，当前消息已保留')
      }
    }, 30_000)
    try {
      const { requestId, conversationId, text: messageText, attachments: messageAttachments, context: messageContext } = request
      if (retrying) {
        // A retry begins after durable tool rounds; they are never replayed as
        // fresh deltas or erased when the next provider round starts.
        try {
          const saved = await localApi<SavedReasoning>(`/conversation/reasoning?conversationId=${encodeURIComponent(conversationId)}&requestId=${encodeURIComponent(requestId)}`)
          currentDraft = restoreChatReasoning(currentDraft, saved)
        } catch {
          const retained = interruptedReasoning[requestId]
          if (retained) currentDraft = restoreChatReasoning(currentDraft, { reasoningContent: retained.reasoningContent, rounds: retained.reasoningRounds })
        }
        if (!isCurrent()) return false
        setStream(currentDraft)
      }
      const result = await chatApi({ requestId, conversationId, text: messageText, ...(messageAttachments?.length ? { attachments: messageAttachments } : {}), context: messageContext }, event => {
        if (!isCurrent() || event.type === 'result' || event.type === 'error') return
        const nextDraft = advanceChatStream(currentDraft, event)
        if (nextDraft === currentDraft) return
        currentDraft = nextDraft
        if (streamHasVisibleProgress(nextDraft)) setWaitingNotice('')
        setStream(nextDraft)
        setResponsePhase(nextDraft.phase === 'replying' ? 'replying' : 'thinking')
      }, transport.controller.signal)
      if (!isCurrent()) return false
      setWaitingNotice('')
      if (result.requestId !== requestId || result.conversationId !== conversationId) throw new Error('回复与当前消息不一致，正在核对已保存的内容')
      setStream(null)
      setConversation(current => mergeConversation(current, result))
      acceptRetractions(result)
      if (cancelledRequests.current.has(request.requestId)) return false
      if (result.operations.length) changed.current()
      if (result.status === 'failed') {
        if (currentDraft.reasoningContent) setInterruptedReasoning(items => ({ ...items, [requestId]: currentDraft }))
        setResponsePhase('idle')
        setOutgoing(items => items.map(item => item.requestId === request.requestId ? { ...item, delivery: 'failed' } : item))
        const text = result.error || '刚才没有完成，原文还在，可以重试'
        deliveryError.current = { requestId, text }
        setError(text)
        return false
      }
      setInterruptedReasoning(items => Object.fromEntries(Object.entries(items).filter(([id]) => id !== requestId)))
      // Never discard the retry ID for a failed or uncertain turn. Completed
      // turns remain idempotent on the server if this cleanup is interrupted.
      try { await pendingStore.remove([request.requestId]) } catch { /* Retaining a completed ID is safe. */ }
      if (!isCurrent()) return false
      setOutgoing(items => items.filter(item => item.requestId !== request.requestId))
      const operations = result.operations.filter(operation => operation.requestId === result.requestId && !operation.undoneAt)
      if (operations.length) notice.current(operations.at(-1)!.summary)
      const companionAction = result.companionActions?.filter(item => item.requestId === result.requestId).at(-1)
      if (companionAction) { changed.current(); notice.current(companionAction.label) }
      return true
    } catch (reason) {
      if (isCurrent()) {
        setWaitingNotice('')
        if (currentDraft.reasoningContent) setInterruptedReasoning(items => ({ ...items, [request.requestId]: currentDraft }))
        setStream(null)
        setResponsePhase('idle')
        setOutgoing(items => items.map(item => item.requestId === request.requestId ? { ...item, delivery: 'failed' } : item))
        const text = message(reason, '暂时没有收到回复，原文还在，可以重试')
        deliveryError.current = { requestId: request.requestId, text }
        setError(text)
        // The connection can fail after a real write. Read durable messages and
        // receipts without resending the request or treating prose as a commit.
        try {
          const next = await localApi<ConversationState>(`/conversation?id=${encodeURIComponent(request.conversationId)}`)
          if (isCurrent()) {
            acceptRetractions(next)
            setConversation(current => mergeConversation(current, next))
            setLoadError('')
            changed.current()
            if (completedChatRequests(next).has(request.requestId)) {
              // The terminal SSE frame was lost, but SQLite confirms success.
              // Return success to the original composer so its submitted draft
              // is cleared normally; never replay the model or its writes.
              try { await pendingStore.remove([request.requestId]) } catch { /* Refresh retries cleanup. */ }
              return isCurrent()
            }
          }
        } catch {
          if (isCurrent()) setLoadError('暂时无法核对已保存的变更，连接恢复后会重新读取')
        }
      }
      return false
    } finally {
      scheduleTimeout.clearTimeout(progressTimer)
      if (activeTransport.current === transport) {
        activeTransport.current = null
        activeRequest.current = null
        busy.current = false
        if (mounted.current) { setSending(false); setStream(null); setWaitingNotice(''); setResponsePhase('idle') }
      }
    }
  }, [conversation, refreshStatus, acceptRetractions, interruptedReasoning, pendingStore])

  const retryMessage = useCallback(async (requestId: string) => {
    const request = outgoing.find(item => item.requestId === requestId)
    const saved = conversation?.messages.find(item => item.role === 'user' && item.requestId === requestId && item.requestStatus === 'failed' && !item.retractedAt)
    if ((!request || request.conversationId !== conversation?.conversationId) && !saved) return false
    return send('', null, undefined, requestId)
  }, [outgoing, conversation?.conversationId, send])

  const retractMessage = useCallback(async (entry: ChatMessage) => {
    if (retractInFlight.current || entry.role !== 'user' || entry.retractedAt || !conversation || (busy.current && !activeRequest.current)) return false
    const conversationId = conversation.conversationId
    retractInFlight.current = true
    revision.current += 1
    setRetracting(entry.id)
    setError('')
    try {
      const next = entry.id.startsWith('optimistic:')
        ? await localApi<ConversationState>('/messages/retract', { requestId: entry.requestId, conversationId })
        : await localApi<ConversationState>(`/messages/${encodeURIComponent(entry.id)}/retract`, {})
      if (!mounted.current) return false
      if (entry.requestId) {
        cancelledRequests.current.add(entry.requestId)
        completionCallbacks.current.delete(entry.requestId)
        try { await pendingStore.remove([entry.requestId]) } catch { /* The server also rejects retries of withdrawn turns. */ }
        if (!mounted.current) return false
        setOutgoing(items => items.filter(item => item.requestId !== entry.requestId))
        setInterruptedReasoning(items => Object.fromEntries(Object.entries(items).filter(([id]) => id !== entry.requestId)))
        if (activeRequest.current === entry.requestId) {
          activeTransport.current?.controller.abort(); activeTransport.current = null
          activeRequest.current = null; busy.current = false; setSending(false); setStream(null); setWaitingNotice(''); setResponsePhase('idle')
        }
      }
      if (selectedId.current === conversationId) setConversation(current => {
        const retained = current && { ...current, messages: current.messages.filter(item => !(item.role === 'assistant' && item.requestId && item.requestId === entry.requestId)) }
        return mergeConversation(retained, next)
      })
      return true
    } catch (reason) {
      if (mounted.current) setError(message(reason, '暂时没有撤回，消息仍在，可以重试'))
      return false
    } finally {
      retractInFlight.current = false
      if (mounted.current) setRetracting(null)
    }
  }, [conversation, pendingStore])

  const newTopic = useCallback(async () => {
    if (busy.current || retractInFlight.current) return false
    setStream(null); setResponsePhase('idle')
    busy.current = true
    revision.current += 1
    setChangingTopic(true)
    setError('')
    setTopicActionError('')
    try {
      const next = await localApi<ConversationState>('/conversations', {})
      if (mounted.current) {
        selectedId.current = next.conversationId
        try { sessionStorage.setItem(SELECTED_KEY, next.conversationId) } catch { /* Current selection remains in memory. */ }
        setConversation(next); setLoadError(''); setOlderError('')
        return true
      }
      return false
    } catch (reason) {
      if (mounted.current) setTopicActionError(message(reason, '暂时没能另开话题，请重试'))
      return false
    } finally {
      busy.current = false
      if (mounted.current) setChangingTopic(false)
    }
  }, [])

  const undo = useCallback(async (id: string) => {
    if (busy.current || retractInFlight.current) return
    busy.current = true
    const currentRevision = ++revision.current
    const conversationId = selectedId.current
    setUndoing(id)
    setError('')
    try {
      const operation = await localApi<Operation>(`/operations/${encodeURIComponent(id)}/undo`, {})
      if (!mounted.current) return
      setConversation(current => mergeOperationReceipt(current, operation))
      changed.current()
      notice.current(operation.undoLabel === '撤销创建与安排' ? '事项及其创建时的安排已一起撤销' : '刚才的变更已撤销')
      try {
        const next = await localApi<ConversationState>(`/conversation${conversationId ? `?id=${encodeURIComponent(conversationId)}` : ''}`)
        if (!mounted.current || revision.current !== currentRevision || selectedId.current !== conversationId) return
        acceptRetractions(next)
        setConversation(current => mergeConversation(current, next))
        setLoadError('')
      } catch (reason) {
        if (mounted.current && revision.current === currentRevision) setLoadError(message(reason, '变更已撤销，暂时无法重新读取对话'))
      }
    } catch (reason) {
      if (mounted.current) setError(message(reason, '暂时无法撤销，请重试'))
    } finally {
      busy.current = false
      if (mounted.current) setUndoing(null)
    }
  }, [acceptRetractions])

  const loadTopics = useCallback(async () => {
    const requestRevision = ++topicsRevision.current
    setTopicsLoading(true)
    setTopicsError('')
    try {
      const next = await localApi<ConversationSummary[]>('/conversations')
      if (mounted.current && topicsRevision.current === requestRevision) setTopics(next)
    } catch (reason) {
      if (mounted.current && topicsRevision.current === requestRevision) setTopicsError(message(reason, '暂时无法读取对话记录'))
    } finally {
      if (mounted.current && topicsRevision.current === requestRevision) setTopicsLoading(false)
    }
  }, [])

  const selectTopic = useCallback(async (id: string) => {
    if (busy.current || retractInFlight.current) return false
    setStream(null); setResponsePhase('idle')
    busy.current = true
    revision.current += 1
    setChangingTopic(true)
    setError('')
    setTopicActionError('')
    try {
      const next = await localApi<ConversationState>('/conversations/select', { id })
      if (!mounted.current) return false
      selectedId.current = next.conversationId
      try { sessionStorage.setItem(SELECTED_KEY, next.conversationId) } catch { /* Current selection remains in memory. */ }
      acceptRetractions(next)
      setConversation(next)
      setLoadError('')
      setOlderError('')
      return true
    } catch (reason) {
      if (mounted.current) setTopicActionError(message(reason, '暂时没能打开这段对话'))
      return false
    } finally {
      busy.current = false
      if (mounted.current) setChangingTopic(false)
    }
  }, [acceptRetractions])

  const renameTopic = useCallback(async (id: string, title: string) => {
    const nextTitle = title.trim()
    if (busy.current || retractInFlight.current) return false
    if (!nextTitle || nextTitle.length > 80) { setTopicActionError('对话名称需要 1–80 个字符'); return false }
    busy.current = true
    revision.current += 1
    topicsRevision.current += 1
    setTopicsLoading(false)
    setChangingTopic(true)
    setTopicActionError('')
    try {
      const next = await localApi<ConversationSummary>('/conversations/rename', { conversationId: id, title: nextTitle })
      if (!mounted.current) return false
      setTopics(items => items.map(item => item.id === id ? next : item))
      notice.current('对话名称已更新')
      return true
    } catch (reason) {
      if (mounted.current) setTopicActionError(message(reason, '暂时没能重命名这段对话'))
      return false
    } finally {
      busy.current = false
      if (mounted.current) setChangingTopic(false)
    }
  }, [])

  const deleteTopic = useCallback(async (id: string) => {
    if (busy.current || retractInFlight.current) return false
    const currentId = selectedId.current
    busy.current = true
    revision.current += 1
    topicsRevision.current += 1
    setTopicsLoading(false)
    setChangingTopic(true)
    setTopicActionError('')
    try {
      const next = await localApi<ConversationState>('/conversations/delete', { conversationId: id })
      if (!mounted.current) return false
      setTopics(items => items.filter(item => item.id !== id))
      try { await pendingStore.removeConversation(id) } catch { /* Deleted conversations cannot accept a retry on the server. */ }
      if (!mounted.current) return false
      setOutgoing(items => items.filter(item => item.conversationId !== id))
      for (const item of outgoing) if (item.conversationId === id) completionCallbacks.current.delete(item.requestId)
      setInterruptedReasoning(items => Object.fromEntries(Object.entries(items).filter(([, draft]) => draft.conversationId !== id)))
      if (currentId === id) {
        selectedId.current = next.conversationId
        try { sessionStorage.setItem(SELECTED_KEY, next.conversationId) } catch { /* Current selection remains in memory. */ }
        acceptRetractions(next)
        setConversation(next)
        setLoadError('')
        setOlderError('')
      }
      await loadTopics()
      notice.current('这段对话已删除')
      return true
    } catch (reason) {
      if (mounted.current) { const detail = message(reason, '暂时没能删除这段对话'); setTopicActionError(detail.includes('至少保留') && !detail.includes('另开') ? `${detail}，请先另开话题` : detail) }
      return false
    } finally {
      busy.current = false
      if (mounted.current) setChangingTopic(false)
    }
  }, [acceptRetractions, loadTopics, pendingStore, outgoing])

  const loadOlder = useCallback(async () => {
    if (readingOlder.current || !conversation?.hasOlder || conversation.oldestSeq == null) return false
    const id = conversation.conversationId
    readingOlder.current = true
    setOlderLoading(true)
    setOlderError('')
    try {
      const next = await localApi<ConversationState>(`/conversation?id=${encodeURIComponent(id)}&before=${conversation.oldestSeq}`)
      if (!mounted.current || selectedId.current !== id) return false
      acceptRetractions(next)
      setConversation(current => {
        if (!current || current.conversationId !== id) return current
        return { ...mergeConversation(next, current), oldestSeq: next.oldestSeq, hasOlder: next.hasOlder }
      })
      return true
    } catch (reason) {
      if (mounted.current && selectedId.current === id) setOlderError(message(reason, '更早的记录暂时没读到，请重试'))
      return false
    } finally {
      readingOlder.current = false
      if (mounted.current) setOlderLoading(false)
    }
  }, [conversation, acceptRetractions])

  const markRead = useCallback(async (ids: string[]) => {
    if (!ids.length) return
    try {
      await localApi<{ ok: true }>('/operations/read', { ids })
      if (mounted.current) setConversation(current => current && ({ ...current, operations: current.operations.map(operation => ids.includes(operation.id) ? { ...operation, readAt: new Date().toISOString() } : operation) }))
    } catch { /* Unread receipts remain available and can be marked on the next view. */ }
  }, [])

  const visibleConversation = useMemo(() => {
    if (!conversation) return null
    const messages = conversation.messages.map(entry => entry.role === 'user' && entry.requestId && entry.requestStatus === 'failed' && !entry.retractedAt
      ? { ...entry, delivery: 'failed' as const } : entry)
    for (const item of outgoing.filter(item => item.conversationId === conversation.conversationId)) {
      if (completedRequests.current.has(item.requestId)) continue
      const index = messages.findIndex(entry => entry.role === 'user' && entry.requestId === item.requestId)
      if (index >= 0) {
        if (!messages[index].retractedAt) messages[index] = { ...messages[index], delivery: item.delivery }
      } else messages.push({ id: `optimistic:${item.requestId}`, seq: item.seq ?? Math.max(0, ...messages.map(entry => entry.seq)) + 1, role: 'user', content: item.text, ...(item.attachments?.length ? { attachments: item.attachments } : {}), createdAt: item.createdAt ?? '', requestId: item.requestId, taskId: item.context.taskId, ...(item.context.taskId && isReceiptEstimateRequest(item.text) ? { inputKind: 'receipt-estimate' as const } : {}), delivery: item.delivery })
    }
    return { ...conversation, messages: messages.sort((a, b) => a.seq - b.seq) }
  }, [conversation, outgoing])

  return { conversation: visibleConversation, stream, interruptedReasoning, status, loading, loadError, error, waitingNotice, sending, preparingSend, responsePhase, changingTopic, undoing, retracting, topics, topicsLoading, topicsError, topicActionError, clearTopicActionError: () => setTopicActionError(''), olderLoading, olderError, busy: preparingSend || sending || changingTopic || Boolean(undoing) || Boolean(retracting), send, retryMessage, retractMessage, undo, newTopic, refresh, refreshStatus, markRead, loadTopics, selectTopic, renameTopic, deleteTopic, loadOlder }
}

function message(reason: unknown, fallback: string) { return reason instanceof Error ? reason.message : fallback }
export type XixiConversation = ReturnType<typeof useXixiConversation>
