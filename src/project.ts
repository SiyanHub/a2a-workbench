import { Worker } from 'node:worker_threads'
import { isDeepStrictEqual } from 'node:util'

export type SourceFile={path:string;content:string;editable:boolean}
export type Case={path:string;fn:string;args:unknown[];expected:unknown}
export type Project={files:SourceFile[];tests:Case[]}
export type Report={pass:boolean;label:string;detail:string}[]
export type Candidate={commit:string;submission:string;digest:string;diff:string;summary:string;paths:string[]}
export type Workspace={base:string;initial:Report;candidate?:Candidate;applied?:string;rollback?:string;rejected?:boolean}

function check(condition:unknown,message:string):asserts condition{
  if(!condition)throw Error(message)
}
function validPath(name:string){
  return typeof name==='string'&&name.length<=128&&/\.(js|ts|json|md|css|html|txt)$/i.test(name)&&
    name.split('/').length<=6&&name.split('/').every(part=>
      /^[\p{L}\p{N}_][\p{L}\p{N}_. -]*$/u.test(part)&&!/[ .]$/.test(part)&&
      !/^(con|prn|aux|nul|com\d|lpt\d|node_modules)(\.|$)/i.test(part))
}
export function parseProject(input:Project):Project{
  check(input&&Array.isArray(input.files)&&input.files.length>0&&input.files.length<=12,'请选择 1 至 12 个项目文件')
  const names=new Set<string>()
  const files=input.files.map(file=>{
    check(file&&validPath(file.path)&&typeof file.content==='string'&&!file.content.includes('\0')&&
      Buffer.from(file.content).toString()===file.content&&typeof file.editable==='boolean','文件路径、编码或写入范围无效')
    const key=file.path.toLowerCase().normalize()
    check(![...names].some(k=>k===key||k.startsWith(key+'/')||key.startsWith(k+'/')),'项目路径重复或冲突')
    names.add(key)
    return {path:file.path,content:file.content,editable:file.editable}
  })
  check(files.some(f=>f.editable),'请至少选一个可修改的文件')
  check(files.reduce((n,f)=>n+f.content.length,0)<=16000,'项目文件合计最多 16000 字符')
  check(Array.isArray(input.tests)&&input.tests.length<=12&&JSON.stringify(input.tests).length<=5000,'最多 12 个函数用例，用例合计不超过 5000 字符')
  const tests=input.tests.map(t=>{
    check(t&&files.some(f=>f.path===t.path&&/\.(js|ts)$/i.test(f.path))&&
      typeof t.fn==='string'&&/^[A-Za-z_$][\w$]{0,63}$/.test(t.fn)&&Array.isArray(t.args)&&
      Object.hasOwn(t,'expected'),'用例需指定 JS 或 TS 文件路径、导出函数名、参数数组和预期值')
    return {path:t.path,fn:t.fn,args:t.args,expected:t.expected}
  })
  return {files,tests}
}

export function changes(project:Project,text:string){
  let raw
  try{raw=JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*/i,'').replace(/\s*\x60{3}$/,''))}
  catch{throw Error('最终提交需要返回 summary 和 files 的 JSON 对象')}
  check(typeof raw?.summary==='string'&&raw.summary.trim()&&raw.summary.length<=1000&&
    Array.isArray(raw.files)&&raw.files.length>0&&raw.files.length<=project.files.length,'变更说明或文件清单无效')
  const files=project.files.map(f=>({...f}))
  const paths:string[]=[],seen=new Set<string>()
  for(const edit of raw.files){
    const file=files.find(f=>f.path===edit?.path)
    check(file?.editable&&typeof edit.content==='string'&&!seen.has(edit.path),'仅可修改授权文件，文件名不能重复')
    seen.add(edit.path)
    if(file.content!==edit.content)paths.push(edit.path)
    file.content=edit.content
  }
  check(paths.length,'没有实际文件变更')
  return {next:parseProject({files,tests:project.tests}),paths,summary:raw.summary.trim() as string}
}
export const passed=(report:Report)=>report.length>0&&report.every(r=>r.pass)

export async function testProject(project:Project):Promise<Report>{
  const result=await new Promise<{report:Report;actual:(string|null)[]}>((resolve,reject)=>{
    const child=new Worker(new URL('./runner.ts',import.meta.url),{
      execArgv:[],workerData:{files:project.files,tests:project.tests.map(({expected,...test})=>test)},
      resourceLimits:{maxOldGenerationSizeMb:128,stackSizeMb:4}
    })
    const timer=setTimeout(()=>{reject(Error('项目检查超时'));void child.terminate()},10000)
    child.once('message',resolve)
    child.once('error',reject)
    child.once('exit',()=>{clearTimeout(timer);reject(Error('项目检查进程已退出'))})
  })
  const report=result.report
  for(const [i,test] of project.tests.entries()){
    const answer=result.actual[i]
    const pass=answer!=null&&isDeepStrictEqual(JSON.parse(answer),test.expected)
    report.push({pass,label:test.path+' · '+test.fn+' #'+(i+1),
      detail:answer==null?'函数未返回有效 JSON、执行报错或超时':
        ('预期 '+JSON.stringify(test.expected)+'，实际 '+answer).slice(0,380)})
  }
  if(!report.length)report.push({pass:true,label:'文件格式',detail:'仅核对路径、文本与写入范围，未执行函数测试'})
  return report
}
