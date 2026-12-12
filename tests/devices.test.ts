import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync,mkdtempSync,readFileSync,writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from '../src/app.ts'
import { parseInvite,post,type Invite } from '../src/link.ts'
import { card,current } from '../src/store.ts'
import { sample } from '../src/protocol.ts'
import { proof } from '../src/proof.ts'
import { simulated,repairMock,repairInput } from './fixture.ts'

const temp=()=>mkdtempSync(join(tmpdir(),'workbench-devices-'))
async function start(dir=temp(),port=0){
  const service=createApp(dir,{call:simulated(),health:async()=>[{engine:'codex',installed:true,ready:true,status:'模拟',version:'fixture'}]})
  await service.app.ready()
  assert.equal(service.devices.link,undefined)
  await service.devices.open('127.0.0.1',port)
  return service
}
async function waitFor(fn:()=>unknown,ms=9000){
  const deadline=Date.now()+ms
  while(!fn()){
    if(Date.now()>deadline)throw Error('等待条件超时')
    await sleep(30)
  }
}
function pair(link:Invite,name='测试设备'){
  return post(link,'/pair',{code:link.code,name,adapter:'test',skills:['text.extract','text.analyze','text.compose']})
}
test('设备配对码一次有效，需确认后才可接单，撤销后在途令牌失效',async t=>{
  const {devices,app,store,loop}=await start()
  t.after(()=>app.close())
  const expired=parseInvite(devices.issue().code)
  devices.invite!.expires=0
  await assert.rejects(pair(expired),/400/)
  const link=parseInvite(devices.issue().code)
  assert(!link.cert.includes('PRIVATE KEY'))
  const first=await pair(link)
  await assert.rejects(pair(link),/400/)
  await assert.rejects(post(link,'/api/init',{}),/404/)
  await assert.rejects(post(link,'/poll',{}),/401/)
  assert.deepEqual(await post(link,'/poll',{},first.token),{state:'pending'})
  assert.throws(()=>store.create({...sample,workers:[first.id]}))
  devices.control(first.id,'approve')
  const other=await pair(parseInvite(devices.issue().code),'另一台')
  devices.control(other.id,'approve')
  const goal=store.create({...sample,workers:[first.id]})
  loop.pump()
  await waitFor(()=>store.get(goal.id).phase==='active')
  assert.equal((await post(link,'/poll',{},other.token)).ticket,undefined)
  const {ticket,prompt}=await post(link,'/poll',{},first.token)
  assert(prompt.includes('[P1]'))
  assert.equal((await post(link,'/poll',{},first.token)).ticket,undefined)
  assert(devices.status().devices.find(d=>d.id===first.id)?.busy)
  await assert.rejects(post(link,'/renew',{ticket},other.token),/409/)
  await assert.rejects(post(link,'/renew',{ticket:{...ticket,token:'bad'}},first.token),/409/)
  devices.control(first.id,'pause')
  assert.equal((await post(link,'/poll',{},first.token)).state,'paused')
  assert((await post(link,'/renew',{ticket},first.token)).ok)
  devices.control(first.id,'resume')
  devices.control(first.id,'revoke')
  await assert.rejects(post(link,'/submit',{ticket,failed:true},first.token),/401/)
  assert(store.get(goal.id).paused)
  assert.equal(store.get(goal.id).jobs.find(j=>j.id===ticket.job)?.state,'failed')
  assert(!JSON.stringify(devices.status()).includes(other.token))
  const headers={host:'127.0.0.1:4737'}
  const result=await app.inject({method:'POST',url:'/api/devices/invite',headers,payload:{}})
  assert.equal(result.statusCode,403)
  const page=await app.inject({url:'/api/goals/'+goal.id,headers})
  assert(!page.body.includes(ticket.token))
})

test('协调端重启后续租，同一交差重放只有一份结果，过期交差不能覆盖新版本',async t=>{
  const root=temp()
  let svc=await start(root)
  t.after(()=>svc.app.close())
  const link=parseInvite(svc.devices.issue().code)
  const {id,token}=await pair(link)
  svc.devices.control(id,'approve')
  const g=svc.store.create({...sample,workers:[id]})
  svc.loop.pump()
  await waitFor(()=>svc.store.get(g.id).phase==='active')
  const {ticket}=await post(link,'/poll',{},token)
  await svc.app.close()
  svc=await start(root,link.port)
  await post(link,'/renew',{ticket},token)
  const reply={text:'完成 [P1]',session:'test-1',tokens:8}
  await post(link,'/submit',{ticket,reply},token)
  await post(link,'/submit',{ticket,reply},token)
  await assert.rejects(post(link,'/submit',{ticket,reply:{...reply,text:'冲突'}},token),/409/)
  const snapshot=svc.store.get(g.id)
  assert.equal(card(snapshot,'progress').submissions.length,1)
  assert.equal(snapshot.jobs.filter(j=>j.target===ticket.job).length,1)
  const next=await post(link,'/poll',{},token)
  svc.store.change(g.id,g=>{g.jobs.find(j=>j.id===next.ticket.job)!.until=Date.now()-1})
  svc.loop.pump()
  svc.loop.control(g.id,'retry')
  const replacement=await post(link,'/poll',{},token)
  assert.notEqual(replacement.ticket.job,next.ticket.job)
  await assert.rejects(post(link,'/submit',{ticket:next.ticket,reply},token),/409/)
  await post(link,'/submit',{ticket:replacement.ticket,reply:{text:'风险 [R1]',session:'test-2'}},token)
  assert.equal(current(card(svc.store.get(g.id),'risks'))?.id,replacement.ticket.job)
})

test('独立 Worker 进程离线接单，断网保存交差，重启后重发且不重复执行',async t=>{
  const root=temp(),dir=temp()
  const {app,store,devices}=await start(root)
  t.after(()=>app.close())
  let calls=0
  const adapter=createServer(async(req,res)=>{
    if(req.url==='/health')return res.end(JSON.stringify({ready:true,engine:'fixture'}))
    const parts=[]
    for await(const part of req)parts.push(part)
    const body=JSON.parse(Buffer.concat(parts).toString())
    calls++
    await devices.close()
    res.end(JSON.stringify({requestId:body.requestId,text:'完成 [P1]',session:'remote-1',tokens:32}))
  })
  t.after(()=>adapter.close())
  await new Promise<void>(ok=>adapter.listen(0,'127.0.0.1',ok))
  const address=adapter.address()
  assert(address&&typeof address==='object')
  writeFileSync(join(dir,'agents.json'),JSON.stringify([{name:'离线成员',engine:'fixture',kind:'http',port:address.port,skills:['text.extract']}]))
  const child=(...args:string[])=>spawn(process.execPath,['src/worker.ts',...args],{cwd:process.env.A2A_TEST_WORKER_DIR||process.cwd(),windowsHide:true,env:{...process.env,A2A_HOME:dir}})
  const {port}=devices.link!
  const registration=child('pair','fixture','测试电脑')
  const exited=once(registration,'exit')
  registration.stdin.end(devices.issue().code+'\n')
  assert.equal((await exited)[0],0)
  const {id,token}=JSON.parse(readFileSync(join(dir,'worker.json'),'utf8'))
  devices.control(id,'approve')
  let worker=child('run')
  t.after(()=>{worker.kill()})
  await waitFor(()=>devices.members()[0].ready)
  const h={host:'127.0.0.1:4737'}
  const init=(await app.inject({url:'/api/init',headers:h})).json()
  const response=await app.inject({method:'POST',url:'/api/goals',headers:{...h,'x-a2a-token':init.token},
    payload:{...sample,workers:['codex',id],requestId:'offline-device-flow'}})
  assert.equal(response.statusCode,200)
  const goal=response.json().id
  const outbox=join(dir,'worker-result.json')
  await waitFor(()=>existsSync(outbox))
  const done=once(worker,'exit')
  worker.kill()
  await done
  await devices.open('127.0.0.1',port)
  worker=child('run')
  await waitFor(()=>store.get(goal).phase==='delivered')
  const g=store.get(goal)
  assert(!existsSync(outbox))
  assert.equal(calls,1)
  assert.equal(current(card(g,'progress'))?.engine,id)
  assert(proof(g).verified)
  assert(!readFileSync(join(store.folder(g),'record.json'),'utf8').includes(token))
})

test('远端只领取授权的代码卡，错误实现被退回，协调端测试与审批不可跳过',async t=>{
  const {app,devices,store,loop}=createApp(temp(),{call:repairMock()})
  await app.ready()
  t.after(()=>app.close())
  await devices.open('127.0.0.1',0)
  const link=parseInvite(devices.issue().code)
  const {id,token}=await post(link,'/pair',{code:link.code,name:'修复节点',adapter:'fixture',skills:['code.edit']})
  devices.control(id,'approve')
  await post(link,'/poll',{},token)
  const g=store.create({...repairInput,workers:['codex',id]})
  loop.pump()
  const ready=()=>store.get(g.id).cards.some(c=>c.spec.key==='result'&&c.state==='ready')
  for(const n of [1,2]){
    await waitFor(ready)
    const task=await post(link,'/poll',{},token)
    assert.equal(task.skill,'code.edit')
    assert(task.prompt.includes('price.ts'))
    if(n===2)assert(task.prompt.includes('实际 99'))
    const content=n===1?'export function price(){return 99}':'export function price(n:number,d:number){return n-d}'
    const text=JSON.stringify({summary:'修复折扣',files:[{path:'price.ts',content}]})
    await post(link,'/submit',{ticket:task.ticket,reply:{session:'remote-'+n,text}},token)
  }
  await waitFor(()=>store.get(g.id).phase==='approval')
  const done=store.get(g.id)
  const versions=card(done,'result').submissions
  assert.equal(versions[0].tests?.at(-1)?.pass,false)
  assert.equal(versions[1].tests?.at(-1)?.pass,true)
  assert.equal(versions[1].engine,id)
  assert(!done.workspace?.applied)
  await assert.rejects(post(link,'/api/goals/'+g.id+'/project/approve',{commit:done.workspace?.candidate?.commit},token),/404/)
})
