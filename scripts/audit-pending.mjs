import {request} from 'playwright-core';
import fs from 'node:fs';
const api=await request.newContext({storageState:process.env.CCET_STATE});
const origin='https://awsrestart.instructure.com';
async function list(path){
 let url=origin+path, rows=[]; const seen=new Set();
 while(url){
  if(new URL(url).origin!==origin || seen.has(url))throw Error('Invalid pagination');
  seen.add(url);
  const r=await api.get(url,{maxRedirects:0,timeout:30000});
  if(!r.ok())throw Error('Canvas HTTP '+r.status());
  rows.push(...await r.json());
  url=(r.headers().link||'').match(/<([^>]+)>;\s*rel="next"/)?.[1];
 }
 return rows;
}
try{
 const courses=(await list('/api/v1/users/self/courses?per_page=100&enrollment_state=active')).filter(c=>/aws\s*re\/?start/i.test(c.name+' '+c.course_code));
 if(courses.length!==1)throw Error('Active course not uniquely identified');
 const items=await list('/api/v1/courses/'+courses[0].id+'/assignments?per_page=100&include[]=submission');
 const result={course_id:courses[0].id};
 for(const type of ['kc','lab','activity']){
  const set=items.filter(a=>type==='kc'?/^KC\b/i.test(a.name):/vocareum/i.test(a.external_tool_tag_attributes?.url||'')&&new RegExp('-'+type+'\\b','i').test(a.name));
  if(!set.length||set.some(a=>!Object.hasOwn(a,'submission')))throw Error('Incomplete assignment inventory');
  result[type]={total:set.length,pending:set.filter(a=>type==='kc'?a.submission?.score!==100:!(a.submission?.score>0)).map(a=>({id:a.id,name:a.name}))};
  if(type==='lab') result[type].sagemaker_count=set.filter(a=>/^316-\[AI\]-Lab- Amazon SageMaker - Training a machine-learning model$/i.test(a.name)).length;
 }
 fs.writeFileSync(process.env.REPORT,JSON.stringify(result),{mode:0o600});
}finally{await api.dispose();}
