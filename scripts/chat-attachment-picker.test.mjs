import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { transformSync } from 'rolldown/utils'

// The picker needs a single hook (useRef); the preview is hook-free. Stubbing
// react keeps both components directly callable in a plain Node process, while
// the real react/jsx-runtime still builds the element tree we walk below.
const sourceRoot = new URL('../src/', import.meta.url).href
const reactStubUrl = `data:text/javascript,${encodeURIComponent('export const useRef = () => ({ current: null })')}`
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceRoot)) {
      if (specifier === 'react') return { url: reactStubUrl, shortCircuit: true }
      if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
        for (const extension of ['.ts', '.tsx']) {
          if (existsSync(fileURLToPath(new URL(`${specifier}${extension}`, context.parentURL)))) return next(`${specifier}${extension}`, context)
        }
      }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true }
    if (url.startsWith(sourceRoot) && /\.tsx?$/.test(url)) return {
      format: 'module', shortCircuit: true,
      source: transformSync(fileURLToPath(url), readFileSync(new URL(url), 'utf8'), { jsx: { runtime: 'automatic' } }).code,
    }
    return next(url, context)
  },
})
const { ChatAttachmentPicker, ChatAttachmentPreview } = await import('../src/xixi/ChatAttachmentPicker.tsx')
const { CHAT_ATTACHMENT_ACCEPT } = await import('../src/xixi/chatAttachments.ts')
hook.deregister()

const isElement = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && 'type' in value && 'props' in value
function walk(node, visit) {
  if (Array.isArray(node)) { for (const child of node) walk(child, visit); return }
  if (!isElement(node)) return
  visit(node)
  walk(node.props.children, visit)
}
const elements = root => { const list = []; walk(root, node => list.push(node)); return list }
const elementsOfType = (root, type) => elements(root).filter(node => node.type === type)
const byClassName = (root, className) => elements(root).filter(node => node.props?.className === className)
function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return isElement(node) ? textOf(node.props.children) : ''
}
// Mirror the browser contract: a disabled <button> never dispatches click.
function click(button) {
  if (!button.props.disabled) button.props.onClick()
}

const file = name => ({ name })
const image = (name, size, data = `data:image/png;base64,${name}`) => ({ name, mime: 'image/png', size, data })
const documentAttachment = (warnings = []) => ({
  kind: 'document', name: '方案.pdf', mime: 'application/pdf', size: 4096, data: 'data:application/pdf;base64,JVBERi0=',
  document: { format: 'pdf', sections: [{ label: '第 1 页', text: '正文' }, { label: '第 2 页', text: '更多' }], warnings },
})
const previewProps = overrides => ({ attachments: [], error: '', reading: false, onRemove: () => {}, onCancelReading: () => {}, ...overrides })

test('picker hidden input accepts a batch of files and keeps reset/empty-selection behavior', () => {
  const files = [file('原图一.png'), file('原图二.png')]
  const calls = []
  const picker = ChatAttachmentPicker({ onFiles: selected => calls.push(selected), id: 'wb-image-upload' })
  const input = elementsOfType(picker, 'input')[0]
  assert.equal(input.props.type, 'file')
  assert.equal(input.props.hidden, true)
  assert.equal(input.props.multiple, true)
  assert.equal(input.props.accept, CHAT_ATTACHMENT_ACCEPT)
  assert.equal(input.props.id, 'wb-image-upload')
  assert.equal(input.props.disabled, false)

  const selected = { files, value: 'C:\\fakepath\\原图一.png' }
  input.props.onChange({ currentTarget: selected })
  assert.deepEqual(calls, [files])
  assert.equal(selected.value, '')

  const empty = { files: [], value: 'C:\\fakepath\\原图一.png' }
  input.props.onChange({ currentTarget: empty })
  assert.equal(empty.value, '')
  assert.equal(calls.length, 1)

  const cancelled = { files: null, value: 'C:\\fakepath\\原图一.png' }
  input.props.onChange({ currentTarget: cancelled })
  assert.equal(cancelled.value, '')
  assert.equal(calls.length, 1)
})

test('picker button and input honor disabled while keeping the add label', () => {
  const picker = ChatAttachmentPicker({ onFiles: () => {}, id: 'home-image-upload', disabled: true })
  const input = elementsOfType(picker, 'input')[0]
  assert.equal(input.props.disabled, true)
  const button = elementsOfType(picker, 'button')[0]
  assert.equal(button.props.className, 'xixi-attachment-button')
  assert.equal(button.props.disabled, true)
  assert.equal(button.props['aria-label'], '添加附件')
})

test('preview renders nothing when there is no attachment, error or read', () => {
  assert.equal(ChatAttachmentPreview(previewProps({})), null)
})

test('each image attachment gets a chip with its own remove button calling onRemove(index)', () => {
  const images = [image('原图一.png', 2048), image('原图二.png', 3 * 1024 * 1024)]
  const removed = []
  const root = ChatAttachmentPreview(previewProps({ attachments: images, onRemove: index => removed.push(index) }))
  assert.equal(root.type, 'div')
  assert.equal(root.props.className, 'xixi-attachment-preview')
  assert.equal(root.props['aria-busy'], false)

  const chips = byClassName(root, 'xixi-attachment-chip')
  assert.equal(chips.length, 2)
  for (const [index, chip] of chips.entries()) {
    const thumbnail = elementsOfType(chip, 'img')[0]
    assert.equal(thumbnail.props.src, images[index].data)
    assert.equal(thumbnail.props.alt, '已选择的图片预览')
    assert.match(textOf(chip), index === 0 ? /原图一\.png · 2 KiB/ : /原图二\.png · 3\.0 MiB/)
    const button = elementsOfType(chip, 'button')[0]
    assert.equal(button.props.className, 'xixi-attachment-remove')
    assert.equal(button.props['aria-label'], '移除图片')
    assert.equal(button.props.disabled, false)
    assert.equal(textOf(button), '×')
  }

  const buttons = byClassName(root, 'xixi-attachment-remove')
  assert.equal(buttons.length, 2)
  click(buttons[0])
  click(buttons[1])
  assert.deepEqual(removed, [0, 1])
  assert.equal(byClassName(root, 'xixi-document-note').length, 0)
})

test('disabled preview remove buttons never clear an attachment', () => {
  const removed = []
  const root = ChatAttachmentPreview(previewProps({ attachments: [image('原图一.png', 2048), image('原图二.png', 2048)], disabled: true, onRemove: index => removed.push(index) }))
  const buttons = byClassName(root, 'xixi-attachment-remove')
  assert.equal(buttons.length, 2)
  for (const button of buttons) {
    assert.equal(button.props.disabled, true)
    click(button)
  }
  assert.deepEqual(removed, [])
})

test('reading state shows its label and a cancel button wired to onCancelReading only', () => {
  let cancelled = 0, removed = 0
  const root = ChatAttachmentPreview(previewProps({
    reading: true, readingLabel: '正在读取 PDF…',
    onCancelReading: () => { cancelled++ }, onRemove: () => { removed++ },
  }))
  assert.notEqual(root, null)
  assert.equal(root.props['aria-busy'], true)
  const status = elements(root).filter(node => node.props?.role === 'status')
  assert.equal(status.length, 1)
  assert.equal(textOf(status[0]), '正在读取 PDF…')

  const cancel = byClassName(root, 'xixi-text-button')
  assert.equal(cancel.length, 1)
  assert.equal(cancel[0].props.type, 'button')
  assert.equal(textOf(cancel[0]), '取消')
  cancel[0].props.onClick()
  assert.equal(cancelled, 1)
  assert.equal(removed, 0)
})

test('reading label falls back to the default while reading', () => {
  const root = ChatAttachmentPreview(previewProps({ reading: true }))
  const status = elements(root).filter(node => node.props?.role === 'status')
  assert.equal(textOf(status[0]), '正在读取附件…')
})

test('document chip renders the icon, summary and one note joining warnings with the separator', () => {
  const attachment = documentAttachment(['扫描页较多，已省略部分图像', '表格较大'])
  const root = ChatAttachmentPreview(previewProps({ attachments: [attachment] }))
  const chips = byClassName(root, 'xixi-attachment-chip')
  assert.equal(chips.length, 1)
  assert.equal(elementsOfType(root, 'img').length, 0)
  const icon = elementsOfType(chips[0], 'svg')[0]
  assert.equal(icon.props.className, 'xixi-document-icon')
  assert.match(textOf(chips[0]), /方案\.pdf · PDF · 2 页/)
  const button = elementsOfType(chips[0], 'button')[0]
  assert.equal(button.props['aria-label'], '移除文档')

  const notes = byClassName(root, 'xixi-document-note')
  assert.equal(notes.length, 1)
  assert.equal(notes[0].type, 'small')
  assert.equal(textOf(notes[0]), '发送后交给当前模型读取 · 扫描页较多，已省略部分图像；表格较大')

  const quiet = ChatAttachmentPreview(previewProps({ attachments: [documentAttachment()] }))
  assert.equal(textOf(byClassName(quiet, 'xixi-document-note')[0]), '发送后交给当前模型读取')
})

test('error renders an alert paragraph and can coexist with attachments', () => {
  const root = ChatAttachmentPreview(previewProps({ error: '图片读取失败，请重新选择' }))
  const alerts = elements(root).filter(node => node.type === 'p' && node.props.role === 'alert')
  assert.equal(alerts.length, 1)
  assert.equal(alerts[0].props.className, 'xixi-attachment-error')
  assert.equal(textOf(alerts[0]), '图片读取失败，请重新选择')

  const combined = ChatAttachmentPreview(previewProps({ attachments: [image('原图一.png', 2048)], error: '图片总大小不能超过 20 MiB' }))
  assert.equal(byClassName(combined, 'xixi-attachment-chip').length, 1)
  assert.equal(byClassName(combined, 'xixi-attachment-error').length, 1)
})
