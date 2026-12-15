'use strict';

// Only compress holds. The work footage and its original sound keep their native speed.
function planPacing(windows, timeline, fps) {
  const total = Math.round(timeline.duration * fps);
  const frames = [];
  const edits = [];
  let cursor = 0;
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 3 || !window.every(Number.isFinite)) {
      throw new Error('pace 项需写成 [原片起点秒, 终点秒, 倍速]');
    }
    const [start, end, speed] = window;
    const first = Math.round(start * fps), last = Math.round(end * fps);
    if (first < cursor || start < 0 || last <= first || last > total || speed < 1) {
      throw new Error('pace 区间须按时间排序且互不重叠，倍速至少为 1');
    }
    for (const section of timeline.segments.filter(s => s.phases)) {
      const {single,cmpB} = section.phases;
      if (start < cmpB[1] - .00001 && end > single[0] + .00001) throw new Error('pace 区间与作品演示重叠');
    }
    while (cursor < first) frames.push(cursor++);
    const count = Math.max(1, Math.round((last-first)/speed));
    for (let i=0; i<count; i++) {
      const offset = count === 1 ? 0 : Math.round(i*(last-first-1)/(count-1));
      frames.push(first+offset);
    }
    edits.push({first,last,count});
    cursor = last;
  }
  while (cursor < total) frames.push(cursor++);
  function programTime(t) {
    let lost = 0;
    for (const {first,last,count} of edits) {
      const elapsed = Math.max(0, Math.min(last-first, t*fps-first));
      lost += elapsed * (1 - count/(last-first));
    }
    return t-lost/fps;
  }
  return {frames, programTime, duration:frames.length/fps};
}
module.exports = {planPacing};
