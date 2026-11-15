import test from 'node:test';import assert from 'node:assert/strict';import {startAccessReadPoll} from './access-read-poll.js';
const tick=()=>new Promise(r=>setImmediate(r));
function clock(){let at=0;const tasks=new Map();return {now:()=>at,schedule:(fn,ms)=>{tasks.set(fn,at+ms);return fn},cancel:fn=>tasks.delete(fn),advance:ms=>at+=ms,fire:async()=>{const task=[...tasks].sort((a,b)=>a[1]-b[1])[0];if(task){tasks.delete(task[0]);at=Math.max(at,task[1]);await task[0]()}},next:()=>[...tasks.values()][0],tasks}}
test('visible startup reads immediately, healthy refresh stays at five seconds',async()=>{const c=clock(),values=[];let reads=0;const p=startAccessReadPoll({...c,visible:()=>true,read:async()=>++reads,onValue:x=>values.push(x),onError:()=>assert.fail()});await tick();assert.deepEqual(values,[1]);assert.equal(c.next(),5000);await c.fire();assert.deepEqual(values,[1,2]);assert.equal(c.next(),10000);p.stop();assert.equal(c.tasks.size,0)});
test('hidden tabs send no permission polling and verify immediately when visible again',async()=>{const c=clock();let visible=false,reads=0;const p=startAccessReadPoll({...c,visible:()=>visible,read:async()=>++reads,onValue:()=>{},onError:()=>{}});await tick();assert.equal(reads,0);assert.equal(c.tasks.size,0);visible=true;p.resume();await tick();assert.equal(reads,1);visible=false;await c.fire();assert.equal(reads,1);assert.equal(c.tasks.size,0);visible=true;p.resume();await tick();assert.equal(reads,2);p.stop()});
test('temporary outage backs off and recovery restores normal polling without retrying writes',async()=>{const c=clock(),times=[];let failing=true;const p=startAccessReadPoll({...c,visible:()=>true,read:async()=>{times.push(c.now());if(failing)throw Object.assign(Error('unavailable'),{status:503});return 'ok'},onValue:()=>{},onError:()=>{}});await tick();assert.equal(c.next(),10000);await c.fire();assert.equal(c.next(),30000);await c.fire();assert.equal(c.next(),70000);await c.fire();assert.equal(c.next(),130000);failing=false;await c.fire();assert.equal(c.next(),135000);assert.deepEqual(times,[0,10000,30000,70000,130000]);p.stop()});
test('visibility cannot bypass Retry-After or start overlapping reads',async()=>{const c=clock();let reads=0,release;const p=startAccessReadPoll({...c,visible:()=>true,read:async()=>{reads++;if(reads===1)throw Object.assign(Error('limited'),{status:429,retryAfter:90});return new Promise(r=>release=r)},onValue:()=>{},onError:()=>{}});await tick();p.resume();p.resume();await tick();assert.equal(reads,1);assert.equal(c.next(),90000);const firing=c.fire();await tick();p.resume();assert.equal(reads,2);release('ok');await firing;await tick();p.stop()});
test('disposed pollers cannot publish late authorization data or errors',async()=>{for(const failure of [false,true]){const c=clock();let finish,callbacks=0;const p=startAccessReadPoll({...c,visible:()=>true,read:()=>new Promise((resolve,reject)=>finish=()=>failure?reject(Error('late')):resolve('private')),onValue:()=>callbacks++,onError:()=>callbacks++});p.stop();finish();await tick();assert.equal(callbacks,0);assert.equal(c.tasks.size,0)}});

test('quota restrictions pause permission polling even on focus and healthy polling resumes on recovery', async () => {
 const c = clock();
 let reads = 0;
 const failures = [];
 const poll = startAccessReadPoll({
  ...c, visible: () => true, onValue: () => {},
  onError: error => failures.push(error.status),
  read: async () => {
   reads++;
   if (reads === 1) throw Object.assign(new Error('restricted'), {status: 402});
   if (reads === 2) throw Object.assign(new Error('restricted'), {status: 402, retryAfter: 900});
  },
 });
 await tick();
 assert.deepEqual(failures, [402]);
 assert.equal(c.next(), 300000);
 c.advance(1000);
 poll.resume();
 assert.equal(reads, 1);
 await c.fire();
 assert.equal(c.next(), 1200000);
 poll.resume();
 assert.equal(reads, 2);
 await c.fire();
 assert.equal(reads, 3);
 assert.equal(c.next(), 1205000);
 poll.stop();
});
