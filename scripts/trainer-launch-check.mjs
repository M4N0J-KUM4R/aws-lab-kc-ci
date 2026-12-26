// Launch-only diagnostic. No answer key, assessment interaction, or submissions.
import { probePool } from './probe-memory.mjs';
import { performance } from 'node:perf_hooks';
import { chromium, request } from 'playwright-core';
import { closeBrowser } from './browser.mjs';
import { welcomeLoaded, welcomeSignals } from './welcome-signals.mjs';
import { retryFailedLaunch } from './kc-retry.mjs';

const titles = ['Introduction to Programming', 'An Introduction to Linux', 'Linux Command Line',
  'Users and Groups', 'Editing Files', 'Working with the File System', 'Working with Files',
  'Managing File Permissions', 'Working with Commands', 'Managing Processes', 'Managing Services',
  'The Bash Shell', 'Bash Shell Scripts', 'Software Management', 'Managing Log Files'];
// Same order as titles; from the R58 Canvas verification, course 4723 only.
const r58Ids = [676299,676232,676306,676368,676271,676380,676377,676308,676375,676313,676316,676361,676241,676349,676311];
const origin = 'https://awsrestart.instructure.com';
const state = process.env.CCET_STATE;
const start = performance.now();
const secs = t => +((performance.now() - t) / 1000).toFixed(1);
const api = await request.newContext({storageState: state});
async function pages(path) {
  const rows = [], seen = new Set();
  let url = new URL(path, origin).href;
  while (url) {
    if (new URL(url).origin !== origin || seen.has(url)) throw Error('Unexpected pagination');
    seen.add(url);
    const r = await api.get(url, {maxRedirects: 0, timeout: 30000});
    if (!r.ok()) throw Error('Canvas course lookup: HTTP ' + r.status());
    rows.push(...await r.json());
    url = ((r.headers().link || '').match(/<([^>]+)>;\s*rel="next"/) || [])[1];
  }
  return rows;
}
let browser;
try {
  const courses = await pages('/api/v1/users/self/courses?per_page=100&enrollment_state=active');
  const activeR58 = process.env.LAUNCH_SCOPE === 'r58-active';
  if (activeR58 && process.env.ACCOUNT_ID !== 'r58_sameerparihar2005') throw Error('R58 only');
  const candidates = courses.filter(c => {
    if (activeR58) return String(c.id) === '4723';
    const name = [c.name, c.course_code].join(' ').replace(/[_-]/g,' ');
    return /\b(?:trainer|instructor)\b/i.test(name) && /\b(?:test|sandbox|practice)\b/i.test(name);
  });
  console.log(JSON.stringify({activeCourses:courses.length, matchedCourses:candidates.length}));
  if (candidates.length !== 1) throw Error('No unique matching active course; no items launched');
  const courseId = candidates[0].id;
  const assignments = await pages('/api/v1/courses/'+courseId+'/assignments?per_page=100&include[]=submission');
  // Use full Chrome for the launch-only probe, not the lightweight CDP renderer.
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  console.log(JSON.stringify({event:'probe-browser', version:browser.version()}));
  const ctx = await browser.newContext({storageState:state});
  const batchStart = performance.now();
  const single = process.env.LAUNCH_SAMPLE === 'one';
  let targets = titles.map((title,index)=>({title,index}));
  if (single) {
    if (!activeR58) throw Error('Single pending sample requires R58 scope');
    targets = targets.filter(({index})=>assignments.some(a=>a.id===r58Ids[index] && Object.hasOwn(a,'submission') && Number(a.submission?.score)!==100 && !a.locked_for_user)).slice(0,1);
    if (!targets.length) throw Error('No unlocked pending KC in the R58 diagnostic list');
  }
  const {results,stats} = await probePool(targets,async ({title,index}) => {
    const started = performance.now();
    const normalize = name => name.trim().replace(/^KC\s*[-–—]\s*/i,'').toLowerCase();
    const items = assignments.filter(a => /^KC\b/i.test(a.name) && (activeR58 ? a.id === r58Ids[index] : normalize(a.name) === normalize(title)));
    if (activeR58 && items.length===1 && !Object.hasOwn(items[0],'submission')) return {title,result:'submission status unavailable',attempts:0};
    if (activeR58 && items.length===1 && Number(items[0].submission?.score)===100) return {title,result:'already complete',attempts:0};
    if (items.length !== 1 || items[0].locked_for_user) return {title,result:items.length !== 1?'not uniquely present':'locked',attempts:0,seconds:secs(started)};
    let firstError, observed;
    for(let attempt=1;attempt<=2;attempt++){
      let main, popup;
      try {
        main = await ctx.newPage();
        await main.goto(origin+'/courses/'+courseId+'/assignments/'+items[0].id,{waitUntil:'domcontentloaded',timeout:30000});
        const btn = main.locator('[data-testid="lti-external-tool"]').contentFrame().getByRole('button',{name:/^Load .* in a new window$/i});
        [popup] = await Promise.all([
          main.waitForEvent('popup',{timeout:60000}).catch(()=>{throw Error('LTI popup did not open')}),
          btn.click({timeout:45000})
        ]);
        const until = performance.now()+40000;
        while(performance.now()<until){
          if(popup.isClosed()) throw Error('popup closed');
          if(/\/(?:login|signin)(?:\/|$)/i.test(new URL(popup.url()).pathname)) throw Error('sign-in required');
          const flags = await Promise.all(popup.frames().map(async f=>{
            try {
              // The body of a hidden child frame may report itself visible.
              for (let child=f;child.parentFrame();child=child.parentFrame()) {
                const el=await child.frameElement();
                try { if(!await el.isVisible()) return null; } finally { await el.dispose(); }
              }
              return await f.evaluate(welcomeSignals,title);
            } catch { return null; } // navigation can detach a frame mid-poll
          }));
          const evidence=flags.filter(Boolean);
          observed={frames:flags.length,visibleFrames:evidence.filter(s=>s.visible).length,
            signals:[...new Set(evidence.flatMap(s=>Object.keys(s).filter(k=>s[k] && k!=='visible')))].sort()};
          if(evidence.some(s=>s.visible && s.resumePrompt && !s.blocked))
            return {title,result:'resume prompt',observed,attempts:attempt,firstError,seconds:secs(started)};
          if(evidence.some(welcomeLoaded)) return {title,result:'loaded',observed,attempts:attempt,firstError,seconds:secs(started)};
          await new Promise(r=>setTimeout(r,850));
        }
        throw Error('SCORM content did not load');
      } catch(e) {
        const known=['SCORM content did not load','LTI popup did not open','sign-in required','popup closed'];
        const reason=known.includes(e.message)?e.message:e.name==='TimeoutError'?'launch control timed out':'launch navigation failed';
        if(!firstError) firstError=reason;
        if(!retryFailedLaunch([{error:reason}],attempt,2)) return {title,result:reason,firstError,observed,attempts:attempt,seconds:secs(started)};
      } finally { if(popup) await popup.close().catch(()=>{}); if(main) await main.close().catch(()=>{}); }
      await new Promise(r=>setTimeout(r,2000+Math.random()*3000));
    }
  });
  console.log(JSON.stringify({event:'memory',...stats}));
  console.log(JSON.stringify({courseId, batchSeconds:secs(batchStart), elapsedSeconds:secs(start), results}));
  if(results.some(r=>!['loaded','already complete'].includes(r.result))) process.exitCode=1;
} finally { if(browser) await closeBrowser(browser); await api.dispose(); }
