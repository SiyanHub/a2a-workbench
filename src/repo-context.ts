import type { Store,Goal } from './store.ts'
import type { Report } from './project.ts'
import { excerpt,textOf,type Scoped,type Change } from './repo-index.ts'
import { ensure } from './protocol.ts'

export type Lookup={path?:string;offset?:number;query?:string}
export type Script={name:string;command:string}
export type CheckResult={name:string;pass:boolean;code:number|null;elapsed:number;detail:string;output:string}
export type CheckRun={
  id:string;commit:string;started:number;ended?:number;folder?:string
  state:'running'|'passed'|'failed'|'cancelled'|'interrupted';results:CheckResult[]
}
export type Patch={
  base:string;branch:string;commit:string;tree:string;submission:string;digest:string;summary:string
  changes:Change[];diff:string;staticChecks:Report;plan:Script[];checkId:string;history:CheckRun[]
}
export type GitRun={
  id:string;name:string;base:string;scope:Scoped[];limit:number;transfer:boolean
  commands:string[];install:boolean;candidate?:Patch;previous:Patch[];fix?:string
  applied?:string;rollback?:string;exported?:string;rejected?:boolean
  publication?:{state:'pending'|'unknown'|'published';at:number;url?:string}
}
export type Finding={path:string;offset:number;text:string;line?:number;next?:number|null}

function snippet(store:Store,run:GitRun,file:Scoped,offset:number,limit:number):Finding{
  const value=textOf(store,run.id,file.oid)
  return {path:file.path,...excerpt(value,offset,limit)}
}
export function sourcePacket(store:Store,run:GitRun){
  const selected=[...run.scope].sort((a,b)=>Number(a.access==='read')-Number(b.access==='read'))
  const entries=selected.map(f=>[f.access,f.path])
  ensure(JSON.stringify(entries).length<=14000,'文件名清单过长，请缩小范围')
  const samples:Finding[]=[]
  const files=selected.filter(f=>f.oid).slice(0,10)
  for(const f of files){
    const item=snippet(store,run,f,0,Math.floor(7800/files.length))
    if(JSON.stringify([...samples,item]).length>9200)break
    samples.push(item)
  }
  return JSON.stringify({entries,samples})
}
export function parseLookup(text:string):Lookup|undefined{
  let obj
  try{obj=JSON.parse(text)}catch{return}
  if(!obj||typeof obj!=='object'||!Object.hasOwn(obj,'lookup'))return
  const request=obj.lookup
  ensure(Object.keys(obj).length===1&&request&&typeof request==='object','检索请求格式错误')
  if(typeof request.path==='string'){
    const offset=request.offset??0
    ensure(request.path.length<=512&&Number.isSafeInteger(offset)&&offset>=0,'文件读取请求无效')
    return {path:request.path,offset}
  }
  ensure(typeof request.query==='string'&&request.query.trim()&&request.query.length<=160,'检索文字须为 1 至 160 字符')
  return {query:request.query}
}
export function lookup(store:Store,g:Goal,request:Lookup):Finding[]{
  const run=g.repository!
  if(request.path!==undefined){
    const f=run.scope.find(f=>f.path===request.path&&f.oid)
    ensure(f,'文件不在本次读取范围内')
    return [snippet(store,run,f,request.offset??0,6000)]
  }
  const term=request.query!.toLowerCase()
  const items:Finding[]=[]
  for(const f of run.scope){
    if(!f.oid)continue
    const value=textOf(store,run.id,f.oid),lower=value.toLowerCase()
    let match=lower.indexOf(term)
    for(let n=0;match>=0&&n<3;n++){
      const offset=Math.max(0,match-180)
      items.push({path:f.path,line:value.slice(0,match).split('\n').length,offset,text:value.slice(offset,match+term.length+240)})
      if(items.length>=9)return items
      match=lower.indexOf(term,match+term.length)
    }
  }
  return items
}
export const repoRules='这是 Git 仓库任务。source 中 entries 是授权的 [权限,路径] 清单，samples 是文件文本开头，next 非空表示有后续。read 仅读，edit 只改已有文件，create 只新增指定路径，delete 只允许删除指定路径。'
export const lookupRules='每张执行卡每版可用最多 3 次只读检索。需要原文时仅回复 {"lookup":{"query":"检索文字"}} 或 {"lookup":{"path":"授权路径","offset":0}}。offset 是 UTF-16 字符偏移，后续读取用 next。检索结果在 lookups，取得足够信息后按原任务交付。'
export const editRules='最终修改只输出 {"summary":"变更说明","edits":[{"path":"原路径","find":"原文中唯一的连续文本","replace":"新文本"}]}。按顺序执行。find 必须精确匹配一次，保留换行符和缩进。获准新增用 {"path":"新路径","create":"完整内容"}，获准删除用 {"path":"旧路径","delete":true}。不要写入未授权的路径。'
