import test,{type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from '../src/app.ts'
import { Repository,decideProject } from '../src/workspace.ts'
import { parseInvite,post } from '../src/link.ts'
import { proof } from '../src/proof.ts'
import type { Invoke } from '../src/clients.ts'
import { teamMock,repairInput,repairMock } from './fixture.ts'

const project={files:[
  {path:'sum.ts',editable:true,content:'export function sum(a:number,b:number){return a+b}\n'},
  {path:'说明.md',editable:true,content:'旧说明'},
  {path:'memo.txt',editable:true,content:'独立变更'}
],tests:[{path:'sum.ts',fn:'sum',args:[2,3],expected:5}]}

async function setup(t:TestContext,call:Invoke=teamMock(),input=project){
  const dir=mkdtempSync(join(tmpdir(),'autonomy-'))
  const service=createApp(dir,{call,health:async()=>['codex','claude'].map(engine=>({engine,version:'mock',installed:true,ready:true,status:'模拟'}))})
  const {app,devices,store}=service
  t.after(()=>app.close())
  const teams=devices.teams
  const {id}=await teams.create({name:'联合交付',project:input})
  const headers={host:'127.0.0.1:4737'}
  const token=(await app.inject({url:'/api/init',headers})).json().token
  const api=async(action:string,payload:object)=>app.inject({method:'POST',url:'/api/teams/'+id+'/'+action,headers:{...headers,'x-a2a-token':token},payload})
  const start=async(extra={})=>{
    const r=await api('start-run',{head:teams.get(id).head,requestId:'offline-run',lead:'codex',workers:['codex'],objective:'联合修改文件',limit:6,transfer:false,...extra})
    assert.equal(r.statusCode,200,r.body)
    return r.json().id as string
  }
  const team=()=>teams.get(id)
  const owner=(action:string,data:object={})=>teams.owner(id,action,data) as Promise<any>
  async function until(run:string,condition:(g:ReturnType<typeof store.get>)=>boolean){
    const end=Date.now()+15000
    while(!condition(store.get(run))){
      assert(Date.now()<end,JSON.stringify(store.get(run).events.slice(-4)))
      await sleep(25)
    }
    return store.get(run)
  }
  return {team,owner,teams,until,start,api,id,headers,...service}
}

test('团队快照绑定请求，跨项目及普通审批不能绕过团队检查，合并后可下载对应版本',async t=>{
  const {team,owner,teams,start,api,id,until,store,app,headers}=await setup(t)
  assert.equal((await api('start-run',{lead:'codex',workers:['offline']})).statusCode,409)
  const run=await start()
  assert.equal(await start(),run)
  assert.equal(store.list().length,1)
  const g=await until(run,g=>g.phase==='approval')
  const other=await teams.create({name:'其他项目',project})
  await assert.rejects(teams.owner(other.id,'check-run',{run}),/不匹配/)
  await assert.rejects(decideProject(store,run,'approve',g.workspace!.candidate!.commit),/团队项目/)
  await assert.rejects(owner('merge-run',{run}))
  const head=team().head
  assert.equal((await api('start-run',{requestId:'another-id',head:'outdated',workers:['codex'],lead:'codex'})).statusCode,400)
  const checked=(await owner('check-run',{run,head,resolutions:[]})).runs[0]
  assert.equal(checked.paths.length,2)
  assert.equal(checked.members[0].costUsd.value,null)
  assert.equal(checked.members[0].tokens.value,84)
  const commit=checked.review.commit
  await assert.rejects(owner('merge-run',{run,commit:head}))
  await owner('merge-run',{run,commit})
  await assert.rejects(owner('merge-run',{run,commit}))
  assert.equal(team().head,commit)
  const repo=new Repository(store,{id})
  assert.match(await repo.git(['show','main:说明.md']),/2 \+ 3/)
  assert.match(await repo.git(['show','main:sum.ts']),/:number\{/)
  assert(proof(store.get(run)).verified)
  const zip=await app.inject({url:'/api/goals/'+run+'/download/project.zip',headers})
  assert.deepEqual(zip.rawPayload,await teams.archive(id))
})

test('并发改动使旧审批失效，冲突必须显式处理，保留其他文件且失败用例阻断合并',async t=>{
  const {team,teams,owner,start,id,until,store}=await setup(t)
  const run=await start()
  await until(run,g=>g.phase==='approval')
  const old=(await owner('check-run',{run,head:team().head,resolutions:[]})).runs[0]
  await teams.hub.open('127.0.0.1',0)
  const who=teams.identity('Bearer '+teams.join({code:new URL((teams.invite(team(),'editor')).url).hash.slice(1),name:'成员'}).token)!
  async function manual(path:string,content:string){
    await owner('publish',{path,title:'人工修改'})
    const active=teams.member(who,'auto',{}).tasks.at(-1)!
    const sub=teams.member(who,'submit',{task:active.id,version:active.version,summary:'变更',content}).tasks.at(-1)!
    const ref={task:sub.id,version:sub.version}
    const checked=(await owner('check',ref)).tasks.at(-1)
    await owner('merge',{...ref,commit:checked.review.commit})
  }
  await manual('memo.txt','另一人的独立工作')
  await assert.rejects(owner('merge-run',{run,commit:old.review.commit}))
  await manual('sum.ts','export function sum(a:number,b:number){return b+a}')
  const head=team().head
  const visible=teams.member(who,'view',{}).runs[0]
  assert(!('members' in visible)&&!('conflicts' in visible))
  assert.throws(()=>teams.member(who,'merge-run',{run}))
  const check=(content:string)=>owner('check-run',{run,head,resolutions:[{path:'sum.ts',content}]})
  await assert.rejects(owner('check-run',{run,head,resolutions:[]}),/冲突/)
  const bad=(await check('export function sum(){return 0}')).runs[0]
  assert.equal(bad.conflicts.length,1)
  await assert.rejects(owner('merge-run',{run,commit:bad.review.commit}))
  const text='export function sum(a:number,b:number):number{return b+a}'
  const good=(await check(text)).runs[0]
  await owner('merge-run',{run,commit:good.review.commit})
  assert.equal(team().project.files[0].content,text)
  assert.equal(team().project.files[2].content,'另一人的独立工作')
  assert.deepEqual(proof(store.get(run)).manualResolutions,['sum.ts'])
})

test('接单上限阻止继续调用，负责人追加并重试后自动返工，不重做已验收工作',async t=>{
  const {start,owner,until,loop,store}=await setup(t,repairMock(true),repairInput.project)
  const run=await start({limit:2})
  await until(run,g=>g.jobs.some(j=>j.state==='failed'))
  assert.equal(store.get(run).jobs.filter(j=>j.kind==='work'&&j.engine).length,2)
  await owner('extend',{run,limit:2})
  await assert.rejects(owner('extend',{run,limit:2}))
  loop.control(run,'retry')
  const done=await until(run,g=>g.phase==='approval')
  assert.equal(done.cards[0].submissions.length,1)
  assert.equal(done.cards.at(-1)?.submissions.length,2)
  const snapshot=(await owner('view')).runs[0]
  assert.equal(snapshot.returns,1)
  assert.equal(snapshot.firstPass,2)
  assert.equal(snapshot.reviewed,3)
  assert.equal(done.jobs.filter(j=>j.kind==='work'&&j.engine).length,4)
})

test('主动求助会携带交接建议，仅交给另一位授权成员，求助回复也计入用量',async t=>{
  const worker=teamMock()
  let from='',to=''
  const {start,owner,until}=await setup(t,async input=>{
    if(!input.schema&&input.prompt.includes('"title":"归纳进展"')){
      if(!from){
        from=input.engine
        return {text:'{"requestHelp":"请复核参数类型"}',session:'help',elapsed:12,tokens:5}
      }
      assert(input.prompt.includes('请复核参数类型'))
      to=input.engine
    }
    return worker(input)
  })
  const run=await start({workers:['codex','claude'],transfer:true})
  const g=await until(run,g=>g.phase==='approval')
  assert(from&&to&&from!==to)
  assert.equal(g.cards[0].submissions.length,1)
  const record=(await owner('view')).runs[0]
  assert.equal(record.transfers.length,1)
  assert.equal(record.members.reduce((n:number,m:any)=>n+m.tokens.value,0),89)
})

test('连续执行失败仅换人一次，未启用转交时不另派成员',async t=>{
  const worker=teamMock()
  const calls:string[]=[]
  const {start,until}=await setup(t,async input=>{
    if(!input.schema&&input.prompt.includes('"title":"归纳进展"')){
      calls.push(input.engine)
      throw Error('模拟失败')
    }
    return worker(input)
  })
  const run=await start({workers:['codex','claude'],transfer:true})
  await until(run,g=>g.cards[0]?.state==='failed')
  assert.equal(calls.length,2)
  assert.notEqual(calls[0],calls[1])
  const single=await start({requestId:'second-run',workers:['codex','claude'],transfer:false})
  await until(single,g=>g.cards[0]?.state==='failed')
  assert.equal(calls.length,3)
})

test('远程求助重发只转交一次，过期的工作凭据不能改写交付或再次接单',async t=>{
  const {devices,start,until,store}=await setup(t)
  await devices.open('127.0.0.1',0)
  const link=parseInvite(devices.issue().code)
  const {id,token}=await post(link,'/pair',{code:link.code,adapter:'fixture',name:'远程摘录',skills:['text.extract']})
  devices.control(id,'approve')
  await post(link,'/poll',{},token)
  const run=await start({workers:['codex',id],transfer:true})
  await until(run,g=>g.phase==='active')
  const {ticket,prompt}=await post(link,'/poll',{},token)
  assert(prompt.includes('requestHelp'))
  const reply={text:'{"requestHelp":"请核对原文"}',session:'loopback',tokens:10}
  await post(link,'/submit',{ticket,reply},token)
  await post(link,'/submit',{ticket,reply},token)
  await assert.rejects(post(link,'/submit',{ticket,reply:{...reply,text:'覆盖交付'}},token),/409/)
  await assert.rejects(post(link,'/renew',{ticket},token),/409/)
  await until(run,g=>g.phase==='approval')
  const g=store.get(run)
  assert.equal(g.jobs.filter(j=>j.handoff).length,1)
  assert.equal(g.jobs.find(j=>j.handoff)?.engine,'codex')
  assert.equal(g.jobs.find(j=>j.id===ticket.job)?.replies.length,1)
})
