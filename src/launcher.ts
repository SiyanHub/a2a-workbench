import { spawn } from 'node:child_process'
import { mkdirSync,openSync,closeSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { sample,version } from './protocol.ts'
const port=Number(process.env.A2A_PORT||4737)
const address='http://127.0.0.1:'+port
const dir=resolve(process.env.A2A_HOME||'.local')
const action=process.argv[2]||'start'
async function request(path:string,data?:object,token?:string){
  const res=await fetch(address+'/api/'+path,{method:data?'POST':'GET',
    headers:data?{'Content-Type':'application/json','X-A2A-Token':token!}:{},
    body:data?JSON.stringify(data):undefined,signal:AbortSignal.timeout(35000)})
  const result=await res.json() as any
  if(!res.ok)throw new Error(result.error||'工作台请求失败')
  return result
}
async function online(){
  try{return (await request('ping')).app==='a2a-workbench'}catch{return false}
}
async function main(){
  if(action==='stop'){
    if(!await online()){console.log('工作台已停止');return}
    await request('stop',{},(await request('init')).token)
    console.log('本机工作台已停止')
    return
  }
  if(!await online()){
    mkdirSync(dir,{recursive:true})
    const log=openSync(resolve(dir,'server.log'),'a')
    const server=spawn(process.execPath,['src/server.ts'],{detached:true,windowsHide:true,stdio:['ignore',log,log]})
    server.unref();closeSync(log)
    let ready=false
    for(let i=0;i<35;i++){await sleep(250);if(await online()){ready=true;break}}
    if(!ready)throw new Error('工作台启动失败，请查看 .local/server.log 或检查端口占用')
  }
  const active=(await request('ping')).version
  if(active!==version)throw new Error('当前工作台版本为 '+(active||'未知')+'。请先暂停任务并等待执行结束，运行「停止工作台.cmd」后再启动 v'+version+'。')
  console.log('本机工作台 v'+version+' '+address)
  if(action==='mixed'){
    const health=await request('clients/enable-claude',{},(await request('init')).token)
    if(!sample.workers.every(engine=>health.some((c:any)=>c.engine===engine&&c.ready)))throw new Error('两个客户端都需要先登录，请在「本机连接」查看。')
    const result=await request('goals',{...sample,title:'双客户端联调 · 本周项目简报',requestId:crypto.randomUUID()},(await request('init')).token)
    console.log('任务已开始，打开看板查看结果。编号 '+result.id)
  }
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
