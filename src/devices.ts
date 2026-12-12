import { readFileSync } from 'node:fs'
import { Teams } from './teams.ts'
import fastify from 'fastify'
import { randomBytes } from 'node:crypto'
import { networkInterfaces } from 'node:os'
import { card,failJob,type Claim,type Store } from './store.ts'
import { assistance,submitWork,workerPrompt,type EngineLoop } from './engine.ts'
import { amount } from './clients.ts'
import { ensure,sha } from './protocol.ts'
import { certificate } from './certificate.ts'
import { localAddress,type Link,type Ticket } from './link.ts'

type Device={id:string;name:string;adapter:string;skills:string;state:'pending'|'active'|'paused'|'revoked';seen:number}
const key=(s:unknown)=>typeof s==='string'&&/^[a-z][a-z0-9._-]{0,31}$/.test(s)
export class Devices{
  store:Store
  teams:Teams
  loop:EngineLoop
  link?:Link
  closeServer?:()=>Promise<void>
  changing=false
  invite?:{digest:string;expires:number}
  constructor(store:Store,loop:EngineLoop){
    this.store=store;this.loop=loop;this.teams=new Teams(this)
    store.db.exec("CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT,adapter TEXT,skills TEXT,state TEXT,seen INTEGER,secret TEXT UNIQUE)")
    store.registry.hasHub=true
    store.registry.remote=()=>this.members()
  }
  rows(){
    return this.store.db.prepare("SELECT id,name,adapter,skills,state,seen FROM devices WHERE state!='revoked' ORDER BY rowid").all() as Device[]
  }
  members(){
    const busy=new Set(this.teams.busy())
    return this.rows().filter(d=>d.state!=='pending').map(d=>{
      const ready=!!this.link&&d.state==='active'&&Date.now()-d.seen<30000
      return {engine:d.id,binding:d.id,kind:'remote' as const,lead:false,skills:JSON.parse(d.skills) as string[],
        name:d.name+' · '+d.id.slice(-6),busy:busy.has(d.id),version:d.adapter,installed:true,ready,
        status:d.state==='paused'?'已暂停':ready?'在线':'离线'}
    })
  }
  status(){
    const busy=new Set(this.store.list(true).flatMap(g=>g.jobs.filter(j=>j.state==='running').map(j=>j.engine)))
    this.teams.busy().forEach(id=>busy.add(id))
    const addresses=Object.values(networkInterfaces()).flatMap(rows=>(rows??[]).map(r=>r.address)).filter(localAddress)
    const {host,port}=this.link??{}
    return {host,port,addresses:[...new Set([...addresses,'127.0.0.1'])],
      expires:this.invite?.expires,devices:this.rows().map(d=>({...d,skills:JSON.parse(d.skills),
        online:!!this.link&&Date.now()-d.seen<30000,busy:busy.has(d.id)}))}
  }
  issue(){
    ensure(this.link,'请先开启设备连接')
    const code=randomBytes(24).toString('base64url')
    this.invite={digest:sha(code),expires:Date.now()+300000}
    return {code:Buffer.from(JSON.stringify({...this.link,code})).toString('base64url'),expires:this.invite.expires}
  }
  pair(body:any){
    ensure(this.invite&&this.invite.expires>Date.now()&&typeof body?.code==='string'&&sha(body.code)===this.invite.digest,'无效配对码')
    ensure(typeof body.name==='string'&&body.name.trim()&&body.name.length<=24&&!/[\x00-\x1f]/.test(body.name)&&
      key(body.adapter)&&Array.isArray(body.skills)&&body.skills.length>0&&body.skills.length<=12&&
      body.skills.every(key)&&new Set(body.skills).size===body.skills.length,'设备信息不正确')
    ensure(this.rows().length<20,'设备数量已达上限')
    const token=randomBytes(32).toString('base64url'),id='device-'+randomBytes(12).toString('hex')
    this.store.db.prepare('INSERT INTO devices VALUES (?,?,?,?,?,?,?)').run(id,body.name.trim(),body.adapter,
      JSON.stringify(body.skills),'pending',0,sha(token))
    this.invite=undefined
    return {id,token}
  }
  control(id:string,action:string){
    const d=this.rows().find(d=>d.id===id)
    ensure(d,'设备不存在')
    ensure(action==='revoke'||(action==='approve'&&d.state==='pending')||
      (action==='pause'&&d.state==='active')||(action==='resume'&&d.state==='paused'),'设备状态已变化')
    const state=action==='revoke'?'revoked':action==='pause'?'paused':'active'
    const changed:string[]=[]
    this.store.tx(()=>{
      this.store.db.prepare('UPDATE devices SET state=? WHERE id=?').run(state,id)
      if(state!=='revoked')return
      this.teams.revoke(id)
      for(const g of this.store.list(true)){
        if(!g.workers.includes(id))continue
        // Freeze this authorization set. Never silently switch to an unapproved replacement.
        g.paused=true
        for(const j of g.jobs)if(j.state==='queued'||(j.engine===id&&j.state==='running'))
          failJob(g,j,'设备授权已撤销，停止目标后请使用新的成员组合重新发起')
        g.events.push({time:Date.now(),actor:'协调服务',text:'设备已撤销，目标暂停，请核对在途用量'})
        this.store.save(g);changed.push(g.id)
      }
    })
    changed.forEach(goal=>this.loop.refresh(goal))
    this.loop.pump()
  }
  authenticated(header?:string){
    if(!header||!/^Bearer [\w-]{43}$/.test(header))return
    const d=this.store.db.prepare("SELECT id,state FROM devices WHERE secret=? AND state!='revoked'").get(sha(header.slice(7)))
    if(!d)return
    this.store.db.prepare('UPDATE devices SET seen=? WHERE id=?').run(Date.now(),d.id)
    return {id:String(d.id),state:String(d.state)}
  }
  poll(id:string){
    if(this.teams.busy().includes(id))return {}
    const lane=this.store.registry.remoteLane(id)
    if(!lane)return {}
    const claim=this.store.claim(lane)
    if(!claim)return this.store.list(true).some(g=>g.jobs.some(j=>j.engine===id&&j.state==='running'))?{}:this.teams.poll(id)
    const {goal,job,token}=claim
    this.loop.refresh(goal.id)
    return {ticket:{goal:goal.id,job:job.id,token},skill:card(goal,job.key).spec.skills[0],prompt:workerPrompt(claim)}
  }
  ticket(id:string,t:Ticket):Claim|undefined{
    if(!t||typeof t.goal!=='string'||typeof t.token!=='string')return
    let goal
    try{goal=this.store.get(t.goal)}catch{return}
    const job=goal.jobs.find(j=>j.id===t.job&&j.kind==='work'&&j.engine===id&&j.token===t.token)
    if(job)return {goal,job,token:t.token,engine:id}
  }
  result(claim:Claim,body:any){
    const {job,goal}=claim
    const failure='远程执行失败，请检查设备日志后重试'
    if(job.receipt){
      const help=assistance(body.reply?.text)
      return job.receipt===sha(body.failed===true?failure:help?'请求协助 · '+help:'')
    }
    if(job.state==='done'){
      if(job.lookup)return typeof body.reply?.text==='string'&&sha(body.reply.text)===job.lookup.digest
      const s=card(goal,job.key).submissions.find(x=>x.id===job.id)
      return !!s&&s.content===body.reply?.text
    }
    if(job.state==='failed'&&body.failed===true)return job.error==='远程执行失败，请检查设备日志后重试'
    if(job.state!=='running')return false
    let accepted
    if(body.failed===true)accepted=this.store.fail(claim,failure,true)
    else{
      const r=body.reply
      ensure(typeof r?.text==='string'&&typeof r.session==='string'&&r.session.trim()&&r.session.length<=128,'交差格式错误')
      accepted=submitWork(this.store,claim,r.text,{session:r.session,
        elapsed:Date.now()-job.started!,tokens:Number.isSafeInteger(r.tokens)?amount(r.tokens):undefined,
        model:typeof r.model==='string'?r.model.slice(0,100):undefined,costUsd:amount(r.costUsd)})
    }
    if(accepted){this.loop.refresh(goal.id);this.loop.pump()}
    return accepted
  }
  async open(host:string,port=4738){
    ensure(!this.link&&!this.changing&&this.status().addresses.includes(host),'地址不可用或服务已开启')
    ensure(Number.isInteger(port)&&(port===0||(port>=1024&&port<=65535)),'端口无效')
    this.changing=true
    try{
      const {cert,key}=certificate(this.store.root,host)
      const api=fastify({https:{cert,key,minVersion:'TLSv1.2'},bodyLimit:180000,requestTimeout:12000,forceCloseConnections:true})
      api.setErrorHandler((_e,_req,res)=>res.code(400).send({error:'请求无效'}))
      api.addHook('onRequest',async(req,res)=>{
        const h=req.headers
        res.headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
          'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data:"})
        if(h.host!==host+':'+this.link?.port||(h.origin&&h.origin!=='https://'+h.host)||
          (req.method==='POST'&&!h['content-type']?.startsWith('application/json')))return res.code(403).send({})
      })
      for(const [url,path,type] of [['/team/','team.html','text/html'],['/team/team.js','team.js','text/javascript'],
        ['/team/style.css','style.css','text/css'],['/team/team.css','team.css','text/css']]){
        api.get(url,async(_req,res)=>res.type(type+'; charset=utf-8').send(readFileSync(new URL('../public/'+path,import.meta.url))))
      }
      api.post('/team/:action',async(req,res)=>{
        const {action}=req.params as {action:string}
        if(action==='join')return this.teams.join(req.body)
        const who=this.teams.identity(req.headers.authorization)
        if(!who)return res.code(401).send({error:'请使用新邀请加入项目'})
        if(action==='download')return res.type('application/zip').send(await this.teams.archive(who.team))
        try{return this.teams.member(who,action,req.body)}
        catch(e){return res.code(400).send({error:e instanceof Error?e.message.slice(0,120):'操作失败'})}
      })
      api.post('/pair',async req=>this.pair(req.body))
      for(const path of ['poll','renew','submit']){
        api.post('/'+path,async(req,res)=>{
          const device=this.authenticated(req.headers.authorization)
          if(!device)return res.code(401).send({})
          const {id,state}=device
          if(path==='poll')return state==='active'?{state,...this.poll(id)}:{state}
          const body=req.body as any
          if(typeof body?.ticket?.goal==='string'&&body.ticket.goal.startsWith('team-')){
            return state!=='pending'&&this.teams.result(id,body.ticket,path,body)?{ok:true}:res.code(409).send({})
          }
          const claim=this.ticket(id,body?.ticket)
          if(!claim||state==='pending')return res.code(409).send({})
          const ok=path==='renew'
            ? Date.now()-claim.job.started!<270000&&this.store.renew(claim)
            : this.result(claim,body)
          return ok?{ok:true}:res.code(409).send({})
        })
      }
      await api.listen({host,port})
      const address=api.server.address()
      ensure(address&&typeof address==='object','未取得设备端口')
      this.store.db.prepare('UPDATE devices SET seen=0').run()
      this.link={host,port:address.port,cert}
      this.closeServer=()=>api.close()
    }finally{this.changing=false}
  }
  async close(){
    ensure(!this.changing,'连接状态切换中')
    this.invite=undefined
    this.teams.invites.clear()
    this.link=undefined
    const close=this.closeServer
    this.closeServer=undefined
    if(close)await close()
  }
}
