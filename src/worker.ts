import { existsSync,mkdirSync,readFileSync,renameSync,writeFileSync,unlinkSync } from 'node:fs'
import { join,resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { Registry } from './agents.ts'
import { inspect } from './clients.ts'
import { available } from './local.ts'
import { LinkError,parseInvite,post,type Assignment,type Registration } from './link.ts'

const manual=process.argv[3]==='--manual'
const root=resolve(process.env.A2A_HOME||'.local')
const config=join(root,'worker.json')
const outbox=join(root,'worker-result.json')
const registry=new Registry(root)
const read=(path:string)=>JSON.parse(readFileSync(path,'utf8'))
const stop=new AbortController()
process.once('SIGINT',()=>stop.abort())
process.once('SIGTERM',()=>stop.abort())

async function pair(){
  if(existsSync(config)||existsSync(outbox))throw Error('本目录已有配对或待发送结果，请先核对并归档，或使用新的 A2A_HOME')
  const reader=createInterface({input:process.stdin,output:process.stdout})
  const engine=process.argv[3]||(await reader.question('执行端标识（默认 codex，可输入 claude 或自定义标识）：')).trim()||'codex'
  const name=process.argv.slice(4).join(' ').trim()||(await reader.question('显示给协调端的设备名称：')).trim()
  const agent=registry.get(engine)
  if(!agent||!name||name.length>24){
    reader.close()
    throw Error('请检查执行端标识和设备名（1 至 24 字）')
  }
  const input=await reader.question('粘贴可信工作台生成的一次性配对码：')
  reader.close()
  const {code,...link}=parseInvite(input)
  console.log('配对地址 · '+link.host+':'+link.port)
  const {id,token}=await post(link,'/pair',{code,adapter:engine,name,skills:agent.skills})
  if(!/^device-[a-f0-9]{24}$/.test(id)||!/^[\w-]{43}$/.test(token))throw Error('设备凭据无效')
  writeFileSync(config,JSON.stringify({...link,engine,binding:agent.binding,id,token}),{mode:0o600,flag:'wx'})
  console.log('等待工作台确认 · 核对编号 '+id.slice(-6)+' · '+agent.name+' · '+link.host)
  console.log('确认授权后运行 npm run worker -- run，开始自动接单，可追加 --manual 逐单确认。')
}
async function execute(link:Registration,task:Assignment){
  const control=new AbortController()
  const signal=AbortSignal.any([control.signal,stop.signal,AbortSignal.timeout(245000)])
  let last=Date.now(),invalid=false
  const renew=async()=>{
    try{
      await post(link,'/renew',{ticket:task.ticket},link.token,signal)
      last=Date.now()
    }catch(error){
      if((error instanceof LinkError&&[401,409].includes(error.status))||Date.now()-last>46000){
        invalid=true
        control.abort()
      }
    }
  }
  const timer=setInterval(()=>void renew(),10000)
  console.log('开始执行 · '+task.skill+' · '+task.ticket.job.slice(-8))
  let payload:object
  try{
    if(!registry.get(link.engine)?.skills.includes(task.skill)||typeof task.prompt!=='string')throw Error('任务能力不匹配')
    if(manual){
      const reader=createInterface({input:process.stdin,output:process.stdout})
      try{
        console.log(JSON.stringify(task.prompt).replace(/[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,''))
        const answer=await reader.question('是否使用本机模型额度接单？输入 y 接受，其他输入退回：',{signal})
        if(answer.trim().toLowerCase()!=='y')throw Error('已退回')
      }finally{reader.close()}
    }
    const reply=await registry.call({engine:link.engine,skill:task.skill,prompt:task.prompt,signal,cwd:join(root,'worker')})
    if(!reply.session||reply.session.length>128||reply.text.length>24000||!reply.text.trim())throw Error('回复不符合提交要求')
    payload={ticket:task.ticket,reply}
  }catch{
    console.warn(manual?'本单拒绝、中断或执行失败，已停止处理':'执行中断或失败，请检查本机连接及额度')
    payload={ticket:task.ticket,failed:true}
  }finally{clearInterval(timer)}
  if(invalid||stop.signal.aborted)return
  writeFileSync(outbox+'.tmp',JSON.stringify(payload),{mode:0o600})
  renameSync(outbox+'.tmp',outbox)
}
async function run(){
  if(!existsSync(config))throw Error('请先配对')
  const link=read(config) as Registration
  const agent=registry.get(link.engine)
  if(!agent||agent.binding!==link.binding)throw Error('已配对的执行端配置发生变化，请核对后恢复配置')
  console.log('设备 '+link.id.slice(-6)+' · '+agent.name+' · 正在连接 '+link.host+'，按 Ctrl+C 停止')
  let delay=1000,checked=0,state=''
  const report=(message:string)=>{if(state!==message){console.log(message);state=message}}
  while(!stop.signal.aborted){
    try{
      if(existsSync(outbox)){
        try{
          await post(link,'/submit',read(outbox),link.token,stop.signal)
          console.log('协调端已确认接收')
        }catch(error){
          if(!(error instanceof LinkError&&error.status===409))throw error
          console.warn('执行权已失效或结果冲突，已停止重发')
        }
        unlinkSync(outbox)
      }
      if(Date.now()-checked>60000){
        const local=registry.local.find(a=>a.engine===link.engine)
        const ready=local?await available(local,AbortSignal.timeout(3000)):(await inspect(link.engine)).ready
        if(!ready)throw Error('客户端未就绪')
        checked=Date.now()
      }
      const task=await post(link,'/poll',{},link.token,stop.signal)
      delay=1000
      report(task.state==='active'?(manual?'已连接 · 逐单确认':'已连接 · 自动接单中'):task.state==='paused'?'工作台已暂停接单':'等待工作台授权')
      if(task.ticket){await execute(link,task);continue}
      await sleep(2500,undefined,{signal:stop.signal})
    }catch(error){
      if(stop.signal.aborted)break
      if(error instanceof LinkError&&error.status<500)throw Error('授权或提交失效，请核对设备状态及本机待发送记录 · HTTP '+error.status)
      report('连接或执行端未就绪，保留待发送记录并自动重试')
      await sleep(delay,undefined,{signal:stop.signal}).catch(()=>{})
      delay=Math.min(15000,delay*2)
    }
  }
}
try{
  mkdirSync(root,{recursive:true})
  if(process.argv[2]==='pair')await pair()
  else if(process.argv[2]==='run'&&(process.argv.length===3||manual&&process.argv.length===4))await run()
  else throw Error('使用 pair <执行端标识> <设备名> 配对，使用 run 自动领取或 run --manual 逐单确认')
}catch(e){
  console.error(e instanceof Error?e.message:'Worker 运行失败')
  process.exitCode=1
}
