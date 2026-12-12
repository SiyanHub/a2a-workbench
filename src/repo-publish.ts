import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter,isAbsolute,join } from 'node:path'
import type { EngineLoop } from './engine.ts'
import { log } from './store.ts'
import { ensure } from './protocol.ts'
import type { Repository } from './workspace.ts'
import { getRepo,sourceInfo,type GitProject } from './repo-index.ts'
import { pullRequest,verifiedChecks } from './repo-report.ts'
import { verifyPatch } from './repo-patch.ts'

type Draft=ReturnType<typeof pullRequest>
export type Publisher=(repo:Repository,draft:Draft)=>Promise<string>
export function githubCli(){
  for(const dir of (process.env.PATH??'').split(delimiter)){
    if(!isAbsolute(dir))continue
    const file=join(dir,process.platform==='win32'?'gh.exe':'gh')
    if(existsSync(file))return file
  }
}
function validUrl(draft:Draft,url:string){
  const prefix='https://github.com/'+draft.repo+'/pull/'
  return url.toLowerCase().startsWith(prefix.toLowerCase())&&/^[1-9]\d*$/.test(url.slice(prefix.length))
}
function invoke(exe:string,cwd:string,env:NodeJS.ProcessEnv,args:string[],body=''){
  return new Promise<string>((resolve,reject)=>{
    const child=execFile(exe,args,{cwd,env,timeout:60000,maxBuffer:1024*1024,windowsHide:true},
      (err,data)=>err?reject(Error('GitHub 操作未完成，请核对 gh 登录状态、网络与仓库权限')):resolve(data.trim()))
    child.stdin!.on('error',()=>{})
    child.stdin!.end(body)
  })
}

// Opening a PR is a distinct, explicit operation. Retrying checks the actual
// remote ref and existing PR before attempting any write.
export const publishGithub:Publisher=async(repo,draft)=>{
  const cli=githubCli()
  ensure(cli,'未找到 GitHub CLI，请安装 gh 并在终端完成登录')
  return submitDraft(repo,draft,cli,invoke)
}
export async function submitDraft(repo:Repository,draft:Draft,cli:string,run:typeof invoke){
  ensure(draft.repo&&/^[\w-]+\/[\w.-]+$/.test(draft.repo),'仅支持 github.com 原仓库')
  const env={...repo.env,GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',GH_NO_UPDATE_NOTIFIER:'1',GIT_ALLOW_PROTOCOL:'https'}
  const remote='https://github.com/'+draft.repo+'.git'
  const git=(...args:string[])=>run('git',repo.dir,env,repo.args(['-c','credential.helper=',
    '-c','credential.helper=!gh auth git-credential','-c','http.followRedirects=false',...args]))
  const gh=(args:string[],body?:string)=>run(cli,repo.dir,env,[...args,'--repo',draft.repo!],body)
  const head='refs/heads/'+draft.branch,base='refs/heads/'+draft.base
  const refs=async()=>{
    const lines=await git('ls-remote','--refs',remote,head,base)
    const found=new Map(lines.split('\n').map(line=>{const [oid,ref]=line.trim().split('\t');return [ref,oid]}))
    ensure(found.get(base)===draft.parent,'GitHub 目标分支已变化或缺少本地提交，请同步源仓库后重新导入')
    ensure(!found.has(head)||found.get(head)===draft.commit,'远程同名分支已经有其他提交')
    return found.has(head)
  }
  const existing=JSON.parse(await gh(['pr','list','--state','all','--head',draft.branch,
    '--json','url,headRefOid,baseRefName,isCrossRepository']))
  ensure(Array.isArray(existing),'无法核对 GitHub PR 状态')
  const matching=existing.filter(pr=>pr.isCrossRepository===false)
  if(matching.length){
    const prior=matching.find(pr=>pr.baseRefName===draft.base&&pr.headRefOid===draft.commit)
    ensure(prior&&validUrl(draft,prior.url),'该分支已有其他 PR，请先在 GitHub 核对')
    return prior.url
  }
  if(!await refs()){
    // Create-only lease. Never update an existing branch, even if it appeared
    // between inspection and this push.
    await git('push','--no-verify','--porcelain','--force-with-lease='+head+':',remote,draft.commit+':'+head)
    ensure(await refs(),'请先核实远程分支状态')
  }
  const url=await gh(['pr','create','--draft','--base',draft.base,'--head',draft.branch,
    '--title',draft.title,'--body-file','-'],draft.body)
  ensure(validUrl(draft,url),'未取得 PR 地址，请核对 GitHub 状态')
  return url
}

export async function publish(loop:EngineLoop,project:GitProject,id:string,b:any,publisher:Publisher){
  const store=loop.store,goal=store.get(id)
  const {repo,run,patch}=await verifyPatch(store,goal,b.commit)
  const draft=pullRequest(goal,project)
  ensure(run.id===project.id&&draft.repo&&draft.digest===b.digest&&draft.repo===b.confirmRepo&&b.confirm===true,'请核对目标仓库与 PR 正文')
  ensure(run.applied===patch.commit&&!run.rollback&&verifiedChecks(patch),'只能发布已批准且未回滚的提交')
  if(run.publication?.state==='published')return {url:run.publication.url}
  const origin=await sourceInfo(store,project.source)
  ensure(origin.github===project.github,'源仓库远端地址已变化')
  store.change(id,g=>{
    const active=g.repository!
    ensure(active.applied===patch.commit&&!active.rollback&&getRepo(store,project.id).head===patch.commit&&
      (!active.publication||active.publication.state==='unknown'),'已有发布操作或当前版本已变化')
    active.publication={state:'pending',at:Date.now()}
    log(g,'你','授权发布 GitHub 草稿 PR · '+draft.repo)
  })
  loop.refresh(id)
  let url=''
  try{
    url=await publisher(repo,draft)
    ensure(validUrl(draft,url),'PR 地址与仓库不符')
    return {url}
  }finally{
    const success=validUrl(draft,url)
    store.change(id,g=>{
      g.repository!.publication=success?{state:'published',at:Date.now(),url}:{state:'unknown',at:Date.now()}
      log(g,'协调服务',success?'已关联 GitHub 草稿 · '+url:'尚未确认发布状态，请核对远程分支和 PR')
    })
    loop.refresh(id)
  }
}
