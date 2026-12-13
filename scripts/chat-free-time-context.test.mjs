import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { createDatabase } from '../server/database.mjs'
import { createCompanion } from '../server/companion.mjs'
import { createLocalService } from '../server/index.mjs'

process.env.TZ = 'Asia/Shanghai'
const DATE = '2027-03-05'
const reply = content => ({ choices: [{ message: { role: 'assistant', content } }] })
const tool = (name, args) => ({ choices: [{ message: { role: 'assistant', content: null,
  tool_calls: [{ id: randomUUID(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] })
const environment = payload => JSON.parse(payload.messages.find(message => message.content?.startsWith('当前环境与数据库资料')).content.split('\n')[1])
const lastToolResult = payload => JSON.parse(payload.messages.findLast(message => message.role === 'tool').content)
const clock = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`

function serve(t, db, complete) {
  const service = createLocalService({ db, dataDirectory: ':memory:',
    vault: { status: async () => true, read: async () => 'test-only' }, complete })
  t.after(() => service.close())
  return service
}

function post(service, input) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(input)
    const req = Readable.from([Buffer.from(body)])
    req.method = 'POST'
    req.url = '/api/chat'
    req.socket = { remoteAddress: '127.0.0.1', localPort: 5188 }
    req.headers = { host: '127.0.0.1:5188', origin: 'http://127.0.0.1:5188', 'x-astaria-local': '1', 'content-type': 'application/json' }
    const res = { statusCode: 200, setHeader() {}, end(raw) { try { resolve({ status: this.statusCode, value: JSON.parse(raw) }) } catch (error) { reject(error) } } }
    service.middleware(req, res, () => reject(Error('Chat middleware did not handle request')))
  })
}

test('chat accepts a selected free-time goal and still rejects unknown context fields', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const goal = createCompanion({ db }).saveFreeTimeGoal({
    title: '三周学习计划', minPerWeek: 1, sessionMin: 20, sessionMax: 30,
    planWeeks: [1, 2, 3].map(week => ({ week, title: `第 ${week} 阶段` })),
  })
  const seen = []
  const service = serve(t, db, async payload => {
    seen.push(payload)
    return reply('计划可以从本周开始。')
  })
  const input = { requestId: randomUUID(), conversationId: db.getActiveConversation().id,
    text: '请细化这个已保存的长期计划', context: { page: 'home', timezone: 'Asia/Shanghai', freeTimeGoalId: goal.id } }
  const accepted = await post(service, input)
  assert.equal(accepted.status, 200)
  assert.equal(accepted.value.status, 'completed')
  assert.equal(seen.length, 1)
  const current = environment(seen[0])
  assert.equal(current.selectedFreeTimeGoal.id, goal.id)

  const rejected = await post(service, { ...input, requestId: randomUUID(), context: { ...input.context, unexpectedField: true } })
  assert.equal(rejected.status, 400)
  assert.match(rejected.value.error, /页面上下文包含不支持的字段/)
  assert.equal(seen.length, 1)
})

test('planner reads keep the free-time source so same-title math tasks stay distinguishable', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const goal = createCompanion({ db }).saveFreeTimeGoal({ title: '数学长期练习', minPerWeek: 1, sessionMin: 20, sessionMax: 30 })
  const freeMath = db.createTask({ title: '数学', freeTimeGoalId: goal.id, estimateMin: 25 })
  const plainMath = db.createTask({ title: '数学', estimateMin: 30 })
  const reminder = db.createTask({ title: '数学考试', kind: 'reminder', due: DATE })
  db.updatePlanner({ type: 'save-block', block: { id: 'free-math-plan', taskId: freeMath.id, date: DATE, start: '18:00', end: '18:25', locked: false } }, db.getPlanner().revision)
  db.updatePlanner({ type: 'save-block', block: { id: 'plain-math-plan', taskId: plainMath.id, date: DATE, start: '18:30', end: '19:00', locked: false } }, db.getPlanner().revision)
  const payloads = []
  const responses = [
    () => tool('read_planner', { date: DATE }),
    () => tool('read_planner', { date: DATE, section: 'blocks', limit: 1 }),
    () => tool('read_planner', { date: DATE, section: 'blocks', offset: 1, limit: 1 }),
    () => reply('两个数学任务已按来源区分。'),
  ]
  const service = serve(t, db, async payload => {
    payloads.push(payload)
    const next = responses.shift()
    assert.ok(next, `unexpected extra model round (${payloads.length})`)
    return next()
  })
  const result = await post(service, { requestId: randomUUID(), conversationId: db.getActiveConversation().id,
    text: '看看今天两个数学任务的时间安排', context: { page: 'calendar', timezone: 'Asia/Shanghai', date: DATE } })
  assert.equal(result.status, 200)
  assert.equal(result.value.status, 'completed')
  assert.equal(responses.length, 0)
  assert.equal(payloads.length, 4)

  // The live environment preview already separates the two identical titles.
  const previewRows = environment(payloads[0]).planner.nextSchedule.items.filter(item => item.kind === 'plan')
  const previewFree = previewRows.find(item => item.taskId === freeMath.id)
  const previewPlain = previewRows.find(item => item.taskId === plainMath.id)
  assert.equal(previewFree.title, '数学')
  assert.equal(previewPlain.title, '数学')
  assert.equal(previewFree.schedulingClass, 'free-time')
  assert.equal(previewFree.priorityScope, 'within-free-time')
  assert.equal(previewFree.freeTimeGoalId, goal.id)
  assert.equal(previewPlain.schedulingClass, 'task')
  assert.equal(Object.hasOwn(previewPlain, 'freeTimeGoalId'), false)

  // Overview projection: both rows keep their source and capacity is unchanged.
  const overview = lastToolResult(payloads[1])
  assert.equal(overview.type, 'planner_read')
  const day = overview.days[0]
  assert.equal(day.date, DATE)
  const overviewFree = day.blocks.items.find(item => item.id === 'free-math-plan')
  const overviewPlain = day.blocks.items.find(item => item.id === 'plain-math-plan')
  assert.equal(overviewFree.title, '数学')
  assert.equal(overviewPlain.title, '数学')
  assert.equal(overviewFree.schedulingClass, 'free-time')
  assert.equal(overviewFree.priorityScope, 'within-free-time')
  assert.equal(overviewFree.freeTimeGoalId, goal.id)
  assert.equal(overviewPlain.schedulingClass, 'task')
  assert.equal(Object.hasOwn(overviewPlain, 'freeTimeGoalId'), false)
  assert.equal(day.capacity.totalMin, 120)
  assert.equal(day.capacity.scheduledMin, 55)
  assert.equal(day.capacity.freeMin, 65)
  const taskItems = day.tasks.items
  assert.equal(taskItems.find(item => item.id === freeMath.id).schedulingClass, 'free-time')
  assert.equal(taskItems.find(item => item.id === plainMath.id).schedulingClass, 'task')
  assert.equal(taskItems.find(item => item.id === reminder.id).schedulingClass, 'reminder')

  // A truncated detailed page keeps the same label and points at the rest.
  const firstPage = lastToolResult(payloads[2]).days[0]
  assert.equal(firstPage.section, 'blocks')
  assert.equal(firstPage.blocks.truncated, true)
  assert.equal(firstPage.blocks.total, 2)
  assert.equal(firstPage.blocks.items.length, 1)
  assert.equal(firstPage.blocks.readMore.offset, 1)
  const firstRow = firstPage.blocks.items[0]
  assert.equal(firstRow.id, 'free-math-plan')
  assert.equal(firstRow.schedulingClass, 'free-time')
  assert.equal(firstRow.freeTimeGoalId, goal.id)
  assert.equal(firstRow.priorityScope, 'within-free-time')
  const secondPage = lastToolResult(payloads[3]).days[0]
  assert.equal(secondPage.blocks.truncated, false)
  assert.equal(secondPage.blocks.items.length, 1)
  assert.equal(secondPage.blocks.items[0].id, 'plain-math-plan')
  assert.equal(secondPage.blocks.items[0].schedulingClass, 'task')
  assert.equal(Object.hasOwn(secondPage.blocks.items[0], 'freeTimeGoalId'), false)
})

test('a budget-truncated overview keeps the timing source on the visible rows', async t => {
  const db = createDatabase(':memory:')
  t.after(() => db.close())
  const goal = createCompanion({ db }).saveFreeTimeGoal({ title: '数学长期练习', minPerWeek: 1, sessionMin: 20, sessionMax: 30 })
  const freeMath = db.createTask({ title: '数学', freeTimeGoalId: goal.id, estimateMin: 25 })
  const plainMath = db.createTask({ title: '数学', estimateMin: 30 })
  const place = (id, taskId, start, end) => db.updatePlanner({ type: 'save-block', block: { id, taskId, date: DATE,
    start: clock(start), end: clock(end), locked: false } }, db.getPlanner().revision)
  place('free-math-plan', freeMath.id, 18 * 60, 18 * 60 + 5)
  place('plain-math-plan', plainMath.id, 18 * 60 + 5, 18 * 60 + 10)
  // Long rows exhaust the per-day page budget of a seven-day read, so the
  // overview is truncated while the leading placements stay visible.
  for (let index = 0; index < 20; index++) {
    const task = db.createTask({ title: '很长的安排名称'.repeat(16), estimateMin: 5 })
    place(`long-${index}`, task.id, 18 * 60 + 10 + index * 5, 18 * 60 + 15 + index * 5)
  }
  const payloads = []
  const responses = [() => tool('read_planner', { date: DATE, days: 7 }), () => reply('这一周安排已读取。')]
  const service = serve(t, db, async payload => {
    payloads.push(payload)
    const next = responses.shift()
    assert.ok(next, `unexpected extra model round (${payloads.length})`)
    return next()
  })
  const result = await post(service, { requestId: randomUUID(), conversationId: db.getActiveConversation().id,
    text: '看看这一周安排', context: { page: 'calendar', timezone: 'Asia/Shanghai', date: DATE } })
  assert.equal(result.status, 200)
  assert.equal(result.value.status, 'completed')
  const day = lastToolResult(payloads[1]).days[0]
  assert.equal(day.date, DATE)
  assert.equal(day.blocks.truncated, true)
  assert.ok(day.blocks.items.length < day.blocks.total)
  assert.deepEqual(day.blocks.readMore, { tool: 'read_planner', date: DATE, section: 'blocks', offset: day.blocks.items.length })
  const visibleFree = day.blocks.items.find(item => item.id === 'free-math-plan')
  const visiblePlain = day.blocks.items.find(item => item.id === 'plain-math-plan')
  assert.equal(visibleFree.title, '数学')
  assert.equal(visibleFree.schedulingClass, 'free-time')
  assert.equal(visibleFree.priorityScope, 'within-free-time')
  assert.equal(visibleFree.freeTimeGoalId, goal.id)
  assert.equal(visiblePlain.title, '数学')
  assert.equal(visiblePlain.schedulingClass, 'task')
  assert.equal(Object.hasOwn(visiblePlain, 'freeTimeGoalId'), false)
})
