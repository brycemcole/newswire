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

// New terminal features: market strip, safe HTML without XSS, article extractor, ticker inspector, saved stories, timezone toggle
for(const [name,viewport] of [['desktop',{width:1280,height:800}],['phone',{width:390,height:844}]]){
const fpage=await browser.newPage({viewport});
const ferrors=[];fpage.on('pageerror',e=>ferrors.push(e.message));
await fpage.goto(origin);
await fpage.click('#connect');await fpage.fill('#token','preview-only');await fpage.click('button[type=submit]');
await fpage.waitForSelector('#market-strip:not([hidden]) .quote-chip');
assert.ok(await fpage.locator('#market-quotes .quote-chip').count()>=5,'market strip should show quotes');

// Open rich HTML story (preview-0) and verify safe markup rendered + script tag stripped (zero XSS)
await fpage.locator('.story[data-id="preview-0"]').click();
await fpage.waitForSelector('.report .body strong');
assert.equal(await fpage.evaluate(()=>window.__xss),undefined,'script tags must never execute');
assert.equal(await fpage.locator('.report .body li').count(),2);
assert.equal(await fpage.locator('.report .body blockquote').count(),1);

// Extract full article via /v1/extract
await fpage.click('[data-inspector-action="extract"]');
await fpage.waitForSelector('.extracted-meta');
assert.match(await fpage.locator('.report').innerText(),/First extracted paragraph/i);

// Save story and verify Saved badge + Saved tab
await fpage.click('[data-inspector-action="save"]');
assert.equal(await fpage.locator('#saved-count').innerText(),'1');
await fpage.screenshot({path:out+'/newswire-'+name+'-story.png'});

// Inspect ticker from story badge -> SVG chart + period switch + wire filter
await fpage.locator('.report-tickers [data-ticker="NVDA"]').click();
await fpage.waitForSelector('.chart-svg');
assert.match(await fpage.locator('.ticker-panel').innerText(),/NVIDIA Corporation/i);
await fpage.click('[data-ticker-period="3mo"]');
await fpage.waitForSelector('[data-ticker-period="3mo"].selected');
await fpage.screenshot({path:out+'/newswire-'+name+'-ticker.png'});

// Filter wire by ticker from inspector, then clear filter
await fpage.click('[data-inspector-action="filter-ticker"]');
await fpage.waitForSelector('#active-filters .filter-chip');
assert.match(await fpage.locator('#active-filters .filter-chip').innerText(),/NVDA/);
await fpage.click('[data-clear-ticker]');
await fpage.waitForFunction(()=>document.querySelector('#active-filters').hidden);

// Switch to Saved tab and verify saved story appears
await fpage.click('#saved-tab');
assert.equal(await fpage.locator('.story').count(),1);
if(name==='desktop') await fpage.screenshot({path:out+'/newswire-desktop-saved.png'});

// Timezone toggle UTC -> ET -> Local
const initialClock=await fpage.locator('#clock').innerText();
assert.match(initialClock,/UTC$/);
await fpage.click('#clock');
assert.match(await fpage.locator('#clock').innerText(),/ET$/);
await fpage.click('#clock');
assert.match(await fpage.locator('#clock').innerText(),/Local$/);

// Switch to Pulse & Rotation workspace -> verify score, factor bars, unreacted rotation cards, and News-to-Price Event Study
await fpage.click('#mode-tabs [data-mode="pulse"]');
await fpage.waitForSelector('#pulse-panel .factor-row');
assert.match(await fpage.locator('#pulse-panel').innerText(),/62\/100/);
assert.ok(await fpage.locator('#pulse-panel .rot-card.unreacted').count()>=2);
await fpage.waitForSelector('#event-study-section .data-table');
assert.match(await fpage.locator('#event-study-section').innerText(),/34 matched events/i);
await fpage.click('#event-study-section [data-es-symbol="NVDA"]');
await fpage.waitForFunction(()=>/12 matched events/i.test(document.querySelector('#event-study-section')?.innerText||''));
await fpage.screenshot({path:out+'/newswire-'+name+'-pulse.png',fullPage:true});

// Switch to Predictions & Quant -> verify signal table, 6-factor detail, Quant strip, and Single + Basket Walk-Forward Backtester SVG
await fpage.click('#mode-tabs [data-mode="predict"]');
await fpage.waitForSelector('#predict-panel .signal-table tbody tr');
assert.ok(await fpage.locator('#predict-panel .signal-table tbody tr').count()>=5);
assert.match(await fpage.locator('#predict-panel .detail-card').innerText(),/NVDA/);
assert.ok(await fpage.locator('#predict-panel .quant-card').count()===3);
await fpage.click('#backtest-form button[type="submit"]');
await fpage.waitForSelector('#backtest-section .equity-svg');
assert.match(await fpage.locator('#backtest-section').innerText(),/13\.84%/);
await fpage.click('#backtest-section [data-bt-mode="basket"]');
await fpage.waitForSelector('#bt-basket');
await fpage.click('#backtest-form button[type="submit"]');
await fpage.waitForFunction(()=>/16\.42%/.test(document.querySelector('#backtest-section')?.innerText||''));
assert.match(await fpage.locator('#backtest-section').innerText(),/Per-symbol portfolio attribution/i);
assert.match(await fpage.locator('#predict-panel').innerText(),/contango/i);
await fpage.screenshot({path:out+'/newswire-'+name+'-predict.png',fullPage:true});

// Prefill Paper Trading order from NVDA prediction, submit a buy order for AMD, verify position, Portfolio Risk VaR/correlation warning, risk guardrails editor & close it
await fpage.locator('.detail-card [data-prefill-trade]').click();
await fpage.waitForSelector('#paper-panel .order-ticket');
await fpage.waitForSelector('#risk-section .kpi-val');
await fpage.locator('.risk-settings-drawer summary').click();
await fpage.fill('#set-max-pos','15');
await fpage.click('#desk-settings-form button[type="submit"]');
await fpage.waitForFunction(()=>/max pos 15%/i.test(document.querySelector('#paper-panel')?.innerText||''));
await fpage.fill('#ord-symbol','AMD');
await fpage.fill('#ord-amount','4000');
await fpage.click('#paper-order-form button[type="submit"]');
await fpage.waitForSelector('#paper-panel .desk-feedback.ok');
assert.match(await fpage.locator('#paper-panel .desk-feedback.ok').innerText(),/Filled BUY/i);
assert.match(await fpage.locator('#paper-panel').innerText(),/AMD/);
await fpage.waitForSelector('#risk-section .risk-warn-item');
assert.match(await fpage.locator('#risk-section').innerText(),/High correlation/i);
assert.match(await fpage.locator('#risk-section').innerText(),/Macro stress scenarios/i);
await fpage.screenshot({path:out+'/newswire-'+name+'-paper.png',fullPage:true});
await fpage.locator('[data-close-position="AMD"]').click();
await fpage.waitForFunction(()=>!document.querySelector('[data-close-position="AMD"]'));

assert.deepEqual(ferrors,[]);
await fpage.close();
console.log('PASS '+name+' features: market strip, safe HTML, extractor, ticker chart, saved list, timezone, pulse+event-study, predict+backtest, paper+risk');
}
}finally{await browser?.close();server.kill();}
})().catch(e=>{console.error(e);process.exit(1)});
