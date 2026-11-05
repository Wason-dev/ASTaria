import { initialTaskSchedule } from './autoSchedule.mjs'
import { blocksForDay, dayCapacity, minuteOf, timeOf } from '../src/planner/model.ts'
import { localDay } from '../src/home/agenda.ts'
import { taskTimingBounds } from './taskTiming.mjs'
import { currentPlanWeek, sessionPlanWeek } from './freeTimePlan.mjs'

const instant = (date, time) => new Date(`${date}T${time}:00`).getTime()
const addDay = (date, offset) => { const d = new Date(`${date}T12:00:00`); d.setDate(d.getDate() + offset); return localDay(d) }
const duration = block => minuteOf(block.end) - minuteOf(block.start)
const priority = { high: 0, normal: 1, low: 2 }
const before = (a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start)
const overlaps = (a, b) => a.date === b.date && a.start < b.end && b.start < a.end
export const preserveExistingPlansRequested = text => /(?:不要|别|不用|不)(?:自动)?(?:移动|挪动|挪|调整|重排)(?:原(?:有|来)的?)?(?:事项|任务|余时|已排|安排)|(?:保留|保持)(?:原(?:有|来)的?)?(?:事项|任务|余时|已排|安排).{0,6}(?:不变|原样)/u.test(text)

/** Provenance, not titles or numerical task importance, identifies background study. */
export function yieldableFreeTime(block, { tasks, goals, completed = new Set(), now }) {
  const task = tasks.find(task => task.id === block.taskId)
  const goal = goals.find(goal => goal.id === task?.freeTimeGoalId && goal.taskId === task.id && goal.status === 'active')
  if (!task || task.deletedAt || task.status !== 'todo' || !goal || block.locked !== false || completed.has(block.id)
    || !(duration(block) > 0) || !Number.isFinite(instant(block.date, block.start)) || instant(block.date, block.start) <= now.getTime()) return false
  // A stage already completed, or an explicit temporal relationship, is not
  // fungible spare-time capacity. Preserve it until the relationship is resolved.
  if (task.occurrence || task.startAt || task.relations?.length || tasks.some(other => !other.deletedAt && other.relations?.some(r => r.kind === 'task' && r.id === task.id))) return false
  if (goal.planWeeks?.length && sessionPlanWeek(goal, block.id)?.week !== currentPlanWeek(goal)?.week) return false
  return true
}

/** Relocate existing study sessions, preserving identity, duration and stage.
 * New ordinary work has already claimed its slots in the projected snapshot.
 * Lack of space releases only the future session, never its goal or history. */
function placeStudy(state, allTasks, candidates, plans, context, bufferMin) {
  const ids = new Set(candidates.map(b => b.id)), working = { ...state, blocks: [...state.blocks.filter(b => !ids.has(b.id)), ...plans] }
  const goals = new Map(context.goals.map(g => [g.taskId, g]))
  const floor = new Map()
  for (const p of plans) floor.set(p.date, Math.max(floor.get(p.date) ?? 0, minuteOf(p.end)))
  const ordered = [...candidates].sort((a,b) => (goals.get(a.taskId)?.targetDate ?? '9999').localeCompare(goals.get(b.taskId)?.targetDate ?? '9999')
    || (priority[goals.get(a.taskId)?.priority] ?? 1) - (priority[goals.get(b.taskId)?.priority] ?? 1) || before(a,b) || a.id.localeCompare(b.id))
  const changes = [], shortfalls = []
  for (const old of ordered) {
    const task = allTasks.find(t => t.id === old.taskId), goal = goals.get(old.taskId), minutes = duration(old)
    const bounds = taskTimingBounds(task, working, allTasks)
    const due = task.due ? new Date(task.due.length === 10 ? `${addDay(task.due,1)}T00:00:00` : task.due).getTime() : Infinity
    let next, maxFreeMin = 0
    for (let offset=0; offset<7 && !next; offset++) {
      const date = addDay(old.date, offset)
      if (goal.targetDate && date > goal.targetDate) break
      const zero = instant(date,'00:00')
      if (zero >= Math.min(due,bounds.notAfter) || bounds.unresolved.length) break
      const occupied = blocksForDay(working,allTasks,date)
      for (const range of dayCapacity(working,allTasks,date,context.now).remaining) {
        let start = Math.max(range.start, floor.get(date) ?? 0, (bounds.notBefore-zero)/60000,
          offset===0 ? minuteOf(old.start) : 0)
        let end = Math.min(range.end, (Math.min(due,bounds.notAfter)-zero)/60000)
        for (const b of occupied) {
          if (minuteOf(b.end) <= start) start = Math.max(start,minuteOf(b.end)+bufferMin)
          if (minuteOf(b.start) >= end) end = Math.min(end,minuteOf(b.start)-bufferMin)
        }
        start=Math.ceil(start/5)*5; end=Math.floor(end)
        maxFreeMin=Math.max(maxFreeMin,end-start)
        if (end-start>=minutes) { next={...old,date,start:timeOf(start),end:timeOf(start+minutes)};break }
      }
    }
    if (next) working.blocks.push(next)
    if (!next || before(old,next)!==0 || old.end!==next.end) {
      changes.push({ before:old,after:next??null,taskId:task.id,goalId:goal.id,title:task.title,minutes,
        schedulingClass:'free-time',priorityScope:'within-free-time',freeTimePriority:goal.priority ?? 'normal' })
      if (!next) shortfalls.push({taskId:task.id,goalId:goal.id,title:task.title,sessionId:old.id,remainingMin:minutes,
        schedulingClass:'free-time',priorityScope:'within-free-time',freeTimePriority:goal.priority ?? 'normal',
        maxFreeMin:Math.max(0,maxFreeMin),date:old.date,cause:'higher_priority_work',reason:'普通任务先安排后，原学习日期起七天内及目标截止前没有容纳本次完整学习的空档；目标和已完成记录保留'})
    }
  }
  return { changes, shortfalls, working }
}

/** Pure automatic placement: release future spare-time capacity for ordinary
 * tasks first, then move only the study days actually claimed by that work. */
export function initialTaskScheduleWithFreeTime(options, context) {
  const {state,allTasks,now}=options
  const policy={...context,tasks:allTasks,now}
  const tasks=options.tasks.filter(t=>!t.freeTimeGoalId && t.kind!=='reminder' && ['todo','doing'].includes(t.status))
  const inRange=block=>tasks.some(t=>{
    const exact=options.dateByTask?.get(t.id) ?? t.occurrence?.date
    const first=exact ?? (t.startAt && t.startAt>localDay(now)?t.startAt:localDay(now))
    const last=exact ?? (t.due ? localDay(new Date(t.due.length===10?`${t.due}T12:00:00`:t.due)) : addDay(first,6))
    return block.date>=first && block.date<=last
  })
  const available=state.blocks.filter(b=>inRange(b)&&yieldableFreeTime(b,policy)).sort(before).slice(0,64)
  if(!available.length)return {...initialTaskSchedule(options),freeTimeChanges:[],freeTimeShortfalls:[]}
  const released=new Set(available.map(b=>b.id))
  const probe=initialTaskSchedule({...options,state:{...state,blocks:state.blocks.filter(b=>!released.has(b.id))}})
  const dates=new Set(probe.plans.filter(p=>available.some(b=>b.date===p.date&&b.start<p.end)).map(p=>p.date))
  const candidates=available.filter(b=>dates.has(b.date)),ids=new Set(candidates.map(b=>b.id))
  // Evidence uses the exact released snapshot used for final placement.
  const result=initialTaskSchedule({...options,state:{...state,blocks:state.blocks.filter(b=>!ids.has(b.id))}})
  const reflow=placeStudy(state,allTasks,candidates,result.plans,policy,options.bufferMin??10)
  for(const e of result.evidence) e.yieldedFreeTime=reflow.changes.filter(c=>e.chosen.some(p=>c.before.date===p.date))
    .map(c=>({sessionId:c.before.id,goalId:c.goalId,title:c.title,from:{date:c.before.date,start:c.before.start,end:c.before.end},to:c.after?{date:c.after.date,start:c.after.start,end:c.after.end}:null}))
  return {...result,freeTimeChanges:reflow.changes,freeTimeShortfalls:reflow.shortfalls}
}

/** Exact user/model placements keep their requested time. Overlapping flexible
 * study is moved automatically instead of making the model shuffle each block. */
export function yieldFreeTimeForPlans({state,allTasks,plans,now,bufferMin=10},context) {
  const policy={...context,tasks:allTasks,now}, placed=new Set(plans.map(p=>p.id))
  const incoming=plans.filter(p=>!allTasks.find(t=>t.id===p.taskId)?.freeTimeGoalId)
  const movable=state.blocks.filter(b=>!placed.has(b.id)&&yieldableFreeTime(b,policy))
  const firstConflict=new Map()
  for(const b of movable) if(incoming.some(p=>overlaps(p,b))) firstConflict.set(b.date,
    Math.min(firstConflict.get(b.date)??1440,minuteOf(b.start)))
  // Release the following flexible sessions too, so the first displaced study
  // can take the second one's place rather than reversing their order.
  const candidates=movable.filter(b=>minuteOf(b.start)>=(firstConflict.get(b.date)??Infinity))
  if(!candidates.length)return {changes:[],shortfalls:[]}
  const base={...state,blocks:state.blocks.filter(b=>!placed.has(b.id))}
  return placeStudy(base,allTasks,candidates,plans,policy,bufferMin)
}
export const freeTimeChangeActions=changes=>changes.map(c=>c.after?{type:'save-block',block:c.after}:{type:'delete-block',id:c.before.id})
