import assert from 'node:assert/strict'
import test from 'node:test'
import { registerHooks, stripTypeScriptTypes } from 'node:module'

// Run the real attachment hook with deterministic React hook slots, a
// controllable readChatAttachment and no DOM, workers, files or storage.
const runtimeKey = '__astariaChatAttachmentHookTest'
const readerKey = '__astariaChatAttachmentReader'
const reactStub = `export const ${['useState', 'useRef', 'useMemo', 'useCallback', 'useEffect', 'useLayoutEffect'].map(name => `${name} = (...args) => globalThis.${runtimeKey}.${name}(...args)`).join(', ')};`
const fakeReaderStub = `export function readChatAttachment(file, options = {}) { return globalThis.${readerKey}.read(file, options) }`
const root = new URL('../src/xixi/', import.meta.url).href
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root)) {
      if (specifier === 'react') return { url: `data:text/javascript,${encodeURIComponent(reactStub)}`, shortCircuit: true }
      // The hook imports ['.']/chatAttachments; route it to the controllable fake.
      if (specifier === './chatAttachments') return { url: `data:text/javascript,${encodeURIComponent(fakeReaderStub)}`, shortCircuit: true }
      if (specifier.startsWith('.') && !specifier.endsWith('.ts')) return next(`${specifier}.ts`, context)
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    const result = next(url, context)
    return url.startsWith(root) && url.endsWith('.ts')
      ? { ...result, format: 'module', source: stripTypeScriptTypes(String(result.source), { mode: 'transform' }) }
      : result
  },
})
const reader = {
  calls: [],
  impl: null,
  read(file, options) {
    reader.calls.push({ file, options })
    if (!reader.impl) throw new Error(`unexpected read: ${file.name}`)
    return reader.impl(file, options)
  },
}
globalThis[readerKey] = reader
const { useChatAttachment } = await import('../src/xixi/useChatAttachment.ts')
loader.deregister()

const tick = () => new Promise(resolve => setImmediate(resolve))
const flush = async () => { for (let index = 0; index < 16; index++) await tick() }
const imageFile = (name, size = 1024) => ({ name, size })
const imageAttachment = (name, size = 1024) => ({ name, mime: 'image/png', size, data: 'data:image/png;base64,AAAA' })
const documentFile = (name = '资料.pdf', size = 2048) => ({ name, size })
const documentAttachment = (name = '资料.pdf', size = 2048) => ({ kind: 'document', name, mime: 'application/pdf', size, data: 'data:application/pdf;base64,AAAA', document: { format: 'pdf', sections: [{ label: '第 1 页', text: '内容' }], warnings: [] } })
const imageResult = file => imageAttachment(file.name, file.size)
const documentResult = file => documentAttachment(file.name, file.size)
const names = value => value.attachments.map(item => item.name)

function immediateReads(resultFor = imageResult) {
  reader.impl = async file => resultFor(file)
}
/** Every read stays pending until the test settles its job. */
function controlledReads({ honorAbort = true } = {}) {
  const jobs = []
  reader.impl = (file, options) => new Promise((resolve, reject) => {
    const job = { file, options, resolve, reject, settled: false }
    if (honorAbort) options.signal?.addEventListener('abort', () => { if (!job.settled) { job.settled = true; reject(new Error('已取消读取文档')) } }, { once: true })
    jobs.push(job)
  })
  return jobs
}
const settleJob = (job, value) => { job.settled = true; job.resolve(value) }
const failJob = (job, message) => { job.settled = true; job.reject(new Error(message)) }

function createHarness() {
  const slots = []
  const effects = []
  let cursor = 0
  const memo = (factory, deps) => {
    const index = cursor++
    const previous = slots[index]
    if (!previous || !deps || deps.some((value, position) => !Object.is(value, previous.deps[position]))) slots[index] = { value: factory(), deps }
    return slots[index].value
  }
  const effect = (callback, deps) => {
    const index = cursor++
    const previous = slots[index]
    if (previous && deps && previous.deps && deps.length === previous.deps.length && deps.every((value, position) => Object.is(value, previous.deps[position]))) return
    const slot = slots[index] = { deps }
    effects.push(() => { previous?.cleanup?.(); slot.cleanup = callback() })
  }
  globalThis[runtimeKey] = {
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], next => { slots[index] = typeof next === 'function' ? next(slots[index]) : next }]
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial } },
    useMemo: memo,
    useCallback: (callback, deps) => memo(() => callback, deps),
    useEffect: effect,
    useLayoutEffect: effect,
  }
  let disabled = false
  let value
  const render = (nextDisabled = disabled) => {
    disabled = nextDisabled
    cursor = 0
    value = useChatAttachment(disabled)
    for (const run of effects.splice(0)) run()
    return value
  }
  const unmount = () => {
    for (const slot of slots) { slot?.cleanup?.(); if (slot?.cleanup) slot.cleanup = undefined }
  }
  return { render, unmount }
}

function setup(t) {
  reader.calls.length = 0
  reader.impl = null
  const harness = createHarness()
  harness.render()
  t.after(() => {
    harness.unmount()
    delete globalThis[runtimeKey]
  })
  return harness
}

test('selecting one image at a time appends in order and reports reading state', async t => {
  const { render } = setup(t)
  assert.deepEqual(render().attachments, [])
  assert.equal(render().isReading(), false)
  immediateReads()
  const firstRead = render().selectFiles([imageFile('第一张.png')])
  assert.equal(render().isReading(), true)
  assert.equal(render().reading, true)
  assert.equal(render().readingLabel, '正在读取附件…')
  await firstRead
  await flush()
  let value = render()
  assert.deepEqual(names(value), ['第一张.png'])
  assert.equal(value.error, '')
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
  const secondRead = render().selectFiles([imageFile('第二张.png')])
  assert.equal(render().isReading(), true)
  await secondRead
  await flush()
  value = render()
  assert.deepEqual(names(value), ['第一张.png', '第二张.png'])
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
})

test('a three-image batch commits atomically in one render', async t => {
  const { render } = setup(t)
  const files = [imageFile('a.png', 1000), imageFile('b.png', 2000), imageFile('c.png', 3000)]
  const jobs = controlledReads()
  const reading = render().selectFiles(files)
  assert.equal(reader.calls.length, 1)
  assert.equal(render().reading, true)
  settleJob(jobs[0], imageResult(files[0]))
  await flush()
  assert.deepEqual(render().attachments, [])
  assert.equal(reader.calls.length, 2)
  settleJob(jobs[1], imageResult(files[1]))
  await flush()
  assert.deepEqual(render().attachments, [])
  assert.equal(reader.calls.length, 3)
  assert.equal(render().reading, true)
  settleJob(jobs[2], imageResult(files[2]))
  await flush()
  await reading
  const value = render()
  assert.deepEqual(names(value), ['a.png', 'b.png', 'c.png'])
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
  assert.deepEqual(reader.calls.map(call => call.file.name), ['a.png', 'b.png', 'c.png'])
})

test('a failed second file in a batch keeps the previous draft without a partial append', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('已有.png')])
  await flush()
  const files = [imageFile('第一张.png'), imageFile('第二张.png')]
  const jobs = controlledReads()
  const reading = render().selectFiles(files)
  settleJob(jobs[0], imageResult(files[0]))
  await flush()
  assert.deepEqual(names(render()), ['已有.png'])
  failJob(jobs[1], '图片内容已损坏或无法解码，请重新选择')
  await flush()
  await reading
  let value = render()
  assert.deepEqual(names(value), ['已有.png'])
  assert.equal(value.error, '图片内容已损坏或无法解码，请重新选择')
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
  // A later successful selection still appends on top and clears the error.
  immediateReads()
  await render().selectFiles([imageFile('重选.png')])
  await flush()
  value = render()
  assert.equal(value.error, '')
  assert.deepEqual(names(value), ['已有.png', '重选.png'])
})

test('impossible batch compositions are rejected before any file is read', async t => {
  const { render } = setup(t)
  render().setAttachments([imageAttachment('旧图.png')])
  await render().selectFiles([imageFile('新增.png'), documentFile('资料.pdf')])
  let value = render()
  assert.equal(value.error, '文档不能和图片一起发送')
  assert.deepEqual(names(value), ['旧图.png'])
  assert.equal(reader.calls.length, 0)

  await render().selectFiles([documentFile('一.pdf'), documentFile('二.pdf')])
  assert.equal(render().error, '每条消息只能添加一份文档')
  assert.equal(reader.calls.length, 0)

  // Legacy .doc is a document too, so it cannot be mixed with an image.
  await render().selectFiles([imageFile('图.png'), { name: '旧格式.DOC', size: 2048 }])
  assert.equal(render().error, '文档不能和图片一起发送')
  assert.equal(reader.calls.length, 0)

  // A kept document rejects a new image, and vice versa.
  render().setAttachments([documentAttachment('资料.pdf')])
  await render().selectFiles([imageFile('图.png')])
  assert.equal(render().error, '文档不能和图片一起发送')
  assert.deepEqual(names(render()), ['资料.pdf'])
  assert.equal(reader.calls.length, 0)

  // Combined image bytes are checked against the declared sizes first.
  render().setAttachments([imageAttachment('旧图.png')])
  await render().selectFiles([imageFile('大图一.png', 11 * 1024 * 1024), imageFile('大图二.png', 10 * 1024 * 1024)])
  value = render()
  assert.equal(value.error, '图片总大小不能超过 20 MiB')
  assert.deepEqual(names(value), ['旧图.png'])
  assert.equal(value.reading, false)
  assert.equal(reader.calls.length, 0)

  // More than four images are allowed, but their combined bytes are still bounded.
  render().setAttachments([imageAttachment('旧图.png')])
  await render().selectFiles([
    imageFile('一.png', 6 * 1024 * 1024), imageFile('二.png', 6 * 1024 * 1024),
    imageFile('三.png', 6 * 1024 * 1024), imageFile('四.png', 3 * 1024 * 1024),
  ])
  value = render()
  assert.equal(value.error, '图片总大小不能超过 20 MiB')
  assert.deepEqual(names(value), ['旧图.png'])
  assert.equal(reader.calls.length, 0)
})

test('more than four images append as a new batch', async t => {
  const { render } = setup(t)
  render().setAttachments(['1.png', '2.png', '3.png', '4.png'].map(name => imageAttachment(name)))
  immediateReads()
  await render().selectFiles(['5.png', '6.png', '7.png'].map(name => imageFile(name)))
  await flush()
  const value = render()
  assert.equal(value.error, '')
  assert.deepEqual(names(value), ['1.png', '2.png', '3.png', '4.png', '5.png', '6.png', '7.png'])
  assert.equal(reader.calls.length, 3)
  assert.equal(value.reading, false)
})

test('a batch of more than four images commits atomically after every read', async t => {
  const { render } = setup(t)
  const files = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'].map(name => imageFile(name))
  const jobs = controlledReads()
  const reading = render().selectFiles(files)
  for (let index = 0; index < files.length; index++) {
    assert.equal(reader.calls.length, index + 1)
    assert.deepEqual(render().attachments, [])
    settleJob(jobs[index], imageResult(files[index]))
    await flush()
  }
  await reading
  const value = render()
  assert.deepEqual(names(value), files.map(file => file.name))
  assert.equal(reader.calls.length, files.length)
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
})

test('an empty selection changes nothing', async t => {
  const { render } = setup(t)
  await render().selectFiles([])
  const value = render()
  assert.deepEqual(value.attachments, [])
  assert.equal(value.error, '')
  assert.equal(reader.calls.length, 0)
})

test('a selection during a read is rejected without disturbing the running read', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('a.png')])
  await flush()
  reader.calls.length = 0
  const jobs = controlledReads()
  const inFlight = render().selectFiles([imageFile('b.png')])
  assert.equal(render().isReading(), true)
  await render().selectFiles([imageFile('c.png')])
  let value = render()
  assert.equal(value.error, '正在读取附件，请稍候再添加')
  assert.deepEqual(names(value), ['a.png'])
  assert.equal(reader.calls.length, 1)
  assert.equal(jobs.length, 1)
  assert.equal(jobs[0].options.signal.aborted, false)
  settleJob(jobs[0], imageResult(imageFile('b.png')))
  await flush()
  await inFlight
  value = render()
  assert.deepEqual(names(value), ['a.png', 'b.png'])
  assert.equal(value.reading, false)
  assert.equal(value.error, '')
})

test('cancelReading aborts the signal, keeps attachments and drops a late result', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('a.png')])
  await flush()
  const jobs = controlledReads({ honorAbort: false })
  const inFlight = render().selectFiles([imageFile('b.png')])
  assert.equal(render().isReading(), true)
  render().cancelReading()
  let value = render()
  assert.equal(value.isReading(), false)
  assert.equal(value.reading, false)
  assert.deepEqual(names(value), ['a.png'])
  assert.equal(value.error, '')
  assert.equal(jobs[0].options.signal.aborted, true)
  settleJob(jobs[0], imageResult(imageFile('b.png')))
  await flush()
  await inFlight
  value = render()
  assert.deepEqual(names(value), ['a.png'])
  assert.equal(value.error, '')
  assert.equal(value.reading, false)
})

test('setAttachments during a read replaces the draft and invalidates the stale read', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('old.png')])
  await flush()
  const jobs = controlledReads()
  const inFlight = render().selectFiles([imageFile('late.png')])
  await tick()
  render().setAttachments([imageAttachment('draft.png')])
  let value = render()
  assert.equal(jobs[0].options.signal.aborted, true)
  assert.deepEqual(names(value), ['draft.png'])
  assert.equal(value.error, '')
  assert.equal(value.reading, false)
  settleJob(jobs[0], imageResult(imageFile('late.png')))
  await flush()
  await inFlight
  value = render()
  assert.deepEqual(names(value), ['draft.png'])
  assert.equal(value.error, '')
})

test('removeAttachment during a read invalidates the stale batch and keeps the rest', async t => {
  const { render } = setup(t)
  render().setAttachments([imageAttachment('a.png'), imageAttachment('b.png')])
  const jobs = controlledReads({ honorAbort: false })
  const inFlight = render().selectFiles([imageFile('c.png')])
  await tick()
  render().removeAttachment(0)
  assert.equal(jobs[0].options.signal.aborted, true)
  assert.deepEqual(names(render()), ['b.png'])
  settleJob(jobs[0], imageResult(imageFile('c.png')))
  await flush()
  await inFlight
  assert.deepEqual(names(render()), ['b.png'])
})

test('setAttachments replaces the list and clears errors; removeAttachment drops one item', async t => {
  const { render } = setup(t)
  await render().selectFiles([imageFile('a.png'), documentFile('b.pdf')])
  assert.equal(render().error, '文档不能和图片一起发送')
  render().setAttachments([imageAttachment('x.png'), imageAttachment('y.png')])
  let value = render()
  assert.deepEqual(names(value), ['x.png', 'y.png'])
  assert.equal(value.error, '')
  render().removeAttachment(0)
  value = render()
  assert.deepEqual(names(value), ['y.png'])
  render().removeAttachment(5)
  assert.deepEqual(names(render()), ['y.png'])
  render().setAttachments([])
  assert.deepEqual(render().attachments, [])
})

test('a successful read clears the previous error', async t => {
  const { render } = setup(t)
  await render().selectFiles([imageFile('a.png'), documentFile('b.pdf')])
  assert.equal(render().error, '文档不能和图片一起发送')
  immediateReads()
  await render().selectFiles([imageFile('c.png')])
  await flush()
  const value = render()
  assert.equal(value.error, '')
  assert.deepEqual(names(value), ['c.png'])
})

test('a single document is appended as one batch and cannot mix with another', async t => {
  const { render } = setup(t)
  immediateReads(documentResult)
  await render().selectFiles([documentFile('报告.pdf', 3000)])
  await flush()
  let value = render()
  assert.deepEqual(names(value), ['报告.pdf'])
  assert.equal(value.attachments[0].kind, 'document')
  assert.equal(value.attachments[0].size, 3000)
  assert.equal(value.error, '')
  await render().selectFiles([documentFile('第二份.pdf')])
  value = render()
  assert.equal(value.error, '每条消息只能添加一份文档')
  assert.deepEqual(names(value), ['报告.pdf'])
  assert.equal(reader.calls.length, 1)
})

test('decoded sizes, not declared sizes, decide the final composition', async t => {
  const { render } = setup(t)
  render().setAttachments([imageAttachment('旧图.png', 9 * 1024 * 1024)])
  const jobs = controlledReads()
  const files = [imageFile('大图一.png', 5 * 1024 * 1024), imageFile('大图二.png', 5 * 1024 * 1024)]
  const reading = render().selectFiles(files)
  assert.equal(reader.calls.length, 1)
  settleJob(jobs[0], imageAttachment('大图一.png', 6 * 1024 * 1024))
  await flush()
  assert.equal(reader.calls.length, 2)
  settleJob(jobs[1], imageAttachment('大图二.png', 6 * 1024 * 1024))
  await flush()
  await reading
  const value = render()
  assert.equal(value.error, '图片总大小不能超过 20 MiB')
  assert.deepEqual(names(value), ['旧图.png'])
  assert.equal(value.reading, false)
  assert.equal(value.isReading(), false)
})

test('readingLabel follows read progress while the read is pending', async t => {
  const { render } = setup(t)
  const jobs = controlledReads()
  const reading = render().selectFiles([documentFile('资料.pdf')])
  assert.equal(render().readingLabel, '正在读取附件…')
  jobs[0].options.onProgress('正在读取 PDF · 1/1 页')
  assert.equal(render().readingLabel, '正在读取 PDF · 1/1 页')
  settleJob(jobs[0], documentResult(documentFile('资料.pdf')))
  await flush()
  await reading
  assert.equal(render().reading, false)
  assert.deepEqual(names(render()), ['资料.pdf'])
})

test('a disabled composer rejects selection without reading or clearing attachments', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('a.png')])
  await flush()
  reader.calls.length = 0
  await render(true).selectFiles([imageFile('b.png')])
  const value = render(true)
  assert.equal(value.error, '请等当前消息处理完，再添加附件')
  assert.deepEqual(names(value), ['a.png'])
  assert.equal(value.reading, false)
  assert.equal(reader.calls.length, 0)
})

test('disabling the composer during a read discards the decoded batch', async t => {
  const { render } = setup(t)
  immediateReads()
  await render().selectFiles([imageFile('旧图.png')])
  await flush()
  const jobs = controlledReads({ honorAbort: false })
  const inFlight = render().selectFiles([imageFile('新图.png')])
  assert.equal(render().isReading(), true)
  render(true)
  settleJob(jobs[0], imageResult(imageFile('新图.png')))
  await flush()
  await inFlight
  const value = render(true)
  assert.deepEqual(names(value), ['旧图.png'])
  assert.equal(value.error, '当前消息正在处理，请稍后重新添加附件')
  assert.equal(value.reading, false)
})

test('unmount aborts an in-flight read and a late result is ignored', async t => {
  const { render, unmount } = setup(t)
  const jobs = controlledReads({ honorAbort: false })
  const reading = render().selectFiles([imageFile('未完成.png')])
  await tick()
  assert.equal(jobs.length, 1)
  unmount()
  assert.equal(jobs[0].options.signal.aborted, true)
  settleJob(jobs[0], imageResult(imageFile('未完成.png')))
  await flush()
  await reading
  assert.equal(reader.calls.length, 1)
})
