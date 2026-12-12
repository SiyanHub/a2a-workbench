import { resolve } from 'node:path'
import { createApp } from './app.ts'
const port=Number(process.env.A2A_PORT||4737)
const dir=resolve(process.env.A2A_HOME||'.local')
const {app}=createApp(dir,{port})
try{
  const address=await app.listen({port,host:'127.0.0.1'})
  console.log('A2A 本机工作台 · '+address)
}catch(e){
  console.error((e as Error).message)
  await app.close()
  process.exitCode=1
}
for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{void app.close()})
