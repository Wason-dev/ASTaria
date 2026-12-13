import test from 'node:test'
import assert from 'node:assert/strict'
import { streamedNativeResponse } from '../mobile/runtime/networkStream.ts'
import { readCompletionStream } from '../server/completionStream.mjs'
const bytes = value => Buffer.from(value).toString('base64')
const flush = () => new Promise(r=>setImmediate(r))
function transport(signal) {
 let emit, cancelled=0
 const response=streamedNativeResponse(e=>{emit=e},()=>cancelled++,signal)
 return {response,emit:e=>emit(e),get cancelled(){return cancelled}}
}
test('native SSE exposes reasoning before network completion, including split Chinese UTF8', async()=>{
 const f=transport(); f.emit({type:'headers',status:200,headers:{'content-type':'text/event-stream'}})
 const response=await f.response, events=[];let done=false
 const reading=readCompletionStream(response,{maxBytes:4*1024*1024,onDelta:e=>events.push(e)}).then(r=>{done=true;return r})
 const line=Buffer.from('data: '+JSON.stringify({choices:[{delta:{reasoning_content:'正在核对中文思考'}}]})+'\n\n')
 const split=line.indexOf(Buffer.from('中文'))+1
 f.emit({type:'chunk',data:line.subarray(0,split).toString('base64')});f.emit({type:'chunk',data:line.subarray(split).toString('base64')})
 await flush();assert.equal(events[0].delta,'正在核对中文思考');assert.equal(done,false)
 f.emit({type:'chunk',data:bytes('data: '+JSON.stringify({choices:[{delta:{content:'答复'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});f.emit({type:'end'})
 const result=await reading;assert.equal(result.choices[0].message.reasoning_content,'正在核对中文思考')
})
test('abort before and after headers cancels transport and ignores late chunks',async()=>{
 for(const headed of [false,true]) {
  const controller=new AbortController(),f=transport(controller.signal)
  let result
  if(headed){f.emit({type:'headers',status:200,headers:{}});result=(await f.response).text()}else result=f.response
  const rejection=assert.rejects(result,/已取消/);controller.abort();await rejection;assert.equal(f.cancelled,1)
  f.emit({type:'chunk',data:bytes('迟到')});f.emit({type:'end'});assert.equal(f.cancelled,1)
 }
})
test('reader cancellation and native failures terminate rather than report success',async()=>{
 const f=transport();f.emit({type:'headers',status:200,headers:{}});const response=await f.response
 await response.body.cancel();assert.equal(f.cancelled,1)
 const g=transport();g.emit({type:'headers',status:200,headers:{}});const reading=(await g.response).text();g.emit({type:'error',error:'断流'});await assert.rejects(reading,/断流/)
})
test('redirects, absent headers and oversized native response are rejected',async()=>{
 const f=transport();const rejected=assert.rejects(f.response,/重定向/);f.emit({type:'headers',status:302,headers:{}});await rejected
 const g=transport();const missing=assert.rejects(g.response,/响应头/);g.emit({type:'end'});await missing
 const h=transport();h.emit({type:'headers',status:200,headers:{}});const reading=(await h.response).text();const rejectedRead=assert.rejects(reading,/过多/)
 const chunk=bytes(Buffer.alloc(1024*1024));for(let i=0;i<5;i++)h.emit({type:'chunk',data:chunk});await rejectedRead;assert.equal(h.cancelled,1)
})

test('Capacitor callback bridge forwards every chunk immediately and cancels a pending native call',async()=>{
 const {readFile}=await import('node:fs/promises'),{stripTypeScriptTypes}=await import('node:module'),{compileFunction}=await import('node:vm')
 const source=stripTypeScriptTypes(await readFile(new URL('../mobile/runtime/nativeNetworkStream.ts',import.meta.url),'utf8')).replace(/^import .+$/gm,'').replace(/^export /gm,'')
 let callback,resolveRegistration,cancels=0
 const plugin={request:(_input,cb)=>{callback=cb;return new Promise(resolve=>{resolveRegistration=resolve})},cancel:async()=>{cancels++}}
 const run=compileFunction(source+'\nreturn nativeStreamRequest',['Capacitor','registerPlugin','assertNativeNetworkRequest','crypto','DOMException'])(
  {isPluginAvailable:()=>true},()=>plugin,()=>{},globalThis.crypto,DOMException)
 const controller=new AbortController(),events=[];let completed=false
 const call=run({url:'https://api.deepseek.com/chat/completions',method:'POST',body:'{}'},e=>events.push(e),controller.signal).then(()=>{completed=true})
 callback({type:'headers',status:200,headers:{}});callback({type:'chunk',data:bytes('第一段')});assert.equal(events.length,2);assert.equal(completed,false)
 const rejected=assert.rejects(call,/已取消/);controller.abort();await rejected
 resolveRegistration('native-call');await flush();assert.ok(cancels>=1)
 callback({type:'chunk',data:bytes('迟到')});assert.equal(events.length,2)
})
