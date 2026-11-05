// Multi-attachment limits are shared by the browser composer and the local
// service. A message has no image-count cap: any number of original images may
// accompany the text while their combined bytes stay under the budget, and each
// file still passes the existing per-image byte, MIME and pixel validators.
// Documents stay single and never mix with images.
export const CHAT_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES = 20 * 1024 * 1024
export const CHAT_ATTACHMENT_MAX_DOCUMENTS = 1

export type ChatAttachmentKind = 'image' | 'document'
export type ChatAttachmentBatchEntry = { kind: ChatAttachmentKind; size: number }

/** First user-facing reason this composition cannot be sent, if any. */
export function chatAttachmentBatchError(entries: readonly ChatAttachmentBatchEntry[]): string | undefined {
  let documents = 0
  let hasImages = false
  let imageBytes = 0
  for (const entry of entries) {
    if (entry.kind === 'document') documents++
    else {
      hasImages = true
      if (Number.isSafeInteger(entry.size) && entry.size > 0) imageBytes += entry.size
    }
  }
  if (documents > CHAT_ATTACHMENT_MAX_DOCUMENTS) return '每条消息只能添加一份文档'
  if (documents && hasImages) return '文档不能和图片一起发送'
  if (imageBytes > CHAT_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES) return '图片总大小不能超过 20 MiB'
  return undefined
}
