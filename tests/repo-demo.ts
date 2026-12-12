// Everything, including the owner decisions, uses a new synthetic repository.
// The coordinator runs the real Git, npm and Node commands on the local machine.
import assert from 'node:assert/strict'
import { mkdirSync,mkdtempSync,readFileSync,writeFileSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { createApp } from '../src/app.ts'
import { mirror } from '../src/repo-index.ts'
import { proof } from '../src/proof.ts'
import { awaitGoal,demoSource,fileSet,git,instructions,repoMock,sourcePath } from './repo-fixture.ts'

const parent=resolve('.local','examples')
mkdirSync(parent,{recursive:true})
const dir=mkdtempSync(join(parent,'repository-'))
const fixture=demoSource({parent:dir})
const before=git(fixture.source,'status','--short')
const out=join(dir,'artifacts')
mkdirSync(out)
const {app,store,repos}=createApp(join(dir,'workbench'),{
  call:repoMock({wrongFirst:true}),health:async()=>[],
  publisher:async()=>{throw Error('演练不允许发布')}
})
try{
  await app.ready()
  const p=await repos.import(fixture)
  const action=(name:string,body:object):Promise<any>=>repos.action(p.id,name,body)
  const repo=mirror(store,p.id)
  const save=(name:string,data:string|Buffer)=>writeFileSync(join(out,name),data)
  save('baseline.bundle',await repo.raw(['bundle','create','-','refs/heads/main']))
  const {id:goal}=await action('start-run',{head:p.head,requestId:'offline-example',objective:instructions,
    workers:['codex'],lead:'codex',scope:fileSet,commands:['check','test','build'],install:true,limit:12,transfer:false})
  console.log('已导入 '+p.files+' 个文件，授权 '+fileSet.length+' 个路径。模拟回复，实际执行 Git 和项目命令。')
  const check=async()=>{
    const g=await awaitGoal(store,goal,g=>g.phase==='approval')
    const {commit,checkId}=g.repository!.candidate!
    const {ticket}=await action('check',{goal,commit,checkId,trusted:true})
    await repos.checks.active.get(goal)!.done
    const result=store.get(goal).repository!.candidate!.history.at(-1)!
    console.log(commit.slice(0,10)+' · '+result.results.map(r=>r.name+' '+r.detail).join(' / '))
    return {goal,commit,ticket}
  }
  const bad=await check()
  await assert.rejects(action('approve',bad),/全部检查/)
  assert.equal(store.get(goal).repository!.candidate!.history[0].results.at(-1)?.name,'test')
  await action('revise',{...bad,feedback:'折扣应该从原价扣除，请用减法。'})
  const good=await check()
  await action('approve',good)
  const approved=store.get(goal)
  const evidence=proof(approved),run=approved.repository!,patch=run.candidate!
  assert(evidence.verified)
  assert.equal(readFileSync(join(patch.history[0].folder!,'result.json'),'utf8'),'80')
  for(const file of ['review.md','pull-request.md','changes.patch','changes.bundle','project.zip'])
    save(file==='project.zip'?'approved.zip':file,await repos.download(p.id,goal,file))
  await action('copy-branch',{...good,branch:patch.branch,confirm:true})
  assert.equal(git(fixture.source,'rev-parse',patch.branch),patch.commit)
  await action('rollback',good)
  save('restored.zip',await repos.download(p.id,goal,'project.zip'))
  const rollback=store.get(goal).repository!.rollback
  assert.equal(await repo.git(['rev-parse','main^{tree}']),git(fixture.source,'rev-parse','HEAD^{tree}'))
  assert.equal(git(fixture.source,'status','--short'),before)
  assert.equal(git(fixture.source,'rev-parse','HEAD'),fixture.head)
  assert.equal(readFileSync(join(fixture.source,sourcePath),'utf8'),'LOCAL_UNCOMMITTED_SAMPLE\n')
  const restored=join(dir,'restored-from-bundles')
  git(dir,'clone','--branch','main',join(out,'baseline.bundle'),restored)
  git(restored,'bundle','verify',join(out,'changes.bundle'))
  git(restored,'fetch',join(out,'changes.bundle'),'refs/heads/'+patch.branch+':refs/heads/result')
  assert.equal(git(restored,'rev-parse','result'),patch.commit)
  git(restored,'apply','--check',join(out,'changes.patch'))
  save('checks.json',JSON.stringify({
    mode:'离线演练 · 模拟模型回复与审批 · 真实本机 Git、npm 与 Node.js',
    files:p.files,selected:fileSet,lookups:approved.jobs.filter(j=>j.lookup).map(j=>j.lookup!.request),
    versions:[...run.previous,patch].map(v=>({commit:v.commit,branch:v.branch,static:v.staticChecks,
      checks:v.history.map(h=>({state:h.state,steps:h.results.map(({output,...step})=>step)}))})),
    base:p.head,approved:good.commit,rollback,sourceUnchanged:true,restoredTreeMatches:true,bundlesVerified:true,evidence
  },null,2)+'\n')
  save('README.md',[
    '# A2A 仓库协作离线演练','',
    '这是临时生成的虚构价格计算项目。模型与人工审批使用固定回复，Git、依赖安装、检查、测试和构建由本机实际执行。没有发布线上 PR。','',
    '1. 打开 review.md 查看修复理由、两版检查与审批记录。第一版把折扣做成乘法，单元测试阻止了合并。',
    '2. 在 approved.zip 中查看修改后的 src/price.js 最后一行和新增的 docs/使用说明.md。现在 price(100,20) 返回 80。',
    '3. restored.zip 展示回滚后的原版，保留了最初的计算错误。源目录中的本地修改和未跟踪文件都未被带入。',
    '4. checks.json 记录了提交编号、命令结果和恢复验证。pull-request.md 是待审阅的本地草稿。包内 .env 仅为虚构测试数据。','',
    '## 在解压目录还原两个提交','',
    '下面的命令会在新目录 sample 创建一个离线示例。查看二者差异后也可以单独应用 changes.patch。','',
    '```powershell','git clone -b main ./baseline.bundle sample','cd sample','git bundle verify ../changes.bundle',
    'git fetch ../changes.bundle refs/heads/'+patch.branch+':refs/heads/result',
    'git diff main result','git apply --check ../changes.patch','```',''
  ].join('\n'))
  console.log('已验证错误拦截、返工、合并、分支导出、回滚、原目录保护、Git bundle 还原与补丁适用性。')
  console.log(out)
}finally{await app.close()}
