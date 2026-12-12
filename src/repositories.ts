import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { card,current,log,queue,type Goal,type Store } from './store.ts'
import type { EngineLoop } from './engine.ts'
import { ensure } from './protocol.ts'
import { usage } from './proof.ts'
import { advanceIndex,browse,excerpt,getEntry,getRepo,importRepo,initializeRepos,MiB,mirror,scopeFor,sourceInfo,textOf,
  type GitProject } from './repo-index.ts'
import { sourcePacket,type GitRun } from './repo-context.ts'
import { availableChecks,selectChecks,stagePatch,target,verifyPatch } from './repo-patch.ts'
import { RepoChecks } from './repo-check.ts'
import { pullRequest,reviewReport,verifiedChecks } from './repo-report.ts'
import { githubCli,publish,publishGithub,type Publisher } from './repo-publish.ts'

const exec=promisify(execFile)
function linked(store:Store,id:string,goal:string){
  const g=store.get(goal)
  ensure(g.repository?.id===id,'此任务不属于当前仓库')
  return g
}
function conflicts(store:Store,p:GitProject,run:GitRun){
  const changes=run.scope.filter(f=>{
    const latest=getEntry(store,p.id,f.path)
    return f.access==='create'?!!latest:latest?.oid!==f.oid||latest.mode!==f.mode
  }).map(f=>f.path)
  // An added parent file, subdirectory or case variant can block a new path.
  if(!changes.length&&run.scope.some(f=>f.access==='create')){
    try{scopeFor(store,p.id,run.scope)}
    catch{return run.scope.filter(f=>f.access==='create').map(f=>f.path)}
  }
  return changes
}
function reviewable(g:Goal,commit:string){
  const {run,patch}=target(g,commit)
  ensure(g.phase==='approval'&&patch.history.at(-1)?.state!=='running','当前状态不允许审批，或有检查正在执行')
  return {run,patch}
}
function summary(g:Goal){
  const r=g.repository!,c=r.candidate
  return {id:g.id,title:g.title,objective:g.objective,created:g.created,updated:g.updated,
    phase:g.phase,paused:g.paused,errors:g.jobs.filter(j=>j.state==='failed').map(j=>j.error),
    total:g.cards.length,accepted:g.cards.filter(c=>c.state==='accepted').length,
    base:c?.base??r.base,commit:c?.commit,rollback:r.rollback,branch:c?.branch,checking:c?.history.at(-1)?.state,
    limit:r.limit,transfer:r.transfer,lookups:g.jobs.filter(j=>j.lookup).length,
    reworks:r.previous.length,applied:r.applied}
}

export class Repositories{
  store:Store
  loop:EngineLoop
  checks:RepoChecks
  publisher:Publisher
  pending=new Set<string>()
  constructor(loop:EngineLoop,publisher:Publisher=publishGithub,timeout?:number){
    this.loop=loop;this.store=loop.store;this.publisher=publisher
    initializeRepos(this.store)
    this.checks=new RepoChecks(loop,timeout)
  }
  recover(){
    this.checks.recover()
    for(const g of this.store.list())if(g.repository?.publication?.state==='pending'){
      this.store.change(g.id,x=>{
        x.repository!.publication!.state='unknown'
        log(x,'协调服务','上次发布状态待核对，不会自动再次发布')
      })
      this.loop.refresh(g.id)
    }
  }
  list(){
    return this.store.db.prepare('SELECT body FROM git_projects ORDER BY created DESC').all()
      .map(row=>JSON.parse(String(row.body)) as GitProject)
  }
  inspect(path:string){return sourceInfo(this.store,path)}
  async import(b:any){return importRepo(this.store,b)}
  view(p:GitProject){
    const rows=this.store.db.prepare("SELECT body FROM goals WHERE json_extract(body,'$.repository.id')=? ORDER BY created DESC,rowid DESC").all(p.id)
    return {project:p,checks:availableChecks(this.store,p.id),runs:rows.map(row=>summary(JSON.parse(String(row.body))))}
  }
  detail(p:GitProject,g:Goal){
    const run=g.repository!,c=run.candidate
    const stale=g.phase==='approval'&&c&&p.head!==c.base
    return {...summary(g),scope:run.scope,commands:run.commands,install:run.install,candidate:c,exported:run.exported,
      previous:run.previous.map(v=>({branch:v.branch,commit:v.commit,status:v.history.at(-1)?.state})),
      usage:usage(g),publication:run.publication,hasCli:!!githubCli(),draft:c?pullRequest(g,p):undefined,
      stale:!!stale,conflicts:stale?conflicts(this.store,p,run):[],verified:c?verifiedChecks(c):false}
  }
  start(p:GitProject,b:any){
    ensure(b.head===p.head,'仓库版本已变化，请刷新后重新核对范围')
    ensure(Number.isInteger(b.limit)&&b.limit>=1&&b.limit<=60&&typeof b.transfer==='boolean','接单上限须在 1 至 60 之间')
    ensure(typeof b.requestId==='string'&&b.requestId.length>=8,'缺少请求编号')
    const scope=scopeFor(this.store,p.id,b.scope)
    selectChecks(availableChecks(this.store,p.id),b.commands,b.install)
    const run:GitRun={id:p.id,name:p.name,base:p.head,scope,limit:b.limit,transfer:b.transfer,
      commands:b.commands,install:b.install,previous:[]}
    const goal=this.store.create({objective:b.objective,title:(p.name+' · '+String(b.objective).trim()).slice(0,80),
      workers:b.workers,lead:b.lead,source:sourcePacket(this.store,run)},b.requestId,undefined,run)
    this.loop.refresh(goal.id);this.loop.pump()
    return {id:goal.id}
  }
  async action(id:string,action:string,b:any){
    const store=this.store,p=getRepo(store,id)
    if(action==='view')return this.view(p)
    if(action==='browse')return browse(store,id,b)
    if(action==='preview'){
      const file=getEntry(store,id,b.path)
      ensure(file&&!file.reason&&p.head===b.head,'文件已变化或无法预览')
      return {...excerpt(textOf(store,id,file.oid),b.offset??0,16000),path:file.path,size:file.size}
    }
    if(action==='start-run')return this.start(p,b)
    const g=linked(store,id,b.goal)
    if(action==='show')return this.detail(p,g)
    if(action==='stop-check'){this.checks.cancel(g.id);return {ok:true}}
    if(action==='check'){
      const {patch}=reviewable(g,b.commit)
      ensure(p.head===patch.base,'仓库已更新，请先处理版本变化')
      return this.checks.start(g.id,b.commit,b.checkId,b.trusted)
    }
    if(action==='publish'||action==='copy-branch'){
      ensure(!this.pending.has(g.id),'已有外部操作进行中')
      this.pending.add(g.id)
      try{
        if(action==='publish')return await publish(this.loop,p,g.id,b,this.publisher)
        await this.copyBranch(p,g,b)
      }finally{this.pending.delete(g.id)}
    }else if(action==='extend'){
      store.change(g.id,x=>{
        const run=x.repository!
        ensure(x.phase==='active'&&run.limit===b.limit&&run.limit<60,'当前无法追加次数')
        run.limit=Math.min(60,run.limit+3)
        log(x,'你','接单上限调整为每人 '+run.limit+' 次')
      })
    }else if(action==='reject'||action==='revise'){
      store.change(g.id,x=>{
        const {run,patch}=reviewable(x,b.commit)
        if(action==='reject'){
          run.rejected=true;x.phase='cancelled'
          log(x,'你','拒绝候选分支，未合并')
        }else{
          ensure(typeof b.feedback==='string'&&b.feedback.trim()&&b.feedback.length<=1200,'请填写 1 至 1200 字的返工说明')
          ensure(getRepo(store,id).head===patch.base&&store.compatible(x),'仓库或成员已变化，请重新核对')
          const final=card(x,x.finalKey!)
          ensure(current(final)!.id===patch.submission,'交付版本已变化')
          run.previous.push(patch);delete run.candidate
          run.fix=b.feedback.trim()
          x.phase='active';x.paused=false;final.state='ready'
          queue(x,'work',x.finalKey!)
          log(x,'你','仅重新处理最终修改 · '+run.fix,x.finalKey)
        }
      })
    }else if(action==='rebase')await this.rebase(p,g,b.commit)
    else if(action==='approve')await this.approve(p,g,b)
    else if(action==='rollback')await this.rollback(p,g,b.commit)
    else throw Error('不支持此仓库操作')
    this.loop.refresh(g.id);this.loop.pump()
    return this.detail(getRepo(store,id),store.get(g.id))
  }
  async rebase(p:GitProject,g:Goal,commit:string){
    const {run,patch}=reviewable(g,commit)
    ensure(p.head!==patch.base&&!conflicts(this.store,p,run).length,'授权文件已有变化或无需更新，请重新核对')
    scopeFor(this.store,p.id,run.scope)
    const staged=await stagePatch(this.store,g,p.head)
    const next=staged.patch
    ensure(next,'新基线上的检查未通过，请重新发起')
    this.store.change(g.id,x=>{
      const fresh=reviewable(x,commit)
      ensure(getRepo(this.store,p.id).head===p.head,'仓库版本已变化')
      fresh.run.previous.push(fresh.patch)
      fresh.run.base=p.head
      fresh.run.candidate=next
      log(x,'你','将提案应用到最新基线，需重新确认检查 · '+p.head.slice(0,10))
    })
  }
  async approve(p:GitProject,g:Goal,b:any){
    reviewable(g,b.commit)
    const {repo,texts}=await verifyPatch(this.store,g,b.commit)
    this.store.change(g.id,x=>{
      const {run,patch}=reviewable(x,b.commit)
      ensure(verifiedChecks(patch)&&(!patch.plan.length||patch.history.at(-1)?.id===b.ticket),'请先核对并通过本版全部检查')
      const current=getRepo(this.store,p.id)
      ensure(current.head===patch.base,'已有新提交，旧审批已失效')
      advanceIndex(this.store,current,patch.commit,patch.changes,texts)
      repo.move(patch.base,patch.commit)
      run.applied=patch.commit;x.phase='delivered'
      log(x,'你','批准并合并至仓库副本 · '+patch.commit.slice(0,10))
    })
  }
  async rollback(p:GitProject,g:Goal,commit:string){
    const {repo,patch}=await verifyPatch(this.store,g,commit)
    ensure(g.repository?.applied===commit&&p.head===commit,'仅可回滚当前顶端的已批准提交')
    const original=await repo.git(['rev-parse',patch.base+'^{tree}'])
    repo.env.GIT_AUTHOR_DATE=repo.env.GIT_COMMITTER_DATE=new Date(g.updated).toISOString()
    const restored=await repo.git(['commit-tree',original,'-p',commit,'-m','Revert '+commit])
    this.store.change(g.id,x=>{
      const {run}=target(x,commit)
      const current=getRepo(this.store,p.id)
      ensure(current.head===commit&&run.applied===commit&&!run.rollback&&
        run.publication?.state!=='pending'&&!this.pending.has(x.id),'主分支已变化或发布尚在进行')
      const reversed=patch.changes.map(c=>({...c,before:c.after,after:c.before}))
      advanceIndex(this.store,current,restored,reversed,new Map())
      repo.move(commit,restored)
      run.rollback=restored
      log(x,'你','创建回滚提交 · '+restored.slice(0,10)+'，源仓库和已发布内容保持原状')
    })
  }
  async copyBranch(p:GitProject,g:Goal,b:any){
    const {repo,patch,run}=await verifyPatch(this.store,g,b.commit)
    ensure(b.confirm===true&&b.branch===patch.branch&&run.applied===patch.commit&&!run.rollback,'请确认导出分支和已批准版本')
    ensure(getRepo(this.store,p.id).head===patch.commit,'仅可导出当前已批准版本')
    const origin=await sourceInfo(this.store,p.source)
    ensure(origin.source===p.source&&origin.branches.some(r=>r.branch===p.branch&&r.head===patch.base),
      '源分支与提案基线不一致，未执行导出。可下载补丁手动核对')
    const old=origin.branches.find(r=>r.branch===patch.branch)
    if(old)ensure(old.head===patch.commit,'同名分支已存在，未覆盖')
    else{
      const env={...repo.env}
      delete env.GIT_DIR
      const args=(...list:string[])=>repo.args(['-C',p.source,...list])
      // Transfer objects only. Create a new ref atomically; never check out, reset, or change the index.
      await exec('git',args('fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules',
        '--no-auto-maintenance','--',repo.dir,patch.commit),{env,timeout:90000,windowsHide:true})
      await new Promise<void>((resolve,reject)=>{
        const child=execFile('git',args('update-ref','--stdin'),{env,timeout:12000,windowsHide:true},
          err=>err?reject(Error('无法创建分支，请检查源分支和同名分支')):resolve())
        child.stdin!.on('error',()=>{})
        child.stdin!.end('start\nverify refs/heads/'+p.branch+' '+patch.base+'\ncreate refs/heads/'+patch.branch+' '+patch.commit+'\nprepare\ncommit\n')
      })
    }
    this.store.change(g.id,x=>{
      x.repository!.exported=patch.branch
      log(x,'你','已在源仓库创建独立分支 · '+patch.branch)
    })
  }
  async download(id:string,goal:string,file:string){
    const g=linked(this.store,id,goal),p=getRepo(this.store,id),run=g.repository!,patch=run.candidate
    ensure(patch,'提案尚未生成')
    if(file==='review.md')return Buffer.from(reviewReport(g))
    if(file==='pull-request.md'){
      const draft=pullRequest(g,p)
      return Buffer.from('# '+draft.title+'\n\n'+draft.body)
    }
    if(file==='changes.patch')return Buffer.from(patch.diff)
    const repo=mirror(this.store,id)
    if(file==='project.zip'&&run.applied)return repo.raw(['archive','--format=zip',run.rollback??run.applied],'',{maxBuffer:128*MiB,timeout:90000})
    if(file==='changes.bundle'&&run.applied){
      ensure(await repo.git(['rev-parse','refs/heads/'+patch.branch])===patch.commit,'开发分支已变化')
      return repo.raw(['bundle','create','-','refs/heads/'+patch.branch,'^'+patch.base],'',{maxBuffer:128*MiB,timeout:90000})
    }
    throw Error('文件暂不可用')
  }
}
