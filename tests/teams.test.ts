import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdtempSync,writeFileSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createApp } from '../src/app.ts'
import { parseInvite,post } from '../src/link.ts'
import { Repository } from '../src/workspace.ts'
import { simulated } from './fixture.ts'

const project={files:[
  {path:'a.js',editable:true,content:'export function sum(a,b){return a+b}'},
  {path:'b.md',editable:true,content:'初稿'},
  {path:'private.txt',editable:false,content:'其他文件不会发给设备'}
],tests:[{path:'a.js',fn:'sum',args:[1,3],expected:4}]}
const ref=(t:any)=>({task:t.id,version:t.version,commit:t.review?.commit})
async function setup(ctx:TestContext){
  const root=mkdtempSync(join(tmpdir(),'team-test-'))
  const {app,devices}=createApp(root,{call:simulated(),health:async()=>[]})
  ctx.after(()=>app.close())
  await app.ready()
  await devices.open('127.0.0.1',0)
  const link=devices.link!,teams=devices.teams
  const {id}=await teams.create({name:'离线项目',project})
  const owner=(act:string,data:object={})=>teams.owner(id,act,data) as Promise<any>
  async function invite(role='editor'){
    const info=await owner('invite',{role})
    assert.match(info.fingerprint,/^([A-F0-9]{2}:){31}[A-F0-9]{2}$/)
    return new URL(info.url).hash.slice(1)
  }
  const joinTeam=async(name:string,code= '')=>{
    const {token}=await post(link,'/team/join',{name,code:code||await invite()})
    return (action:string,data:object={})=>post(link,'/team/'+action,data,token)
  }
  const publish=(path:string,agent?:string)=>owner('publish',{title:'改进',path,agent})
  return {teams,devices,link,id,invite,owner,joinTeam,publish,app}
}

test('单次邀请、角色和成员凭据均限定项目，降权收回任务，移除立即失效',async ctx=>{
  const {teams,link,id,invite,owner,joinTeam,publish,app}=await setup(ctx)
  await assert.rejects(post(link,'/team/view',{}),/401/)
  const code=await invite()
  teams.invites.get(id)!.expires=1
  await assert.rejects(joinTeam('过期',code),/400/)
  const once=await invite('viewer')
  const guest=await joinTeam('访客',once)
  await assert.rejects(joinTeam('复用',once),/400/)
  const other=await teams.create({name:'隔离项目',project})
  const view=await guest('view',{id:other.id})
  assert.equal(view.id,id)
  assert(!view.agents)
  const job=(await publish('b.md')).tasks[0]
  await assert.rejects(publish('private.txt'))
  for(const act of ['claim','message','publish','invite','auto','merge','role']){
    await assert.rejects(guest(act,{...ref(job),text:'越权',member:view.me,role:'editor'}),/400/)
  }
  await owner('role',{member:view.me,role:'editor'})
  const claimed=(await guest('claim',ref(job))).tasks[0]
  await guest('message',{task:job.id,text:'领取了',author:'负责人'})
  assert.match((await owner('view')).messages[0].author,/访客/)
  assert.deepEqual(teams.get(other.id).messages,[])
  await owner('role',{member:view.me,role:'viewer'})
  assert.equal(teams.get(id).tasks[0].state,'open')
  await assert.rejects(guest('submit',{...ref(claimed),content:'改动',summary:'变更'}),/400/)
  await owner('remove',{member:view.me})
  await assert.rejects(guest('view'),/401/)
  await assert.rejects(guest('download'),/401/)
  await assert.rejects(post(link,'/api/teams',{}),/404/)
  const result=await app.inject({method:'POST',url:'/api/teams/'+id+'/invite',headers:{host:'127.0.0.1:4737'},payload:{role:'editor'}})
  assert.equal(result.statusCode,403)
})

test('并发抢单只有一个执行者，错误实现无法合并，退回后旧领取凭证失效',async ctx=>{
  const {owner,joinTeam,publish}=await setup(ctx)
  const a=await joinTeam('甲'),b=await joinTeam('乙')
  const task=(await publish('a.js')).tasks[0]
  const attempts=await Promise.allSettled([a('claim',ref(task)),b('claim',ref(task))])
  assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1)
  const [actor,other]=attempts[0].status==='fulfilled'?[a,b]:[b,a]
  const mine=(await actor('view')).tasks[0]
  const bad={...ref(mine),summary:'错误结果',content:'export function sum(){return 0}'}
  await assert.rejects(other('submit',bad),/400/)
  const proposal=(await actor('submit',bad)).tasks[0]
  const checked=(await owner('check',ref(proposal))).tasks[0]
  assert.equal(checked.review.checks.at(-1).pass,false)
  await assert.rejects(owner('merge',ref(checked)))
  await owner('reopen',ref(checked))
  const again=(await actor('auto')).tasks[0]
  assert.equal(again.previous,bad.content)
  await assert.rejects(actor('submit',bad),/400/)
  assert.equal((await actor('release',ref(again))).tasks[0].state,'open')
})

test('两台模拟设备独立提交，审批绑定最新 Git 版本，同文件过时结果不能覆盖',async ctx=>{
  const {teams,devices,link,id,owner,joinTeam,publish}=await setup(ctx)
  async function device(name:string){
    const {code}=parseInvite(devices.issue().code)
    const d=await post(link,'/pair',{code,name,adapter:'fixture',skills:['code.edit']})
    devices.control(d.id,'approve')
    await post(link,'/poll',{},d.token)
    return d
  }
  const a=await device('一号'),b=await device('二号')
  const member=await joinTeam('同时修改说明')
  await publish('a.js',a.id)
  await publish('b.md',b.id)
  await publish('b.md')
  const mine=(await member('auto')).tasks[2]
  const stale=(await member('submit',{...ref(mine),summary:'历史说明',content:'基于旧版本'})).tasks[2]
  const [one,two]=await Promise.all([a,b].map(d=>post(link,'/poll',{},d.token)))
  assert(!one.prompt.includes('private.txt')&&!one.prompt.includes('b.md'))
  assert(!two.prompt.includes('a.js'))
  assert.equal(devices.status().devices.filter(d=>d.busy).length,2)
  assert(!JSON.stringify(await member('view')).includes(one.ticket.token))
  await assert.rejects(post(link,'/renew',{ticket:one.ticket},b.token),/409/)
  await post(link,'/renew',{ticket:one.ticket},a.token)
  const send=(d:any,ticket:any,path:string,content:string)=>post(link,'/submit',
    {ticket,reply:{text:JSON.stringify({summary:'变更',files:[{path,content}]})}},d.token)
  const code='export function sum(x,y){return x+y}'
  await Promise.all([send(a,one.ticket,'a.js',code),send(b,two.ticket,'b.md','最新说明')])
  await send(a,one.ticket,'a.js',code)
  await assert.rejects(send(a,one.ticket,'a.js','冲突'),/409/)
  const tasks=teams.get(id).tasks
  for(const t of tasks)await owner('check',ref(t))
  const [first,second,third]=teams.get(id).tasks
  await owner('merge',ref(first))
  await assert.rejects(owner('merge',ref(second)))
  const next=await owner('check',ref(second))
  const approved=next.tasks[1]
  await assert.rejects(owner('merge',{...ref(approved),commit:first.review!.commit}))
  await owner('merge',ref(approved))
  await assert.rejects(owner('merge',ref(third)))
  await assert.rejects(owner('check',ref(stale)),/冲突/)
  assert((await member('view')).tasks[2].conflict)
  const team=teams.get(id),repo=new Repository(teams.store,team)
  assert.equal(await repo.git(['show','main:a.js']),code)
  assert.equal(await repo.git(['show','main:b.md']),'最新说明')
  assert.equal(await repo.git(['rev-list','--count','main']),'3')
  await publish('a.js',a.id)
  const bad=await post(link,'/poll',{},a.token)
  await send(a,bad.ticket,'b.md','越界')
  assert.equal(teams.get(id).tasks.at(-1)?.state,'failed')
  const failed=teams.get(id).tasks.at(-1)!
  await owner('assign',{...ref(failed),agent:b.id})
  const last=await post(link,'/poll',{},b.token)
  devices.control(b.id,'revoke')
  await assert.rejects(send(b,last.ticket,'b.md','撤销后提交'),/401/)
  assert.equal(teams.get(id).tasks.at(-1)?.state,'open')
})

test('独立 Worker 逐单确认，拒绝不调用模拟模型，第二单明确接受后提交审批',async ctx=>{
  const {devices,teams,id,publish}=await setup(ctx)
  const dir=mkdtempSync(join(tmpdir(),'team-worker-'))
  let calls=0
  const adapter=createServer(async(req,res)=>{
    if(req.url==='/health')return res.end(JSON.stringify({engine:'fixture',ready:true}))
    const parts=[]
    for await(const chunk of req)parts.push(chunk)
    const body=JSON.parse(Buffer.concat(parts).toString())
    calls++
    const text=JSON.stringify({summary:'确认修改',files:[{path:'b.md',content:'人工确认'}]})
    res.end(JSON.stringify({text,session:'manual',requestId:body.requestId}))
  })
  await new Promise<void>(ok=>adapter.listen(0,'127.0.0.1',ok))
  ctx.after(()=>adapter.close())
  const addr=adapter.address()
  assert(addr&&typeof addr==='object')
  writeFileSync(join(dir,'agents.json'),JSON.stringify([{engine:'fixture',name:'模拟',kind:'http',port:addr.port,skills:['code.edit']}]))
  const child=(...args:string[])=>spawn(process.execPath,['src/worker.ts',...args],{
    cwd:process.env.A2A_TEST_WORKER_DIR||process.cwd(),windowsHide:true,env:{...process.env,A2A_HOME:dir}})
  const pair=child('pair','fixture','逐单确认设备')
  const done=once(pair,'exit')
  pair.stdin.end(devices.issue().code+'\n')
  assert.equal((await done)[0],0)
  const agent=JSON.parse(readFileSync(join(dir,'worker.json'),'utf8')).id
  devices.control(agent,'approve')
  const worker=child('run','--manual')
  ctx.after(()=>{worker.kill()})
  let output=''
  worker.stdout.setEncoding('utf8').on('data',chunk=>{output+=chunk})
  const wait=async(fn:()=>boolean)=>{
    const until=Date.now()+11000
    while(!fn()){
      assert(Date.now()<until,'未收到接单状态更新')
      await sleep(40)
    }
  }
  await wait(()=>devices.members()[0].ready)
  await publish('b.md',agent)
  await publish('b.md',agent)
  await wait(()=>output.includes('输入 y'))
  assert.equal(calls,0)
  output=''
  worker.stdin.write('n\n')
  await wait(()=>output.includes('输入 y'))
  assert.equal(teams.get(id).tasks[0].state,'failed')
  assert.equal(calls,0)
  worker.stdin.write('y\n')
  await wait(()=>teams.get(id).tasks[1].state==='submitted')
  assert.equal(calls,1)
  assert.equal(teams.get(id).tasks[1].content,'人工确认')
})
