import { createHash,randomUUID } from 'node:crypto'
import { execFile,spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat,mkdir,mkdtemp,readFile,writeFile } from 'node:fs/promises'
import { homedir,tmpdir } from 'node:os'
import { basename,delimiter,dirname,isAbsolute,join,resolve } from 'node:path'
import type { EngineLoop } from './engine.ts'
import type { Store } from './store.ts'
import { log } from './store.ts'
import { ensure } from './protocol.ts'
import { blobs,MiB,portable,treeEntries,type Entry } from './repo-index.ts'
import type { Repository } from './workspace.ts'
import type { CheckResult,Script } from './repo-context.ts'
import { target,verifyPatch } from './repo-patch.ts'

const hash=(data:Buffer)=>createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex')
function npmCli(){
  const bin=dirname(process.execPath)
  const candidate=[process.env.npm_execpath,join(bin,'node_modules/npm/bin/npm-cli.js'),
    join(bin,'../lib/node_modules/npm/bin/npm-cli.js'),join(bin,'../share/nodejs/npm/bin/npm-cli.js')]
    .find(f=>f&&isAbsolute(f)&&basename(f)==='npm-cli.js'&&existsSync(f))
  ensure(candidate,'找不到 npm-cli.js，请使用包含 npm 的 Node.js 启动工作台')
  return candidate
}

async function materialize(repo:Repository,commit:string,folder:string,signal:AbortSignal){
  const entries=await treeEntries(repo,commit)
  const names=new Set<string>(),directories=new Set<string>()
  ensure(entries.reduce((n,f)=>n+f.size,0)<=512*MiB,'本机检查副本上限为 512 MiB')
  for(const f of entries){
    ensure(portable(f.path)&&['100644','100755'].includes(f.mode),'检查副本不支持链接、子模块或不兼容路径 · '+f.path)
    ensure(f.size<=64*MiB,'检查副本单文件上限为 64 MiB')
    const key=f.path.normalize().toLowerCase()
    ensure(!names.has(key),'检查副本存在大小写或编码冲突')
    names.add(key)
  }
  await mkdir(folder)
  for await(const {entry:f,data} of blobs(repo,entries)){
    signal.throwIfAborted()
    ensure(hash(data)===f.oid,'Git 文件内容校验失败')
    const path=join(folder,f.path),parent=dirname(path)
    if(!directories.has(parent)){await mkdir(parent,{recursive:true});directories.add(parent)}
    await writeFile(path,data,{flag:'wx',mode:f.mode==='100755'?0o700:0o600})
  }
  return entries
}
async function unchanged(folder:string,entries:Entry[],signal:AbortSignal){
  const dirs=new Set<string>()
  for(const f of entries){
    signal.throwIfAborted()
    const path=join(folder,f.path)
    let parent=dirname(path)
    while(!dirs.has(parent)){
      const stats=await lstat(parent)
      ensure(stats.isDirectory()&&!stats.isSymbolicLink(),'检查期间目录被替换')
      dirs.add(parent)
      if(parent===folder)break
      parent=dirname(parent)
    }
    const stats=await lstat(path)
    ensure(stats.isFile()&&stats.size===f.size&&(process.platform==='win32'||!!(stats.mode&0o100)===(f.mode==='100755'))&&
      hash(await readFile(path))===f.oid,'脚本改写了受跟踪文件 · '+f.path)
  }
}

// Scripts are executed only with explicit local approval. This is not an OS
// sandbox. Do not inherit client secrets, Git credentials or Node injection flags.
function checkEnvironment(home:string,cache:boolean):NodeJS.ProcessEnv{
  const env:NodeJS.ProcessEnv={CI:'true',HOME:home,USERPROFILE:home,TMP:home,TEMP:home,TMPDIR:home,
    APPDATA:home,LOCALAPPDATA:home,XDG_CONFIG_HOME:home,NO_COLOR:'1',GIT_TERMINAL_PROMPT:'0',
    npm_config_offline:'true',npm_config_update_notifier:'false',npm_config_audit:'false',npm_config_fund:'false',
    npm_config_userconfig:join(home,'empty.npmrc'),npm_config_globalconfig:join(home,'global.npmrc'),
    npm_config_cache:cache?(process.env.npm_config_cache||(process.platform==='win32'
      ?join(process.env.LOCALAPPDATA||homedir(),'npm-cache'):join(homedir(),'.npm'))):join(home,'cache')}
  for(const key of ['SystemRoot','ComSpec','PATHEXT','WINDIR','LANG','LC_ALL','ProgramFiles','ProgramFiles(x86)'])
    if(process.env[key])env[key]=process.env[key]
  env.PATH=[dirname(process.execPath),...(process.env.PATH??'').split(delimiter)
    .filter(p=>isAbsolute(p)&&!/[\\/]node_modules[\\/]\.bin/i.test(p))].join(delimiter)
  return env
}

function terminate(pid:number){
  if(process.platform==='win32'){
    const exe=resolve(process.env.SystemRoot||'C:\\Windows','System32','taskkill.exe')
    execFile(exe,['/T','/F','/PID',String(pid)],{windowsHide:true,timeout:5000},()=>{})
  }else{
    try{process.kill(-pid,'SIGKILL')}catch{}
  }
}
const safeLog=(s:string)=>s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g,'').replace(/[\x00-\x08\x0b-\x1f\x7f]/g,'')
  .replace(/((?:token|password|secret|api[_-]?key|authorization)\s*[:=]\s*)[^\n]*/ig,'$1[已隐藏]')
  .replace(/(?:gh[pousr]_|github_pat_|sk-)[\w-]{15,}/g,'[已隐藏]').slice(-12000)
async function execute(step:Script,folder:string,env:NodeJS.ProcessEnv,signal:AbortSignal,timeout:number):Promise<CheckResult>{
  signal.throwIfAborted()
  const args=step.name==='node:test'?['--test']:step.name==='ci'?
    [npmCli(),'ci','--offline','--ignore-scripts','--no-audit','--no-fund']:[npmCli(),'--offline','--ignore-scripts','run',step.name]
  const start=Date.now()
  return new Promise(resolve=>{
    const child=spawn(process.execPath,args,{cwd:folder,env,shell:false,windowsHide:true,detached:process.platform!=='win32',
      stdio:['ignore','pipe','pipe']})
    let output='',size=0,reason=''
    const stop=(message:string)=>{
      if(reason)return
      reason=message
      if(child.pid&&child.exitCode===null&&child.signalCode===null)terminate(child.pid)
      child.stdout.destroy();child.stderr.destroy()
    }
    const abort=()=>stop('已取消')
    const timer=setTimeout(()=>stop('执行超时'),timeout)
    signal.addEventListener('abort',abort,{once:true})
    for(const stream of [child.stdout,child.stderr])stream.setEncoding('utf8').on('data',(chunk:string)=>{
      output=(output+chunk).slice(-15000)
      if((size+=Buffer.byteLength(chunk))>4*MiB)stop('脚本输出超过 4 MiB')
    })
    child.once('error',()=>{reason='命令启动失败'})
    child.once('close',code=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      const pass=code===0&&!reason
      resolve({name:step.name,pass,code,elapsed:Date.now()-start,output:safeLog(output),
        detail:reason||(pass?'通过':'退出码 '+code)})
    })
  })
}

export class RepoChecks{
  store:Store
  loop:EngineLoop
  timeout:number
  active=new Map<string,{control:AbortController;done:Promise<void>}>()
  constructor(loop:EngineLoop,timeout=180000){
    this.loop=loop;this.store=loop.store;this.timeout=timeout
  }
  recover(){
    for(const g of this.store.list()){
      if(g.repository?.candidate?.history.at(-1)?.state!=='running')continue
      this.store.change(g.id,fresh=>{
        const check=fresh.repository?.candidate?.history.at(-1)
        if(check?.state!=='running')return
        check.state='interrupted';check.ended=Date.now()
        log(fresh,'协调服务','项目检查中断，核对执行记录后重新检查')
      })
      this.loop.refresh(g.id)
    }
  }
  async close(){
    for(const x of this.active.values())x.control.abort()
    await Promise.allSettled([...this.active.values()].map(x=>x.done))
  }
  cancel(id:string){
    const active=this.active.get(id)
    ensure(active,'当前没有正在执行的检查')
    active.control.abort()
  }
  start(id:string,commit:string,checkId:string,trusted:boolean){
    ensure(trusted===true,'请先核对脚本内容和本机执行权限')
    ensure(!this.active.has(id),'检查已经开始')
    const ticket=randomUUID(),control=new AbortController()
    this.store.change(id,g=>{
      const {patch}=target(g,commit)
      ensure(g.phase==='approval'&&patch.checkId===checkId&&patch.plan.length&&patch.history.at(-1)?.state!=='running','检查项或审批状态已变化')
      patch.history.push({id:ticket,commit,started:Date.now(),state:'running',results:[]})
      log(g,'你','允许在独立目录执行本次项目检查 · '+patch.plan.map(s=>s.name).join('、'))
    })
    const done=this.run(id,commit,ticket,control.signal).finally(()=>this.active.delete(id))
    this.active.set(id,{control,done})
    this.loop.refresh(id)
    return {ticket}
  }
  async run(id:string,commit:string,ticket:string,signal:AbortSignal){
    const update=(result?:CheckResult,folder?:string,end=false)=>{
      this.store.change(id,g=>{
        const last=g.repository?.candidate?.history.at(-1)
        ensure(last&&last.id===ticket&&last.commit===commit&&last.state==='running','检查凭据已失效')
        if(folder)last.folder=folder
        if(result)last.results.push(result)
        if(end){
          last.ended=Date.now()
          last.state=signal.aborted?'cancelled':last.results.every(r=>r.pass)?'passed':'failed'
          log(g,'项目检查',signal.aborted?'已取消':last.state==='passed'?'全部检查通过':'检查失败，请查看日志')
        }
      })
      this.loop.refresh(id)
    }
    const started=Date.now()
    try{
      const {repo,patch}=await verifyPatch(this.store,this.store.get(id),commit)
      const root=await mkdtemp(join(tmpdir(),'a2a-check-')),folder=join(root,'project')
      const home=join(root,'home')
      await mkdir(home)
      const entries=await materialize(repo,commit,folder,signal)
      update(undefined,folder)
      for(const step of patch.plan){
        const result=await execute(step,folder,checkEnvironment(home,step.name==='ci'),signal,this.timeout)
        update(result)
        if(!signal.aborted)await unchanged(folder,entries,signal)
        if(!result.pass)break
      }
      update(undefined,undefined,true)
    }catch(e){
      update({name:'工作目录核对',pass:false,code:null,elapsed:Date.now()-started,output:'',
        detail:signal.aborted?'已取消':String((e as Error).message).slice(0,240)},undefined,true)
    }
  }
}
