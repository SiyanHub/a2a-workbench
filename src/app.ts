import fastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ServerResponse } from 'node:http'
import { inspectAll,type Invoke } from './clients.ts'
import { normalize,sample,version } from './protocol.ts'
import { Store,card,current,type Goal } from './store.ts'
import { Repository,decideProject } from './workspace.ts'
import { Devices } from './devices.ts'
import { EngineLoop } from './engine.ts'
import { proof,usage } from './proof.ts'
import { startRun } from './autonomy.ts'
import { Repositories } from './repositories.ts'
import type { Publisher } from './repo-publish.ts'

function publicGoal(g:Goal){
  return {...g,usage:usage(g),proof:g.phase==='delivered'?proof(g):undefined,jobs:g.jobs.map(({token,...job})=>job)}
}
export function createApp(dir:string,options:{call?:Invoke;health?:typeof inspectAll;port?:number;publisher?:Publisher;checkTimeout?:number;repoDemo?:true}={}){
  if(options.repoDemo&&(!options.call||!options.health||!options.publisher))throw Error('离线演练需要模拟客户端、状态和发布端')
  const app=fastify({logger:false,bodyLimit:360000,requestTimeout:30000})
  const store=new Store(dir)
  const port=options.port||4737
  const hosts=['127.0.0.1:'+port,'localhost:'+port]
  const token=randomBytes(32).toString('hex')
  const observers=new Set<ServerResponse>()
  const notify=(g:Goal)=>{for(const res of observers)res.write('data: '+g.id+'\n\n')}
  const loop=new EngineLoop(store,options.call??store.registry.call,notify)
  const devices=new Devices(store,loop)
  const repos=new Repositories(loop,options.publisher,options.checkTimeout)
  let includeClaude=false
  const health=()=>store.registry.health(includeClaude,options.health)
  let status:Awaited<ReturnType<typeof health>>|undefined,probe:ReturnType<typeof health>|undefined,checked=0
  async function clients(fresh=false){
    if(status&&!fresh&&Date.now()-checked<60000)return [...status,...devices.members()]
    if(!probe)probe=health().then(s=>{status=s;checked=Date.now();return s}).finally(()=>{probe=undefined})
    return [...await probe,...devices.members()]
  }
  app.addHook('onRequest',async(req,reply)=>{
    const h=req.headers
    reply.headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
      'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"})
    if(!hosts.includes(h.host||'') || (h.origin && h.origin!=='http://'+h.host) || h['sec-fetch-site']==='cross-site')
      return reply.code(403).send({error:'仅限本机工作台访问'})
    if(req.method==='POST'&&(h['x-a2a-token']!==token || !h['content-type']?.startsWith('application/json')))
      return reply.code(403).send({error:'请刷新工作台后再试'})
    if(options.repoDemo&&req.method==='POST'&&
      !/^\/api\/repos\/repo-[a-f0-9-]{36}\/(view|show|check|stop-check|revise|approve|rollback|reject|extend|copy-branch)$/.test(req.url))
      return reply.code(403).send({error:'离线演练只允许操作随附示例，导入、配对与发布已关闭'})
  })
  app.setErrorHandler((error:Error,_req,reply)=>reply.code(400).send({error:error.message.slice(0,320)}))
  for(const [url,path,type] of [
    ['/','../public/index.html','text/html; charset=utf-8'],['/ui.js','../public/ui.js','text/javascript; charset=utf-8'],
    ['/repositories.js','../public/repositories.js','text/javascript; charset=utf-8'],['/repositories.css','../public/repositories.css','text/css'],
    ['/autonomy.js','../public/autonomy.js','text/javascript; charset=utf-8'],
    ['/team.js','../public/team.js','text/javascript; charset=utf-8'],['/team.css','../public/team.css','text/css'],
    ['/projects.js','../public/projects.js','text/javascript; charset=utf-8'],
    ['/style.css','../public/style.css','text/css; charset=utf-8'],['/icons.js','../node_modules/lucide/dist/umd/lucide.min.js','text/javascript']
  ]){
    app.get(url,async(_req,reply)=>reply.type(type).send(readFileSync(new URL(path,import.meta.url))))
  }
  app.get('/api/ping',async()=>({app:'a2a-workbench',version}))
  app.post('/api/stop',async(_req,reply)=>{
    if(repos.checks.active.size||repos.pending.size||devices.teams.busy().length||store.list(true).some(g=>g.jobs.some(j=>j.state==='running'||(j.state==='queued'&&!g.paused))))
      return reply.code(409).send({error:'当前有任务在运行，请先暂停并等待在途调用结束，或在看板停止目标。'})
    setImmediate(()=>{void app.close()})
    return {ok:true}
  })
  app.get('/api/init',async()=>({token,sample,repoDemo:options.repoDemo}))
  app.get('/api/clients',async req=>clients((req.query as any).refresh==='1'))
  app.post('/api/clients/enable-claude',async()=>{
    if(probe)await probe
    includeClaude=true
    return clients(true)
  })
  app.get('/api/devices',async()=>devices.status())
  app.post('/api/devices/:action',async req=>{
    const {action}=req.params as {action:string}
    const {host,id}=req.body as {host:string;id:string}
    if(action==='open')await devices.open(host)
    else if(action==='close')await devices.close()
    else if(action==='invite')return devices.issue()
    else if(action==='withdraw')devices.invite=undefined
    else devices.control(id,action)
    return devices.status()
  })
  const teams=devices.teams
  async function readyMembers(b:any){
    const health=await clients(true)
    return Array.isArray(b?.workers)&&health.some(c=>c.engine===b.lead&&c.lead&&c.ready)&&
      b.workers.every((w:unknown)=>health.some(c=>c.engine===w&&c.ready))
  }
  app.get('/api/repos',async()=>repos.list())
  app.post('/api/repos/inspect',async req=>repos.inspect((req.body as any).source))
  app.post('/api/repos/import',async req=>repos.import(req.body))
  app.post('/api/repos/:id/:action',async(req,reply)=>{
    const {id,action}=req.params as {id:string;action:string}
    if(action==='start-run'&&!await readyMembers(req.body))
      return reply.code(409).send({error:'请核对主 Agent 和所选成员的在线状态'})
    return repos.action(id,action,req.body)
  })
  app.get('/api/teams',async()=>teams.list())
  app.post('/api/teams',async req=>teams.create(req.body))
  app.post('/api/teams/:id/:action',async(req,reply)=>{
    const {id,action}=req.params as {id:string;action:string}
    if(action==='start-run'){
      const b=req.body as any
      if(!await readyMembers(b))
        return reply.code(409).send({error:'请核对主 Agent 和所选成员的在线状态'})
      return startRun(teams,id,b)
    }
    if(action==='download')return reply.type('application/zip').send(await teams.archive(id))
    return teams.owner(id,action,req.body)
  })
  app.get('/api/goals',async()=>store.list().map(g=>({id:g.id,title:g.title,phase:g.phase,created:g.created,
    updated:g.updated,project:!!(g.project||g.repository),rolledBack:!!(g.workspace?.rollback||g.repository?.rollback),paused:g.paused,failed:g.jobs.some(j=>j.state==='failed'),count:g.cards.length,accepted:g.cards.filter(c=>c.state==='accepted').length})))
  app.get('/api/goals/:id',async req=>publicGoal(store.get((req.params as any).id)))
  app.get('/api/events',async(req,reply)=>{
    reply.hijack()
    const res=reply.raw
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache','Connection':'keep-alive'})
    res.write('data: connected\n\n');observers.add(res)
    const timer=setInterval(()=>res.write(': ping\n\n'),20000)
    res.on('close',()=>{clearInterval(timer);observers.delete(res)})
  })
  app.post('/api/goals',async(req,reply)=>{
    const input=normalize(req.body)
    const health=await clients(true)
    store.registry.team(input)
    const missing=health.find(s=>!s.ready&&(input.workers.includes(s.engine)||s.engine===input.lead))
    if(missing)return reply.code(409).send({error:missing.name+' '+missing.status+'，请检查本机连接后刷新状态'})
    const request=(req.body as {requestId?:string}).requestId
    if(!request)throw new Error('缺少 requestId')
    const goal=store.create(input,request)
    loop.refresh(goal.id);loop.pump()
    return {id:goal.id}
  })
  app.post('/api/goals/:id/project/:action',async req=>{
    const {id,action}=req.params as {id:string;action:string}
    const result=await decideProject(store,id,action,(req.body as {commit:string}).commit)
    loop.refresh(id)
    return {phase:result.phase}
  })
  app.post('/api/goals/:id/:action',async(req)=>{
    const {id,action}=req.params as {id:string;action:string}
    if(action==='retry'||action==='resume'){
      const goal=store.get(id)
      if(!store.compatible(goal))throw Error('成员配置已改变，请恢复原配置并重启')
      const missing=(await clients(true)).find(c=>!c.ready&&(goal.workers.includes(c.engine)||goal.lead===c.engine))
      if(missing)throw new Error(missing.engine+' '+missing.status)
    }
    loop.control(id,action)
    return {ok:true}
  })
  app.get('/api/goals/:id/download/:file',async(req,reply)=>{
    const {id,file}=req.params as {id:string;file:string}
    const goal=store.get(id)
    if(goal.repository&&['review.md','pull-request.md','changes.patch','project.zip','changes.bundle'].includes(file)){
      return reply.header('Content-Disposition','attachment; filename="'+file+'"').type('application/octet-stream')
        .send(await repos.download(goal.repository.id,id,file))
    }
    if(file==='project.zip'&&goal.automation?.merged){
      const repo=new Repository(store,{id:goal.automation.team})
      return reply.header('Content-Disposition','attachment; filename="project.zip"').type('application/octet-stream')
        .send(await repo.raw(['archive','--format=zip',goal.automation.merged]))
    }
    if(goal.workspace&&['original.zip','project.zip','changes.patch'].includes(file)){
      const w=goal.workspace
      const repo=new Repository(store,goal)
      if(file==='project.zip'&&!w.applied||file==='changes.patch'&&!w.candidate)return reply.code(404).send({error:'版本不可用'})
      const content=file==='changes.patch'?Buffer.from(w.candidate!.diff):await repo.raw(['archive','--format=zip',
        file==='original.zip'?w.base:w.rollback??w.applied!])
      return reply.header('Content-Disposition','attachment; filename="'+file+'"').type('application/octet-stream').send(content)
    }
    if(file==='delivery.md'&&goal.phase==='delivered'&&current(card(goal,goal.finalKey!))){
      store.export(goal)
    }else if(file==='record.json'||(file==='plan.json'&&goal.plan)||(file==='verification.json'&&goal.phase==='delivered'))store.export(goal)
    else return reply.code(404).send({error:'成果暂不可用'})
    return reply.header('Content-Disposition','attachment; filename="'+file+'"').type('application/octet-stream')
      .send(readFileSync(join(store.folder(goal),file)))
  })
  app.addHook('onReady',async()=>{repos.recover();loop.start()})
  app.addHook('preClose',async()=>{for(const res of observers)res.end();await devices.close();await repos.checks.close();await loop.stop()})
  app.addHook('onClose',async()=>store.close())
  return {app,store,loop,devices,repos}
}
