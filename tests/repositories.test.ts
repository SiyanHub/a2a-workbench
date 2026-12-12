import { test,type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync,mkdtempSync,readFileSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../src/app.ts'
import { parseInvite,post } from '../src/link.ts'
import { proof } from '../src/proof.ts'
import { getRepo,getEntry,mirror,scopeFor,MiB,portable } from '../src/repo-index.ts'
import { lookup,parseLookup,type GitRun } from '../src/repo-context.ts'
import { applyEdits } from '../src/repo-patch.ts'
import { submitDraft,type Publisher } from '../src/repo-publish.ts'
import { type Invoke } from '../src/clients.ts'
import { simulated } from './fixture.ts'
import { awaitGoal,demoSource,fileSet,git,instructions,repoMock,sourcePath } from './repo-fixture.ts'

type Data=Record<string,unknown>
async function setup(t:TestContext,options:{
  files?:Parameters<typeof demoSource>[0];call?:Invoke;publisher?:Publisher;checkTimeout?:number;github?:boolean
}={}){
  const root=mkdtempSync(join(tmpdir(),'a2a-repos-'))
  const fixture=demoSource({...options.files,parent:root})
  if(options.github)git(fixture.source,'config','remote.origin.url','https://github.com/example/offline-repo.git')
  const dir=join(root,'coordinator')
  const local=createApp(dir,{health:async()=>[],call:options.call??repoMock(),
    publisher:options.publisher??(async()=>{throw Error('offline only')}),checkTimeout:options.checkTimeout})
  let closed=false
  const close=async()=>{if(!closed){closed=true;await local.app.close()}}
  t.after(close)
  const {repos,store}=local
  await local.app.ready()
  const project=await repos.import(fixture)
  const action=(name:string,b:Data={}):Promise<any>=>repos.action(project.id,name,b)
  const input=(overrides:Data={})=>({head:project.head,requestId:randomUUID(),objective:instructions,scope:fileSet,
    workers:['codex'],lead:'codex',commands:[],install:false,limit:12,transfer:false,...overrides})
  const start=async(overrides:Data={})=>{
    const goal:string=(await action('start-run',input(overrides))).id
    const g=await awaitGoal(store,goal,g=>g.phase==='approval')
    const patch=g.repository!.candidate!
    const body={goal,commit:patch.commit}
    const check=async()=>{
      const {ticket}=await action('check',{...body,checkId:patch.checkId,trusted:true})
      await repos.checks.active.get(goal)!.done
      return ticket as string
    }
    return {g,goal,patch,body,check}
  }
  return {...local,fixture,project,action,start,dir,root,close,input}
}

test('仓库管理只向本机开放，导入固定提交，搜索分页跳过凭据、大文件和未提交内容',async t=>{
  const {app,fixture,action,project,store,repos}=await setup(t,{files:{extra:{
    'archive.txt':'x'.repeat(MiB+1),'key.txt':'-----BEGIN '+'PRIVATE KEY-----\nFAKE\n',
    'src/list.txt':'version https://git-lfs.github.com/spec/v1\noid sha256:demo\n','raw.txt':'a\0b'
  }}})
  const host='127.0.0.1:4737'
  const token=(await app.inject({url:'/api/init',headers:{host}})).json().token
  const request=(headers:Record<string,string>)=>app.inject({method:'POST',url:'/api/repos/inspect',headers,payload:fixture})
  assert.equal((await request({host})).statusCode,403)
  assert.equal((await request({host,'x-a2a-token':token,origin:'https://example.invalid'})).statusCode,403)
  assert.equal((await request({host:'example.invalid','x-a2a-token':token})).statusCode,403)
  const snapshot=(await request({host,'x-a2a-token':token})).json()
  assert.equal(snapshot.current,'main')
  assert.deepEqual(snapshot.branches.map((f:any)=>f.branch),['main','other'])
  assert.equal(snapshot.github,undefined)
  await assert.rejects(repos.inspect('https://example.invalid/no.git'),/绝对路径/)
  await assert.rejects(repos.inspect(join(fixture.source,'src')),/根目录/)
  await assert.rejects(repos.import({...fixture,head:'0'.repeat(40)}),/分支已变化/)
  assert.equal(project.files,87)
  assert.equal(project.indexed,81)
  const first=await action('browse')
  const second=await action('browse',{from:first.next})
  assert.equal(first.next,60)
  assert.equal(second.next,null)
  assert.equal(new Set([...first.results,...second.results].map(f=>f.path)).size,87)
  for(const path of ['.env','logo.png','archive.txt','key.txt','src/list.txt','raw.txt']){
    assert(getEntry(store,project.id,path)?.reason)
    await assert.rejects(action('preview',{head:project.head,path}),/无法预览/)
  }
  for(const q of ['EXCLUDED_SAMPLE','LOCAL_UNCOMMITTED_SAMPLE','UNTRACKED_SAMPLE','FAKE']){
    assert.deepEqual((await action('browse',{content:true,q})).results,[])
  }
  const {results}=await action('browse',{content:true,q:'FUNCTION PRICE'})
  assert.equal(results[0].path,sourcePath)
  assert.equal(results[0].line,2101)
  assert(!('content' in results[0]))
  const shown=await action('preview',{head:project.head,path:sourcePath})
  assert.equal(shown.next,16000)
  assert.match((await action('preview',{head:project.head,path:sourcePath,offset:shown.next})).text,/return n\+discount/)
  await assert.rejects(action('preview',{head:'old',path:sourcePath}),/文件已变化/)
  await assert.rejects(action('preview',{head:project.head,path:sourcePath,offset:-1}),/位置无效/)
  const privateRepo=mirror(store,project.id)
  assert.equal(await privateRepo.git(['rev-parse','main']),fixture.head)
  assert.equal(await privateRepo.git(['rev-parse','main:logo.png']),git(fixture.source,'rev-parse','main:logo.png'))
})

test('路径、权限、编辑操作和语法逐项核对，拒绝模糊替换及超出范围的检索',async t=>{
  const {store,project,action,input}=await setup(t)
  const scope=(files:any)=>scopeFor(store,project.id,files)
  const create=(path:string)=>({path,access:'create'})
  for(const path of ['C:/tmp','a\\b','/absolute','x/../foo','con.txt','LPT1.dll','git~1/index','.git/config','test/','./file','a/./b']){
    assert(!portable(path),path)
    assert.throws(()=>scope([create(path)]))
  }
  for(const path of ['.env.local','.aws/keys','.npmrc','secret.json','cert.key','node_modules/a','docs','logo.png/file','sRC/prIce.js'])
    assert.throws(()=>scope([create(path)]))
  assert.throws(()=>scope([create('a/b'),create('A')]),/冲突/)
  assert.throws(()=>scope([fileSet[1]]),/可修改/)
  assert.throws(()=>scope([...fileSet,fileSet[0]]),/重复/)
  assert.throws(()=>scope(Array.from({length:33},(_,i)=>create(i+'.txt'))),/32/)
  const run:GitRun={id:project.id,name:project.name,base:project.head,scope:scope([...fileSet,create('new.ts'),create('data.json'),
    {path:'docs/无关.md',access:'delete'}]),commands:[],install:false,limit:12,transfer:false,previous:[]}
  const edit=(...edits:any[])=>applyEdits(store,run,JSON.stringify({summary:'范围检查',edits}))
  assert.throws(()=>edit({path:fileSet[1].path,find:'100',replace:'1'}),/授权/)
  assert.throws(()=>edit({path:'docs/无关.md',find:'IRRELEVANT',replace:'1'}),/delete/)
  assert.throws(()=>edit({path:sourcePath,delete:true}),/find/)
  assert.throws(()=>edit({path:sourcePath,find:'//',replace:'#'}),/匹配一次/)
  assert.throws(()=>edit({path:'new.ts',create:'a'},{path:'new.ts',create:'b'}),/重复/)
  assert.throws(()=>edit({path:'new.ts',create:'x'.repeat(MiB+1)}),/1 MiB/)
  assert.throws(()=>edit({path:'new.ts',create:'\0'}),/UTF-8/)
  const invalid=edit({path:'new.ts',create:'export const x: number = '},{path:'data.json',create:'[1,'})
  assert.equal(invalid.checks.filter(x=>!x.pass).length,2)
  const changed=edit({path:sourcePath,find:'n+discount',replace:'n-discount'},
    {path:sourcePath,find:'n-discount',replace:'Math.max(n-discount,0)'},{path:'docs/无关.md',delete:true})
  assert(changed.checks.every(x=>x.pass))
  assert.equal(changed.files.get('docs/无关.md'),null)
  assert.match(changed.files.get(sourcePath)!,/Math.max/)
  assert.throws(()=>parseLookup('{"lookup":{"path":"a","offset":-1}}'),/读取请求/)
  await assert.rejects(action('start-run',input({commands:['custom']})),/不可用/)
  await assert.rejects(action('start-run',input({commands:['test','test']})),/重复/)
  await assert.rejects(action('start-run',input({install:true})),/离线安装/)
  assert.equal(store.list().length,0)
})

test('只把授权文本交给模型，检索计入接单上限，重试和拒绝不会重复创建或合并',async t=>{
  const prompts:string[]=[]
  const {store,action,project,input,loop}=await setup(t,{call:repoMock({onPrompt:s=>prompts.push(s)})})
  const body=input({limit:1})
  const {id:goal}=await action('start-run',body)
  assert.equal((await action('start-run',body)).id,goal)
  await assert.rejects(action('start-run',{...body,objective:'另一项需求'}),/相同请求编号/)
  const pending=await awaitGoal(store,goal,g=>g.jobs.some(j=>j.error?.includes('上限')))
  assert.equal(pending.jobs.filter(j=>j.lookup).length,1)
  assert.throws(()=>lookup(store,pending,{path:'docs/无关.md'}),/范围/)
  assert.throws(()=>lookup(store,pending,{path:'docs/使用说明.md'}),/范围/)
  assert.deepEqual(lookup(store,pending,{query:'IRRELEVANT_DOCUMENT'}),[])
  assert.equal(lookup(store,pending,{query:'function price'})[0].line,2101)
  await action('extend',{goal,limit:1})
  await assert.rejects(action('extend',{goal,limit:1}),/追加/)
  loop.control(goal,'retry')
  const ready=await awaitGoal(store,goal,g=>g.phase==='approval')
  assert.equal(ready.jobs.filter(j=>j.lookup).length,2)
  assert.equal(ready.jobs.filter(j=>j.kind==='work'&&j.engine).length,4)
  assert(!prompts.some(s=>/IRRELEVANT_DOCUMENT|LOCAL_UNCOMMITTED_SAMPLE|EXCLUDED_SAMPLE|untracked\.txt|\.env/.test(s)))
  const {commit}=ready.repository!.candidate!
  await action('reject',{goal,commit})
  assert.equal(store.get(goal).phase,'cancelled')
  assert.equal(getRepo(store,project.id).head,project.head)
  await assert.rejects(action('approve',{goal,commit}),/不允许审批/)
})

test('真实 npm 检查拦截错误版本，返工重测后导出可验证的 bundle，回滚保留源文件和历史',async t=>{
  const prompts:string[]=[]
  const {repos,action,project,fixture,store,start,root}=await setup(t,{call:repoMock({wrongFirst:true,onPrompt:s=>prompts.push(s)})})
  const {goal,patch,body,check}=await start({commands:['check','test','build'],install:true})
  const download=(name:string)=>repos.download(project.id,goal,name)
  const before=git(fixture.source,'status','--short')
  const privateRepo=mirror(store,project.id)
  assert.equal(patch.history.length,0)
  await assert.rejects(action('check',{...body,checkId:patch.checkId}),/执行权限/)
  await assert.rejects(action('check',{...body,checkId:'wrong',trusted:true}),/检查项/)
  await assert.rejects(action('approve',body),/全部检查/)
  await assert.rejects(download('changes.bundle'),/暂不可用/)
  const failedTicket=await check()
  const first=(await action('show',{goal})).candidate.history[0]
  assert.equal(first.state,'failed')
  assert.deepEqual(first.results.map((r:any)=>r.name),['ci','check','test'])
  assert.equal(first.results[2].pass,false)
  assert(!existsSync(join(first.folder,'.git')))
  assert(!existsSync(join(first.folder,'untracked.txt')))
  await assert.rejects(action('approve',{...body,ticket:failedTicket}),/全部检查/)
  await action('revise',{...body,feedback:'折扣应从原价扣除，请改用减法。'})
  const fixed=await awaitGoal(store,goal,g=>g.phase==='approval')
  const next=fixed.repository!.candidate!
  assert.notEqual(next.commit,patch.commit)
  assert.equal(fixed.cards[0].submissions.length,1)
  assert.equal(fixed.repository!.previous[0].history[0].state,'failed')
  assert(prompts.some(s=>s.includes('请改用减法')))
  assert(!prompts.some(s=>s.includes('AssertionError')||s.includes('a2a-check-')))
  const current={goal,commit:next.commit}
  await assert.rejects(action('approve',body),/不符/)
  await assert.rejects(action('check',{...current,checkId:patch.checkId,trusted:true}),/检查项/)
  const {ticket}=await action('check',{...current,checkId:next.checkId,trusted:true})
  await repos.checks.active.get(goal)!.done
  const reviewed=await action('show',{goal})
  assert.equal(reviewed.verified,true)
  const second=reviewed.candidate.history[0]
  assert.notEqual(first.folder,second.folder)
  assert.equal(readFileSync(join(second.folder,'result.json'),'utf8'),'80')
  assert.deepEqual(second.results.map((s:any)=>s.name),['ci','check','test','build'])
  await assert.rejects(action('approve',{...current,ticket:failedTicket}),/全部检查/)
  await action('approve',{...current,ticket})
  const done=store.get(goal)
  assert.equal(proof(done).verified,true)
  assert.equal(getRepo(store,project.id).files,project.files+1)
  assert.equal(await privateRepo.git(['rev-parse','main']),next.commit)
  assert.equal(await privateRepo.git(['show','main:docs/使用说明.md']),'price(100, 20) = 80')
  assert.equal((await download('project.zip')).subarray(0,2).toString(),'PK')
  for(const name of ['review.md','pull-request.md','changes.patch']){
    const data=await download(name)
    assert.deepEqual(readFileSync(join(store.folder(done),name)),data)
    assert(!data.toString().includes('EXCLUDED_SAMPLE'))
  }
  assert.match((await download('review.md')).toString(),/failed[\s\S]*passed/)
  const bundle=join(root,'changes.bundle')
  writeFileSync(bundle,await download('changes.bundle'))
  git(fixture.source,'bundle','verify',bundle)
  assert.equal(git(fixture.source,'bundle','list-heads',bundle),next.commit+' refs/heads/'+next.branch)
  const copy={...current,branch:next.branch,confirm:true}
  await assert.rejects(action('copy-branch',{...copy,branch:'main'}),/确认导出/)
  await action('copy-branch',copy)
  await action('copy-branch',copy)
  assert.equal(git(fixture.source,'rev-parse',next.branch),next.commit)
  assert.equal(git(fixture.source,'status','--short'),before)
  assert.equal(git(fixture.source,'rev-parse','HEAD'),fixture.head)
  assert.equal(readFileSync(join(fixture.source,sourcePath),'utf8'),'LOCAL_UNCOMMITTED_SAMPLE\n')
  await action('rollback',current)
  const reverted=store.get(goal)
  assert.equal(proof(reverted).rolledBackBy,reverted.repository!.rollback)
  assert.equal(await privateRepo.git(['rev-parse','main^']),next.commit)
  assert.equal(await privateRepo.git(['rev-parse','main^{tree}']),git(fixture.source,'rev-parse','HEAD^{tree}'))
  assert.equal(getRepo(store,project.id).files,project.files)
  assert.equal(getEntry(store,project.id,'docs/使用说明.md'),undefined)
  assert.equal(git(fixture.source,'rev-parse',next.branch),next.commit)
  await assert.rejects(action('copy-branch',copy),/确认导出/)
  await assert.rejects(action('rollback',current),/顶端/)
})

test('改写受跟踪文件使检查失效，主进程凭据和日志中常见敏感字段不外传',async t=>{
  const script=[
    "import { writeFileSync } from 'node:fs'",
    "if(process.env.A2A_SAMPLE_INHERITED)process.exit(2)",
    "console.log('token=EXAMPLE_LOCAL_SECRET')",
    "writeFileSync('src/price.js','// changed\\n')"
  ].join('\n')
  const {start,action}=await setup(t,{files:{extra:{'scripts/check.js':script},scripts:{check:'node scripts/check.js'}}})
  const {body,check}=await start({commands:['check','build']})
  const old=process.env.A2A_SAMPLE_INHERITED
  process.env.A2A_SAMPLE_INHERITED='fixture'
  try{await check()}finally{
    if(old===undefined)delete process.env.A2A_SAMPLE_INHERITED
    else process.env.A2A_SAMPLE_INHERITED=old
  }
  const view=await action('show',body),last=view.candidate.history[0]
  assert.equal(view.verified,false)
  assert.equal(last.state,'failed')
  assert.equal(last.results[0].code,0)
  assert(!last.results[0].output.includes('EXAMPLE_LOCAL_SECRET'))
  assert.match(last.results[0].output,/已隐藏/)
  assert.match(last.results[1].detail,/改写了受跟踪文件/)
  assert(!existsSync(join(last.folder,'result.json')))
  await assert.rejects(action('approve',{...body,ticket:last.id}),/全部检查/)
})

test('检查中禁止重复执行和审批，主动取消或超时都不能沿用之前通过的记录',async t=>{
  const {repos,start,action,store}=await setup(t,{files:{extra:{'scripts/wait.js':'setTimeout(()=>{},60000)'},scripts:{test:'node scripts/wait.js'}},checkTimeout:1200})
  const {goal,body,patch,check}=await start({commands:['test']})
  const request={...body,trusted:true,checkId:patch.checkId}
  await action('check',request)
  const running=repos.checks.active.get(goal)!.done
  await assert.rejects(action('check',request),/正在执行/)
  await assert.rejects(action('approve',body),/正在执行/)
  await assert.rejects(action('revise',{...body,feedback:'重新修改'}),/正在执行/)
  await action('stop-check',body)
  await running
  assert.equal(store.get(goal).repository!.candidate!.history[0].state,'cancelled')
  const ticket=await check()
  const current=await action('show',body)
  assert.equal(current.candidate.history[1].state,'failed')
  assert.match(current.candidate.history[1].results[0].detail,/超时/)
  assert.equal(current.verified,false)
  await assert.rejects(action('approve',{...body,ticket}),/全部检查/)
})

test('进程重启只标记中断，等待负责人重新检查和审批，重启后仍能下载交付物',async t=>{
  const {dir,project,start,close,store}=await setup(t)
  const {goal,body,patch}=await start({commands:['node:test']})
  store.change(goal,g=>{
    g.repository!.candidate!.history.push({id:'interrupted',commit:patch.commit,state:'running',started:Date.now(),results:[]})
  })
  await close()
  const reopen=async()=>{
    const local=createApp(dir,{call:async()=>{throw Error('禁止自行调用')},health:async()=>[]})
    await local.app.ready()
    return local
  }
  const next=await reopen()
  try{
    const history=next.store.get(goal).repository!.candidate!.history
    assert.equal(history.length,1)
    assert.equal(history[0].state,'interrupted')
    assert.equal(next.repos.checks.active.size,0)
    await assert.rejects(next.repos.action(project.id,'approve',{...body,ticket:'interrupted'}),/全部检查/)
    const {ticket}=await next.repos.action(project.id,'check',{...body,checkId:patch.checkId,trusted:true}) as {ticket:string}
    await next.repos.checks.active.get(goal)!.done
    await next.repos.action(project.id,'approve',{...body,ticket})
  }finally{await next.app.close()}
  const restored=await reopen()
  try{
    assert.equal(restored.store.get(goal).phase,'delivered')
    assert.equal(getRepo(restored.store,project.id).head,body.commit)
    assert.match((await restored.repos.download(project.id,goal,'review.md')).toString(),/已批准合并/)
    assert((await restored.repos.download(project.id,goal,'changes.bundle')).length>100)
  }finally{await restored.app.close()}
})

test('并发审批只有一份生效，另一份保留旧快照并明确报告冲突',async t=>{
  const {project,start,action,store}=await setup(t)
  const [one,two]=await Promise.all([start(),start()])
  assert.notEqual(one.patch.branch,two.patch.branch)
  const result=await Promise.allSettled([action('approve',one.body),action('approve',two.body)])
  assert.equal(result.filter(r=>r.status==='fulfilled').length,1)
  const [winner,other]=result[0].status==='fulfilled'?[one,two]:[two,one]
  const current=await action('show',other.body)
  assert.equal(current.stale,true)
  assert.deepEqual(current.conflicts.sort(),[sourcePath,fileSet[2].path].sort())
  assert.equal(getRepo(store,project.id).head,winner.patch.commit)
  assert.match(lookup(store,other.g,{query:'function price'})[0].text,/return n\+discount/)
  await assert.rejects(action('rebase',other.body),/授权文件/)
  await assert.rejects(action('approve',other.body),/旧审批/)
  await action('reject',other.body)
  assert.equal(await mirror(store,project.id).git(['rev-parse','main']),winner.patch.commit)
})

test('不同文件变更可重建基线。原检查凭据失效，后续返工保留其他任务的修改',async t=>{
  const normal=repoMock(),deletion=simulated()
  const call:Invoke=async input=>{
    if(!input.prompt.includes('删除无关说明'))return normal(input)
    const answer=await deletion(input)
    if(!input.schema&&input.prompt.includes('"title":"合成"'))
      answer.text=JSON.stringify({summary:'删除旧说明',edits:[{path:'docs/无关.md',delete:true}]})
    return answer
  }
  const {store,project,action,start}=await setup(t,{call})
  const original=await start({commands:['check']})
  const ticket=await original.check()
  const parallel=await start({scope:[{path:'docs/无关.md',access:'delete'}],objective:'删除无关说明'})
  await action('approve',parallel.body)
  assert.equal(getEntry(store,project.id,'docs/无关.md'),undefined)
  const stale=await action('show',original.body)
  assert.equal(stale.stale,true)
  assert.deepEqual(stale.conflicts,[])
  await assert.rejects(action('approve',{...original.body,ticket}),/旧审批/)
  const updated=await action('rebase',original.body)
  assert.equal(updated.base,parallel.patch.commit)
  assert.equal(updated.verified,false)
  assert.deepEqual(updated.candidate.history,[])
  const body={goal:original.goal,commit:updated.commit}
  await assert.rejects(action('approve',{...body,ticket}),/全部检查/)
  await action('revise',{...body,feedback:'按最新版本复核变更。'})
  const next=await awaitGoal(store,body.goal,g=>g.phase==='approval')
  const final=next.repository!.candidate!
  assert.equal(final.base,parallel.patch.commit)
  const latest={goal:body.goal,commit:final.commit}
  const approved=await action('check',{...latest,checkId:final.checkId,trusted:true})
  await awaitGoal(store,body.goal,g=>g.repository?.candidate?.history[0]?.state==='passed')
  await action('approve',{...latest,ticket:approved.ticket})
  const copy=mirror(store,project.id)
  assert.equal(await copy.git(['rev-parse','main^']),parallel.patch.commit)
  assert.equal(getEntry(store,project.id,'docs/无关.md'),undefined)
  await assert.rejects(action('rollback',parallel.body),/顶端/)
})

test('基线变化、同名分支和候选篡改均不覆盖源仓库',async t=>{
  const {store,fixture,project,start,action}=await setup(t)
  const {body,patch,goal}=await start()
  store.change(goal,g=>{g.repository!.candidate!.diff+='fake'})
  await assert.rejects(action('approve',body),/补丁/)
  assert.equal(getRepo(store,project.id).head,project.head)
  store.change(goal,g=>{g.repository!.candidate!.diff=patch.diff})
  await action('approve',body)
  const copy={...body,branch:patch.branch,confirm:true}
  git(fixture.source,'branch',patch.branch)
  await assert.rejects(action('copy-branch',copy),/同名分支/)
  assert.equal(git(fixture.source,'rev-parse',patch.branch),fixture.head)
  git(fixture.source,'commit','--allow-empty','-m','Unrelated source change')
  await assert.rejects(action('copy-branch',copy),/源分支/)
  assert.equal(git(fixture.source,'rev-parse','HEAD^'),fixture.head)
  assert.equal(readFileSync(join(fixture.source,'untracked.txt'),'utf8'),'UNTRACKED_SAMPLE\n')
  assert.equal(git(fixture.source,'rev-parse',patch.branch),fixture.head)
})

test('GitHub 发布经明确确认，模拟断线后可核对已有 PR，重试不重复创建',async t=>{
  const slug='example/offline-repo',url='https://github.com/'+slug+'/pull/12'
  let calls=0,listed=0,pushed=0,created=0,head='',prior=''
  const publisher:Publisher=async(repo,draft)=>{
    calls++
    return submitDraft(repo,draft,'fixture-gh',async(exe,cwd,env,args,body)=>{
      assert.equal(cwd,repo.dir)
      assert.equal(env.GIT_ALLOW_PROTOCOL,'https')
      assert.equal(draft.repo,slug)
      const ref='refs/heads/'+draft.branch
      if(exe==='git'){
        assert(args.includes('https://github.com/'+slug+'.git'))
        if(args.includes('ls-remote'))return draft.parent+'\trefs/heads/main'+(head?'\n'+head+'\t'+ref:'')
        assert(args.includes('push')&&args.includes('--force-with-lease='+ref+':'))
        assert.equal(args.at(-1),draft.commit+':'+ref)
        assert.equal(head,'')
        head=draft.commit;pushed++
        return ''
      }
      assert.equal(exe,'fixture-gh')
      assert.deepEqual(args.slice(-2),['--repo',slug])
      assert.equal(args[0],'pr')
      if(args[1]==='list'){
        listed++
        return JSON.stringify(prior?[{headRefOid:head,isCrossRepository:false,baseRefName:'main',url:prior}]:[])
      }
      assert.equal(args[1],'create')
      assert(args.includes('--draft'))
      assert.equal(args[args.indexOf('--base')+1],'main')
      assert.equal(args[args.indexOf('--head')+1],draft.branch)
      assert.equal(body,draft.body)
      assert(!body.includes('IRRELEVANT_DOCUMENT')&&!body.includes('LOCAL_UNCOMMITTED_SAMPLE'))
      created++;prior=url
      throw Error('模拟上传后断线')
    })
  }
  const {start,action,fixture}=await setup(t,{publisher,github:true})
  const {body,patch}=await start()
  const {draft}=await action('show',body)
  const confirm={...body,confirm:true,confirmRepo:slug,digest:draft.digest}
  await assert.rejects(action('publish',confirm),/已批准/)
  await action('approve',body)
  assert.equal(calls,0)
  for(const invalid of [{confirm:false},{confirmRepo:'example/other'},{digest:'wrong'}])
    await assert.rejects(action('publish',{...confirm,...invalid}),/目标仓库/)
  git(fixture.source,'config','remote.origin.url','https://github.com/example/another.git')
  await assert.rejects(action('publish',confirm),/远端地址/)
  assert.equal(calls,0)
  git(fixture.source,'config','remote.origin.url','git@github.com:'+slug+'.git')
  const attempt=action('publish',confirm)
  await assert.rejects(action('publish',confirm),/已有外部操作/)
  await assert.rejects(attempt,/模拟上传后断线/)
  assert.equal((await action('show',body)).publication.state,'unknown')
  assert.deepEqual(await action('publish',confirm),{url})
  assert.deepEqual(await action('publish',confirm),{url})
  assert.equal((await action('show',body)).publication.state,'published')
  assert.equal(head,patch.commit)
  assert.deepEqual({calls,listed,pushed,created},{calls:2,listed:2,pushed:1,created:1})
  await action('rollback',body)
  await assert.rejects(action('publish',confirm),/已批准/)
  assert.equal((await action('show',body)).publication.url,url)
})

test('远程基线或分支不匹配时模拟发布不会推送，也不自动创建 PR',async t=>{
  const {start,action,store,project}=await setup(t,{github:true})
  const {body}=await start()
  const {draft}=await action('show',body)
  const repo=mirror(store,project.id)
  let writes=0
  for(const refs of [
    '0'.repeat(40)+'\trefs/heads/main',
    draft.parent+'\trefs/heads/main\n'+'0'.repeat(40)+'\trefs/heads/'+draft.branch
  ]){
    await assert.rejects(submitDraft(repo,draft,'fake-gh',async(_,__,___,args)=>{
      if(args[1]==='list')return '[]'
      if(args.includes('ls-remote'))return refs
      writes++;return ''
    }),/目标分支|远程同名分支/)
  }
  assert.equal(writes,0)
})

test('已配对的 HTTPS 设备可以继续检索，重复交差只计一次，仓库管理权限仍在主机',async t=>{
  const {store,project,devices,action,input}=await setup(t)
  await devices.open('127.0.0.1',0)
  const link=parseInvite(devices.issue().code)
  const {id,token}=await post(link,'/pair',{code:link.code,name:'离线设备',adapter:'fixture',skills:['text.analyze','code.edit']})
  devices.control(id,'approve')
  const poll=()=>post(link,'/poll',{},token)
  assert.equal((await poll()).state,'active')
  await assert.rejects(post(link,'/api/repos/'+project.id+'/browse',{},token),/404/)
  const {id:goal}=await action('start-run',input({workers:[id],limit:4}))
  const worker=repoMock()
  for(let n=0;n<4;n++){
    await awaitGoal(store,goal,g=>g.jobs.some(j=>j.kind==='work'&&j.state==='queued'))
    const {ticket,prompt,skill}=await poll()
    assert.equal(ticket.goal,goal)
    assert.equal(skill,n<3?'text.analyze':'code.edit')
    assert(!prompt.includes(project.source)&&!prompt.includes('IRRELEVANT_DOCUMENT')&&!prompt.includes('EXCLUDED_SAMPLE'))
    const reply=await worker({engine:id,prompt,skill,cwd:store.root,signal:AbortSignal.timeout(10000)})
    reply.session='remote-repo-'+n
    for(let i=0;i<2;i++)assert((await post(link,'/submit',{ticket,reply},token)).ok)
    await assert.rejects(post(link,'/submit',{ticket,reply:{...reply,text:'另一份结果'}},token),/409/)
  }
  const g=await awaitGoal(store,goal,g=>g.phase==='approval')
  assert.equal(g.jobs.filter(j=>j.lookup).length,2)
  assert.equal(g.jobs.filter(j=>j.engine===id).length,4)
  const commit=g.repository!.candidate!.commit
  await assert.rejects(post(link,'/api/repos/'+project.id+'/approve',{goal,commit},token),/404/)
  assert.equal(getRepo(store,project.id).head,project.head)
  await action('approve',{goal,commit})
  assert(proof(store.get(goal)).verified)
})

test('越权检索或超过三次请求时停止，语法检查失败只退回最终卡',async t=>{
  const normal=repoMock()
  let source:'denied'|'limit'|'syntax'='denied',broken=true
  const call:Invoke=async input=>{
    if(!input.schema&&source!=='syntax')return {session:'probe-'+randomUUID(),elapsed:1,text:JSON.stringify({
      lookup:source==='denied'?{path:'docs/无关.md'}:{query:'price'}
    })}
    const answer=await normal(input)
    if(!input.schema&&input.skill==='code.edit'&&broken){
      broken=false
      answer.text=answer.text.replace('return n-discount','return )')
    }
    return answer
  }
  const {store,start,input,action}=await setup(t,{call})
  const run=async()=>{
    const {id}=await action('start-run',input())
    return await awaitGoal(store,id,g=>g.jobs.some(j=>j.state==='failed'))
  }
  const unauthorized=await run()
  assert.match(unauthorized.jobs.at(-1)!.error!,/不在本次读取范围内/)
  assert(!JSON.stringify(unauthorized).includes('IRRELEVANT_DOCUMENT'))
  source='limit'
  const over=await run()
  assert.equal(over.jobs.filter(j=>j.lookup).length,3)
  assert.match(over.jobs.at(-1)!.error!,/检索上限/)
  source='syntax'
  const {g,body}=await start()
  assert.equal(g.cards[0].submissions.length,1)
  assert.equal(g.cards[1].submissions.length,2)
  assert.equal(g.cards[1].submissions[0].audit?.review.decision,'return')
  assert.equal(g.jobs.filter(j=>j.automatic).length,1)
  await action('approve',body)
  assert(proof(store.get(body.goal)).verified)
})

test('检索后仍可按授权求助，接手成员收到已有结果和建议，后续检索保持同一成员',async t=>{
  const mock=repoMock()
  const engines:string[]=[]
  const call:Invoke=async input=>{
    if(input.skill==='text.analyze'){
      engines.push(input.engine)
      if(engines.length===2)return {text:'{"requestHelp":"请根据第一个结果核对折扣"}',session:'handoff',elapsed:1}
      if(engines.length>=3){
        assert(input.prompt.includes('请根据第一个结果核对折扣'))
        assert(input.prompt.includes('"line":2101'))
      }
    }
    return mock(input)
  }
  const {start}=await setup(t,{call})
  const {g}=await start({workers:['codex','claude'],transfer:true})
  assert.equal(engines.length,4)
  assert.equal(engines[0],engines[1])
  assert.notEqual(engines[1],engines[2])
  assert.equal(engines[2],engines[3])
  assert.equal(g.jobs.filter(j=>j.handoff).length,1)
  assert.equal(g.jobs.filter(j=>j.lookup).length,2)
})

test('两万条共享对象的目录记录仍能检索和回滚，超出检查副本上限时不会展开文件',async t=>{
  const {store,project,fixture,action,start}=await setup(t,{files:{repeated:20000}})
  const copy=mirror(store,project.id)
  assert.equal(project.files,20083)
  assert(project.bytes>512*MiB)
  const found=await action('browse',{content:true,q:'function price'})
  assert.equal(found.results.length,1)
  assert.equal(found.results[0].line,2101)
  const checked=await start({commands:['node:test']})
  await checked.check()
  const view=await action('show',checked.body)
  assert.equal(view.verified,false)
  assert.match(view.candidate.history[0].results[0].detail,/512 MiB/)
  await action('reject',checked.body)
  const {body}=await start()
  await action('approve',body)
  assert.equal(await copy.git(['rev-parse','main:generated/chunk-19999.txt']),
    git(fixture.source,'rev-parse','HEAD:generated/chunk-19999.txt'))
  await action('rollback',body)
  assert.equal(await copy.git(['rev-parse','main^{tree}']),git(fixture.source,'rev-parse','HEAD^{tree}'))
})
