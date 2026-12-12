import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync,readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { changes,parseProject,passed,testProject } from '../src/project.ts'
import { Repository,decideProject } from '../src/workspace.ts'
import { card,current,Store } from '../src/store.ts'
import { createApp } from '../src/app.ts'
import { proof } from '../src/proof.ts'
import { repairInput,repairMock } from './fixture.ts'

const folder=()=>mkdtempSync(join(tmpdir(),'a2a-project-'))
const appFor=(dir:string)=>createApp(dir,{call:repairMock(true),health:async()=>[
  {engine:'codex',installed:true,ready:true,version:'test',status:'模拟'}]})
async function ready(store:Store,id:string){
  for(let i=0;i<500;i++){
    const g=store.get(id)
    const failed=g.jobs.find(j=>j.state==='failed')
    assert(!failed,failed?.error)
    if(g.phase==='approval')return g
    await sleep(30)
  }
  throw Error('未出现待审批版本')
}
test('文件名单、写入范围与实际变更都由工作台核对',()=>{
  const p=repairInput.project
  for(const path of ['../x.js','.git/config.js','con.ts','a\\b.js','x.js:extra','/x.js','C:/x.js','.env','.. /foo.ts']){
    assert.throws(()=>parseProject({...p,files:[{path,editable:true,content:''}],tests:[]}))
  }
  assert.throws(()=>parseProject({...p,files:[...p.files,{...p.files[0],path:'PRICE.ts'}]}))
  for(const path of ['说明.md','new.js','../x.js']){
    assert.throws(()=>changes(p,JSON.stringify({summary:'修改',files:[{path,content:'x'}]})),/授权/)
  }
  assert.throws(()=>changes(p,JSON.stringify({summary:'无变更',files:[p.files[0]]})),/没有实际/)
})

test('QuickJS 运行相对引用和纯函数，拒绝宿主模块、死循环和语法错误',async()=>{
  const p=repairInput.project
  const source='import {off} from "./off";export function price(n:number,d:number){return n-off(d)}'
  const report=await testProject({...p,files:[{...p.files[0],content:source},{path:'off.ts',editable:false,content:'export const off=(d:number)=>d'}]})
  assert(passed(report),JSON.stringify(report))
  for(const content of ['export function price(){return require("node:fs")}','export function price(){while(true){}}','export function {']){
    assert(!passed(await testProject({...p,files:[{...p.files[0],content}]})))
  }
})

test('测试失败自动退回，重启保留审批，核对补丁、ZIP、审批及回滚历史',async t=>{
  const dir=folder()
  let svc=appFor(dir)
  t.after(()=>svc.app.close())
  const h={host:'127.0.0.1:4737'}
  const token=async()=>({...h,'x-a2a-token':(await svc.app.inject({url:'/api/init',headers:h})).json().token})
  const create=await svc.app.inject({url:'/api/goals',method:'POST',headers:await token(),payload:{...repairInput,requestId:'repair-task'}})
  assert.equal(create.statusCode,200,create.body)
  const id=create.json().id
  const g=await ready(svc.store,id)
  const w=g.workspace!,c=w.candidate!
  const versions=card(g,'result').submissions
  assert.equal(versions.length,2)
  assert.equal(versions[0].audit?.review.decision,'return')
  assert.match(versions[0].audit!.review.nextAction!,/实际 99/)
  assert(!passed(w.initial))
  assert(passed(versions[1].tests!))
  const repo=new Repository(svc.store,g)
  assert.equal(await repo.git(['rev-parse','main']),w.base)
  assert.equal(await repo.git(['rev-parse','proposals/'+c.submission]),c.commit)
  const file=(name:string)=>svc.app.inject({url:'/api/goals/'+id+'/download/'+name,headers:h})
  assert.equal((await file('project.zip')).statusCode,404)
  assert.match((await file('changes.patch')).body,/\+export function price/)
  assert.equal((await file('original.zip')).rawPayload.toString('ascii',0,2),'PK')
  await svc.app.close()
  svc=appFor(dir)
  await svc.app.ready()
  const decide=async(action:string,commit=c.commit)=>svc.app.inject({url:'/api/goals/'+id+'/project/'+action,
    method:'POST',headers:await token(),payload:{commit}})
  assert.equal((await decide('approve','stale')).statusCode,400)
  const race=await Promise.all([decide('approve'),decide('approve')])
  assert.deepEqual(race.map(x=>x.statusCode).sort(),[200,400])
  assert(proof(svc.store.get(id)).verified)
  assert.equal(await repo.git(['rev-parse','main']),c.commit)
  assert.match(await repo.git(['show','main:price.ts']),/n-discount/)
  assert.equal((await file('project.zip')).rawPayload.toString('ascii',0,2),'PK')
  assert.equal((await decide('rollback')).statusCode,200)
  assert.equal((await decide('rollback')).statusCode,400)
  assert.equal(await repo.git(['rev-parse','main^']),c.commit)
  assert.equal(await repo.git(['rev-parse','main^{tree}']),await repo.git(['rev-parse',w.base+'^{tree}']))
  assert.equal(JSON.parse(readFileSync(join(svc.store.folder(g),'record.json'),'utf8')).workspace.rollback,await repo.git(['rev-parse','main']))
})

test('候选摘要改变时不能批准，拒绝保留原始项目',async t=>{
  const {app,store,loop}=appFor(folder())
  t.after(()=>app.close())
  await app.ready()
  const {id}=store.create(repairInput)
  loop.pump()
  const g=await ready(store,id)
  const w=g.workspace!,commit=w.candidate!.commit
  store.change(id,x=>{current(card(x,x.finalKey!))!.content+=' '})
  await assert.rejects(decideProject(store,id,'approve',commit),/不匹配/)
  store.change(id,x=>{x.cards=g.cards})
  assert.equal((await decideProject(store,id,'reject',commit)).phase,'cancelled')
  assert.equal(await new Repository(store,g).git(['rev-parse','main']),w.base)
})

test('纯文字成员不能接代码，项目只将最终卡交给 code.edit',async t=>{
  const store=new Store(folder())
  t.after(()=>store.close())
  store.registry.agents[0]={...store.registry.agents[0],skills:['text.compose']}
  assert.throws(()=>store.create(repairInput),/code.edit/)
})
