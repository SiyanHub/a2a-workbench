// Only compiled strings enter QuickJS. No project code runs in the Node host.
import { parentPort,workerData } from 'node:worker_threads'
import { getQuickJS,shouldInterruptAfterDeadline } from 'quickjs-emscripten'
import ts from 'typescript'
import { posix } from 'node:path'
import type { Project,Report } from './project.ts'

const {files,tests}=workerData as Project
const report:Report=[]
const sources=new Map<string,string>()
for(const {path,content} of files){
  if(/\.json$/i.test(path)){
    try{
      JSON.parse(content)
      sources.set(path,'module.exports=JSON.parse('+JSON.stringify(content)+')')
      report.push({label:path,pass:true,detail:'JSON 可解析'})
    }catch{report.push({label:path,pass:false,detail:'JSON 格式错误'})}
  }else if(/\.(js|ts)$/i.test(path)){
    const result=ts.transpileModule(content,{fileName:path,reportDiagnostics:true,
      compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,allowJs:true}})
    const error=result.diagnostics?.find(d=>d.category===ts.DiagnosticCategory.Error)
    report.push({label:path,pass:!error,detail:error?ts.flattenDiagnosticMessageText(error.messageText,' ').slice(0,300):'语法转译通过'})
    if(!error)sources.set(path,result.outputText)
  }
}

// Build a closed module table. Relative imports can only resolve to the supplied files.
const wrappers=[...sources].map(([path,source])=>{
  const aliases:Record<string,string>=Object.create(null)
  for(const other of sources.keys()){
    let name=posix.relative(posix.dirname(path),other)
    if(!name.startsWith('../'))name='./'+name
    aliases[name]=other
    aliases[name.replace(/\.(ts|js)$/i,'')]=other
  }
  return 'defs['+JSON.stringify(path)+']=(exports,module)=>{const refs='+JSON.stringify(aliases)+
    ';const require=id=>load(refs[id]);\n'+source+'\n};'
}).join('\n')
const runtime=await getQuickJS()
const actual=tests.map(test=>{
  const source='(()=>{"use strict";const defs=Object.create(null),cache=Object.create(null);'+
    'const stringify=JSON.stringify;function load(id){if(!defs[id])throw Error();if(!cache[id]){const m=cache[id]={exports:{}};defs[id](m.exports,m)}return cache[id].exports}\n'+
    wrappers+'\nconst fn=load('+JSON.stringify(test.path)+')['+JSON.stringify(test.fn)+'];'+
    'const value=fn(...JSON.parse('+JSON.stringify(JSON.stringify(test.args))+'));'+
    'if(value&&typeof value.then==="function")throw Error();return stringify(value,(_,v)=>{'+
    'if(typeof v==="number"&&!Number.isFinite(v)||["undefined","function","symbol"].includes(typeof v))throw Error();return v})})()'
  try{
    const text=runtime.evalCode(source,{memoryLimitBytes:8*1024*1024,maxStackSizeBytes:256*1024,
      shouldInterrupt:shouldInterruptAfterDeadline(Date.now()+150)})
    return typeof text==='string'&&text.length<=10000?text:null
  }catch{return null}
})
parentPort!.postMessage({report,actual})
