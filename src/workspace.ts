import { execFile,execFileSync } from 'node:child_process'
import { existsSync,mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { current,card,log,type Goal,type Store } from './store.ts'
import { ensure,sha } from './protocol.ts'
import { changes,passed,testProject,type Project,type Workspace } from './project.ts'

// Imported paths are tree entries only. Never check them out or run repository scripts.
export class Repository{
  dir:string
  env:NodeJS.ProcessEnv
  constructor(store:Store,goal:Pick<Goal,'id'>){
    this.dir=join(store.folder(goal),'project.git')
    this.env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_')))
    Object.assign(this.env,{GIT_DIR:this.dir,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',
      GIT_TERMINAL_PROMPT:'0',GIT_AUTHOR_NAME:'A2A Workbench',GIT_AUTHOR_EMAIL:'workbench@localhost',
      GIT_COMMITTER_NAME:'A2A Workbench',GIT_COMMITTER_EMAIL:'workbench@localhost'})
  }
  args(args:string[]){return ['-c','core.hooksPath='+join(this.dir,'disabled-hooks'),'-c','core.quotePath=false',...args]}
  raw(args:string[],input='',options:{timeout?:number;maxBuffer?:number;env?:NodeJS.ProcessEnv}={}){
    return new Promise<Buffer>((resolve,reject)=>{
      const child=execFile('git',this.args(args),{cwd:this.dir,env:options.env??this.env,windowsHide:true,encoding:'buffer',
        timeout:options.timeout??15000,maxBuffer:options.maxBuffer??2000000},(err,data)=>err?reject(Error('项目 Git 操作失败，检查 Git 安装及副本状态 · '+args[0])):resolve(data))
      child.stdin!.on('error',()=>{})
      child.stdin!.end(input)
    })
  }
  async git(args:string[],input=''){return (await this.raw(args,input)).toString().trim()}
  async tree(project:Project){
    const blobs=await Promise.all(project.files.map(async f=>({path:f.path,id:await this.git(['hash-object','-w','--stdin'],f.content)})))
    const build=async (prefix:string):Promise<string>=>{
      const folders=new Set<string>(),entries:string[]=[]
      for(const blob of blobs){
        if(!blob.path.startsWith(prefix))continue
        const part=blob.path.slice(prefix.length)
        if(part.includes('/'))folders.add(part.split('/')[0])
        else entries.push('100644 blob '+blob.id+'\t'+part)
      }
      for(const name of folders)entries.push('040000 tree '+await build(prefix+name+'/')+'\t'+name)
      return this.git(['mktree','-z'],entries.join('\0')+'\0')
    }
    return build('')
  }
  async baseline(project:Project):Promise<Workspace>{
    mkdirSync(this.dir,{recursive:true})
    await this.git(['init','--bare','--initial-branch=main','--template='])
    const tree=await this.tree(project)
    if(!existsSync(join(this.dir,'refs','heads','main'))&&!existsSync(join(this.dir,'packed-refs'))){
      const start=await this.git(['commit-tree',tree,'-m','Import selected files'])
      await this.git(['update-ref','refs/heads/main',start,''])
    }
    const base=await this.git(['rev-parse','refs/heads/main'])
    ensure(await this.git(['rev-parse',base+'^{tree}'])===tree,'项目初始版本已变化')
    return {base,initial:await testProject(project)}
  }
  async propose(g:Goal){
    const base=g.workspace!.base
    const submission=current(card(g,g.finalKey!))!
    const {next,paths,summary}=changes(g.project!,submission.content)
    const tree=await this.tree(next)
    const commit=await this.git(['commit-tree',tree,'-p',base,'-m','Propose changes '+submission.id])
    await this.git(['update-ref','refs/heads/proposals/'+submission.id,commit])
    const diff=(await this.raw(['diff','--no-ext-diff','--no-textconv','--binary',base,commit])).toString()
    ensure(diff.length,'项目文件没有变化')
    return {commit,submission:submission.id,digest:submission.sha256,diff,paths,summary}
  }
  // Compare-and-swap main while the caller holds the SQLite write lock.
  move(oldHead:string,newHead:string){
    const run=(args:string[])=>execFileSync('git',this.args(args),{cwd:this.dir,env:this.env,windowsHide:true,
      timeout:5000,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
    const currentHead=run(['rev-parse','refs/heads/main'])
    if(currentHead===newHead)return
    ensure(currentHead===oldHead,'项目主分支已有变化，请先核对，未覆盖任何提交')
    run(['update-ref','refs/heads/main',newHead,oldHead])
  }
}

export async function decideProject(store:Store,id:string,action:string,commit:string){
  const g=store.get(id),w=g.workspace,c=w?.candidate
  ensure(!g.automation||action==='reject','请在团队项目中检查并合并')
  ensure(g.project&&w&&c&&c.commit===commit,'候选版本已变化，请刷新')
  const repo=new Repository(store,g)
  const final=current(card(g,g.finalKey!))!
  ensure(final.id===c.submission&&sha(final.content)===c.digest&&final.sha256===c.digest&&
    final.audit?.review.decision==='accept'&&final.tests&&passed(final.tests),'提交、测试或验收记录不匹配')
  const rollback=action==='rollback'
  ensure(['approve','reject','rollback'].includes(action),'未知审批操作')
  ensure(rollback?g.phase==='delivered'&&w.applied===commit&&!w.rollback:g.phase==='approval','审批状态已变化')
  const tree=await repo.tree(changes(g.project,final.content).next)
  ensure(await repo.git(['rev-parse',commit+'^{tree}'])===tree,'候选提交与已验收内容不符')
  const original=await repo.git(['rev-parse',w.base+'^{tree}'])
  // Stable timestamp makes a repeated rollback recoverable after an interrupted SQLite commit.
  repo.env.GIT_AUTHOR_DATE=repo.env.GIT_COMMITTER_DATE=new Date(g.updated).toISOString()
  const restore=rollback?await repo.git(['commit-tree',original,'-p',commit,'-m','Revert approved changes']):''
  return store.change(id,goal=>{
    const workspace=goal.workspace!
    ensure(goal.phase===g.phase&&workspace.candidate?.commit===commit&&!workspace.rollback,'该版本已处理')
    if(action==='reject'){
      ensure(!workspace.applied,'该版本已应用')
      repo.move(w.base,w.base)
      goal.phase='cancelled';workspace.rejected=true
      log(goal,'你','拒绝修改，项目副本保留导入版本')
    }else if(rollback){
      repo.move(commit,restore)
      workspace.rollback=restore
      log(goal,'你','已回滚项目副本 · '+restore.slice(0,10))
    }else{
      repo.move(w.base,commit)
      workspace.applied=commit;goal.phase='delivered'
      log(goal,'你','批准并应用到项目副本 · '+commit.slice(0,10))
    }
  })
}
