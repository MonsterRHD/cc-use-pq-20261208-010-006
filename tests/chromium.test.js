import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {examine} from '../checks/examine.js';
import {startChromium,perform} from '../checks/browser.js';
import {validateReport,headline,judge,paired,percentile} from '../checks/report.js';
import {normalize} from '../checks/scenarios.js';
import {startVenue} from '../schedule/http.js';
import {build} from '../release/bundle.js';

let folder,report,output;
const scenarios=[
  {name:'browse-check',kind:'browse',width:390,height:844,kbps:5000,extra:24},
  {name:'sparse-check',kind:'browse',width:390,height:844,latency:120,kbps:1200,cpu:4,extra:0},
  {name:'dense-check',kind:'browse',width:360,height:800,latency:120,kbps:1200,cpu:4,extra:100,now:40},
  {name:'planner-check',kind:'plan'},
  {name:'live-check',kind:'change',dataDelay:60,latency:40,cpu:2},
];
before(async()=>{
  folder=await mkdtemp(path.join(os.tmpdir(),'festival-browser-'));
  const run=await examine({scenarios,output:folder});
  report=run.report;
  output=run.directory;
});
after(()=>rm(folder,{recursive:true,force:true}));

test('Chromium splits only needed features and windowed browsing avoids full catalogue',()=>{
  assert.equal(report.pass,true);
  const [left,right]=report.evidence;
  const [browse,sparse,dense,plan,update]=right.samples;
  assert.equal(right.manifest.mode,'split');
  assert.ok(report.comparison.homeGzipDelta<0);
  // 首屏只含当前窗口场次，远少于全日目录。
  assert.ok(browse.observed.browse.total < browse.observed.browse.fullCount);
  assert.equal(browse.observed.browse.fullCount,33);
  assert.ok(browse.observed.browse.total > 0);
  assert.deepEqual(plan.observed.plan,['opening','curator']);
  assert.equal(browse.deskFacts,null);
  // 稀疏与近百场首屏都只取窗口：近百场目录下窗口计数仍受网格约束。
  assert.ok(sparse.observed.browse.fullCount < dense.observed.browse.fullCount);
  assert.equal(dense.observed.browse.fullCount,109);
  // 稠密工况对准清晨练习密集窗口，首窗承载数十场但仍是网格子集。
  assert.ok(dense.observed.browse.total > sparse.observed.browse.total);
  assert.ok(dense.observed.browse.total < 40);
  // 近百场时首屏窗口字节明显小于全日目录，避免为看现在而下载整天数据。
  assert.ok(dense.observed.browse.firstWindowBytes < dense.observed.browse.fullProgramBytes);
  assert.ok(sparse.observed.browse.firstWindowBytes <= sparse.observed.browse.fullProgramBytes);
  // 翻窗后返回命中缓存：全程窗口请求数等于实际访问的不同窗口数（首窗+下一窗+深链锚点）。
  assert.ok(browse.observed.browse.windowRequests >= 2);
  const scripts=sample=>sample.guestFacts.resources.filter(entry=>entry.name.endsWith('.js')).map(entry=>entry.name);
  assert.deepEqual(scripts(browse),[right.manifest.entry]);
  assert.ok(scripts(plan).includes(right.manifest.features.plan));
  assert.ok(!scripts(plan).includes(right.manifest.features.dispatch));
  assert.ok(!scripts(update).includes(right.manifest.features.dispatch));
  assert.ok(update.deskFacts.resources.some(item=>item.name===right.manifest.features.dispatch&&item.stage==='dispatch'));
  assert.equal(update.observed.updated.issue,'travel');
  assert.equal(update.observed.updated.version,'2');
  assert.match(update.observed.updated.session,/09:15–09:42/);
  assert.ok(update.propagationMs>0);
  assert.equal(update.live.changes,2);
  assert.equal(update.live.connections,2);
  assert.ok(update.requests.some(request=>request.path==='/api/change'&&request.method==='POST'&&request.status===200));
  // 观众浏览首屏不允许下载全日目录；只有场务入口才会请求 /api/program。
  assert.ok(!browse.requests.some(request=>request.path==='/api/program'));
  assert.ok(!dense.requests.some(request=>request.path==='/api/program'));
  for(const [i,item] of right.samples.entries()) {
    assert.deepEqual(item.observed,left.samples[i].observed);
    assert.ok(item.guestFacts.navigation>0);
    assert.equal(item.build,right.manifest.id);
  }
});

test('stored report validates actual evidence and reports tighter target failures',async()=>{
  assert.deepEqual(JSON.parse(await readFile(path.join(output,'report.json'),'utf8')),report);
  assert.equal(await readFile(path.join(output,'summary.txt'),'utf8'),headline(report));
  assert.deepEqual(validateReport(report),report.results);
  assert.ok((await readdir(folder)).every(file=>!file.startsWith('.festival-report-')));
  const original=report.evidence[1];
  const specs=report.results[1].cases.map(item=>item.spec);
  assert.equal(judge(original.manifest,specs,original.samples,{homeBytes:1}).pass,false);
  assert.throws(()=>judge(original.manifest,specs,[...original.samples,original.samples[0]],{}),/重复/);
  const changed=structuredClone(report);
  changed.pass=!changed.pass;
  assert.throws(()=>validateReport(changed),/总体结论/);
  const incorrect=structuredClone(report);
  incorrect.evidence[0].samples[0].guestFacts.resources.find(item=>item.name.endsWith('.js')).stage='idle';
  assert.throws(()=>validateReport(incorrect),/归属/);
  const fakeTime=structuredClone(report);
  fakeTime.evidence[0].samples[0].guestFacts.descriptions[0].elapsed=0;
  assert.throws(()=>validateReport(fakeTime),/耗时/);
  const blocking=structuredClone(report);
  blocking.evidence[0].samples[0].guestFacts.blocking++;
  assert.throws(()=>validateReport(blocking),/阻塞/);
  const discrepancy=structuredClone(original.samples);
  discrepancy[3].observed.plan.pop();
  assert.throws(()=>paired(...report.results,report.evidence[0].samples,discrepancy),/业务行为/);
  assert.equal(percentile([3,1,5,0],.5),1);
  assert.throws(()=>percentile([],1),/分位/);
  assert.throws(()=>percentile([3,4],0),/分位/);
});

test('actual visitor downloads a current calendar and live change prevents stale repeating export',async()=>{
  const directory=path.join(folder,'calendar');
  await build(directory);
  const service=await startVenue(directory);
  const browser=await startChromium();
  try {
    const page=await browser.newPage({acceptDownloads:true});
    await page.goto(service.url);
    await page.waitForFunction(()=>document.body.dataset.live==='online');
    await page.locator('[data-pick="opening"]').click();
    await page.locator('[data-pick="curator"]').click();
    await page.locator('#plan-open').click();
    assert.equal(await page.locator('#itinerary').getAttribute('data-possible'),'true');
    const next=page.waitForEvent('download');
    await page.locator('#calendar-export').click();
    const download=await next;
    assert.equal(download.suggestedFilename(),'festival-2026-11-22.ics');
    const calendar=await readFile(await download.path(),'utf8');
    assert.match(calendar,/SEQUENCE:1/);
    assert.equal((calendar.match(/BEGIN:VEVENT/g)||[]).length,2);
    assert.equal(await page.locator('#calendar-status').textContent(),'已导出当前赛程计划。');
    service.board.apply({version:1,id:'curator',start:555,end:582,reason:'提前开场'});
    await page.locator('#itinerary[data-possible="false"]').waitFor();
    assert.equal(await page.locator('#calendar-export').isDisabled(),true);
    await page.locator('#tool-close').click();
    assert.equal(await page.locator('#tool').isHidden(),true);
    await page.reload();
    await page.waitForFunction(()=>document.body.dataset.ready==='true');
    await page.locator('#plan-open').click();
    assert.equal(await page.locator('#itinerary').getAttribute('data-selected'),'2');
    assert.equal(await page.locator('#itinerary').getAttribute('data-possible'),'false');
    assert.equal(await page.locator('#dispatch-open').count(),0);
  } finally {
    await browser.close();
    await service.stop();
  }
});

test('deep link opens a programme position and follows a live cancellation or venue move',async()=>{
  const directory=path.join(folder,'deeplink');
  await build(directory);
  const service=await startVenue(directory);
  const browser=await startChromium();
  try {
    const page=await browser.newPage({viewport:{width:390,height:844}});
    // 直接打开节目地址：锚点定位到它当前所在窗口并展示位置。
    await page.goto(service.url+'?s=curator');
    await page.waitForFunction(()=>document.body.dataset.ready==='true');
    await page.locator('#detail[data-session="curator"]').waitFor();
    assert.equal(await page.locator('#detail [data-detail-state]').getAttribute('data-detail-state'),'scheduled');
    assert.match(await page.locator('#detail [data-detail-slot]').textContent(),/交流展厅/);
    // 临场取消：打开的详情实时变为取消，不需要重新下载全日目录。
    service.board.apply({version:1,id:'curator',state:'cancelled',reason:'展项临时取消'});
    await page.locator('#detail [data-detail-state="cancelled"]').waitFor();
    assert.match(await page.locator('#detail').textContent(),/展项临时取消/);
    assert.ok(!service.requests.some(request=>request.path==='/api/program'));
    await page.locator('#detail-close').click();
    assert.equal(await page.locator('#detail').isHidden(),true);
    // 已下架节目的深链仍可打开，给出明确去向说明而非报错。
    await page.goto(service.url+'?s=removed-session');
    await page.locator('#detail[data-session="removed-session"] [data-missing]').waitFor();
  } finally {
    await browser.close();
    await service.stop();
  }
});

test('slow data delivery is measured in real home phase with same visible programme',async()=>{
  const directory=path.join(folder,'slower');
  await build(directory);
  const browser=await startChromium();
  try {
    const spec=normalize({name:'slow-delivery',kind:'browse',dataDelay:200,extra:50,width:430,height:750});
    const sample=await perform(browser,directory,spec,1);
    assert.ok(sample.observed.browse.total < sample.observed.browse.fullCount);
    assert.equal(sample.observed.browse.fullCount,59);
    assert.equal(sample.live.connections,1);
    assert.ok(sample.guestFacts.descriptions[0].elapsed>=190);
    const data=sample.guestFacts.resources.find(item=>item.name==='api/program/window');
    assert.equal(data.stage,'home');
    assert.ok(data.transfer>100);
  } finally { await browser.close(); }
});
