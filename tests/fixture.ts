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

export const repairInput={...sample,workers:['codex'],title:'修复折扣计算',source:'',objective:'修复折扣计算。折扣金额应从原价中扣除。',
  project:{files:[{path:'price.ts',editable:true,content:'export function price(n:number,discount:number){return n+discount}\n'},
    {path:'说明.md',editable:false,content:'保留这份说明\n'}],tests:[{path:'price.ts',fn:'price',args:[100,20],expected:80}]}}
export function repairMock(failFirst=false):Invoke{
  const base=simulated()
  let count=0
  return async input=>{
    const result=await base(input)
    if(input.schema===plannerSchema){
      const coding=structuredClone(plan)
      Object.assign(coding.tasks[0],{title:'分析价格公式',instruction:'找出折扣计算错误',criteria:['引用原始公式']})
      Object.assign(coding.tasks[1],{title:'核对边界用例',instruction:'分析折扣输入和期望输出',criteria:['指出原有结果偏差']})
      Object.assign(coding.tasks[2],{title:'修复 price 函数',instruction:'提交修复后的完整文件',skill:'code.edit',criteria:['使用减法计算']})
      coding.goalChecks=['保留 price 函数签名']
      result.text=JSON.stringify(coding)
    }else if(!input.schema&&!input.prompt.includes('综合上游分析完成代码修改')){
      result.text='原公式 n+discount 会把折扣加到原价上。100 减去 20 应得到 80。'
    }
    if(input.prompt.includes('综合上游分析完成代码修改')){
      const invalid=failFirst&&count++===0
      result.text=JSON.stringify({summary:'修正价格',files:[{path:'price.ts',
        content:invalid?'export function price(){return 99}':'export function price(n:number,discount:number){return n-discount}\n'}]})
    }
    return result
  }
}

export function teamMock():Invoke{
  const base=simulated()
  return async input=>{
    const reply=await base(input)
    if(input.prompt.includes('综合上游分析完成代码修改')){
      reply.text=JSON.stringify({summary:'补充说明和类型',files:[
        {path:'sum.ts',content:'export function sum(a:number,b:number):number{return a+b}\n'},
        {path:'说明.md',content:'sum 示例：2 + 3 = 5'}
      ]})
    }
    return {...reply,tokens:12}
  }
}
