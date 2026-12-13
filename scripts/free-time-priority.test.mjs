import test from 'node:test'
import assert from 'node:assert/strict'
import { createDatabase } from '../server/database.mjs'
import { createCompanion } from '../server/companion.mjs'
import { createFreeTime } from '../server/freeTime.mjs'
import { createXixi } from '../server/xixi.mjs'
import { initialTaskScheduleWithFreeTime, freeTimeChangeActions, yieldFreeTimeForPlans } from '../server/freeTimePriority.mjs'
process.env.TZ='Asia/Shanghai'
const DATE='2027-11-02',NOW=new Date(`${DATE}T09:00:00+08:00`)
const edit=(db,action)=>db.updatePlanner(action,db.getPlanner().revision)
function fixture(t,{end='15:30',stage=false}={}){
 const db=createDatabase(':memory:');t.after(()=>db.close())
 for(const r of db.getPlanner().routines)edit(db,{type:'delete-routine',id:r.id})
 edit(db,{type:'save-routine',routine:{id:'free-lessons',title:'下午三节空课',kind:'available',weekdays:[0,1,2,3,4,5,6],start:'13:00',end,location:'学校',items:[],enabled:true}})
 const companion=createCompanion({db,now:()=>NOW}),freeTime=createFreeTime({db,now:()=>NOW})
 const goal=companion.saveFreeTimeGoal({title:'数学复习',priority:'high',minPerWeek:8,sessionMin:40,sessionMax:40,targetDate:DATE,...stage?{planWeeks:[{week:1,title:'函数',details:'函数复习'}]}:{}})
 const sessions=freeTime.schedule({date:DATE}).sessions
 const task=db.getTask(goal.taskId??freeTime.state({date:DATE}).goals[0].taskId)
 const old=[]
 for(const [i,b] of sessions.entries()){const block={...b,date:DATE,start:i===0?'13:00':'13:50',end:i===0?'13:40':'14:30',locked:false};delete block.goalId;delete block.title;delete block.completed;edit(db,{type:'save-block',block});old.push(block)}
 return {db,freeTime,companion,goal:freeTime.state({date:DATE}).goals[0],task,old}
}
function place(f,title){
 const task=f.db.createTask({title,estimateMin:40,due:DATE,importance:1,kind:'task'})
 const state=f.db.getPlanner(),result=initialTaskScheduleWithFreeTime({state,allTasks:f.db.listTasks(),tasks:[task],now:NOW,bufferMin:10,idForBlock:()=>`plan-${task.id}`},f.freeTime.priorityContext())
 const op=f.db.applyPlannerOperation({id:`op-${task.id}`,requestId:`req-${task.id}`,summary:'作业先安排',expectedRevision:state.revision,actions:[...result.plans.map(block=>({type:'save-block',block})),...freeTimeChangeActions(result.freeTimeChanges)]},{scenario:true})
 return {task,result,op}
}
test('first homework takes lesson one, next takes lesson two, with high-priority spare study yielding',t=>{
 const f=fixture(t),first=place(f,'数学作业')
 assert.equal(first.result.plans[0].start,'13:00')
 assert.deepEqual(f.old.map(b=>f.db.getPlanner().blocks.find(v=>v.id===b.id)?.start),['13:50','14:40'])
 assert.equal(first.result.freeTimeShortfalls.length,0)
 const second=place(f,'英语作业')
 assert.equal(second.result.plans[0].start,'13:50')
 const study=f.db.getPlanner().blocks.filter(b=>b.taskId===f.task.id)
 assert.equal(study.length,1);assert.equal(study[0].start,'14:40')
 assert.equal(second.result.freeTimeShortfalls.length,1);assert.equal(second.result.freeTimeShortfalls[0].remainingMin,40)
 assert.equal(f.db.getTask(f.task.id).status,'todo');assert.equal(f.freeTime.state({date:DATE}).goals[0].status,'active')
 f.db.undoOperation(second.op.id)
 assert.deepEqual(f.old.map(b=>f.db.getPlanner().blocks.find(v=>v.id===b.id)?.start),['13:50','14:40'])
 assert.equal(f.db.getPlanner().blocks.find(v=>v.id===first.result.plans[0].id).start,'13:00')
})
test('locked, completed, in-progress and already-started sessions never yield',t=>{
 const f=fixture(t);edit(f.db,{type:'save-block',block:{...f.old[0],locked:true}})
 f.freeTime.completeSession({sessionId:f.old[1].id})
 const task=f.db.createTask({title:'新作业',estimateMin:40,due:DATE})
 const result=initialTaskScheduleWithFreeTime({state:f.db.getPlanner(),allTasks:f.db.listTasks(),tasks:[task],now:NOW,idForBlock:()=> 'protected'},f.freeTime.priorityContext())
 assert.equal(result.plans[0].start,'14:40');assert.deepEqual(result.freeTimeChanges,[])
 edit(f.db,{type:'save-block',block:{...f.old[0],locked:false}})
 f.db.updateTask(f.task.id,{status:'doing'})
 assert.deepEqual(yieldFreeTimeForPlans({state:f.db.getPlanner(),allTasks:f.db.listTasks(),plans:[{id:'new',taskId:task.id,date:DATE,start:'13:00',end:'13:40',locked:false}],now:NOW},f.freeTime.priorityContext()).changes,[])
 f.db.updateTask(f.task.id,{status:'todo'})
 assert.deepEqual(yieldFreeTimeForPlans({state:f.db.getPlanner(),allTasks:f.db.listTasks(),plans:[{id:'new',taskId:task.id,date:DATE,start:'13:00',end:'13:40',locked:false}],now:new Date(`${DATE}T13:00:00+08:00`)},f.freeTime.priorityContext()).changes,[])
})
test('a rejected new task never moves study, and ordinary pre-existing tasks remain unchanged',t=>{
 const f=fixture(t),other=f.db.createTask({title:'不能动的普通任务',estimateMin:40,due:DATE})
 edit(f.db,{type:'save-block',block:{id:'ordinary',taskId:other.id,date:DATE,start:'14:40',end:'15:20',locked:false}})
 const task=f.db.createTask({title:'已经过期',estimateMin:40,due:'2027-11-01'})
 const result=initialTaskScheduleWithFreeTime({state:f.db.getPlanner(),allTasks:f.db.listTasks(),tasks:[task],now:NOW,idForBlock:()=> 'expired'},f.freeTime.priorityContext())
 assert.deepEqual(result.plans,[]);assert.deepEqual(result.freeTimeChanges,[])
 assert.equal(f.db.getPlanner().blocks.find(b=>b.id==='ordinary').start,'14:40')
})
test('shifted stage sessions keep identity, phase and completion feedback',t=>{
 const f=fixture(t,{stage:true});const ids=f.goal.planWeeks[0].sessionIds
 const added=place(f,'数学作业')
 assert.equal(added.result.freeTimeChanges.length,2)
 assert.deepEqual(f.freeTime.state({date:DATE}).goals[0].planWeeks[0].sessionIds,ids)
 f.freeTime.completeSession({sessionId:f.old[0].id,nextStep:'二次函数'})
 const state=f.freeTime.state({date:DATE})
 assert.equal(state.freeTimeProgress[0].completedCount,1)
 assert.equal(state.freeTimeFeedback[0].date,DATE);assert.equal(state.freeTimeFeedback[0].nextStep,'二次函数')
})
const call=(name,args)=>({choices:[{message:{role:'assistant',content:'',tool_calls:[{id:crypto.randomUUID(),type:'function',function:{name,arguments:JSON.stringify(args)}}]}}]})
const reply=()=>({choices:[{message:{role:'assistant',content:'已安排'}}]})
const input=text=>({requestId:crypto.randomUUID(),conversationId:'main',text,context:{page:'home',timezone:'Asia/Shanghai'}})
test('chat create_tasks persists homework and displaced study in one undoable creation operation',async t=>{
 const f=fixture(t),responses=[call('create_tasks',{tasks:[{title:'数学作业',kind:'task',estimateMin:40,due:DATE,scheduleMode:'auto'}]}),reply()]
 const xixi=createXixi({db:f.db,now:()=>NOW,complete:async()=>responses.shift()??reply()})
 const result=await xixi.chat(input('数学作业记一下安排好，预计40分钟'))
 assert.equal(result.status,'completed')
 const homework=f.db.listTasks().find(t=>t.title==='数学作业'),block=f.db.getPlanner().blocks.find(b=>b.taskId===homework.id)
 assert.equal(block.start,'13:00');assert.equal(f.db.getPlanner().blocks.find(b=>b.id===f.old[0].id).start,'13:50')
 const creation=f.db.listOperations().find(o=>o.changes?.some(c=>c.id===homework.id))
 f.db.undoOperation(creation.id)
 assert.deepEqual(f.db.getPlanner().blocks,f.old)
 assert.equal(f.db.getTask(homework.id),null)
})
test('explicit plan_tasks moves overlapping free-time and undo restores both',async t=>{
 const f=fixture(t),task=f.db.createTask({title:'明确作业',estimateMin:40,due:DATE}),responses=[call('read_planner',{date:DATE}),request=>{
  const read=JSON.parse(request.messages.findLast(m=>m.role==='tool').content)
  return call('plan_tasks',{expectedRevision:read.revision,plans:[{taskId:task.id,date:DATE,start:'13:00',end:'13:40'}]})
 },reply()]
 const xixi=createXixi({db:f.db,now:()=>NOW,complete:async request=>{const r=responses.shift();return typeof r==='function'?r(request):r??reply()}})
 const result=await xixi.chat(input('把明确作业排在今天13:00到13:40'))
 assert.equal(result.status,'completed');assert.equal(f.db.getPlanner().blocks.find(b=>b.id===f.old[0].id).start,'13:50')
 const op=result.operations.find(o=>o.kind==='planner');f.db.undoOperation(op.id);assert.deepEqual(f.db.getPlanner().blocks,f.old)
})
test('explicit preservation requests keep spare-time untouched when creating homework',async t=>{
 const f=fixture(t),responses=[call('create_tasks',{tasks:[{title:'新作业',kind:'task',estimateMin:40,due:DATE,scheduleMode:'auto'}]}),reply()]
 const xixi=createXixi({db:f.db,now:()=>NOW,complete:async()=>responses.shift()??reply()})
 await xixi.chat(input('加新作业40分钟，但不要移动原来的余时'))
 assert.deepEqual(f.old.map(b=>f.db.getPlanner().blocks.find(v=>v.id===b.id)),f.old)
 assert.equal(f.db.getPlanner().blocks.find(b=>!f.old.some(v=>v.id===b.id)).start,'14:40')
})
