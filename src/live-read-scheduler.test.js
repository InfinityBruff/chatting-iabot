import test from 'node:test';import assert from 'node:assert/strict';import {createReadScheduler,secondaryReads,foregroundReads} from './live-read-scheduler.js';
import {createPageLoader} from './page-loader.js';
function fixture(){let at=0;const tasks=new Map();return {now:()=>at,tasks,schedule:(fn,ms)=>{tasks.set(fn,at+ms);return fn},cancel:fn=>tasks.delete(fn),flush:async()=>{const sorted=[...tasks].sort((a,b)=>a[1]-b[1]);if(!sorted.length)return;const [fn,due]=sorted[0];tasks.delete(fn);at=Math.max(at,due);await fn()},advance:ms=>at+=ms}}
test('chat takes priority over queued secondary reads',async()=>{const c=fixture(),s=createReadScheduler(c),calls=[];const secondary=s.secondary(async()=>calls.push('secondary'));await s.primary(async()=>calls.push('chat'));assert.deepEqual(calls,['chat']);await c.flush();await secondary;assert.deepEqual(calls,['chat','secondary'])});
test('reads never overlap and pending chat goes before the next background read',async()=>{const c=fixture(),s=createReadScheduler(c),calls=[];let release;const gate=new Promise(r=>release=r);const a=s.secondary(async()=>{calls.push('background-start');await gate;calls.push('background-end')});const first=c.flush();await Promise.resolve();const b=s.secondary(async()=>calls.push('background-next')),p=s.primary(async()=>calls.push('chat'));assert.deepEqual(calls,['background-start']);release();await first;await a;await c.flush();await p;await c.flush();await b;assert.deepEqual(calls,['background-start','background-end','chat','background-next'])});
test('canceled model reads never invoke a request and writes never enter this scheduler',async()=>{const c=fixture(),s=createReadScheduler(c);let active=true,ran=false;const p=s.secondary(async()=>{ran=true},()=>active);const rejected=assert.rejects(p,{name:'AbortError'});active=false;await c.flush();await rejected;assert.equal(ran,false);for(const op of ['send_message','like_message','native_activate'])assert.equal(secondaryReads.has(op),false)});
test('failed chat reads release the secondary queue without retries',async()=>{const c=fixture(),s=createReadScheduler(c);let count=0;const b=s.secondary(async()=>count++);await assert.rejects(s.primary(async()=>{throw Error('offline')}),/offline/);await c.flush();await b;assert.equal(count,1)});
test('background spacing does not impose its long delay on queued chat reads',async()=>{const c=fixture(),s=createReadScheduler(c),calls=[];const a=s.secondary(async()=>calls.push(c.now()));await c.flush();await a;const b=s.secondary(async()=>calls.push(c.now())),p=s.primary(async()=>calls.push(c.now()));await c.flush();await p;assert.equal(calls[1]-calls[0],200);await c.flush();await b;assert.equal(calls[2]-calls[0],2500)});
test('quotas reserve capacity for chat and shared Retry-After is honored',async()=>{const c=fixture(),s=createReadScheduler(c);s.observeQuota({limit:60,remaining:3,window:60,reset:60});let ran=false;const b=s.secondary(async()=>{ran=true});assert.ok([...c.tasks.values()].every(due=>due>=60000));assert.equal(await s.primary(async()=>42),42);s.block(20);await assert.rejects(s.primary(async()=>0),e=>e.status===429&&e.retryAfter===20);await c.flush();await b;assert.equal(c.now(),60000);assert.equal(ran,true)});
test('hidden sessions keep their reads queued until visible',async()=>{const c=fixture();let visible=false,calls=0;const s=createReadScheduler({...c,visible:()=>visible}),pending=s.primary(async()=>calls++);await c.flush();assert.equal(calls,0);visible=true;await c.flush();await pending;assert.equal(calls,1)});
test('opening a fan overtakes queued pagination and polling without overlapping reads',async()=>{const c=fixture(),s=createReadScheduler(c),calls=[];let release;const first=s.primary(()=>new Promise(resolve=>{release=resolve}));const polling=s.primary(async()=>calls.push('poll'),undefined,'refresh'),page=s.primary(async()=>calls.push('page'),undefined,'pagination'),fan=s.primary(async()=>calls.push('fan'));release();await first;await c.flush();await fan;await c.flush();await page;await c.flush();await polling;assert.deepEqual(calls,['fan','page','poll'])});
test('startup and recent conversation activity defer background requests without delaying a fan',async()=>{const c=fixture(),s=createReadScheduler({...c,startupGrace:1500,backgroundIdle:4000}),calls=[];const b=s.secondary(async()=>calls.push(['background',c.now()]));assert.equal([...c.tasks.values()][0],1500);await s.primary(async()=>calls.push(['fan',c.now()]));assert.equal([...c.tasks.values()][0],4000);await c.flush();await b;assert.deepEqual(calls,[['fan',0],['background',4000]])});
test('a slow background profile leaves the second slot available for a newly opened fan',async()=>{const c=fixture(),s=createReadScheduler({...c,maxConcurrent:2}),calls=[];let release;const bg=s.secondary(()=>new Promise(resolve=>{calls.push('profile');release=resolve}));const starting=c.flush();await Promise.resolve();const fan=s.primary(async()=>calls.push('fan'));await c.flush();await fan;assert.deepEqual(calls,['profile','fan']);let nextStarted=false;const next=s.secondary(async()=>{nextStarted=true});assert.equal(nextStarted,false);release();await starting;await bg;await c.flush();await next;assert.equal(nextStarted,true)});
test('cold inbox and selected conversation may overlap, but a third read must wait',async()=>{const c=fixture(),s=createReadScheduler({...c,maxConcurrent:2});let active=0,peak=0;const releases=[];const hold=()=>new Promise(resolve=>{active++;peak=Math.max(peak,active);releases.push(()=>{active--;resolve()})});const one=s.primary(hold);const two=s.primary(hold);const second=c.flush();await Promise.resolve();let thirdStarted=false;const three=s.primary(async()=>{thirdStarted=true;peak=Math.max(peak,++active);active--});assert.equal(active,2);assert.equal(thirdStarted,false);releases[0]();await one;await c.flush();await three;assert.equal(thirdStarted,true);releases[1]();await second;await two;assert.equal(peak,2)});
test('conversation opening and explicit history precede sidebar pagination; read-ahead cannot delay startup inbox',async()=>{const c=fixture(),s=createReadScheduler(c),calls=[];let release;const occupied=s.primary(()=>new Promise(r=>release=r));const prepare=s.primary(async()=>calls.push('prepare'),undefined,'history-prepare'),inbox=s.primary(async()=>calls.push('inbox'),undefined,'interactive'),page=s.primary(async()=>calls.push('sidebar-page'),undefined,'pagination'),history=s.primary(async()=>calls.push('history'),undefined,'history'),opening=s.primary(async()=>calls.push('conversation'),undefined,'conversation');release();await occupied;for(let i=0;i<5;i++)await c.flush();await Promise.all([prepare,inbox,page,history,opening]);assert.deepEqual(calls,['conversation','inbox','history','sidebar-page','prepare'])});

test('requested scroll preserves profile priority and yields to supplemental fan reads after two turns', async () => {
 const clock=fixture(), scheduler=createReadScheduler({...clock,maxConcurrent:2}), starts=[];
 let release;
 const occupied=scheduler.primary(()=>new Promise(resolve=>{release=resolve}),undefined,'conversation');
 const read=(label,priority)=>scheduler.primary(async()=>starts.push([label,clock.now()]),undefined,priority);
 const pending=[read('spend','fan-visible'),read('other fan detail','fan-visible'),read('inbox scroll','scroll-page'),read('history','history'),read('profile','fan-profile'),read('another scroll','scroll-page'),read('initial fill','pagination'),read('new conversation','conversation')];
 for(let index=0;index<pending.length;index++)await clock.flush();
 await Promise.all(pending);
 assert.deepEqual(starts,[['new conversation',200],['profile',400],['history',600],['inbox scroll',800],['spend',1000],['another scroll',1200],['other fan detail',1400],['initial fill',1600]]);
 release();await occupied;
});

test('vault reads get interactive capacity while audience scans remain background and mutations bypass both',async()=>{for(const op of ['vault_media','vault_categories'])assert.equal(foregroundReads.has(op),true);for(const op of ['collections','collection_fans','collection_detail'])assert.equal(secondaryReads.has(op),true);for(const op of ['upload','prepare_send','send_message','like_message','native_activate','native_cancel','collection_add']){assert.equal(secondaryReads.has(op),false);assert.equal(foregroundReads.has(op),false)}const c=fixture(),scheduler=createReadScheduler(c),order=[];const scan=scheduler.secondary(async()=>order.push('audience'));await scheduler.primary(async()=>order.push('vault'));await c.flush();await scan;assert.deepEqual(order,['vault','audience'])});

const financialReads=['earnings','monthly','balances','transactions'];
const scheduleRead=(scheduler,operation,run,active)=>secondaryReads.has(operation)?scheduler.secondary(run,active):foregroundReads.has(operation)?scheduler.primary(run,active,'conversation'):run();
test('chat opening overtakes queued financial reads and their starts retain background spacing',async()=>{
 const clock=fixture(),scheduler=createReadScheduler(clock),starts=[];
 const reports=financialReads.map(operation=>scheduleRead(scheduler,operation,async()=>starts.push([operation,clock.now()])));
 await scheduleRead(scheduler,'messages',async()=>starts.push(['messages',clock.now()]));
 assert.deepEqual(starts,[['messages',0]]);
 for(let i=0;i<financialReads.length;i++)await clock.flush();await Promise.all(reports);
 assert.deepEqual(starts.map(([operation])=>operation),['messages',...financialReads]);
 assert.ok(starts.slice(2).every(([,at],index)=>at-starts[index+1][1]>=2500));
});
test('leaving the analytics view invalidates page-loader callbacks before queued provider reads start',async()=>{
 const clock=fixture(),scheduler=createReadScheduler(clock),calls=[],written=[];
 const loaders=financialReads.map(operation=>createPageLoader({...clock,read:(_cursor,_background,active)=>scheduleRead(scheduler,operation,async()=>{calls.push(operation);return {data:{report:operation}}},active),write:value=>written.push(value)}));
 for(const loader of loaders)loader.start();for(const loader of loaders)loader.stop();
 await clock.flush();await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(calls,[]);assert.deepEqual(written,[]);assert.ok(loaders.every(loader=>loader.getSnapshot().result===null));
});
test('an analytics request already in flight can finish while chat opens and its abandoned result stays discarded',async()=>{
 const clock=fixture(),scheduler=createReadScheduler({...clock,maxConcurrent:2}),calls=[],written=[];let finishReport,receivedSignal;
 const loader=createPageLoader({...clock,read:(_cursor,_background,active,_start,_preparing,signal)=>{receivedSignal=signal;return scheduleRead(scheduler,'earnings',()=>new Promise(resolve=>{calls.push('earnings started');finishReport=()=>{calls.push('earnings completed');resolve({data:{report:'finished'}})} }),active)},write:value=>written.push(value)});
 loader.start();const report=clock.flush();await Promise.resolve();assert.deepEqual(calls,['earnings started']);loader.stop();
 const chat=scheduleRead(scheduler,'messages',async()=>calls.push('chat opened'));await clock.flush();await chat;
 assert.deepEqual(calls,['earnings started','chat opened']);assert.equal(receivedSignal,undefined);
 finishReport();await report;await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(calls,['earnings started','chat opened','earnings completed']);assert.deepEqual(written,[]);assert.equal(loader.getSnapshot().result,null);
});
test('financial read classification never routes writes through a blocked or hidden read queue',async()=>{
 const clock=fixture(),scheduler=createReadScheduler({...clock,visible:()=>false}),calls=[];scheduler.block(3600);
 const writes=['send_message','prepare_send','upload','like_message','native_activate','native_cancel','collection_create','collection_rename','collection_add','collection_remove'];
 for(const operation of writes){assert.equal(secondaryReads.has(operation),false);assert.equal(foregroundReads.has(operation),false);await scheduleRead(scheduler,operation,async()=>calls.push(operation))}
 assert.deepEqual(calls,writes);assert.equal(clock.tasks.size,0);
});
test('selected record reads overtake bulk secondary work but retain startup idle spacing and quota reservations',async()=>{
 const clock=fixture(),scheduler=createReadScheduler({...clock,backgroundIdle:4000,startupGrace:1500}),order=[];
 const bulk=scheduler.secondary(async()=>order.push(['bulk',clock.now()]));const selected=scheduler.secondary(async()=>order.push(['selected',clock.now()]),undefined,'selected');
 await scheduler.primary(async()=>order.push(['conversation',clock.now()]),undefined,'conversation');
 await clock.flush();await selected;await clock.flush();await bulk;assert.deepEqual(order,[['conversation',0],['selected',4000],['bulk',6500]]);
 const reserved=fixture(),limited=createReadScheduler(reserved);limited.observeQuota({limit:60,remaining:3,window:60,reset:60});let ran=false;const pending=limited.secondary(async()=>{ran=true},undefined,'selected');assert.equal(ran,false);await reserved.flush();await pending;assert.equal(reserved.now(),60000);
});
