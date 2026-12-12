import { resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { inspectAll,engines,type Engine } from './clients.ts'
import { Store } from './store.ts'
import { EngineLoop } from './engine.ts'
import { sample } from './protocol.ts'

const config=process.argv[2]||'codex'
if(!['codex','claude','mixed'].includes(config))throw new Error('选择 codex、claude 或 mixed')
const needed:Engine[]=config==='mixed'?[...engines]:[config as Engine]
const states=await inspectAll(needed.includes('claude'))
for(const h of states){
  if(needed.includes(h.engine)&&!h.ready)throw new Error(h.engine+' '+h.status+'，请先完成客户端登录')
}
const store=new Store(resolve('.local'))
const goal=store.create({...sample,title:(config==='mixed'?'双客户端联调':'单客户端联调')+' · 本周项目简报',lead:needed[0],workers:needed})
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
