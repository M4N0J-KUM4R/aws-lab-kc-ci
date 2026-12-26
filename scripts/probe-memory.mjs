import fs from 'node:fs';
import {setTimeout as pause} from 'node:timers/promises';
import {performance} from 'node:perf_hooks';

function read(path) {
  try { return fs.readFileSync(path,'utf8').trim(); } catch { return ''; }
}

function memory() {
  const info=read('/proc/meminfo');
  const total=Number(info.match(/MemTotal:\s+(\d+)/)?.[1])/1024;
  let free=Number(info.match(/MemAvailable:\s+(\d+)/)?.[1])/1024;
  if (!Number.isFinite(free)) throw Error('No Linux memory statistics');
  const limit=Number(read('/sys/fs/cgroup/memory.max'));
  if(limit>0 && Number.isFinite(limit)) free=Math.min(free,(limit-Number(read('/sys/fs/cgroup/memory.current')))/1048576);
  return {total:Math.round(total),free:Math.max(0,Math.floor(free))};
}

// Proportional resident memory avoids counting shared Chrome pages many times.
function treePss() {
  const ids=new Set([process.pid]);
  let kb=0;
  for(const pid of ids) {
    const dir='/proc/'+pid;
    kb+=Number(read(dir+'/smaps_rollup').match(/^Pss:\s+(\d+)/m)?.[1]||0);
    let tids;
    try { tids=fs.readdirSync(dir+'/task'); } catch { continue; }
    for(const tid of tids) {
      for(const child of read(dir+'/task/'+tid+'/children').split(/\s+/)) if(child) ids.add(Number(child));
    }
  }
  return Math.round(kb/1024);
}

export function slots(free,active,perLaunch=512) {
  return Math.max(0,Math.min(15-active,Math.floor((free-2048)/perLaunch)));
}

export async function probePool(items,worker) {
  const initial=memory();
  const stats={hostMiB:initial.total,startAvailableMiB:initial.free,minAvailableMiB:initial.free,
    baselinePssMiB:treePss(),peakPssMiB:0,maxActive:0,samples:0,admissions:[]};
  const results=[], running=new Set();
  let next=0, stalled, cost=512;
  const start=performance.now();
  while(next<items.length || running.size) {
    const {free}=memory();
    const pss=treePss();
    stats.samples++;
    stats.minAvailableMiB=Math.min(stats.minAvailableMiB,free);
    stats.peakPssMiB=Math.max(stats.peakPssMiB,pss);
    if(running.size>=3) cost=Math.max(cost,Math.ceil(1.25*(pss-stats.baselinePssMiB)/running.size));
    const count=Math.min(5,slots(free,running.size,cost),items.length-next);
    if(count) stats.admissions.push({ms:Math.round(performance.now()-start),count,freeMiB:free});
    for(let i=0;i<count;i++) {
      const idx=next++;
      const work=Promise.resolve().then(()=>worker(items[idx])).then(r=>{results[idx]=r;},
        ()=>{results[idx]={title:items[idx].title,result:'probe error'};}).finally(()=>running.delete(work));
      running.add(work);
    }
    stats.maxActive=Math.max(stats.maxActive,running.size);
    if(!running.size && next<items.length) {
      stalled??=performance.now();
      if(performance.now()-stalled>15000) throw Error('Insufficient memory for probe; no more launches');
    } else stalled=undefined;
    await pause(500);
  }
  return {results,stats};
}
