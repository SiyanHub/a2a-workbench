import { execFileSync } from 'node:child_process'
import { mkdirSync,mkdtempSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { plannerSchema } from '../src/protocol.ts'
import type { Invoke } from '../src/clients.ts'
import type { Goal,Store } from '../src/store.ts'
import { review } from './fixture.ts'

export const sourcePath='src/price.js'
export const instructions='修复折扣计算，给出用法并增加使用说明。'
export const fileSet=[{path:sourcePath,access:'edit'},{path:'tests/price.test.js',access:'read'},{path:'docs/使用说明.md',access:'create'}]
export function git(dir:string,...args:string[]){
  return gitInput(dir,'',...args)
}
function gitInput(dir:string,input:string,...args:string[]){
  return execFileSync('git',['-c','core.hooksPath='+join(dir,'no-hooks'),'-c','core.autocrlf=false',
    '-c','user.name=A2A fixture','-c','user.email=fixture@localhost',...args],{cwd:dir,
    env:{...Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.toUpperCase().startsWith('GIT_'))),
      GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null'},
    encoding:'utf8',windowsHide:true,input,stdio:['pipe','pipe','pipe']}).trim()
}
export function demoSource(options:{parent?:string;extra?:Record<string,string>;scripts?:Record<string,string>;repeated?:number}={}){
  const root=mkdtempSync(join(options.parent??tmpdir(),'a2a 示例仓库-'))
  const files:Record<string,string|Buffer>={
    'package.json':JSON.stringify({name:'offline-demo',version:'1.0.0',private:true,type:'module',scripts:{
      check:'node --check src/price.js',test:'node --test',build:'node scripts/build.js',...options.scripts}},null,2)+'\n',
    'package-lock.json':JSON.stringify({name:'offline-demo',version:'1.0.0',lockfileVersion:3,requires:true,packages:{'':{name:'offline-demo',version:'1.0.0'}}}),
    'scripts/build.js':"import {writeFileSync} from 'node:fs'\nimport {price} from '../src/price.js'\nwriteFileSync('result.json',JSON.stringify(price(100,20)))\n",
    'tests/price.test.js':"import {test} from 'node:test'\nimport assert from 'node:assert/strict'\nimport {price} from '../src/price.js'\ntest('折扣',()=>{assert.equal(price(100,20),80);assert.equal(price(12,2),10)})\n",
    [sourcePath]:'// 示例中未关联的旧代码\n'.repeat(2100)+'export function price(n,discount){return n+discount}\n',
    'docs/无关.md':'IRRELEVANT_DOCUMENT\n',
    '.env':'ONLY_FOR_TEST=EXCLUDED_SAMPLE\n',
    'logo.png':Buffer.from([137,80,78,71,0,1]),
    ...options.extra
  }
  for(let i=0;i<75;i++)files['src/data/p'+i+'.json']=JSON.stringify({sample:i})+'\n'
  for(const [path,content] of Object.entries(files)){
    const target=join(root,path)
    mkdirSync(join(target,'..'),{recursive:true})
    writeFileSync(target,content)
  }
  git(root,'init','--initial-branch=main','--template=')
  git(root,'add','--all')
  if(options.repeated){
    // Many tree entries, one shared Git object. Never check out these files.
    const oid=gitInput(root,'m'.repeat(80000),'hash-object','-w','--stdin')
    const index=Array.from({length:options.repeated},(_,i)=>'100644 '+oid+'\tgenerated/chunk-'+i+'.txt\0')
    gitInput(root,index.join(''),'update-index','-z','--index-info')
  }
  git(root,'commit','-m','Synthetic local fixture')
  git(root,'branch','other')
  writeFileSync(join(root,'untracked.txt'),'UNTRACKED_SAMPLE\n')
  writeFileSync(join(root,sourcePath),'LOCAL_UNCOMMITTED_SAMPLE\n')
  return {source:root,branch:'main',head:git(root,'rev-parse','HEAD')}
}

export function repoMock(options:{wrongFirst?:boolean;onPrompt?:(text:string)=>void}={}):Invoke{
  let calls=0,versions=0
  return async input=>{
    await sleep(3,undefined,{signal:input.signal})
    options.onPrompt?.(input.prompt)
    const message=(text:string)=>({text,session:'offline-git-'+ ++calls,tokens:10,elapsed:3})
    if(input.schema===plannerSchema)return message(JSON.stringify({
      tasks:[
        {key:'investigate',skill:'text.analyze',title:'定位折扣公式',instruction:'检索计算函数，说明错误原因',dependsOn:[],criteria:['指出原公式']},
        {key:'fix',skill:'code.edit',title:'修复计算与文档',instruction:'提交精确修改和用法文档',dependsOn:['investigate'],criteria:['使用减法']}
      ],finalKey:'fix',goalChecks:['附带使用说明']
    }))
    const data=JSON.parse(input.prompt.split(/任务包：|验收包：/).at(-1)!.split('\n')[0])
    if(input.schema)return message(review(data.isFinal?'n-discount':'n+discount',true,data.isFinal)
      .replaceAll('n-discount',data.submission.includes('n-discount')?'n-discount':'n*discount'))
    if(data.task.title==='定位折扣公式'){
      if(!data.lookups.length)return message(JSON.stringify({lookup:{query:'function price'}}))
      const hit=data.lookups[0].result.find((r:any)=>r.path===sourcePath)
      assert(hit&&hit.offset>16000)
      if(data.lookups.length===1)return message(JSON.stringify({lookup:{path:hit.path,offset:hit.offset}}))
      assert(data.lookups[1].result[0].text.includes('return n+discount'))
      return message('原公式 n+discount 把折扣金额加到原价上。')
    }
    assert(data.upstream[0].content.includes('n+discount'))
    const wrong=options.wrongFirst&&versions++===0
    return message(JSON.stringify({summary:'更新折扣公式和使用说明',edits:[
      {path:sourcePath,find:'return n+discount',replace:wrong?'return n*discount':'return n-discount'},
      {path:'docs/使用说明.md',create:'price(100, 20) = 80\n'}]}))
  }
}
export async function awaitGoal(store:Store,id:string,done:(g:Goal)=>boolean,ms=20000){
  const end=Date.now()+ms
  while(true){
    const g=store.get(id)
    if(done(g))return g
    if(Date.now()>end||g.jobs.some(j=>j.state==='failed'))throw Error(JSON.stringify(g.events.slice(-4)))
    await sleep(35)
  }
}
