const {chromium}=require('playwright');
const {fork}=require('node:child_process');
const {mkdir}=require('node:fs/promises');
const assert=require('node:assert/strict');
(async()=>{
const root=require('node:path').resolve(__dirname,'..');
const out=root+'/screenshots/web-navigation';
await mkdir(out,{recursive:true});
const server=fork(root+'/scripts/preview-web.mjs',[],{silent:true,env:{...process.env,PREVIEW_PORT:'0'}});
let browser;
try {
const origin=await new Promise((resolve,reject)=>{
  server.once('error',reject);
  server.once('exit',code=>reject(new Error(`Preview exited before startup (${code})`)));
  server.once('message',ready=>resolve(ready.origin));
});
browser=await chromium.launch(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ? {executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE} : {});
for(const [name,viewport] of [['desktop',{width:1280,height:800}],['phone',{width:390,height:844}]]){
const page=await browser.newPage({viewport});
const errors=[];page.on('pageerror',e=>errors.push(e.message));
await page.route('**/v1/stories?*',async route=>{const resp=await route.fetch();const data=await resp.json();for(const s of data.stories)s.body+='\n'+('Long synthetic report for scroll verification.\n'.repeat(60));await route.fulfill({response:resp,json:data});});
await page.goto(origin);await page.click('#connect');await page.fill('#token','preview-only');await page.click('button[type=submit]');await page.waitForSelector('.story');
assert.equal(await page.locator('.story').count(),50);
await page.locator('.story').first().click();
assert.equal(await page.locator('#report-prev').isDisabled(),true);
assert.match(await page.locator('#report-position').innerText(),/1 OF 50 LOADED/i);
await page.click('#report-next');
assert.match(await page.locator('.report h2').innerText(),/dispatch 02/i);
assert.equal(await page.evaluate(()=>document.activeElement.id),'report-next');
await page.screenshot({path:out+'/newswire-'+name+'-navigation.png'});
{
await page.locator('#detail').evaluate(el=>el.scrollTop=500);
const b=await page.locator('#report-next').boundingBox();assert(b.y>=0&&b.y<viewport.height);
if(name==='phone')assert(b.height>=44);
await page.click('#report-next');assert.equal(await page.locator('#detail').evaluate(el=>el.scrollTop),0);
}
await page.locator('#report-next').focus();await page.keyboard.press('k');
assert.equal(await page.evaluate(()=>document.activeElement.id),'report-next');
await page.click('#report-close');
assert.equal(await page.locator('#detail').evaluate(el=>el.classList.contains('open')),false);
assert.equal(await page.evaluate(()=>document.activeElement.dataset.id),'preview-1');
await page.locator('.story').nth(49).click();assert.equal(await page.locator('#report-next').isDisabled(),true);
await page.click('#report-close');
await page.click('#load-more');await page.waitForFunction(()=>document.querySelectorAll('.story').length===55);
await page.locator('.story').nth(49).click();assert.equal(await page.locator('#report-next').isDisabled(),false);
await page.click('#report-next');assert.match(await page.locator('#report-position').innerText(),/51 OF 55 LOADED/i);
await page.click('#report-close');await page.click('[data-category="markets"]');await page.waitForFunction(()=>document.querySelectorAll('.story').length===27);
assert.equal(await page.locator('.report').count(),0);
await page.locator('.story').first().click();assert.match(await page.locator('#report-position').innerText(),/1 OF 27 LOADED/i);
await page.click('#report-close');await page.selectOption('#priority','breaking');await page.waitForFunction(()=>document.querySelectorAll('.story').length===0&&document.querySelector('#status').textContent==='CONNECTED');
assert.equal(await page.locator('.report').count(),0);assert.deepEqual(errors,[]);
console.log('PASS '+name+': navigation, boundaries, scroll, keyboard focus, pagination, filters, empty feed');
await page.close();
}
const page=await browser.newPage();
await page.clock.install();
let requestMode='normal';
let finishPoll;
let pollStarted;
let pollDone;
let pollCount=0;
await page.route('**/v1/stories?*',async route=>{
  if (new URL(route.request().url()).searchParams.has('category') || requestMode==='normal') return route.continue();
  if (requestMode==='offline') return route.fulfill({status:503,body:'Unavailable'});
  if (requestMode==='new-story') {
    const response=await route.fetch();
    const data=await response.json();
    data.stories[0].id='new-story';
    return route.fulfill({response,json:data});
  }
  pollCount++;
  pollStarted();
  if (pollCount>1) return route.fulfill({status:503,body:'Unexpected overlapping poll'});
  await new Promise(resolve=>{finishPoll=resolve;});
  try { await route.fulfill({status:503,body:'Unavailable'}); }
  catch { /* The reader can cancel a superseded poll. */ }
  finally { pollDone(); }
});
await page.goto(origin);
await page.click('#connect');await page.fill('#token','preview-only');await page.click('button[type=submit]');
await page.waitForFunction(()=>document.querySelector('#status').textContent==='CONNECTED');
requestMode='new-story';
await page.clock.fastForward(30000);
await page.waitForSelector('#new-stories');
requestMode='normal';
await page.clock.fastForward(30000);
await page.waitForFunction(()=>document.querySelector('#new-stories').hidden,{},{timeout:3000});

requestMode='offline';
await page.clock.fastForward(30000);
await page.waitForFunction(()=>document.querySelector('#status').textContent==='Connection lost. Retrying…');
assert.equal(await page.locator('.story').count(),50);
requestMode='normal';
await page.clock.fastForward(30000);
await page.waitForFunction(()=>document.querySelector('#status').textContent==='CONNECTED');

requestMode='hold';
const started=new Promise(resolve=>{pollStarted=resolve;});
const done=new Promise(resolve=>{pollDone=resolve;});
await page.clock.fastForward(30000);
await started;
await page.clock.fastForward(30000);
await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
assert.equal(pollCount,1,'a slow poll must not start a second poll');
await page.click('[data-category="markets"]');
await page.waitForFunction(()=>document.querySelectorAll('.story').length===27);
finishPoll();
await done;
await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
assert.equal(await page.locator('#status').innerText(),'CONNECTED');
assert.equal(await page.locator('#new-stories').isHidden(),true);
await page.screenshot({path:out+'/newswire-poll-filter-recovery.png'});
await page.close();
console.log('PASS polling: badge clears, stories survive an outage, retry reconnects, and stale polls cannot override a filter change');
}finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exit(1)});
