import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {day,clock,parseClock,makeProgram,filterSessions,verifyProgram} from '../schedule/program.js';
import {walkingMinutes,arrange,restorePlan} from '../schedule/itinerary.js';
import {createBoard} from '../schedule/board.js';
import {openBoard} from '../schedule/archive.js';
import {calendar,fold} from '../schedule/calendar.js';
import {createState} from '../site/state.js';
import {windowAt,slotWindow,slotCount,anchorWindow,rowsInWindow,isSlot,WINDOW_MINUTES,DEMO_NOW} from '../schedule/window.js';

const base = makeProgram();
const moved = {version:1,id:'curator',start:555,end:582,reason:'为现场交流提前开场'};
const closed = {version:2,id:'opening',state:'cancelled',reason:'场设备中断'};

test('programme generates bounded unique events and stable chronological order',()=>{
  assert.equal(day,'2026-11-22');
  assert.equal(base.length,9);
  assert.equal(makeProgram(100).length,109);
  const rows = makeProgram(45);
  assert.equal(new Set(rows.map(row=>row.id)).size,54);
  assert.ok(rows.every((row,i)=>!i||row.start>=rows[i-1].start));
  assert.equal(rows[0].id,'practice-1');
  assert.deepEqual(filterSessions(base,{kind:'exhibit'}).map(row=>row.id),['curator','patterns','closing']);
  assert.deepEqual(filterSessions(base,{query:' 交流展厅 '}).map(row=>row.id),['curator','patterns','closing']);
  assert.deepEqual(filterSessions(base,{query:'ＴＨＥＯＲＹ'}).map(row=>row.id),['theory']);
  assert.throws(()=>filterSessions(base,{kind:'invalid'}),/分类/);
  assert.throws(()=>filterSessions(base,{visible:'invalid'}),/状态/);
  assert.throws(()=>makeProgram(101),/数量/);
  assert.throws(()=>makeProgram(1.1),/数量/);
  assert.throws(()=>verifyProgram([]),/数量/);
  assert.throws(()=>verifyProgram([...base,base[0]]),/身份/);
});

test('clock uses minute boundaries without changing day',()=>{
  assert.equal(clock(0),'00:00');
  assert.equal(clock(1439),'23:59');
  assert.equal(parseClock('09:15'),555);
  assert.equal(parseClock('23:59'),1439);
  assert.throws(()=>parseClock('9:15'),/格式/);
  assert.throws(()=>parseClock('24:00'),/范围/);
  assert.throws(()=>parseClock('10:60'),/范围/);
});

test('time windows use fixed grid and keep sessions crossing the boundary',()=>{
  assert.equal(WINDOW_MINUTES,120);
  assert.equal(slotCount(),12);
  assert.deepEqual(windowAt(DEMO_NOW),{index:4,from:480,to:600});
  assert.deepEqual(slotWindow(0),{index:0,from:0,to:120});
  assert.deepEqual(slotWindow(11),{index:11,from:1320,to:1440});
  assert.throws(()=>slotWindow(12),/窗口序号/);
  assert.throws(()=>windowAt(1440),/时点/);
  assert.equal(isSlot(480,600),true);
  assert.equal(isSlot(480,590),false);
  assert.equal(isSlot(1320,1440),true);
  // 9:30–10:12 横跨 10:00 窗口边界：在相邻两个窗口都应出现。
  const crossing = {id:'cross',start:570,end:612};
  assert.deepEqual(rowsInWindow([crossing],slotWindow(4)).map(row=>row.id),['cross']);
  assert.deepEqual(rowsInWindow([crossing],slotWindow(5)).map(row=>row.id),['cross']);
  assert.deepEqual(rowsInWindow([crossing],slotWindow(3)).map(row=>row.id),[]);
  const anchor = anchorWindow(base.find(row=>row.id==='closing'));
  assert.equal(anchor.index,8);
  assert.equal(anchor.from,960);
  const current = rowsInWindow(base,windowAt(DEMO_NOW)).map(row=>row.id);
  assert.ok(current.includes('opening'));
  assert.ok(current.includes('curator'));
  assert.ok(!current.includes('closing'));
});

test('programme rejects same room conflict, excess capacity and invalid time',()=>{
  const first = base.find(row=>row.id==='opening');
  const second = base.find(row=>row.id==='theory');
  assert.doesNotThrow(()=>verifyProgram([first,{...second,start:first.end}]));
  assert.throws(()=>verifyProgram([first,{...second,start:first.end-1}]),/冲突/);
  assert.doesNotThrow(()=>verifyProgram([first,{...second,start:first.end-1,state:'cancelled'}]));
  assert.throws(()=>verifyProgram([{...first,size:500}]),/容量/);
  assert.throws(()=>verifyProgram([{...first,stage:'missing'}]),/身份/);
  assert.throws(()=>verifyProgram([{...first,start:-1}]),/日期/);
  assert.throws(()=>verifyProgram([{...first,end:1440}]),/日期/);
  assert.equal(base.find(row=>row.id==='theory').start,570);
});

test('itinerary distinguishes unknown, inaccessible, overlap, and insufficient transfer time',()=>{
  assert.equal(walkingMinutes('hall','gallery'),14);
  assert.equal(walkingMinutes('gallery','hall',true),18);
  assert.equal(walkingMinutes('hall','hall',true),0);
  assert.equal(walkingMinutes('loft','court',true),null);
  assert.throws(()=>walkingMinutes('bad','hall'),/场馆/);
  const valid = arrange(base,['curator','opening','opening'],true);
  assert.equal(valid.possible,true);
  assert.deepEqual(valid.ordered.map(row=>row.id),['opening','curator']);
  assert.deepEqual(valid.selected,['curator','opening']);
  const blocked = arrange(base,['workshop','unknown','theory','curator'],true);
  assert.deepEqual(blocked.failures.map(item=>item.code),['stairs','missing','overlap']);
  const board = createBoard(base);
  board.apply(moved);
  const travel = arrange(board.snapshot().rows,['opening','curator']);
  assert.equal(travel.possible,false);
  assert.deepEqual(travel.failures,[{id:'curator',previous:'opening',code:'travel',gap:5,required:14}]);
  board.apply(closed);
  const invalid = arrange(board.snapshot().rows,['opening','curator']);
  assert.deepEqual(invalid.failures,[{id:'opening',code:'cancelled'}]);
  assert.throws(()=>arrange(base,[5]),/选择/);
  assert.throws(()=>arrange(base,Array(25).fill('opening')),/选择/);
});

test('board protects committed state and replay only returns retained contiguous events',()=>{
  const board = createBoard(base,1);
  const seen = [];
  const unsubscribe = board.subscribe(event=>{event.session.start=0;seen.push(event.version);});
  const next = board.apply(moved);
  assert.deepEqual(seen,[2]);
  assert.equal(next.version,2);
  assert.equal(next.session.start,555);
  assert.equal(next.previous.start,570);
  assert.equal(board.snapshot().rows.find(row=>row.id==='curator').start,555);
  assert.deepEqual(board.updateFrom(1).events,[next]);
  assert.equal(board.updateFrom(2).events.length,0);
  next.session.start=2;
  assert.equal(board.updateFrom(1).events[0].session.start,555);
  unsubscribe();
  board.apply(closed);
  assert.deepEqual(seen,[2]);
  assert.equal(board.updateFrom(1).snapshot.version,3);
  assert.equal(board.updateFrom(2).events[0].version,3);
  assert.equal(board.updateFrom(4).snapshot.version,3);
  assert.equal(board.updateFrom(null).snapshot.version,3);
  assert.throws(()=>createBoard(base,0),/历史/);
});

test('invalid or stale changes leave version and subscriber state intact',()=>{
  const board = createBoard(base);
  const seen = [];
  board.subscribe(event=>seen.push(event));
  assert.throws(()=>board.apply({...moved,version:0}),{status:409});
  assert.throws(()=>board.apply({...moved,id:'bad'}),{status:404});
  assert.throws(()=>board.apply({...moved,reason:' '}),{status:400});
  assert.throws(()=>board.apply({...moved,title:'edit'}),{status:400});
  assert.throws(()=>board.apply({version:1,id:'curator',reason:'same'}),{status:400});
  assert.throws(()=>board.apply({...moved,stage:'loft'}),{status:422});
  assert.throws(()=>board.apply({...moved,stage:'hall',start:529,end:550}),{status:422});
  assert.deepEqual(board.snapshot().rows,base);
  assert.equal(board.snapshot().version,1);
  assert.deepEqual(seen,[]);
});

function windowAnswer(rows,index,ids=[],extra={}) {
  const win = slotWindow(index);
  const chosen = new Set(rowsInWindow(rows,win).map(row=>row.id));
  const byId = new Map(rows.map(row=>[row.id,row]));
  const missing = [];
  for (const id of ids) {
    if (byId.has(id)) chosen.add(id);
    else missing.push(id);
  }
  return {
    day,version:1,
    window:{...win,hasPrev:index > 0,hasNext:index < slotCount() - 1},
    rows:[...chosen].map(id => structuredClone(byId.get(id))).filter(Boolean),
    pins:ids.filter(id=>byId.has(id)),missing,...extra,
  };
}

test('windowed state keeps current choice, pins outside window and rejects stale answers',()=>{
  const board = createBoard(base);
  const initial = windowAnswer(base,4,['closing']);
  const state = createState(initial,'{"ids":["opening","curator","closing"],"stepFree":true}');
  const notices=[];
  state.subscribe(action=>notices.push(action));
  const view = state.get();
  assert.ok(view.rows.some(row=>row.id==='opening'));
  assert.ok(!view.rows.some(row=>row.id==='closing'));
  assert.deepEqual(view.pins.map(row=>row.id),['closing']);
  assert.deepEqual(view.ids,['opening','curator','closing']);
  assert.equal(state.itinerary().possible,true);
  assert.equal(state.hasWindow(4),true);
  assert.equal(state.hasWindow(5),false);
  // 翻到相邻窗口前先取目录；缓存命中后不再请求也能切换。
  const nextWindow = windowAnswer(board.snapshot().rows,5);
  assert.equal(state.takeWindow(nextWindow),'accepted');
  assert.equal(state.hasWindow(5),true);
  assert.equal(state.showWindow({index:5}),true);
  assert.equal(state.showWindow({index:9}),false);
  assert.equal(state.get().window.index,5);
  // 旧版本的迟到响应必须整体丢弃，不能把已移走的场次放回。
  const stale = {...windowAnswer(base,6),version:0};
  assert.equal(state.takeWindow(stale),'stale');
  assert.equal(state.hasWindow(6),false);
  assert.equal(state.get().window.index,5);
  // 临场改期：场次移出当前窗口后，缓存成员关系与计数同步更新，不下载全日目录。
  const change=board.apply(moved);
  assert.equal(state.receive(change),'accepted');
  assert.equal(state.receive(change),'duplicate');
  state.showWindow({index:4});
  const ids4 = state.get().rows.map(row=>row.id);
  assert.ok(ids4.includes('curator'));
  assert.ok(state.row('curator').start===555);
  const far = {...change,version:5};
  assert.equal(state.receive(far),'gap');
  assert.equal(state.get().version,2);
  const conflicted = state.itinerary();
  assert.equal(conflicted.possible,false);
  assert.equal(conflicted.failures[0].required,18);
  assert.deepEqual(notices.filter(action=>action==='plan'),[]);
  assert.equal(state.choose('unknown'),false);
  // 移出冲突的 curator 后计划恢复可行。
  assert.equal(state.choose('curator'),true);
  assert.equal(state.itinerary().possible,true);
  assert.deepEqual(restorePlan(state.save()),{ids:['opening','closing'],stepFree:true});
  // 全量兜底只接受同天且不落后的快照。
  assert.equal(state.replace({day:'unknown',version:9,rows:[]}),false);
  assert.equal(state.replace({day,version:1,rows:[]}),false);
  assert.equal(state.replace(board.snapshot()),true);
  assert.deepEqual(restorePlan('corrupt'),{ids:[],stepFree:false});
  assert.deepEqual(restorePlan('{"ids":[3]}'),{ids:[],stepFree:false});
});

test('windowed state moves sessions between cached windows and surfaces missing anchors',()=>{
  const board = createBoard(base);
  const state = createState(windowAnswer(base,4));
  state.takeWindow(windowAnswer(board.snapshot().rows,5));
  // curator 原本 9:30 开始，横跨 4、5 两个窗口。
  state.showWindow({index:5});
  assert.ok(state.get().rows.map(row=>row.id).includes('curator'));
  const event = board.apply({version:1,id:'curator',start:620,end:650,reason:'挪到十点后'});
  state.receive(event);
  state.showWindow({index:4});
  assert.ok(!state.get().rows.map(row=>row.id).includes('curator'));
  state.showWindow({index:5});
  assert.ok(state.get().rows.map(row=>row.id).includes('curator'));
  // 深链到已下架节目：missing 保留，详情仍可打开。
  const missingAnswer = {...windowAnswer(base,4),version:2,missing:['gone']};
  assert.equal(state.takeWindow(missingAnswer),'accepted');
  assert.deepEqual(state.get().missing,['gone']);
  assert.equal(state.row('gone'),undefined);
  assert.throws(()=>createState({day,version:1}),/初始窗口/);
});

test('persistent board serializes competing writes and restores explicit history',async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),'festival-record-'));
  const filename=path.join(folder,'events.json');
  try {
    const board=await openBoard(base,{historySize:1,filename});
    const seen=[];
    board.subscribe(event=>seen.push(event.version));
    const later={version:1,id:'theory',state:'cancelled',reason:'竞争提交'};
    const started=await Promise.allSettled([board.apply(moved),board.apply(later)]);
    assert.equal(started[0].status,'fulfilled');
    assert.equal(started[1].status,'rejected');
    assert.equal(started[1].reason.status,409);
    await board.apply(closed);
    assert.deepEqual(seen,[2,3]);
    const reopened=await openBoard(base,{historySize:1,filename});
    assert.deepEqual(reopened.snapshot(),board.snapshot());
    assert.equal(reopened.updateFrom(2).events[0].session.state,'cancelled');
    assert.equal(reopened.updateFrom(1).snapshot.version,3);
    await assert.rejects(openBoard(makeProgram(1),{filename}),/校验/);
    const value=JSON.parse(await readFile(filename,'utf8'));
    value.log[0].reason='意外改动';
    await writeFile(filename,JSON.stringify(value));
    await assert.rejects(openBoard(base,{filename}),/校验/);
  } finally { await rm(folder,{recursive:true,force:true}); }
});

test('calendar serializes local time as instants in stable order and fails on invalid plan',()=>{
  const board=createBoard(base);
  const args={ids:['curator','opening'],stepFree:false,version:1};
  const text=calendar(board.snapshot(),args);
  assert.match(text,/BEGIN:VCALENDAR/);
  assert.match(text,/DTSTART:20261122T003000Z/);
  assert.match(text,/DTEND:20261122T011000Z/);
  assert.match(text,/UID:2026-11-22.opening@festival.local/);
  assert.ok(text.indexOf('opening@')<text.indexOf('curator@'));
  assert.equal((text.match(/BEGIN:VEVENT/g)||[]).length,2);
  assert.ok(text.endsWith('\r\n'));
  assert.throws(()=>calendar(board.snapshot(),{...args,ids:[]}),{status:400});
  assert.throws(()=>calendar(board.snapshot(),{...args,ids:['workshop'],stepFree:true}),{status:422});
  board.apply(moved);
  assert.throws(()=>calendar(board.snapshot(),args),{status:409});
  assert.throws(()=>calendar(board.snapshot(),{...args,version:2}),{status:422});
  const folded=fold('注：'+'刺绣'.repeat(40));
  assert.ok(folded.split('\r\n').every(line=>Buffer.byteLength(line)<=75));
  assert.equal(folded.replaceAll('\r\n ',''),'注：'+'刺绣'.repeat(40));
});
