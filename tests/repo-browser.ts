import { chromium } from 'playwright-core'
import { mkdirSync,mkdtempSync,readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join,resolve } from 'node:path'
import { createApp } from '../src/app.ts'
import { demoSource,git,instructions,repoMock,sourcePath } from './repo-fixture.ts'
import { repoLab } from './repo-lab.ts'

const source=demoSource()
const before=git(source.source,'status','--short')
const port=4775
const {app}=createApp(mkdtempSync(join(tmpdir(),'browser-git-')),{port,call:repoMock({wrongFirst:true}),
  health:async()=>[{engine:'codex',installed:true,ready:true,status:'离线模拟',version:'fixture'}]})
const shots=resolve('.local/screens')
mkdirSync(shots,{recursive:true})
const browser=await chromium.launch({channel:'chrome',headless:true})
const page=await browser.newPage({viewport:{width:1440,height:1000}})
const errors:string[]=[]
page.setDefaultTimeout(15000)
page.on('pageerror',e=>errors.push(e.message))
page.on('console',e=>{if(['error','warning'].includes(e.type()))errors.push(e.text())})
const item=(s:string)=>page.locator(s).first()
const control=(s:string)=>item('[data-repo="'+s+'"]')
const click=(s:string)=>control(s).click()
const approve=async(s:string)=>{
  page.once('dialog',dialog=>dialog.accept())
  await click(s)
}
async function checkSizes(stage:string){
  await page.evaluate(()=>window.scrollTo(0,0))
  for(const width of [1440,1050,820,390,320]){
    await page.setViewportSize({width,height:width===1440?1000:910})
    const el=await page.evaluate(()=>({screen:window.innerWidth,total:document.documentElement.scrollWidth}))
    assert(el.total<=el.screen,'页面超宽 '+stage+JSON.stringify(el))
    if([1440,390].includes(width))await page.screenshot({path:join(shots,'repo-'+stage+'-'+width+'.png'),fullPage:true})
  }
  await page.setViewportSize({width:1440,height:1000})
}
try{
  await app.listen({host:'127.0.0.1',port})
  await page.goto('http://127.0.0.1:'+port+'/')
  await item('[data-do=repos]').click()
  await item('#repo-source').fill(source.source)
  await click('inspect')
  await item('#repo-branch').waitFor()
  assert.equal(await item('#repo-branch').inputValue(),'main')
  await checkSizes('import')
  await click('import')
  await item('#repo-query').waitFor()
  assert(await item('[data-access=".env"]').isDisabled())
  await item('#repo-search-mode').selectOption('content')
  await item('#repo-query').fill('function price')
  await click('search')
  await item('.repo-hit').click()
  assert((await item('#repo-preview pre').innerText()).includes('return n+discount'))
  await item('#repo-preview select').selectOption('edit')
  await click('close-file')
  await item('#repo-search-mode').selectOption('path')
  await item('#repo-query').fill('test.js')
  await click('search')
  await item('#repo-files [data-access="tests/price.test.js"]').selectOption('read')
  await item('#repo-new-path').fill('docs/使用说明.md')
  await click('add-path')
  await item('#repo-objective').fill(instructions)
  await item('[name=repo-worker][value=codex]').check()
  for(const step of ['test','build','check'])await item('[name=repo-check][value="'+step+'"]').check()
  await item('#repo-install').check()
  await checkSizes('scope')
  await approve('start')
  await control('check').waitFor({timeout:25000})
  assert(await control('approve').isDisabled())
  await approve('check')
  await page.getByText('检查失败',{exact:true}).waitFor({timeout:30000})
  assert(await control('approve').isDisabled())
  await page.getByText('交回修改',{exact:true}).click()
  await item('#repo-feedback').fill('请使用减法。')
  await approve('revise')
  await page.getByText('历史提案 · 1',{exact:true}).waitFor({timeout:20000})
  await control('check').waitFor()
  assert((await item('#repo-diff').innerText()).includes('n-discount'))
  await approve('check')
  await page.getByText('检查通过',{exact:true}).waitFor({timeout:30000})
  assert(await control('approve').isEnabled())
  await checkSizes('review')
  await approve('approve')
  await control('rollback').waitFor()
  await page.reload()
  await item('.headline [data-do=open-repo]').click()
  await control('copy-branch').waitFor()
  for(const f of ['project.zip','changes.patch','changes.bundle','review.md','pull-request.md']){
    const dl=page.waitForEvent('download')
    await item('#repo-root a[href$="/'+f+'"]').click()
    const file=await dl
    assert.equal(file.suggestedFilename(),f)
    assert(readFileSync(await file.path()).length>20)
  }
  await approve('copy-branch')
  await page.getByText(/已导出分支/).waitFor()
  await checkSizes('delivery')
  await approve('rollback')
  await page.getByText(/已在副本新建回滚提交/).waitFor()
  assert.equal(git(source.source,'status','--short'),before)
  assert.equal(git(source.source,'rev-parse','HEAD'),source.head)
  assert(readFileSync(join(source.source,sourcePath),'utf8').includes('LOCAL_UNCOMMITTED_SAMPLE'))
  assert.deepEqual(errors,[])
  console.log('OK Git browser / scoped search / native test failure / revision / merge / downloads / local branch / rollback / 5 viewports')
  const lab=await repoLab(4788)
  try{
    const host='127.0.0.1:4788'
    const token=(await lab.app.inject({url:'/api/init',headers:{host}})).json().token
    const headers={host,'x-a2a-token':token}
    for(const url of ['/api/clients/enable-claude','/api/devices/open','/api/goals','/api/repos/import',
      '/api/repos/'+lab.project.id+'/publish','/api/repos/'+lab.project.id+'/start-run']){
      assert.equal((await lab.app.inject({method:'POST',url,headers,payload:{}})).statusCode,403)
    }
    await page.goto(lab.address+'/')
    await page.getByText('用单元测试找出错误').waitFor()
    assert.equal(await page.locator('[data-do=new]:visible').count(),0)
    assert.equal(await control('inspect').count(),0)
    await checkSizes('walkthrough')
    await click('guide')
    await approve('check')
    await page.getByText('把错误公式交回修改').waitFor({timeout:35000})
    await click('guide')
    assert.match(await item('#repo-feedback').inputValue(),/减法/)
    await approve('revise')
    await page.getByText('检查修复结果').waitFor()
    await control('check').waitFor()
    await approve('check')
    await page.getByText('批准正确的版本').waitFor({timeout:35000})
    await approve('approve')
    await page.getByText('查看交付并回滚').waitFor()
    await approve('rollback')
    await page.getByText('回滚完成',{exact:true}).waitFor()
    assert(lab.store.get(lab.goal.id).repository?.rollback)
    assert.equal(git(lab.fixture.source,'rev-parse','HEAD'),lab.baseline)
    assert.deepEqual(errors,[])
    console.log('OK interactive offline repository walkthrough / endpoint restrictions / 5 viewports')
    await page.goto('about:blank')
  }finally{await lab.app.close()}
}catch(error){
  console.error('UI errors',errors,await item('#repo-status').textContent({timeout:500}).catch(()=>''))
  await page.screenshot({path:join(shots,'repo-error.png'),fullPage:true})
  throw error
}finally{await browser.close();await app.close()}
