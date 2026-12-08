import {clock,findStage,filterSessions,kinds} from '../schedule/program.js';
import {windowLabel,WINDOW_MINUTES,DEMO_NOW} from '../schedule/window.js';
import {node,button,selector,labelled,json} from './dom.js';
import {createState} from './state.js';

const status = document.getElementById('live-status');
const cards = document.getElementById('sessions');
const updates = document.getElementById('program-updates');
const controls = document.getElementById('view-buttons');
const tool = document.getElementById('tool');
const windowBar = document.getElementById('window-bar');
const pinArea = document.getElementById('plan-pins');
const detailArea = document.getElementById('detail');
const category = selector('category',[['','全部'],...Object.entries(kinds)],'');
const search = node('input','',{id:'search',type:'search',placeholder:'名称或场馆'});
const form = node('form');
form.append(labelled('活动类别',category),labelled('查找',search),
  node('button','筛选',{id:'filter',type:'submit'}));
document.getElementById('filters').append(form);
let state;
let generation = 0;
let mounted;
let stream;
let synchronize;
let loadingWindow = false;
let lastFilter = {kind:'',query:''};
let anchorId = null;

function localPreference() {
  try { return sessionStorage.getItem('festival-plan'); } catch { return null; }
}

function storePreference() {
  try { sessionStorage.setItem('festival-plan',state.save()); } catch {
    // Browsing and publishing are still available when session storage is restricted.
  }
}

function summary(row) {
  return clock(row.start) + '–' + clock(row.end) + ' · ' + findStage(row.stage).name;
}

function currentUrl() {
  return new URL(location.href);
}

function pinQuery(ids) {
  return ids.length ? '&ids=' + ids.join(',') : '';
}

function sessionCard(row,selected) {
  const entry = node('article','',{'data-session':row.id,'data-state':row.state,'data-stage':row.stage});
  const title = node('h2');
  const link = node('a',row.title,{href:'?s=' + row.id,'data-detail':row.id});
  title.append(link);
  entry.append(node('p',kinds[row.kind],{class:'kind'}),title,node('p',summary(row),{class:'slot-time'}));
  if (row.state === 'cancelled') entry.append(node('p','已取消 · ' + row.reason,{class:'cancelled'}));
  const pick = button(selected ? '移出计划' : '加入计划');
  pick.dataset.pick = row.id;
  pick.setAttribute('aria-pressed',String(selected));
  pick.disabled = row.state === 'cancelled' && !selected;
  entry.append(pick);
  return entry;
}

function renderWindowBar(current) {
  const win = current.window;
  const prev = button('较早时段','window-prev');
  const next = button('较晚时段','window-next');
  prev.disabled = !win.hasPrev;
  next.disabled = !win.hasNext;
  prev.addEventListener('click',() => moveWindow(win.index - 1));
  next.addEventListener('click',() => moveWindow(win.index + 1));
  windowBar.replaceChildren(
    prev,
    node('strong',windowLabel(win),{id:'window-label','aria-live':'polite'}),
    next,
    node('span','本时段 ' + current.rows.length + ' 场',{id:'window-count'}),
  );
  windowBar.dataset.index = String(win.index);
}

function renderPins(current) {
  if (!current.pins.length) {
    pinArea.replaceChildren();
    pinArea.hidden = true;
    return;
  }
  const list = node('ul');
  for (const row of current.pins) {
    const item = node('li','',{'data-pin':row.id});
    item.append(node('a',row.title + '（' + summary(row) + '）',{href:'?s=' + row.id,'data-detail':row.id}));
    list.append(item);
  }
  pinArea.replaceChildren(node('p','计划中的其他时段场次，可核对与当前窗口的衔接：'),list);
  pinArea.hidden = false;
}

function render() {
  const current = state.get();
  renderWindowBar(current);
  renderPins(current);
  const list = node('div','',{class:'session-grid'});
  const rows = filterSessions(current.rows,lastFilter);
  for (const row of rows) list.append(sessionCard(row,current.ids.includes(row.id)));
  if (!rows.length) list.append(node('p','该时段没有符合条件的场次'));
  cards.replaceChildren(list);
  cards.dataset.total = current.rows.length;
  cards.dataset.filtered = String(rows.length);
  document.body.dataset.version = current.version;
  document.getElementById('plan-open').textContent = '我的计划（' + current.ids.length + '）';
  if (current.recent.length) {
    const recent = current.recent[0];
    updates.replaceChildren(node('strong',recent.session.title + ' · ' +
      (recent.session.state === 'cancelled' ? '已取消' : summary(recent.session))),
      node('p',recent.session.reason));
    updates.dataset.version = recent.version;
  }
  // 详情打开期间收到临场变更也要刷新：展示节目被移到的新场地/时间或取消状态。
  if (anchorId) renderDetail(anchorId);
}

function detailContent(id) {
  const row = state.row(id);
  const close = button('返回','detail-close');
  close.addEventListener('click',closeDetail);
  if (!row) {
    return [node('h2','节目位置'),
      node('p','该节目不在当前赛程中，可能已被取消或下架。',{role:'status','data-missing':id}),
      close];
  }
  return [node('h2',row.title),
    node('p',kinds[row.kind],{class:'kind'}),
    node('p',summary(row),{class:'slot-time','data-detail-slot':''}),
    node('p',row.state === 'cancelled' ? '状态：已取消 · ' + row.reason : '状态：正常排期',
      {'data-detail-state':row.state}),
    close];
}

function renderDetail(id) {
  detailArea.replaceChildren(...detailContent(id));
  detailArea.hidden = false;
  detailArea.dataset.session = id;
}

function openDetail(id,{navigate=true} = {}) {
  anchorId = id;
  renderDetail(id);
  if (navigate) {
    const url = currentUrl();
    url.searchParams.set('s',id);
    history.pushState({url:url.toString()},'',url);
  }
}

function closeDetail() {
  anchorId = null;
  detailArea.hidden = true;
  detailArea.replaceChildren();
  delete detailArea.dataset.session;
  const url = currentUrl();
  if (url.searchParams.has('s')) {
    url.searchParams.delete('s');
    history.pushState({url:url.toString()},'',url);
  }
}

// 翻窗优先读本地缓存；缓存未命中才请求窗口目录，避免为补一条而下载全日目录。
async function moveWindow(index) {
  if (loadingWindow || index < 0) return;
  const slot = state.slot(index);
  if (!slot) return;
  if (state.hasWindow(index)) {
    state.showWindow({index});
    const url = currentUrl();
    url.searchParams.set('from',String(slot.from));
    history.pushState({url:url.toString()},'',url);
    return;
  }
  loadingWindow = true;
  status.textContent = '正在读取该时段目录';
  try {
    const answer = await json('/api/program/window?from=' + slot.from + '&to=' + slot.to +
      pinQuery(state.get().ids));
    if (state.takeWindow(answer) === 'stale') return;
    state.showWindow(answer.window);
    const url = currentUrl();
    url.searchParams.set('from',String(slot.from));
    history.pushState({url:url.toString()},'',url);
  } catch (error) {
    status.textContent = error.message;
  } finally {
    loadingWindow = false;
    if (stream && document.body.dataset.live === 'online') status.textContent = '赛程实时更新';
  }
}

function closeTool() {
  generation++;
  mounted?.();
  mounted = null;
  tool.hidden = true;
  tool.replaceChildren();
  delete tool.dataset.feature;
}

async function openTool(name) {
  closeTool();
  const token = generation;
  const origin = controls.querySelector(name === 'plan' ? '#plan-open' : '#dispatch-open');
  tool.dataset.feature = 'loading';
  tool.hidden = false;
  tool.replaceChildren(node('p','正在加载功能',{role:'status'}));
  performance.mark(name + '-begin');
  try {
    const feature = name === 'plan' ? await import('./planner.js') : await import('./dispatch.js');
    if (token !== generation) return;
    const close = button('关闭','tool-close');
    close.addEventListener('click',() => {
      closeTool();
      origin.focus();
    });
    tool.replaceChildren(close);
    const content = node('div');
    tool.append(content);
    mounted = feature.mount(content,state);
    tool.dataset.feature = name;
    performance.mark(name + '-ready');
  } catch (error) {
    if (token !== generation) return;
    tool.dataset.feature = 'error';
    tool.replaceChildren(node('p',error.message,{role:'alert'}));
  }
}

async function fullResync() {
  const value = await json('/api/program');
  state.replace(value);
  // 全量兜底后再核对当前窗口，确保计数与当前有效窗口一致。
  const win = state.get().window;
  const answer = await json('/api/program/window?from=' + win.from + '&to=' + win.to + pinQuery(state.get().ids));
  if (state.takeWindow(answer) !== 'stale') state.showWindow(answer.window);
}

function connect() {
  stream = new EventSource('/api/live?after=' + state.get().version);
  stream.onopen = () => {
    status.textContent = '赛程实时更新';
    document.body.dataset.live = 'online';
  };
  stream.onerror = () => {
    status.textContent = '实时更新暂不可用，正在重新连接';
    document.body.dataset.live = 'retrying';
  };
  stream.addEventListener('snapshot',event => state.replace(JSON.parse(event.data)));
  stream.addEventListener('change',event => {
    const changed = JSON.parse(event.data);
    if (state.receive(changed) === 'gap' && !synchronize) {
      synchronize = fullResync().catch(() => {
        stream.close();
        setTimeout(connect,350);
      }).finally(() => { synchronize = null; });
    }
  });
}

// 深链锚点优先：打开节目地址时，服务端直接定位它被移到的窗口或取消状态。
function initialQuery(planIds) {
  const url = currentUrl();
  const anchor = url.searchParams.get('s');
  if (anchor) return '/api/program/window?anchor=' + encodeURIComponent(anchor) + pinQuery(planIds);
  const from = Number(url.searchParams.get('from') ?? NaN);
  if (Number.isInteger(from)) {
    return '/api/program/window?from=' + from + '&to=' + (from + WINDOW_MINUTES) + pinQuery(planIds);
  }
  const now = Number(document.body.dataset.now ?? DEMO_NOW);
  return '/api/program/window?now=' + now + pinQuery(planIds);
}

async function boot() {
  try {
    const planIds = JSON.parse(localPreference() ?? '{}').ids ?? [];
    const url = currentUrl();
    const anchor = url.searchParams.get('s');
    state = createState(await json(initialQuery(Array.isArray(planIds) ? planIds : [])),localPreference());
    if (anchor) anchorId = anchor;
    const plan = button('我的计划','plan-open');
    plan.addEventListener('click',() => openTool('plan'));
    controls.append(plan);
    if (document.body.dataset.desk === 'true') {
      const dispatch = button('发布变更','dispatch-open');
      dispatch.addEventListener('click',() => openTool('dispatch'));
      controls.append(dispatch);
    }
    form.addEventListener('submit',event => {
      event.preventDefault();
      lastFilter = {kind:category.value,query:search.value};
      render();
    });
    cards.addEventListener('click',event => {
      const id = event.target.closest('[data-pick]')?.dataset.pick;
      if (id) state.choose(id);
    });
    const navigateTo = event => {
      const target = new URL(event.state?.url ?? location.href,location.href);
      const id = target.searchParams.get('s');
      const from = Number(target.searchParams.get('from') ?? NaN);
      if (id) openDetail(id,{navigate:false});
      else if (anchorId) closeDetail();
      if (Number.isInteger(from) && from !== state.get().window.from) {
        const index = from / WINDOW_MINUTES;
        if (state.hasWindow(index)) state.showWindow({index});
      }
    };
    window.addEventListener('popstate',navigateTo);
    document.body.addEventListener('click',event => {
      const link = event.target.closest('[data-detail]');
      if (!link) return;
      event.preventDefault();
      const id = link.dataset.detail;
      if (!state.row(id)) {
        // 计划项可能已被移到尚未载入的窗口：先取锚点窗口再打开。
        json('/api/program/window?anchor=' + encodeURIComponent(id) + pinQuery(state.get().ids))
          .then(answer => {
            if (state.takeWindow(answer) !== 'stale') {
              state.showWindow(answer.window);
              openDetail(id);
            }
          }).catch(error => { status.textContent = error.message; });
        return;
      }
      openDetail(id);
    });
    state.subscribe(action => {
      if (action === 'plan') storePreference();
      render();
    });
    render();
    connect();
    document.body.dataset.ready = 'true';
    // 可查到第一项的时间：与首屏窗口渲染完成对齐。
    performance.mark('first-item');
    performance.mark('program-ready');
  } catch (error) {
    status.textContent = error.message;
    document.body.dataset.ready = 'error';
  }
}
void boot();
