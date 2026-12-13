import { encodeBase64, decodeBase64 } from '../../server/portable.mjs'
import { checkedSnapshot, MAX_MOBILE_DATABASE_BYTES } from './snapshots.mjs'

export const MAX_SNAPSHOT_BASE64_LENGTH = 4 * Math.ceil(MAX_MOBILE_DATABASE_BYTES / 3)
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const invalid = () => new Error('本机数据校验失败，原数据已保留；请先恢复备份')

// Check the wire representation without decoding or hashing on the UI thread.
// A single character-class scan avoids recursive regex groups on large files.
export function validateSnapshotBase64(value) {
  if (typeof value !== 'string' || value.length < 136 || value.length > MAX_SNAPSHOT_BASE64_LENGTH
    || value.length % 4 !== 0) throw invalid()
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  const end = value.length - padding
  const bytes = value.length / 4 * 3 - padding
  if (bytes < 100 || bytes > MAX_MOBILE_DATABASE_BYTES
    || /[^A-Za-z0-9+/]/u.test(value.slice(0, end))) throw invalid()
  // Reject nonzero unused bits: different strings must not name the same bytes.
  const last = alphabet.indexOf(value[end - 1])
  if ((padding === 2 && (last & 15) !== 0) || (padding === 1 && (last & 3) !== 0)) throw invalid()
  return value
}

// Only the Worker calls these codecs. Neither function transfers or detaches
// the session's acknowledged bytes, which remain its rollback point.
export function encodeSnapshot(bytes) {
  checkedSnapshot(bytes)
  return encodeBase64(bytes)
}

export function decodeSnapshot(value) {
  validateSnapshotBase64(value)
  return checkedSnapshot(decodeBase64(value))
}
