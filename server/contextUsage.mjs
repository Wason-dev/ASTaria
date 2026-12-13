import { contextUnits } from './contextBudget.mjs'
import { sha256Hex } from './portable.mjs'
export const contextMeterKey = conversationId => `context-meter-${sha256Hex(conversationId)}`

export function contextModel(settings) {
  const provider = settings.provider ?? 'deepseek'
  const model = provider === 'local' ? settings.local?.model : provider === 'compatible' ? settings.compatible?.model : settings.cloudModel
  const endpoint = provider === 'local' ? settings.local?.baseUrl : provider === 'compatible' ? settings.compatible?.baseUrl : 'deepseek-official'
  return { model, modelKey: sha256Hex(JSON.stringify([provider, endpoint, model])),
    // Product convention: one full ring is 1M tokens for the DeepSeek models.
    // A custom/local model's unknown window must not be invented from its name.
    capacity: provider === 'deepseek' ? 1_000_000 : null }
}
const count = value => Number.isSafeInteger(value) && value >= 0
export function measureContext(payload, settings, result, now = () => new Date()) {
  const usage = result?.usage
  const exact = count(usage?.prompt_tokens) && count(usage?.completion_tokens)
    && Number.isSafeInteger(usage.prompt_tokens + usage.completion_tokens)
  const inputTokens = exact ? usage.prompt_tokens : contextUnits({ messages: payload.messages, ...(payload.tools ? { tools: payload.tools } : {}) })
  const outputTokens = exact ? usage.completion_tokens : result?.choices?.[0]?.message ? contextUnits(result.choices[0].message) : 0
  return { ...contextModel(settings), inputTokens, outputTokens, usedTokens: inputTokens + outputTokens,
    source: exact ? 'provider' : 'estimate', updatedAt: now().toISOString() }
}

const emptyTotals = () => ({ inputTokens: 0, outputTokens: 0, usedTokens: 0 })
const totalsFromUsage = usage => usage && Number.isSafeInteger(usage.inputTokens) && Number.isSafeInteger(usage.outputTokens)
  ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, usedTokens: usage.inputTokens + usage.outputTokens }
  : emptyTotals()
const addTotals = (totals, usage) => {
  const inputTokens = totals.inputTokens + usage.inputTokens
  const outputTokens = totals.outputTokens + usage.outputTokens
  return { inputTokens, outputTokens, usedTokens: inputTokens + outputTokens }
}

/** Keep the latest window sample separate from token totals across model calls. */
export function updateContextMeter(previous, usage, { requestId, invocationId, completed = false }) {
  const sameModel = previous?.usage?.modelKey === usage.modelKey
  const sameRequest = sameModel && previous?.requestId === requestId
  const legacyTotals = sameModel ? totalsFromUsage(previous?.usage) : emptyTotals()
  const sessionTotals = sameModel ? previous?.sessionTotals ?? legacyTotals : emptyTotals()
  const requestTotals = sameRequest ? previous?.requestTotals ?? legacyTotals : emptyTotals()
  const completedInvocations = sameRequest && Array.isArray(previous?.completedInvocations)
    ? previous.completedInvocations : []
  const counted = completed && !completedInvocations.includes(invocationId)
  const nextSessionTotals = counted ? addTotals(sessionTotals, usage) : sessionTotals
  const nextRequestTotals = counted ? addTotals(requestTotals, usage) : requestTotals
  const nextInvocations = counted ? [...completedInvocations, invocationId].slice(-128) : completedInvocations
  return {
    requestId,
    usage: { ...usage, requestInputTokens: nextRequestTotals.inputTokens,
      requestOutputTokens: nextRequestTotals.outputTokens, requestUsedTokens: nextRequestTotals.usedTokens,
      sessionInputTokens: nextSessionTotals.inputTokens, sessionOutputTokens: nextSessionTotals.outputTokens,
      sessionUsedTokens: nextSessionTotals.usedTokens },
    sessionTotals: nextSessionTotals,
    requestTotals: nextRequestTotals,
    completedInvocations: nextInvocations,
  }
}
