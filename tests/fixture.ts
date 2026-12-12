import assert from 'node:assert/strict'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Invoke } from '../src/clients.ts'
import { buildPlan, sample, plannerSchema } from '../src/protocol.ts'
export const plan={
  tasks:[
    {key:'progress',skill:'text.extract',title:'归纳进展',instruction:'汇总进展',dependsOn:[],criteria:['进展须有出处']},
    {key:'risks',skill:'text.analyze',title:'归纳风险',instruction:'汇总风险',dependsOn:[],criteria:['风险须有出处']},
    {key:'result',skill:'text.compose',title:'合成',instruction:'交付中文文档',dependsOn:['progress','risks'],criteria:['保留来源']}
  ],finalKey:'result',goalChecks:['覆盖已知事实']
}
export const built=buildPlan('goal',sample,JSON.stringify(plan))
export function review(quote:string,pass=true,final=false){
  return JSON.stringify({findings:(final?['c1','g1']:['c1']).map(checkId=>({checkId,verdict:pass?'pass':'fail',reason:pass?'核实出处':'缺少来源',quote})),nextAction:pass?'':'补上出处'})
}
export const simulated=(rejects=0):Invoke=>{
  let riskRuns=0,session=0
  return async ({prompt,schema,signal})=>{
    await sleep(5,undefined,{signal})
    const last=schema===plannerSchema?{}:JSON.parse(prompt.split(/任务包：|验收包：/).at(-1)?.split('\n')[0]||'{}')
    let text
    if(schema===plannerSchema)text=JSON.stringify(plan)
    else if(schema){
      text=review(last.submission,!last.submission.includes('缺项'),last.isFinal)
    }else{
      if(last.task.title==='归纳风险'&&riskRuns++<rejects)text='缺项'
      else if(last.task.title==='合成'){
        assert.equal(last.upstream.length,2)
        assert(last.upstream.every((s:any)=>s.content!=='缺项'))
        text='完成 [P1] 及风险 [R1]'
      }else text=last.task.title==='归纳进展'?'完成 [P1]':'风险 [R1]'
    }
    return {text,session:'fake-'+(++session),elapsed:4}
  }
}
