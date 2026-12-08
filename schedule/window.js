// 时间窗口以午夜为起点的固定网格，观众按窗口浏览赛程，避免一次载入全日目录。
export const WINDOW_MINUTES = 120;
export const DAY_START = 0;
export const DAY_END = 1440;
// 演示环境没有真实时钟，固定在 09:00；测试工况可通过服务端配置覆盖。
export const DEMO_NOW = 540;

export function slotIndex(at) {
  if (!Number.isInteger(at) || at < DAY_START || at >= DAY_END) throw new Error('窗口时点无效');
  return Math.floor(at / WINDOW_MINUTES);
}

export function slotCount() {
  return Math.ceil(DAY_END / WINDOW_MINUTES);
}

// 返回某一时点所在的网格窗口；最后一个窗口在当日边界处收窄。
export function windowAt(at) {
  const index = slotIndex(at);
  return slotWindow(index);
}

export function slotWindow(index) {
  if (!Number.isInteger(index) || index < 0 || index >= slotCount()) throw new Error('窗口序号无效');
  const from = Math.max(DAY_START,index * WINDOW_MINUTES);
  const to = Math.min(DAY_END,(index + 1) * WINDOW_MINUTES);
  return {index,from,to};
}

// 深链打开节目时，按节目开始时刻落入的网格定位窗口；取消或改期后仍由其当前开始时刻决定。
export function anchorWindow(row) {
  if (!row || !Number.isInteger(row.start)) throw new Error('锚点场次无效');
  return windowAt(Math.min(row.start,DAY_END - 1));
}

export function isSlot(from,to) {
  return Number.isInteger(from) && Number.isInteger(to) && from >= DAY_START && to <= DAY_END &&
    from % WINDOW_MINUTES === 0 && to > from &&
    (to === DAY_END || to - from === WINDOW_MINUTES);
}

// 跨过窗口边界但仍在进行的节目也要出现：开始早于窗口结束、结束晚于窗口开始即相交。
export function rowsInWindow(rows,{from,to}) {
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < DAY_START || to > DAY_END || to <= from) {
    throw new Error('窗口范围无效');
  }
  return rows.filter(row => row.start < to && row.end > from);
}

export function windowLabel({from,to}) {
  return clock(from) + '–' + clock(to);
}

function clock(minutes) {
  return String(Math.floor(minutes / 60)).padStart(2,'0') + ':' + String(minutes % 60).padStart(2,'0');
}
