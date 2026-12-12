import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from '../src/app.ts'
import { decode } from '../src/clients.ts'
import { Store,current,card,lanes,command,type Goal } from '../src/store.ts'
import { EngineLoop } from '../src/engine.ts'
import { proof } from '../src/proof.ts'
import { buildPlan, decision, sample, sha } from '../src/protocol.ts'

const folder=()=>mkdtempSync(join(tmpdir(),'workbench-tests-'))
import { simulated, built, review, plan } from './fixture.ts'
async function settle(store:Store,id:string){
  for(let i=0;i<150;i++){
    const g=store.get(id)
    if(!g.jobs.some(j=>j.state==='running'||j.state==='queued'))return g
    await sleep(15)
  }
  throw new Error('没有按时结束')
}
test('拒绝不连通、循环依赖和重复编号的计划',()=>{
  for(const patch of [{dependsOn:['result']},{key:'risks'},{dependsOn:['ghost']}]){
    const p=structuredClone(plan)
    Object.assign(p.tasks[0],patch)
    assert.throws(()=>buildPlan('goal',sample,JSON.stringify(p)))
  }
  assert.throws(()=>buildPlan('goal',sample,JSON.stringify({...plan,finalKey:'progress'})))
})
test('主 Agent 的验收必须覆盖所有条件，并引用真实原文',()=>{
  const t=built.plan.tasks[0]
  assert.throws(()=>decision('goal',t,'sub','abc',t.checks,review('虚构')))
  assert.throws(()=>decision('goal',t,'sub','abc',t.checks,review('abc',true,true)))
  assert.throws(()=>decision('goal',t,'sub','abc',t.checks,'{}'))
  assert.equal(decision('goal',t,'sub','abc',t.checks,review('abc')).review.decision,'accept')
})
test('同一请求重放、两个连接抢单、过期归还和旧结果隔离',()=>{
  const dir=folder(),db=new Store(dir),other=new Store(dir)
  const g=db.create(sample,'same-request')
  assert.equal(other.create(sample,'same-request').id,g.id)
  assert.throws(()=>db.create({...sample,title:'改内容'},'same-request'))
  const ticket=db.claim(lanes[0])!
  assert.equal(other.claim(lanes[0]),undefined)
  db.change(g.id,x=>x.jobs[0].until=Date.now()-200)
  assert.equal(other.renew(ticket),false)
  other.expire()
  other.change(g.id,g=>command(g,'retry'))
  const next=other.claim(lanes[0])!
  assert.notEqual(ticket.token,next.token)
  assert.equal(db.finish(ticket,()=>assert.fail()),false)
  other.close();db.close()
  const reopen=new Store(dir)
  assert.equal(reopen.get(g.id).jobs.at(-1)!.token,next.token)
  reopen.close()
})
test('模拟两种客户端并发、退回一次、只取新版本、最终审核和文件哈希',async()=>{
  const store=new Store(folder()),loop=new EngineLoop(store,simulated(1))
  const start=store.create(sample)
  loop.start()
  try{
    const g=await settle(store,start.id)
    assert.equal(g.phase,'delivered')
    const a=card(g,'progress'),b=card(g,'risks'),end=card(g,'result')
    assert.notEqual(a.submissions[0].engine,b.submissions[0].engine)
    assert.equal(a.submissions.length,1)
    assert.equal(b.submissions.length,2)
    assert.equal(b.submissions[0].audit?.review.decision,'return')
    assert.equal(current(end)?.inputs[1].id,b.submissions[1].id)
    assert.equal(current(end)?.audit?.review.findings.length,2)
    const payload=readFileSync(join(store.folder(g),'delivery.md'),'utf8')
    assert.equal(sha(payload),current(end)?.sha256)
    assert.equal(g.jobs.filter(j=>j.kind==='work'&&j.key==='result').length,1)
    const saved:Goal=JSON.parse(readFileSync(join(store.folder(g),'record.json'),'utf8'))
    assert(saved.jobs.every(j=>j.token===undefined))
    assert(proof(saved).verified)
    current(card(saved,'result'))!.content='被改写'
    assert.equal(proof(saved).verified,false)
  }finally{await loop.stop();store.close()}
})
test('反复不合格时限次停止，下游不能领取',async()=>{
  const store=new Store(folder()),loop=new EngineLoop(store,simulated(10))
  const g=store.create(sample)
  loop.start()
  try{
    const result=await settle(store,g.id)
    assert.equal(card(result,'risks').submissions.length,3)
    assert.equal(card(result,'risks').state,'failed')
    assert.equal(card(result,'result').state,'blocked')
    assert.equal(result.phase,'active')
  }finally{await loop.stop();store.close()}
})
test('暂停、恢复和取消后拒绝在途结果',async()=>{
  const store=new Store(folder()),loop=new EngineLoop(store,simulated())
  const g=store.create(sample)
  loop.control(g.id,'pause')
  loop.start()
  assert.equal(loop.active.size,0)
  loop.control(g.id,'resume')
  assert.equal(loop.active.size,1)
  loop.control(g.id,'cancel')
  await loop.stop()
  assert.equal(store.get(g.id).phase,'cancelled')
  assert.equal(store.get(g.id).cards.length,0)
  store.close()
})
test('客户端拒绝伪成功、错误登录和中途退出',()=>{
  const output={out:JSON.stringify({subtype:'success',result:'Not logged in',is_error:true}),code:0,err:''}
  assert.throws(()=>decode('claude',output,10),/需要登录/)
  assert.throws(()=>decode('codex',output,10))
  const valid=JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}})
  assert.throws(()=>decode('codex',{...output,out:valid},1))
  assert.equal(decode('claude',{...output,out:JSON.stringify({subtype:'success',is_error:false,result:'ok',session_id:'id1'})},10).session,'id1')
})
test('团队调用缺少登录时阻止发起，不会暗中使用其他模型',async()=>{
  const {app,store}=createApp(folder(),{call:simulated(),health:async()=>[
    {engine:'codex',installed:true,ready:true,version:'test',status:'好'},
    {engine:'claude',installed:true,ready:false,version:'test',status:'需要登录'}]})
  try{
    const h={host:'127.0.0.1:4737'}
    const token=(await app.inject({url:'/api/init',headers:h})).json().token
    assert.equal((await app.inject({url:'/api/init',headers:{host:'example.test'}})).statusCode,403)
    const msg={url:'/api/goals',method:'POST' as const,payload:{...sample,requestId:'case-one'}}
    assert.equal((await app.inject({...msg,headers:h})).statusCode,403)
    const headers={...h,'x-a2a-token':token}
    assert.equal((await app.inject({...msg,headers:{...headers,origin:'https://example.test'}})).statusCode,403)
    assert.equal((await app.inject({...msg,headers})).statusCode,409)
    assert.equal(store.list().length,0)
    const one={...msg,headers,payload:{...msg.payload,workers:['codex']}}
    const response=await app.inject(one)
    assert.equal(response.statusCode,200)
    assert.equal((await app.inject(one)).json().id,response.json().id)
    const g=await settle(store,response.json().id)
    assert.equal(g.phase,'delivered')
    assert.equal((await app.inject({headers:h,url:'/api/goals/'+g.id+'/download/record.json'})).statusCode,200)
    assert.equal((await app.inject({headers:h,url:'/api/goals/'+g.id+'/download/unknown'})).statusCode,404)
  }finally{await app.close()}
})
