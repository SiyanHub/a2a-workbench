import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join, delimiter, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'

export const engines = ['codex','claude'] as const
export type Engine = string
type Cli = typeof engines[number]
export const names:Record<string,string> = {codex:'Codex', claude:'Claude Code'}
export type Call = { engine:Engine; skill?:string; prompt:string; schema?:object; signal:AbortSignal; cwd:string }
export type Reply = { text:string; session:string; model?:string; tokens?:number; costUsd?:number; elapsed:number }
export type Invoke = (call:Call)=>Promise<Reply>

export function binary(engine:Engine) {
  if(!engines.includes(engine as Cli))throw Error('未知 CLI')
  const override = process.env['A2A_'+engine.toUpperCase()+'_BIN']
  if (override && isAbsolute(override)) return override
  const npmRoot = join(process.env.APPDATA || '', 'npm','node_modules')
  const vendor = join(npmRoot,'@openai','codex','node_modules','@openai','codex-win32-x64','vendor','x86_64-pc-windows-msvc','bin','codex.exe')
  const candidates = process.platform === 'win32'
    ? [engine==='codex' ? vendor : join(npmRoot,'@anthropic-ai','claude-code','bin','claude.exe')]
    : []
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (isAbsolute(dir)) candidates.push(join(dir, engine + (process.platform==='win32'?'.exe':'')))
  }
  return candidates.find(p => isAbsolute(p)&&existsSync(p))
}

type Output = {code:number|null; out:string; err:string}
async function execute(engine:Engine, args:string[], input:string, cwd:string, timeout:number, signal?:AbortSignal):Promise<Output> {
  const exe = binary(engine)
  if (!exe || !existsSync(exe)) throw new Error(names[engine]+' 未安装或找不到程序')
  signal?.throwIfAborted()
  return new Promise((resolve,reject)=>{
    const child=spawn(exe,args,{cwd,windowsHide:true,shell:false,stdio:['pipe','pipe','pipe']})
    let out='',err='',fail=''
    function stop(reason:string){fail=reason;child.kill()}
    const timer=setTimeout(()=>stop('调用超时，请先核对用量再重试'),timeout)
    const abort=()=>stop('已停止')
    signal?.addEventListener('abort',abort,{once:true})
    const clear=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort)}
    child.stdout.setEncoding('utf8').on('data',s=>{out+=s;if(out.length>4_000_000)stop('模型响应过大')})
    child.stderr.setEncoding('utf8').on('data',s=>{err=(err+s).slice(-8000)})
    child.stdin.on('error',()=>{})
    child.on('error',e=>{clear();reject(new Error('客户端启动失败：'+e.message))})
    child.on('close',code=>{clear();if(fail) reject(new Error(fail));else resolve({code,out,err})})
    child.stdin.end(input)
  })
}

export type Health = {engine:Engine; installed:boolean; ready:boolean; version:string; status:string}
export async function inspect(engine:Engine):Promise<Health> {
  const base={engine,installed:!!binary(engine),ready:false,version:'',status:'未安装'}
  if(!base.installed)return base
  try {
    const cwd=process.cwd()
    const version=await execute(engine,['--version'],'',cwd,12000)
    base.version=version.out.trim().slice(0,70)
    const check=await execute(engine,engine==='codex'?['login','status']:['auth','status','--json'],'',cwd,15000)
    base.ready=engine==='codex'?check.code===0 && /logged in/i.test(check.out+check.err):JSON.parse(check.out).loggedIn===true
    base.status=base.ready?'已登录':'需要登录'
  }catch{base.status='检查失败'}
  return base
}
// Optional clients are probed only after an explicit opt-in.
export const inspectAll=(includeClaude=false):Promise<Health[]>=>Promise.all(engines.map(engine=>{
  if(engine==='codex'||includeClaude)return inspect(engine)
  return {engine,installed:!!binary(engine),ready:false,version:'',status:'未启用'}
}))

function clientError(engine:Engine, detail:string) {
  let reason='调用失败，请检查客户端配置和模型可用性'
  if(/not logged in|please run .*login|login required|invalid.*api.key|unauthorized|status 401|authentication_error/i.test(detail))
    reason=engine==='claude'?'需要登录，请在 PowerShell 执行 claude.cmd auth login':'需要登录，请在 PowerShell 执行 codex.cmd login'
  else if(/usage limit|credit balance|quota|rate.limit|429|out of credits|hit your limit/i.test(detail)) reason='用量或速率受限，请检查当前账号额度'
  else if(/network|connection|resolve|request.*failed|timed out|fetch failed/i.test(detail)) reason='连接失败，请检查网络后重试'
  else if(/invalid schema|response_format|Invalid JSON Schema/i.test(detail)) reason='结构化输出协议不兼容'
  else if(/unknown option|unexpected argument|unrecognized feature/i.test(detail)) reason='客户端版本不兼容，请更新 CLI'
  return new Error(names[engine]+' · '+reason)
}

export function amount(value:unknown){
  return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:undefined
}
function tokenCount(usage:any,cache=false){
  const values=[usage?.input_tokens,usage?.output_tokens]
  if(cache)values.push(usage?.cache_creation_input_tokens??0,usage?.cache_read_input_tokens??0)
  return values.every(x=>Number.isSafeInteger(x)&&x>=0)?values.reduce((a,b)=>a+b,0):undefined
}

export function decode(engine:Engine, output:Output, elapsed:number):Reply {
  const {code,out,err}=output
  if(engine==='claude'){
    let row
    try{row=JSON.parse(out)}catch{throw clientError(engine,out+err)}
    if(code!==0||row.is_error||row.subtype!=='success'||!row.result?.trim())throw clientError(engine,out+err)
    return {text:row.result.trim(),session:row.session_id||'',model:Object.keys(row.modelUsage||{})[0],
      tokens:tokenCount(row.usage,true),costUsd:amount(row.total_cost_usd),elapsed}
  }
  let text='',session='',detail='',done=false,tokens:number|undefined
  for(const line of out.split(/\r?\n/)){
    if(!line.trim())continue
    let row
    try{row=JSON.parse(line)}catch{continue}
    if(row.type==='thread.started')session=row.thread_id
    if(row.type==='item.completed' && row.item?.type==='agent_message')text=row.item.text
    if(row.type==='error'||row.type==='turn.failed')detail+=JSON.stringify(row)
    if(row.type==='turn.completed'){done=true;tokens=tokenCount(row.usage)}
  }
  if(code!==0||!done||!text?.trim())throw clientError(engine,detail+err)
  return {text:text.trim(),session,tokens,elapsed}
}

export const invoke:Invoke=async ({engine,prompt,schema,signal,cwd})=>{
  const dir=join(cwd,'calls',randomUUID())
  mkdirSync(dir,{recursive:true})
  const started=Date.now()
  const args=engine==='codex'
    ? ['exec','--ignore-user-config','--ephemeral','--skip-git-repo-check','--sandbox','read-only','--json',
       '--disable','shell_tool','--disable','unified_exec','--disable','apps','--disable','multi_agent',
       '-c','web_search="disabled"','-c','model_reasoning_effort="low"']
    : ['-p','--output-format','json','--strict-mcp-config','--no-session-persistence','--setting-sources','user',
       '--disable-slash-commands','--permission-mode','dontAsk','--tools','']
  if(engine==='codex'){
    if(schema){
      const f=join(dir,'answer.schema.json')
      writeFileSync(f,JSON.stringify(schema))
      args.push('--output-schema',f)
    }
    args.push('-')
  }else if(schema){
    prompt+='\n严格按下面的 JSON Schema 只返回一个 JSON 对象，不带解释或代码围栏。\n'+JSON.stringify(schema)
  }
  const output=await execute(engine,args,prompt,dir,240000,signal)
  return decode(engine,output,Date.now()-started)
}
