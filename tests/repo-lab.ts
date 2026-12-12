// Disposable, loopback-only interactive walkthrough. No real client discovery,
// separate data directory, and no import, registration, device or publish APIs.
import { mkdirSync,mkdtempSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { createApp } from '../src/app.ts'
import { awaitGoal,demoSource,fileSet,git,instructions,repoMock } from './repo-fixture.ts'

export async function repoLab(port=4789){
  const parent=resolve('.local','examples')
  mkdirSync(parent,{recursive:true})
  const root=mkdtempSync(join(parent,'walkthrough-'))
  const fixture=demoSource({parent:root})
  const {app,repos,store}=createApp(join(root,'workbench'),{
    port,repoDemo:true,call:repoMock({wrongFirst:true}),
    health:async()=>[{engine:'codex',installed:true,ready:true,status:'离线模拟',version:'fixture'}],
    publisher:async()=>{throw Error('离线演练不允许发布')}
  })
  try{
    await app.ready()
    const project=await repos.import(fixture)
    const goal=repos.start(project,{head:project.head,requestId:'local-review',objective:instructions,
      workers:['codex'],lead:'codex',scope:fileSet,commands:['check','test','build'],install:true,limit:12,transfer:false})
    await awaitGoal(store,goal.id,g=>g.phase==='approval')
    const address=await app.listen({host:'127.0.0.1',port})
    return {app,address,store,project,goal,fixture,baseline:git(fixture.source,'rev-parse','HEAD')}
  }catch(e){await app.close();throw e}
}
if(import.meta.main){
  console.log('正在生成临时仓库和第一版提案…')
  const {app,address}=await repoLab()
  console.log('请用浏览器打开 '+address+'/')
  console.log('仅在本机运行。模型回复固定，不使用模型额度。项目检查需手动确认，按 Ctrl+C 退出演练。')
  for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void app.close()})
}
