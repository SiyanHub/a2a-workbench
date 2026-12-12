import { inspectAll,invoke,names } from './clients.ts'
import { resolve } from 'node:path'
const states=await inspectAll(process.argv.includes('--all'))
for(const state of states){
  console.log(names[state.engine],state.version, state.status)
  if(!state.ready && state.status!=='未启用') console.log('  登录方式：'+state.engine+'.cmd '+(state.engine==='claude'?'auth login':'login'))
  if(process.argv.includes('--probe')&&state.ready){
    try{
      const response=await invoke({engine:state.engine,signal:new AbortController().signal,cwd:resolve('.local','diagnostics'),
        prompt:'Do not use tools. Reply exactly with JSON {"ok":true}.',
        schema:{type:'object',additionalProperties:false,properties:{ok:{type:'boolean'}},required:['ok']}})
      if(!/"ok"\s*:\s*true/i.test(response.text))throw new Error('返回格式不正确')
      console.log('  真实模型测试通过 · '+response.elapsed+' ms')
    }catch(e){console.error(String(e));process.exitCode=1}
  }
}
