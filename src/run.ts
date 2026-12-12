import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { engines } from './clients.ts'
import { Registry } from './agents.ts'
import { Store } from './store.ts'
import { EngineLoop } from './engine.ts'
import { sample } from './protocol.ts'

const config=process.argv[2]||'codex'
const dir=resolve(process.env.A2A_HOME||'.local')
const registry=new Registry(dir)
const lead=config==='mixed'?'codex':config
const workers=config==='mixed'?[...engines]:process.argv.length>3?process.argv.slice(3):[lead]
registry.team({lead,workers})
const needed=[lead,...workers]
const states=await registry.health(needed.includes('claude'))
for(const h of states){
  if(needed.includes(h.engine)&&!h.ready)throw new Error(h.name+' '+h.status+'，请检查本机连接')
}
const store=new Store(dir)
const goal=store.create({...sample,title:'本机联调 · 本周项目简报',lead,workers})
console.log('GOAL',goal.id)
let offset=0
const loop=new EngineLoop(store)
loop.start()
try{
  for(;;){
    const g=store.get(goal.id)
    while(offset<g.events.length){const event=g.events[offset++];console.log(new Date(event.time).toLocaleTimeString(),event.actor,event.text)}
    if(g.phase==='delivered'){
      console.log('DELIVERED',store.folder(g))
      break
    }
    if(g.phase==='cancelled'||g.jobs.some(j=>j.state==='failed')&&!g.jobs.some(j=>['running','queued'].includes(j.state))){
      process.exitCode=1;break
    }
    await sleep(750)
  }
}finally{await loop.stop();store.close()}
