import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const mem = new Map<string,string>();
(globalThis as any).localStorage = { getItem:(k:string)=>mem.get(k)??null, setItem:(k:string,v:string)=>void mem.set(k,v), removeItem:(k:string)=>void mem.delete(k) };
const { PlannerJournal } = await import('../src/planner-journal');
const KEY='daily-work-planner-v1-pending-v2', D='2030-01-01';
const day=(dayNote:string,tasks:any[]=[])=>({dayNote,tasks});
class Server { version=1; writes=0; onWrite?:()=>void; constructor(public day:any){}
  async readDay(){return {day:structuredClone(this.day),version:this.version};}
  async writeDay(_d:string,d:any){this.day=structuredClone(d);this.version++;this.writes++;this.onWrite?.();return {day:structuredClone(d),version:this.version};} }
const make=(s:Server)=>new PlannerJournal(()=>{}, s as any);
beforeEach(()=>mem.clear());
test('many saves before the page adopts a new baseline do not conflict', async()=>{
  const s=new Server(day('')), j=make(s);
  for (const n of ['a','ab','x','xy','','z']) { j.enqueue(D,day(''),day(n)); await j.flush(); }
  assert.equal(s.day.dayNote,'z'); assert.equal(j.count(),0);
});
test('typing during a write is kept', async()=>{
  const s=new Server(day('')), j=make(s); const next=['q','r','s'];
  s.onWrite=()=>{const n=next.shift(); if(n!==undefined) j.enqueue(D,day(''),day(n));};
  j.enqueue(D,day(''),day('p')); await j.flush();
  assert.equal(s.day.dayNote,'s'); assert.equal(j.count(),0);
});
test('task added then deleted quickly stays deleted; other device work survives', async()=>{
  const s=new Server(day('')), j=make(s), t={id:'t1',title:'x'}, o={id:'o1',title:'other'};
  j.enqueue(D,day(''),day('',[t])); await j.flush();
  s.day.tasks.push(o); s.version++;
  j.enqueue(D,day(''),day('n',[t])); await j.flush();
  j.enqueue(D,day(''),day('n',[])); await j.flush();
  assert.deepEqual(s.day,day('n',[o]));
});
test('entry already stuck from the old version recovers', async()=>{
  mem.set(KEY,JSON.stringify({[D]:{base:day(''),local:day('AAA・BBB')}}));
  const s=new Server(day('AAA・')), j=make(s); await j.flush();
  assert.equal(s.day.dayNote,'AAA・BBB'); assert.equal(j.count(),0);
});
test('a real edit by another device is still a conflict and is not overwritten', async()=>{
  const s=new Server(day('')), j=make(s);
  j.enqueue(D,day(''),day('mine')); await j.flush();
  s.day.dayNote='theirs'; s.version++;
  j.enqueue(D,day(''),day('again')); await assert.rejects(j.flush());
  assert.equal(s.day.dayNote,'theirs'); assert.equal(j.count(),1);
});
