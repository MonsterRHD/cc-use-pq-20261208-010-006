import {orderSessions} from '../schedule/program.js';
import {arrange,restorePlan} from '../schedule/itinerary.js';
import {slotWindow,rowsInWindow} from '../schedule/window.js';

// 观众端只保留已访问窗口与计划必带项；任何到达的局部目录都按赛程版本合并，
// 版本落后的旧响应整体丢弃，绝不能把已经移走的场次放回来。
export function createState(initial,rawPlan) {
  if (!initial || !Number.isInteger(initial.version) || !Array.isArray(initial.rows) || !initial.window) {
    throw new Error('初始窗口目录无效');
  }
  const day = initial.day;
  let version = initial.version;
  const byId = new Map();
  const windowCache = new Map();
  for (const row of initial.rows) byId.set(row.id,structuredClone(row));
  windowCache.set(initial.window.index,{
    index:initial.window.index,
    from:initial.window.from,to:initial.window.to,
    hasPrev:initial.window.hasPrev,hasNext:initial.window.hasNext,
    // 只缓存真正落在窗口内的成员；计划必带项通过 plan.ids 单独跟踪。
    ids:initial.rows.filter(row => !(initial.pins ?? []).includes(row.id)).map(row => row.id),
  });
  let window = initial.window;
  let plan = restorePlan(rawPlan);
  let recent = [];
  const missing = new Set(initial.missing ?? []);
  const callbacks = new Set();

  function announce(action) {
    for (const callback of callbacks) callback(action);
  }

  function isPin(id) {
    return plan.ids.includes(id);
  }

  function upsert(row) {
    const previous = byId.get(row.id);
    // 同一版本内数据一致；更高版本的行直接替换，局部缓存里的旧行随之更新。
    if (!previous || previous.start !== row.start || previous.end !== row.end ||
        previous.stage !== row.stage || previous.state !== row.state || previous.reason !== row.reason) {
      byId.set(row.id,structuredClone(row));
    }
  }

  // 场务改期后，不重新下载目录：按当前行数据在已缓存的窗口网格上重算该场的归属，
  // 保证排序与计数与当前有效窗口一致。计划必带项不属于窗口成员，不参与重算。
  function refreshMembership(id) {
    if (isPin(id)) return;
    const row = byId.get(id);
    for (const cache of windowCache.values()) {
      const belongs = row ? rowsInWindow([row],cache).length > 0 : false;
      const present = cache.ids.includes(id);
      if (belongs && !present) cache.ids.push(id);
      else if (!belongs && present) cache.ids = cache.ids.filter(value => value !== id);
    }
  }

  function receive(event) {
    if (event.version <= version) return 'duplicate';
    if (event.version !== version + 1 || !event.session) return 'gap';
    version = event.version;
    upsert(event.session);
    refreshMembership(event.session.id);
    missing.delete(event.session.id);
    recent = [event,...recent].slice(0,6);
    announce('schedule');
    return 'accepted';
  }

  // 断线追帧失败后的全量兜底；只接受同一天且不落后于当前版本的快照。
  function replace(next) {
    if (!next || next.day !== day || !Number.isInteger(next.version) || next.version < version) return false;
    version = next.version;
    for (const row of next.rows) upsert(row);
    for (const id of missing) if (byId.has(id)) missing.delete(id);
    for (const id of byId.keys()) refreshMembership(id);
    recent = recent.filter(event => event.version <= version);
    announce('schedule');
    return true;
  }

  // 合并某个时间窗口的响应。返回 stale 表示这是过期响应，调用方不得切换视图。
  function takeWindow(answer) {
    if (!answer || answer.day !== day || !Number.isInteger(answer.version) ||
        !answer.window || !Array.isArray(answer.rows)) return 'invalid';
    if (answer.version < version) return 'stale';
    version = answer.version;
    const pins = answer.pins ?? [];
    for (const row of answer.rows) {
      upsert(row);
      missing.delete(row.id);
    }
    for (const id of answer.missing ?? []) if (!byId.has(id)) missing.add(id);
    windowCache.set(answer.window.index,{
      index:answer.window.index,
      from:answer.window.from,to:answer.window.to,
      hasPrev:answer.window.hasPrev,hasNext:answer.window.hasNext,
      ids:answer.rows.filter(row => !pins.includes(row.id)).map(row => row.id),
    });
    announce('schedule');
    return 'accepted';
  }

  function showWindow(meta) {
    if (!meta || !windowCache.has(meta.index)) return false;
    window = windowCache.get(meta.index);
    announce('window');
    return true;
  }

  function choose(id) {
    if (plan.ids.includes(id)) {
      plan = {...plan,ids:plan.ids.filter(value => value !== id)};
    } else {
      const row = byId.get(id);
      if (!row || row.state !== 'scheduled' || plan.ids.length === 24) return false;
      plan = {...plan,ids:[...plan.ids,id]};
    }
    announce('plan');
    return true;
  }

  function visibleRows() {
    const ids = windowCache.get(window.index)?.ids ?? [];
    return orderSessions(ids.map(id => byId.get(id)).filter(Boolean));
  }

  function outsidePins() {
    const cached = new Set(windowCache.get(window.index)?.ids ?? []);
    return orderSessions(plan.ids.map(id => byId.get(id)).filter(row => row && !cached.has(row.id)));
  }

  // 场务入口需要全日目录时使用；普通观众窗口浏览不会触发全量载入。
  function allRows() {
    return orderSessions([...byId.values()]);
  }

  // 供详情页与翻窗确定网格；未知序号返回 null。
  function slot(index) {
    try {
      return slotWindow(index);
    } catch {
      return null;
    }
  }

  return {
    receive,replace,takeWindow,showWindow,choose,slot,allRows,
    hasWindow:index => windowCache.has(index),
    row:id => byId.get(id),
    subscribe(callback) {
      callbacks.add(callback);
      return () => callbacks.delete(callback);
    },
    setStepFree(stepFree) {
      plan = {...plan,stepFree:Boolean(stepFree)};
      announce('plan');
    },
    get() {
      return {
        day,version,window:{...window},
        rows:visibleRows(),
        pins:outsidePins(),
        missing:[...missing],
        ids:[...plan.ids],stepFree:plan.stepFree,recent:[...recent],
      };
    },
    itinerary() {
      return arrange([...byId.values()],plan.ids,plan.stepFree);
    },
    save() {
      return JSON.stringify(plan);
    },
  };
}
