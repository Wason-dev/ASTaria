import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { createDatabase } from '../server/database.mjs'
import { createXixi } from '../server/xixi.mjs'
import { saveModelSettings } from '../server/modelSettings.mjs'
import { normalizeChatAttachments, normalizeTurnAttachments, summarizeChatAttachments, chatAttachmentsMatch } from '../server/chatAttachments.mjs'
import { contextUnits } from '../server/contextBudget.mjs'
import { CHAT_IMAGE_MAX_BYTES, CHAT_IMAGE_MAX_EDGE, CHAT_IMAGE_MAX_PIXELS, CHAT_IMAGE_MAX_BASE64_LENGTH, inspectChatImage } from '../src/xixi/chatImagePolicy.ts'
import { CHAT_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES, CHAT_ATTACHMENT_MAX_DOCUMENTS, chatAttachmentBatchError } from '../src/xixi/chatAttachmentLimits.ts'
import { DOCUMENT_MAX_BYTES, DOCUMENT_MIME, assertDocumentSize } from '../src/xixi/documentAttachment.ts'

const settings = {
  provider: 'local', cloudModel: 'deepseek-flash', reasoningEffort: 'low', streamResponses: false,
  contextBudget: { mode: 'auto', maxUnits: 48_000 }, webSearch: { enabled: false, maxUses: 2 },
  local: { engine: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen3-vl:8b' },
}

// Real 2 × 3 images generated and decoded offline. These independent Base64
// constants are copied from chat-attachments-client.test.mjs on purpose: this
// file must not import that module, because importing it would register its
// tests a second time.
const fixtures = {
  png: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAFElEQVR4nGOMatrCwMDAxAAGUAoAHaoBllxQ+i0AAAAASUVORK5CYII=',
  jpeg: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwCOiiivcPKP/9k=',
  webp: 'UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoCAAMAAUAmJZgCdLoAA5gA/su3/8Q50OdDl/7+tr23hhQAAAA=',
}
const png = Buffer.from(fixtures.png, 'base64')
const jpeg = Buffer.from(fixtures.jpeg, 'base64')
const webp = Buffer.from(fixtures.webp, 'base64')

// Same padded-PNG helper as the client test: a complete PNG whose final size is
// exact, padded with a valid 0-terminated tEXt keyword chunk.
const crcTable = Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value >>> 0
})
const crc32 = bytes => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]
  return (crc ^ 0xffffffff) >>> 0
}
function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length); chunk.write(type, 4); data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}
function paddedPng(size) {
  const text = Buffer.alloc(size - png.length - 12, 'p')
  Buffer.from('Padding\0').copy(text)
  return Buffer.concat([png.subarray(0, -12), pngChunk('tEXt', text), png.subarray(-12)])
}
const serverImage = (bytes, mime = 'image/png', name = '原图.png') => ({ name, mime, size: bytes.length, data: `data:${mime};base64,${bytes.toString('base64')}` })
const dataUrl = (mime, encoded) => `data:${mime};base64,${encoded}`
// A minimal real PDF whose bytes pass the full normalizeChatDocument signature checks.
const documentAttachment = () => {
  const bytes = Buffer.from('%PDF-1.7\n%%EOF')
  return { kind: 'document', name: '合成资料.pdf', mime: DOCUMENT_MIME.pdf, size: bytes.length,
    data: dataUrl(DOCUMENT_MIME.pdf, bytes.toString('base64')),
    document: { format: 'pdf', sections: [{ label: '第1页', text: '合成文档正文' }], warnings: [] } }
}

test('chat attachments are validated, persisted locally, and sent as vision content', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  saveModelSettings(db, settings)
  const requests = []
  const xixi = createXixi({ db, complete: async payload => {
    requests.push(payload)
    return { choices: [{ message: { role: 'assistant', content: '我看到了这张图片。' } }] }
  } })
  const data = dataUrl('image/png', fixtures.png)
  const attachment = { name: '课表.png', mime: 'image/png', size: png.length, data }
  const result = await xixi.chat({ requestId: randomUUID(), conversationId: 'main', text: '', attachments: [attachment], context: { page: 'home', timezone: 'Asia/Shanghai' } })
  assert.equal(result.status, 'completed')
  const user = result.messages.find(message => message.role === 'user')
  assert.equal(user.attachments[0].name, '课表.png')
  assert.equal(user.attachments[0].size, png.length)
  assert.equal(user.attachments[0].data, data)
  const content = requests[0].messages.find(message => message.role === 'user').content
  assert.deepEqual(content, [{ type: 'text', text: '请识别这张图片' }, { type: 'image_url', image_url: { url: data } }])
})

test('xixi.chat sends more than four original images in order as vision content and persists them', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  saveModelSettings(db, settings)
  const requests = []
  const xixi = createXixi({ db, complete: async payload => {
    requests.push(payload)
    return { choices: [{ message: { role: 'assistant', content: '我看到了这些图片。' } }] }
  } })
  const images = [
    serverImage(png, 'image/png', '第一张.png'),
    serverImage(jpeg, 'image/jpeg', '第二张.jpg'),
    serverImage(webp, 'image/webp', '第三张.webp'),
    serverImage(png, 'image/png', '第四张.png'),
    serverImage(jpeg, 'image/jpeg', '第五张.jpg'),
  ]
  const requestId = randomUUID()
  const result = await xixi.chat({ requestId, conversationId: 'main', text: '',
    attachments: images, context: { page: 'home', timezone: 'Asia/Shanghai' } })
  assert.equal(result.status, 'completed')
  // The user message keeps every original in send order, not just a summary.
  const user = result.messages.find(message => message.role === 'user')
  assert.deepEqual(user.attachments, images)
  assert.deepEqual(user.attachments.map(item => item.name), ['第一张.png', '第二张.jpg', '第三张.webp', '第四张.png', '第五张.jpg'])
  // The turn stores one digest per image, never Base64 bytes.
  const summary = db.getTurn(requestId).attachments
  assert.deepEqual(summary.map(item => [item.kind, item.name, item.size]),
    images.map((item, index) => ['image', item.name, [png, jpeg, webp, png, jpeg][index].length]))
  assert.deepEqual(summary.map(item => item.sha256),
    [png, jpeg, webp, png, jpeg].map(bytes => createHash('sha256').update(bytes).digest('hex')))
  // The provider payload holds one text part plus every image in order.
  const content = requests[0].messages.find(message => message.role === 'user').content
  assert.deepEqual(content, [
    { type: 'text', text: '请识别这张图片' },
    ...images.map(item => ({ type: 'image_url', image_url: { url: item.data } })),
  ])
  assert.equal(content.filter(part => part.type === 'image_url').length, images.length)
  // The same ordered list is the same request identity: retrying returns the
  // completed turn without a second provider call or duplicate user message.
  const retried = await xixi.chat({ requestId, conversationId: 'main', text: '',
    attachments: images, context: { page: 'home', timezone: 'Asia/Shanghai' } })
  assert.equal(retried.status, 'completed')
  assert.equal(requests.length, 1)
  assert.equal(db.listMessages('main', { limit: 1000 }).filter(message => message.role === 'user').length, 1)
})

test('image bytes use a bounded multimodal budget instead of their Base64 length', () => {
  const bytes = paddedPng(3 * 1024 * 1024), data = dataUrl('image/png', bytes.toString('base64'))
  // The same bytes counted as plain text would consume ~1.4 million units.
  const units = contextUnits([{ role: 'user', content: [{ type: 'text', text: '识别图片' }, { type: 'image_url', image_url: { url: data } }] }])
  assert.ok(units < 2_000, `image budget unexpectedly grew to ${units} text units`)
  const normalized = normalizeChatAttachments([{ name: 'large.png', mime: 'image/png', size: bytes.length, data }])
  assert.equal(normalized[0].size, bytes.length)
  assert.equal(normalized[0].data, data)
})

test('unsupported or oversized images are rejected before a model request', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  saveModelSettings(db, settings)
  let calls = 0
  const xixi = createXixi({ db, complete: async () => {
    calls++
    return { choices: [{ message: { role: 'assistant', content: '不应被调用。' } }] }
  } })
  const chat = attachments => xixi.chat({ requestId: randomUUID(), conversationId: 'main', text: '', attachments, context: { page: 'home', timezone: 'Asia/Shanghai' } })
  await assert.rejects(chat([{ name: 'x.gif', mime: 'image/gif', size: 1, data: 'data:image/gif;base64,eA==' }]), /仅支持/u)
  assert.throws(() => normalizeChatAttachments([{ name: 'x.gif', mime: 'image/gif', size: 1, data: 'data:image/gif;base64, eA==' }]), /仅支持/u)
  await assert.rejects(chat([serverImage(paddedPng(CHAT_IMAGE_MAX_BYTES + 1))]), /不能超过 20 MiB/u)
  assert.equal(calls, 0)
})

test('real PNG, JPEG and WebP bytes are normalized as individual images', () => {
  for (const [mime, bytes] of [['image/png', png], ['image/jpeg', jpeg], ['image/webp', webp]]) {
    const normalized = normalizeChatAttachments([serverImage(bytes, mime)])[0]
    assert.equal(normalized.name, '原图.png')
    assert.equal(normalized.mime, mime)
    assert.equal(normalized.size, bytes.length)
    assert.equal(normalized.data, dataUrl(mime, bytes.toString('base64')))
    // A missing size is filled with the real byte count instead of being trusted.
    const { size, ...withoutSize } = serverImage(bytes, mime)
    assert.equal(normalizeChatAttachments([withoutSize])[0].size, bytes.length)
  }
  assert.equal(normalizeChatAttachments(undefined), undefined)
  // Two images are valid now; per-image MIME validation still applies to each.
  assert.deepEqual(normalizeChatAttachments([serverImage(png), serverImage(jpeg, 'image/jpeg')]).map(item => item.mime), ['image/png', 'image/jpeg'])
  assert.deepEqual([...new Set([png, jpeg, webp].map(bytes => inspectChatImage(bytes).mime))], ['image/png', 'image/jpeg', 'image/webp'])
})

test('any number of original images is accepted and preserved in order', () => {
  const sources = [
    [png, 'image/png', '一.png'],
    [jpeg, 'image/jpeg', '二.jpg'],
    [webp, 'image/webp', '三.webp'],
  ]
  const cases = [2, 5, 8].map(count => Array.from({ length: count }, (_, index) =>
    serverImage(sources[index % 3][0], sources[index % 3][1], `图${index}.png`)))
  for (const images of cases) {
    const normalized = normalizeChatAttachments(images)
    assert.equal(normalized.length, images.length)
    assert.deepEqual(normalized, images)
    assert.deepEqual(normalized.map(item => item.name), images.map(item => item.name))
    assert.deepEqual(normalized.map(item => item.mime), images.map(item => item.mime))
  }
  assert.deepEqual(normalizeChatAttachments([serverImage(png)]), [serverImage(png)])
  assert.equal(normalizeChatAttachments([]), undefined)
  // A non-array value is still rejected before any item work.
  assert.throws(() => normalizeChatAttachments('not-an-array'), /格式不正确/u)
  assert.throws(() => normalizeChatAttachments({ 0: serverImage(png) }), /格式不正确/u)
})

test('no image-count cap: many images are accepted under the combined byte budget only', () => {
  const images = Array.from({ length: 9 }, (_, index) => serverImage([png, jpeg, webp][index % 3],
    ['image/png', 'image/jpeg', 'image/webp'][index % 3], `图${index}.png`))
  assert.equal(normalizeChatAttachments(images).length, images.length)
  assert.equal(chatAttachmentBatchError(images.map(item => ({ kind: 'image', size: item.size }))), undefined)
  assert.equal(chatAttachmentBatchError(Array.from({ length: 64 }, () => ({ kind: 'image', size: png.length }))), undefined)
  // More than four images are still limited by the shared byte budget, not by a count.
  assert.equal(chatAttachmentBatchError(Array.from({ length: 5 }, () => ({ kind: 'image', size: 5 * 1024 * 1024 }))), '图片总大小不能超过 20 MiB')
  assert.equal(chatAttachmentBatchError(Array.from({ length: 11 }, () => ({ kind: 'image', size: 2 * 1024 * 1024 }))), '图片总大小不能超过 20 MiB')
})

test('original image bytes up to 20 MiB are kept untouched and one more byte is rejected', () => {
  const exact = paddedPng(CHAT_IMAGE_MAX_BYTES), lower = paddedPng(11 * 1024 * 1024 + 1)
  assert.equal(exact.length, CHAT_IMAGE_MAX_BYTES)
  assert.equal(inspectChatImage(exact).mime, 'image/png')
  const normalized = normalizeChatAttachments([serverImage(exact)])[0]
  assert.equal(normalized.size, CHAT_IMAGE_MAX_BYTES)
  assert.equal(normalized.data, dataUrl('image/png', exact.toString('base64')))
  // A file over the old 10 MiB limit is valid under the new single-image limit.
  assert.equal(normalizeChatAttachments([serverImage(lower)])[0].size, lower.length)
  assert.throws(() => normalizeChatAttachments([serverImage(paddedPng(CHAT_IMAGE_MAX_BYTES + 1))]), /不能超过 20 MiB/u)
})

test('the 200 MiB document boundary is exact at every validator while allocation stays bounded', () => {
  assert.equal(DOCUMENT_MAX_BYTES, 200 * 1024 * 1024)
  assert.doesNotThrow(() => assertDocumentSize(DOCUMENT_MAX_BYTES))
  assert.throws(() => assertDocumentSize(DOCUMENT_MAX_BYTES + 1), /200 MiB/u)
  // Stored/retry summaries carry the size without bytes: exact boundary accepted, +1 rejected.
  const summary = { kind: 'document', name: '大资料.pdf', mime: DOCUMENT_MIME.pdf, size: DOCUMENT_MAX_BYTES,
    sha256: '0'.repeat(64), documentSha256: '0'.repeat(64) }
  assert.deepEqual(normalizeTurnAttachments([summary]), [summary])
  assert.throws(() => normalizeTurnAttachments([{ ...summary, size: DOCUMENT_MAX_BYTES + 1 }]), /200 MiB/u)
  // A declared 200 MiB + 1 document is rejected by the shared validator before bytes are decoded.
  assert.throws(() => normalizeChatAttachments([{ ...documentAttachment(), size: DOCUMENT_MAX_BYTES + 1 }]), /200 MiB/u)
  // A real document above the retired 10 MiB limit still normalizes end to end.
  const bytes = Buffer.alloc(12 * 1024 * 1024)
  Buffer.from('%PDF-1.7\n').copy(bytes)
  const large = { kind: 'document', name: '大资料.pdf', mime: DOCUMENT_MIME.pdf, size: bytes.length,
    data: dataUrl(DOCUMENT_MIME.pdf, bytes.toString('base64')),
    document: { format: 'pdf', sections: [{ label: '第1页', text: '合成文档正文' }], warnings: [] } }
  const normalized = normalizeChatAttachments([large])[0]
  assert.equal(normalized.size, bytes.length)
  assert.equal(normalized.data, large.data)
})

test('one document is accepted while mixed kinds, two documents and a >20 MiB total are rejected', () => {
  assert.equal(CHAT_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES, 20 * 1024 * 1024)
  assert.equal(CHAT_ATTACHMENT_MAX_DOCUMENTS, 1)
  // A document-only message keeps working unchanged.
  const document = documentAttachment()
  assert.deepEqual(normalizeChatAttachments([document]), [document])
  assert.equal(chatAttachmentBatchError([{ kind: 'document', size: document.size }]), undefined)
  // Many small images are accepted: there is no image-count limit anymore.
  const manyImages = Array.from({ length: 12 }, (_, index) => serverImage([png, jpeg, webp][index % 3],
    ['image/png', 'image/jpeg', 'image/webp'][index % 3], `图${index}.png`))
  assert.equal(normalizeChatAttachments(manyImages).length, 12)
  // Images and documents never share a message.
  assert.throws(() => normalizeChatAttachments([document, serverImage(png)]), /文档不能和图片一起发送/u)
  assert.throws(() => normalizeChatAttachments([serverImage(png), document]), /文档不能和图片一起发送/u)
  assert.throws(() => normalizeChatAttachments([document, ...manyImages]), /文档不能和图片一起发送/u)
  // Exactly one document.
  assert.throws(() => normalizeChatAttachments([document, documentAttachment()]), /只能添加一份文档/u)
  // A single image may be up to 20 MiB, but the combined image budget stays 20 MiB.
  const twentyMiB = paddedPng(CHAT_IMAGE_MAX_BYTES)
  assert.equal(twentyMiB.length, CHAT_IMAGE_MAX_BYTES)
  assert.equal(inspectChatImage(twentyMiB).mime, 'image/png')
  assert.equal(normalizeChatAttachments([serverImage(twentyMiB)]).length, 1)
  assert.throws(() => normalizeChatAttachments([serverImage(twentyMiB), serverImage(png, 'image/png', '追加.png')]), /图片总大小不能超过 20 MiB/u)
  const halfMiB = paddedPng(10 * 1024 * 1024)
  const atCap = [serverImage(halfMiB, 'image/png', '一.png'), serverImage(halfMiB, 'image/png', '二.png')]
  assert.equal(atCap.reduce((sum, item) => sum + item.size, 0), CHAT_ATTACHMENT_MAX_IMAGE_TOTAL_BYTES)
  assert.deepEqual(normalizeChatAttachments(atCap).map(item => item.size), [10 * 1024 * 1024, 10 * 1024 * 1024])
  assert.throws(() => normalizeChatAttachments([...atCap, serverImage(png, 'image/png', '三.png')]), /图片总大小不能超过 20 MiB/u)
})

test('turn image summaries round-trip order and reject mixed or duplicate documents', () => {
  const images = [serverImage(png, 'image/png', '一.png'), serverImage(jpeg, 'image/jpeg', '二.jpg')]
  const summaries = summarizeChatAttachments(images)
  assert.deepEqual(summaries.map(item => [item.kind, item.name, item.size]),
    [['image', '一.png', png.length], ['image', '二.jpg', jpeg.length]])
  assert.deepEqual(summaries.map(item => item.sha256),
    [createHash('sha256').update(png).digest('hex'), createHash('sha256').update(jpeg).digest('hex')])
  // Both stored summaries and legacy full attachments normalize to the same ordered pair.
  assert.deepEqual(normalizeTurnAttachments(summaries), summaries)
  assert.deepEqual(normalizeTurnAttachments(images), summaries)
  assert.equal(chatAttachmentsMatch(summaries, images), true)
  assert.equal(chatAttachmentsMatch(images, images), true)
  assert.equal(chatAttachmentsMatch(undefined, undefined), true)
  assert.equal(chatAttachmentsMatch(summaries, [images[1], images[0]]), false, 'image order is part of request identity')
  // Composition rules apply to summaries too; there is no image-count cap.
  const [documentSummary] = summarizeChatAttachments([documentAttachment()])
  assert.throws(() => normalizeTurnAttachments([documentSummary, summaries[0]]), /文档不能和图片一起发送/u)
  assert.throws(() => normalizeTurnAttachments([documentSummary, documentSummary]), /只能添加一份文档/u)
  const imageSummary = (name, size) => ({ kind: 'image', name, mime: 'image/png', size, sha256: '0'.repeat(64) })
  const manySummaries = Array.from({ length: 7 }, (_, index) => imageSummary(`图${index}.png`, png.length))
  assert.deepEqual(normalizeTurnAttachments(manySummaries), manySummaries)
  // The shared byte budget still rejects summaries over 20 MiB, regardless of count.
  const overBudgetSummaries = [imageSummary('大1.png', CHAT_IMAGE_MAX_BYTES), imageSummary('大2.png', CHAT_IMAGE_MAX_BYTES), imageSummary('小.png', png.length)]
  assert.throws(() => normalizeTurnAttachments(overBudgetSummaries), /图片总大小不能超过 20 MiB/u)
  assert.throws(() => normalizeTurnAttachments(Array.from({ length: 5 }, (_, index) => imageSummary(`大${index}.png`, 5 * 1024 * 1024))), /图片总大小不能超过 20 MiB/u)
  assert.throws(() => normalizeTurnAttachments({ 0: summaries[0] }), /请求附件摘要格式不正确/u)
})

test('declared MIME, padding and size must match the real bytes', () => {
  assert.equal(CHAT_IMAGE_MAX_BYTES, 20 * 1024 * 1024)
  assert.equal(CHAT_IMAGE_MAX_EDGE, 8192)
  assert.equal(CHAT_IMAGE_MAX_PIXELS, 16_777_216)
  assert.equal(CHAT_IMAGE_MAX_BASE64_LENGTH, Math.ceil(CHAT_IMAGE_MAX_BYTES / 3) * 4)
  for (const [mime, bytes] of [['image/png', jpeg], ['image/png', webp], ['image/jpeg', png], ['image/jpeg', webp], ['image/webp', png]])
    assert.throws(() => normalizeChatAttachments([{ name: '伪装.png', mime, size: bytes.length, data: dataUrl(mime, bytes.toString('base64')) }]), /MIME 与实际格式不一致/u)
  // A wrong file extension is not evidence: the real bytes win.
  assert.equal(normalizeChatAttachments([{ name: '其实是PNG.gif', mime: 'image/png', size: png.length, data: dataUrl('image/png', fixtures.png) }])[0].size, png.length)
  assert.throws(() => normalizeChatAttachments([{ name: 'x.png', mime: 'image/png', size: png.length, data: 'data:image/jpeg;base64,' + fixtures.png }]), /内容不正确/u)
  for (const size of [1.5, 0, 1, png.length + 1, Number.MAX_SAFE_INTEGER, '77'])
    assert.throws(() => normalizeChatAttachments([{ name: 'x.png', mime: 'image/png', size, data: dataUrl('image/png', fixtures.png) }]), /大小不一致|格式不正确/u)
  assert.equal(normalizeChatAttachments([{ name: 'x.png', mime: 'image/png', data: dataUrl('image/png', fixtures.png) }])[0].size, png.length)
})

test('empty images, forged bytes, malicious headers and oversized dimensions are rejected', () => {
  assert.throws(() => normalizeChatAttachments([{ name: 'x.png', mime: 'image/png', data: dataUrl('image/png', '') }]), /不能为空/u)
  assert.throws(() => normalizeChatAttachments([serverImage(Buffer.from('small test image'))]), /仅支持/u)
  assert.throws(() => normalizeChatAttachments([serverImage(png.subarray(0, 24))]), /损坏/u)
  const crc = Buffer.from(png); crc[29] ^= 1
  assert.throws(() => normalizeChatAttachments([serverImage(crc)]), /损坏/u)
  const overflow = Buffer.from(png); overflow.writeUInt32BE(0xffffffff, 33)
  assert.throws(() => normalizeChatAttachments([serverImage(overflow)]), /损坏/u)
  const edge = Buffer.from(png); edge.writeUInt32BE(CHAT_IMAGE_MAX_EDGE + 1, 16)
  edge.writeUInt32BE(crc32(edge.subarray(12, 29)), 29)
  assert.throws(() => normalizeChatAttachments([serverImage(edge)]), /8192/u)
  const pixels = Buffer.from(png); pixels.writeUInt32BE(4097, 16); pixels.writeUInt32BE(4096, 20)
  pixels.writeUInt32BE(crc32(pixels.subarray(12, 29)), 29)
  assert.throws(() => normalizeChatAttachments([serverImage(pixels)]), /16,777,216/u)
  const truncJpeg = Buffer.from(jpeg); truncJpeg.writeUInt16BE(0, 4)
  assert.throws(() => normalizeChatAttachments([serverImage(truncJpeg, 'image/jpeg')]), /损坏/u)
  const hugeJpeg = Buffer.from(jpeg); hugeJpeg.writeUInt16BE(CHAT_IMAGE_MAX_EDGE + 1, hugeJpeg.indexOf(Buffer.from([0xff, 0xc0])) + 7)
  assert.throws(() => normalizeChatAttachments([serverImage(hugeJpeg, 'image/jpeg')]), /8192/u)
  const hugeWebp = Buffer.from(webp); hugeWebp.writeUInt16LE(CHAT_IMAGE_MAX_EDGE + 1, 26)
  assert.throws(() => normalizeChatAttachments([serverImage(hugeWebp, 'image/webp')]), /8192/u)
  const shortWebp = Buffer.from(webp); shortWebp.writeUInt32LE(0xffffffff, 16)
  assert.throws(() => normalizeChatAttachments([serverImage(shortWebp, 'image/webp')]), /损坏/u)
})

test('the Base64 string limit is checked before any Base64 decoding happens', () => {
  const original = globalThis.atob
  let decoded = 0
  globalThis.atob = value => {
    decoded++
    return original(value)
  }
  try {
    // 20 MiB + 1 bytes and exactly 20 MiB share this Base64 length, so the byte
    // estimate (not the string content) must reject the oversized one.
    const exact = paddedPng(CHAT_IMAGE_MAX_BYTES), over = paddedPng(CHAT_IMAGE_MAX_BYTES + 1)
    const exactEncoded = exact.toString('base64'), overEncoded = over.toString('base64')
    assert.equal(exactEncoded.length, overEncoded.length)
    // 20 MiB needs one padding byte; 20 MiB + 1 is a multiple of 3 and has none,
    // so only the decoded-byte estimate can distinguish them.
    assert.ok(exactEncoded.endsWith('=') && !overEncoded.endsWith('='))
    assert.equal(exactEncoded.length, CHAT_IMAGE_MAX_BASE64_LENGTH)
    assert.throws(() => normalizeChatAttachments([{ name: 'over.png', mime: 'image/png', size: over.length, data: dataUrl('image/png', overEncoded) }]), /不能超过 20 MiB/u)
    assert.equal(decoded, 0, 'an oversized image was decoded instead of being rejected by length')
    // Fake payloads with the same Base64 length must be rejected by length alone.
    const impossible = `${'A'.repeat(CHAT_IMAGE_MAX_BASE64_LENGTH - 1)}=`
    assert.throws(() => normalizeChatAttachments([{ name: 'fake.png', mime: 'image/png', data: dataUrl('image/png', impossible + 'A') }]), /20 MiB/u)
    assert.throws(() => normalizeChatAttachments([{ name: 'fake.png', mime: 'image/png', data: dataUrl('image/png', impossible + 'AA') }]), /20 MiB/u)
    assert.equal(decoded, 0, 'an oversized Base64 string was decoded instead of being rejected by length')
    // Positive control: the spy really does see the decode calls it counts.
    assert.equal(normalizeChatAttachments([serverImage(png)])[0].size, png.length)
    assert.equal(decoded, 1)
  } finally {
    globalThis.atob = original
  }
})

test('non-canonical Base64 is rejected with a short invalid payload', () => {
  const raw = png.toString('base64')
  const short = (encoded, mime = 'image/png') => ({ name: 'x.png', mime, data: dataUrl(mime, encoded) })
  for (const encoded of [` ${raw}`, `${raw}\n`, raw.replace(/\+/g, '-').replace(/\//g, '_'), raw.replace(/=+$/u, ''), `${raw}=`, 'AA===', 'AA'])
    assert.throws(() => normalizeChatAttachments([short(encoded)]), /Base64|仅支持/u)
  const canonical = Buffer.alloc(1).toString('base64')
  assert.equal(canonical, 'AA==')
  assert.throws(() => normalizeChatAttachments([short('AB==')]), /Base64/u)
  assert.equal(Buffer.from('AA==', 'base64')[0], Buffer.from('AB==', 'base64')[0])
})

test('normalizeChatAttachments still handles real images without a global Buffer', () => {
  // Build the fixture while Buffer still exists, then take Buffer away.
  const bytes = Buffer.from(fixtures.png, 'base64'), source = serverImage(bytes)
  const data = source.data
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'Buffer')
  let normalized
  try {
    Object.defineProperty(globalThis, 'Buffer', { configurable: true, writable: true, value: undefined })
    assert.equal(globalThis.Buffer, undefined)
    normalized = normalizeChatAttachments([source])
    assert.throws(() => normalizeChatAttachments([{ name: 'x.gif', mime: 'image/gif', size: 1, data: 'data:image/gif;base64,eA==' }]), error => {
      assert.equal(error.name, 'ValidationError')
      assert.equal(error.status, 400)
      return /仅支持/u.test(error.message)
    })
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'Buffer', descriptor)
    else delete globalThis.Buffer
  }
  assert.equal(globalThis.Buffer, Buffer)
  assert.equal(normalized[0].size, bytes.length)
  assert.equal(normalized[0].mime, 'image/png')
  assert.equal(normalized[0].data, data)
  assert.equal(normalizeChatAttachments([source])[0].data, data)
})
