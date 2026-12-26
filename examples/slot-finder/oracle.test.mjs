import assert from 'node:assert/strict';
import {findFreeSlots} from './slots.mjs';

let seed=20261225;
const pick = n => (seed=(Math.imul(seed,1664525)+1013904223)>>>0) % n;
const pad = n => String(n).padStart(2,'0');
const fmt = m => pad(Math.floor(m/60))+':'+pad(m%60);
const span = (a,b) => ({start:fmt(a),end:fmt(b)});
for(let i=0;i<2000;i++){
  const start=pick(1440), end=start+1+pick(1440-start);
  const busy=[], taken=new Uint8Array(1440);
  const count=pick(16);
  for(let j=0;j<count;j++){
    const a=pick(1440),b=a+1+pick(1440-a);
    busy.push(span(a,b));
    taken.fill(1,a,b);
  }
  const min=pick(121), expected=[];
  for(let m=start;m<end;){
    if(taken[m]){m++;continue;}
    const a=m;
    while(m<end&&!taken[m])m++;
    if(m-a>=min)expected.push({...span(a,m),durationMinutes:m-a});
  }
  assert.deepEqual(findFreeSlots(span(start,end),busy,{minDurationMinutes:min}),expected,'case '+i);
}
console.log('2000 seeded minute-grid comparisons passed');
