// Offline example only. Use a new data directory, fixed input and a simulated model.
import { mkdirSync,mkdtempSync,writeFileSync } from 'node:fs'
import { resolve,join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createApp } from '../src/app.ts'
import { repairInput,repairMock } from './fixture.ts'
import { card } from '../src/store.ts'
import assert from 'node:assert/strict'

const parent=resolve('.local','examples')
mkdirSync(parent,{recursive:true})
const dir=mkdtempSync(join(parent,'price-'))
const {app,store,loop}=createApp(dir,{call:repairMock(true),health:async()=>[]})
try{
  await app.ready()
  const {id}=store.create({...repairInput,title:'离线演练 · 模拟模型修复价格计算',
    project:{...repairInput.project,tests:[...repairInput.project.tests,{path:'price.ts',fn:'price',args:[45,5],expected:40}]}})
  loop.pump()
  for(let i=0;i<600;i++){
    const g=store.get(id)
    if(g.phase==='approval')break
    const failed=g.jobs.find(j=>j.state==='failed')
    if(failed)throw Error(failed.error)
    await sleep(50)
  }
  const goal=store.get(id)
  assert.equal(goal.phase,'approval')
  const workspace=goal.workspace!,commit=workspace.candidate!.commit
  const host='127.0.0.1:4737'
  const token=(await app.inject({url:'/api/init',headers:{host}})).json().token
  const act=async(action:string)=>{
    const res=await app.inject({url:'/api/goals/'+id+'/project/'+action,method:'POST',
      headers:{host,'x-a2a-token':token},payload:{commit}})
    assert.equal(res.statusCode,200,res.body)
  }
  const out=join(dir,'artifacts')
  mkdirSync(out)
  const save=async(file:string,dest=file)=>{
    const response=await app.inject({url:'/api/goals/'+id+'/download/'+file,headers:{host}})
    assert.equal(response.statusCode,200)
    writeFileSync(join(out,dest),response.rawPayload)
  }
  await save('original.zip')
  await save('changes.patch')
  await act('approve')
  await save('project.zip','approved.zip')
  await act('rollback')
  await save('project.zip','restored.zip')
  const tests={mode:'离线演练，模型回复和审批均为模拟，仅操作本次示例副本',base:workspace.base,
    initial:workspace.initial,versions:card(goal,goal.finalKey!).submissions.map(v=>({
      version:v.version,tests:v.tests,review:v.audit?.review.decision
    })),approved:commit,rollback:store.get(id).workspace!.rollback}
  writeFileSync(join(out,'tests.json'),JSON.stringify(tests,null,2))
  console.log('离线演练完成 · 模拟模型与审批 · 真实 Git、函数测试、ZIP 与回滚')
  console.log(out)
}finally{await app.close()}
