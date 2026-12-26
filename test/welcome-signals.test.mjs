import test from 'node:test';
import assert from 'node:assert/strict';
import { welcomeLoaded } from '../scripts/welcome-signals.mjs';
test('visible KC welcome with changed frame name needs no click',()=>{
 assert.equal(welcomeLoaded({visible:true,kcLabel:true,startControl:true}),true);
 assert.equal(welcomeLoaded({visible:true,courseTitle:true,startInstruction:true}),true);
});
test('shell, hidden content, errors and question slides are not welcome evidence',()=>{
 for(const s of [{visible:true,courseTitle:true},{visible:true,startControl:true},{visible:false,kcLabel:true,startControl:true},
 {visible:true,kcLabel:true,startControl:true,blocked:true},{visible:true,courseTitle:true,startInstruction:true,question:true}])
   assert.ok(!welcomeLoaded(s));
});
