import test from 'node:test';
import assert from 'node:assert/strict';
import {slots} from '../scripts/probe-memory.mjs';
test('reserve RAM and adjust admission to observed cost',()=>{
  assert.equal(slots(2048,0),0);
  assert.equal(slots(3072,2),2);
  assert.equal(slots(3072,2,1024),1);
  assert.equal(slots(16000,13),2);
  assert.equal(slots(16000,15),0);
});
