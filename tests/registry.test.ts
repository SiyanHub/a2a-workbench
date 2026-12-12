import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,writeFileSync,readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer,type Server } from 'node:http'
import { Store,card,current } from '../src/store.ts'
import { EngineLoop } from '../src/engine.ts'
import { Registry } from '../src/agents.ts'
import { decode } from '../src/clients.ts'
import { sample,buildPlan } from '../src/protocol.ts'
import { usage,proof } from '../src/proof.ts'
import { plan,simulated } from './fixture.ts'
import { createApp } from '../src/app.ts'

const dir=()=>mkdtempSync(join(tmpdir(),'a2a-registry-'))
const member={engine:'extractor',kind:'http',name:'摘录员',skills:['text.extract'],port:4889}
const save=(root:string,...agents:unknown[])=>writeFileSync(join(root,'agents.json'),JSON.stringify(agents))
async function listen(server:Server){
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve))
  const address=server.address()
  assert(address&&typeof address==='object')
  return address.port
}
async function settle(store:Store,id:string){
  for(let i=0;i<300;i++){
    const goal=store.get(id)
    if(!goal.jobs.some(j=>j.state==='running'||j.state==='queued'))return goal
    await sleep(10)
  }
  throw Error('未按期结束')
}

test('配置只能注册已知协议和本机端口，不能覆盖内置身份或充当负责人',()=>{
  const root=dir()
  for(const patch of [{port:0},{engine:'codex'},{name:'Claude Code'},{skills:[]},{skills:['bad()']},{kind:'other'},{url:'https://example.test'}]){
    save(root,{...member,...patch})
    assert.throws(()=>new Registry(root))
  }
  save(root,member,member)
  assert.throws(()=>new Registry(root))
  save(root,member)
  const registry=new Registry(root)
  assert.throws(()=>registry.team({lead:member.engine,workers:['codex']}))
  assert.throws(()=>registry.team({lead:'codex',workers:['ghost']}))
  assert.throws(()=>buildPlan('goal',sample,JSON.stringify(plan),member.skills),/没有可用成员/)
})

test('三个成员按能力并行执行，专用成员只接提取任务，统计与导出一致',async t=>{
  const root=dir(),received:string[]=[]
  const server=createServer(async(req,res)=>{
    if(req.url==='/health')return res.end(JSON.stringify({engine:member.engine,ready:true}))
    const chunks=[]
    for await(const part of req)chunks.push(part)
    const input=JSON.parse(Buffer.concat(chunks).toString())
    received.push(input.skill)
    res.end(JSON.stringify({requestId:input.requestId,text:'完成 [P1]',session:'test-1',tokens:19,costUsd:0.012}))
  })
  const port=await listen(server)
  t.after(()=>server.close())
  save(root,{...member,port})
  const mock=simulated()
  const {app,store}=createApp(root,{call:call=>call.engine===member.engine?store.registry.call(call):mock(call),
    health:async()=>sample.workers.map(engine=>({engine,ready:true,installed:true,status:'模拟',version:'test'}))})
  t.after(()=>app.close())
  const h={host:'127.0.0.1:4737'}
  const token=(await app.inject({url:'/api/init',headers:h})).json().token
  const clients=(await app.inject({url:'/api/clients',headers:h})).json()
  assert.equal(clients.at(-1).ready,true)
  assert.equal(clients.at(-1).lead,false)
  const reply=await app.inject({url:'/api/goals',method:'POST',headers:{...h,'x-a2a-token':token},
    payload:{...sample,workers:[...sample.workers,member.engine],requestId:'three-agents'}})
  assert.equal(reply.statusCode,200)
  const g=await settle(store,reply.json().id)
  assert.equal(g.phase,'delivered')
  assert.deepEqual(received,['text.extract'])
  assert.equal(current(card(g,'progress'))?.engine,member.engine)
  assert(proof(g).workersCovered&&proof(g).verified)
  const record=JSON.parse(readFileSync(join(store.folder(g),'record.json'),'utf8'))
  assert.deepEqual(record.usage,usage(g))
  assert.equal(record.usage[2].tokens.value,19)
  assert.equal(record.usage[2].costUsd.value,0.012)
  assert.equal(record.usage[0].costUsd.value,null)
  assert.equal(JSON.stringify(record).includes('127.0.0.1'),false)
  g.team![2].skills=['text.analyze']
  assert.equal(proof(g).verified,false)
})

test('服务重启后不能把原资料发送到同名新端口，恢复配置后方可重试',async()=>{
  const root=dir()
  save(root,member)
  const db=new Store(root)
  const g=db.create({...sample,workers:['codex',member.engine]})
  db.close()
  save(root,{...member,port:4915})
  const changed=new Store(root)
  const loop=new EngineLoop(changed,async()=>assert.fail('不应发起请求'))
  loop.start()
  assert.match(changed.get(g.id).jobs[0].error!,/配置已改变/)
  await loop.stop()
  changed.close()
  save(root,member)
  const restored=new Store(root)
  assert(restored.compatible(restored.get(g.id)))
  const retry=new EngineLoop(restored,simulated())
  retry.control(g.id,'retry')
  retry.start()
  try{assert.equal((await settle(restored,g.id)).phase,'delivered')}
  finally{await retry.stop();restored.close()}
})

test('审核持有执行权时关闭数据库，重启后旧结果被拒，重试保留交差及已通过的分支',async()=>{
  const root=dir(),original=new Store(root)
  const g=original.create({...sample,workers:['codex']})
  const mock=simulated()
  const before=new EngineLoop(original,mock)
  const [lead,worker]=original.registry.lanes
  for(const lane of [lead,worker,lead,worker]){
    await before.process(original.claim(lane)!,new AbortController())
  }
  const stale=original.claim(lead)!
  assert.equal(stale.job.kind,'review')
  original.change(g.id,x=>{x.jobs.at(-1)!.until=Date.now()-100})
  original.close()
  const restored=new Store(root)
  const loop=new EngineLoop(restored,mock)
  loop.start()
  try{
    const failed=restored.get(g.id)
    assert.equal(failed.jobs.at(-1)?.state,'failed')
    assert.equal(restored.finish(stale,()=>assert.fail()),false)
    assert.equal(card(failed,'result').state,'blocked')
    loop.control(g.id,'retry')
    const end=await settle(restored,g.id)
    assert.equal(end.phase,'delivered')
    assert.equal(end.jobs.filter(j=>j.kind==='work').length,3)
    assert.equal(current(card(end,'risks'))?.id,stale.job.target)
    assert(proof(end).verified)
  }finally{await loop.stop();restored.close()}
})

test('缺失费用与零费用分开，Claude 包含缓存用量，Codex 不重复累计缓存',()=>{
  const row={subtype:'success',result:'OK',total_cost_usd:0,usage:{input_tokens:3,output_tokens:2,cache_read_input_tokens:7}}
  const claude=decode('claude',{out:JSON.stringify(row),err:'',code:0},80)
  assert.equal(claude.tokens,12)
  assert.equal(claude.costUsd,0)
  const out=[{type:'item.completed',item:{type:'agent_message',text:'ok'}},
    {type:'turn.completed',usage:{input_tokens:20,output_tokens:3,cached_input_tokens:10}}].map(x=>JSON.stringify(x)).join('\n')
  const codex=decode('codex',{out,err:'',code:0},10)
  assert.equal(codex.tokens,23)
  assert.equal(codex.costUsd,undefined)
})

test('本地服务身份不符时不传资料，错配的回复不能交差',async t=>{
  let matches=false,sent=0
  const server=createServer((req,res)=>{
    if(req.method==='GET')res.end(JSON.stringify({ready:true,engine:matches?member.engine:'other'}))
    else{sent++;res.end(JSON.stringify({session:'test',text:'OK',requestId:'wrong'}))}
  })
  const root=dir(),port=await listen(server)
  t.after(()=>server.close())
  save(root,{...member,port})
  const registry=new Registry(root)
  const call=()=>registry.call({engine:member.engine,skill:'text.extract',prompt:'测试',cwd:root,signal:new AbortController().signal})
  await assert.rejects(call,/标识不符/)
  assert.equal(sent,0)
  matches=true
  await assert.rejects(call,/请求编号/)
  assert.equal(sent,1)
})

test('星瑶任务取消只停止对应尝试，旧结果不再写入',async t=>{
  let stopped=0,started=false
  const server=createServer(async(req,res)=>{
    const chunks=[]
    for await(const part of req)chunks.push(part)
    const body=chunks.length?JSON.parse(Buffer.concat(chunks).toString()):{}
    let result:object={}
    if(req.url==='/api/health')result={app:'xingyao'}
    if(req.url==='/api/sessions')result={id:'session1'}
    if(req.url==='/api/sessions/session1/runs'){
      result={run:{id:'run1',sessionId:'session1',mode:body.mode,requestId:body.requestId,status:'running',attempt:1}}
    }
    if(req.url==='/api/runs/run1'){
      started=true
      result={run:{id:'run1',attempt:1,status:'running'}}
    }
    if(req.url==='/api/runs/run1/cancel')stopped=body.attempt
    res.end(JSON.stringify(result))
  })
  const root=dir(),port=await listen(server)
  t.after(()=>server.close())
  save(root,{...member,kind:'xingyao',port})
  const ctrl=new AbortController()
  const registry=new Registry(root)
  const result=assert.rejects(registry.call({engine:member.engine,prompt:'test',skill:'text.extract',cwd:root,signal:ctrl.signal}),/abort/i)
  for(let i=0;i<200&&!started;i++)await sleep(10)
  ctrl.abort()
  await result
  assert(started)
  assert.equal(stopped,1)
})

test('旧版记录无成员快照也可重启执行，未参与交付的成员不能通过全员核对',async()=>{
  const root=dir(),db=new Store(root)
  const {id}=db.create({...sample,workers:['codex']})
  db.change(id,g=>{delete g.team})
  db.close()
  const store=new Store(root)
  const loop=new EngineLoop(store,simulated())
  loop.start()
  try{
    const goal=await settle(store,id)
    assert.equal(goal.phase,'delivered')
    assert(proof(goal).verified)
    goal.workers.push('claude')
    assert.equal(proof(goal).workersCovered,false)
    assert.equal(proof(goal).verified,false)
  }finally{await loop.stop();store.close()}
})
