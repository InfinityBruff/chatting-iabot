import assert from 'node:assert/strict';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {setImmediate as settlePromises} from 'node:timers/promises';
import {collectNotificationUpdates,startModelPolling} from '../src/notification-poll.js';
import {freshNotifications} from '../src/notification-state.js';
import {createReadScheduler} from '../src/live-read-scheduler.js';
import {scheduleLiveRead} from '../src/live-read-priority.js';

const MODELS=['model-a','model-b','model-c'];
const HEADS=['','purchases','tip'];
const SECOND=1000,MINUTE=60*SECOND,HOUR=60*MINUTE;
const ORIGIN=Date.UTC(2026,0,1);

function virtualClock(){
 let at=0,sequence=0;
 const timers=new Map();
 return {
  now:()=>at,
  schedule(callback,delay){
   assert.ok(Number.isFinite(delay)&&delay>=0,'invalid virtual timer');
   const id=++sequence;
   timers.set(id,{at:at+delay,callback});
   return id;
  },
  cancel:id=>timers.delete(id),
  async runBefore(end){
   assert.ok(end>=at);
   await settlePromises();
   for(let dispatched=0;timers.size;dispatched++){
    assert.ok(dispatched<10000,'virtual timer loop');
    const [id,next]=[...timers].sort((a,b)=>a[1].at-b[1].at||a[0]-b[0])[0];
    if(next.at>=end)break;
    at=next.at;
    timers.delete(id);
    next.callback();
    await settlePromises();
   }
   at=end;
  },
  get pending(){return timers.size},
 };
}

// Local fixture format and key. This signs only a wake-up hint, never a real
// OFMAPI webhook, and carries no user, conversation or purchase information.
const fixtureKey='notification-pilot-fixture-key';
const sign=body=>createHmac('sha256',fixtureKey).update(body).digest();

function fixtureProvider(clock,pageSize){
 const rows=new Map(MODELS.map(id=>[id,[]]));
 const headStarts=new Map(MODELS.map(id=>[id,[]]));
 const events=new Map();
 const limits=new Map();
 let headBatches=0,cursorReads=0;

 function page(model,type,offset){
  const matching=rows.get(model).filter(row=>type?row.type===type:row.type==='subscribed'||row.alsoInGeneral);
  const notifications=matching.slice(offset,offset+pageSize).map(({alsoInGeneral,...row})=>row);
  const next=offset+notifications.length;
  const hasMore=next<matching.length;
  return {notifications,hasMore,cursor:hasMore?`fixture-offset:${next}`:null};
 }

 return {
  emit({id,model,type,alsoInGeneral=false}){
   assert.ok(rows.has(model)&&['subscribed','purchases','tip'].includes(type));
   assert.ok(!events.has(id));
   events.set(id,{model,at:clock.now()});
   rows.get(model).unshift({id,type,alsoInGeneral,createdAt:new Date(ORIGIN+clock.now()).toISOString()});
   const body=JSON.stringify({model,at:clock.now()});
   return {body,signature:sign(body)};
  },
  passSignal(controller,{body,signature}){
   const expected=sign(body);
   if(signature.length!==expected.length||!timingSafeEqual(signature,expected))return false;
   const signal=JSON.parse(body);
   if(!rows.has(signal.model)||signal.at!==clock.now())return false;
   controller.signal(signal.model);
   return true;
  },
  limit(model,retryAfter){limits.set(model,retryAfter)},
  async requestHeads(model,{active}){
   assert.equal(active(),true);
   headBatches++;
   headStarts.get(model).push(clock.now());
   const retryAfter=limits.get(model);
   limits.delete(model);
   return {data:{heads:HEADS.map(type=>retryAfter&&type==='tip'?{type,error:{status:429,retryAfter}}:{type,data:page(model,type,0)})}};
  },
  async requestCursor(model,{type='',cursor},{active}){
   assert.equal(active(),true);
   const match=/^fixture-offset:([1-9]\d*)$/u.exec(cursor);
   assert.ok(match,'collector must use the returned fixture cursor');
   cursorReads++;
   return {data:page(model,type,Number(match[1]))};
  },
  totals(){return {edge:headBatches+cursorReads,headBatches,cursorReads,ofmapiReadsAssumingThreeHeads:3*headBatches+cursorReads}},
  events,headStarts,
 };
}

async function simulate({notificationEvents=false,pageSize=20,prepare=()=>{}}={}){
 const clock=virtualClock(),provider=fixtureProvider(clock,pageSize);
 const known=new Map(MODELS.map(id=>[id,new Set()]));
 const detections=new Map();
 let visible=true;
 const controller=startModelPolling({
  ids:MODELS,
  notificationEvents,
  visible:()=>visible,
  now:clock.now,
  schedule:clock.schedule,
  cancel:clock.cancel,
  async poll(model){
   const seen=known.get(model);
   const result=await collectNotificationUpdates({
    known:seen,
    baseline:ORIGIN-1,
    requestHeads:options=>provider.requestHeads(model,options),
    request:(params,options)=>provider.requestCursor(model,params,options),
   });
   for(const notice of freshNotifications(result.incoming,ORIGIN-1,seen)){
    assert.equal(provider.events.get(notice.id)?.model,model,'notice belongs to another model');
    assert.ok(!detections.has(notice.id),'duplicate detection');
    detections.set(notice.id,clock.now()-provider.events.get(notice.id).at);
   }
   for(const notice of result.incoming)seen.add(notice.id);
   return {retryAfter:result.retryAfter};
  },
 });
 if(notificationEvents)for(const id of MODELS)controller.setEventReady(id,true);

 const at=(seconds,callback)=>clock.schedule(callback,seconds*SECOND);
 const event=(seconds,id,model,type,{signal=notificationEvents,alsoInGeneral=false}={})=>at(seconds,()=>{
  const wake=provider.emit({id,model,type,alsoInGeneral});
  if(signal)assert.equal(provider.passSignal(controller,wake),true);
 });
 prepare({at,event,controller,provider,setVisible:value=>{visible=value}});
 try{await clock.runBefore(HOUR)}finally{controller.stop()}
 assert.equal(clock.pending,0,'polling leaves no scheduled tasks after stop');
 for(const id of provider.events.keys())assert.ok(detections.has(id),`missed notification ${id}`);
 for(const [model,starts] of provider.headStarts){
  for(let i=1;i<starts.length;i++)assert.ok(starts[i]-starts[i-1]>=20*SECOND,`${model} exceeded the twenty-second start rate`);
 }
 return {
  ...provider.totals(),
  events:provider.events.size,
  maxDetectionSeconds:Math.max(0,...detections.values())/SECOND,
  detections,starts:provider.headStarts,
 };
}

const sparse=({event})=>{
 for(const [column,model] of MODELS.entries()){
  event(37+column*9,`${model}-subscription`,model,'subscribed');
  event(728+column*7,`${model}-purchase`,model,'purchases',{alsoInGeneral:column===1});
  event(3013+column*11,`${model}-tip`,model,'tip');
 }
};

const burst=({event})=>{
 for(let i=0;i<19;i++)event(11+i/4,`burst-${i}`,MODELS[0],i%2?'tip':'purchases',{alsoInGeneral:i%6===0});
};

const channelLoss=({event,at,controller})=>{
 event(31,'unsignalled-before-loss',MODELS[0],'purchases',{signal:false});
 at(51,()=>controller.setEventReady(MODELS[0],false));
 event(57,'during-loss',MODELS[0],'tip',{signal:false});
 event(58,'second-model',MODELS[1],'subscribed');
 at(205,()=>controller.setEventReady(MODELS[0],true));
 event(211,'unsignalled-after-reconnect',MODELS[0],'subscribed',{signal:false});
};

const baselineQuiet=await simulate();
const eventQuiet=await simulate({notificationEvents:true});
assert.equal(baselineQuiet.headBatches,540);
assert.equal(eventQuiet.headBatches,90);
assert.equal(eventQuiet.cursorReads,0);

const baselineSparse=await simulate({prepare:sparse});
const eventSparse=await simulate({notificationEvents:true,prepare:sparse});
assert.equal(baselineSparse.events,9);
assert.equal(eventSparse.events,9);
assert.ok(eventSparse.edge<baselineSparse.edge);
assert.ok(eventSparse.maxDetectionSeconds<=20,'signalled sparse event was late');

const baselineBurst=await simulate({pageSize:4,prepare:burst});
const eventBurst=await simulate({notificationEvents:true,pageSize:4,prepare:burst});
assert.equal(eventBurst.events,19);
assert.ok(eventBurst.cursorReads>0,'burst exercises actual collector pagination');
assert.equal(eventBurst.cursorReads,baselineBurst.cursorReads);
assert.ok(eventBurst.edge<baselineBurst.edge);
assert.ok(eventBurst.maxDetectionSeconds<=20);
assert.deepEqual(eventBurst.starts.get(MODELS[0]).filter(at=>at<120*SECOND),[0,20*SECOND]);
for(const model of MODELS.slice(1))assert.deepEqual(eventBurst.starts.get(model).filter(at=>at<120*SECOND),[0]);

const lost=await simulate({notificationEvents:true,prepare:channelLoss});
assert.ok(lost.detections.get('unsignalled-before-loss')<=40*SECOND,'loss must return to ordinary reconciliation');
assert.ok(lost.detections.get('during-loss')<=20*SECOND);
assert.ok(lost.detections.get('unsignalled-after-reconnect')<=120*SECOND,'fallback must find missed signals');

const limited=await simulate({notificationEvents:true,prepare:({at,event,provider,controller})=>{
 provider.limit(MODELS[0],90);
 event(10,'rate-limited-tip',MODELS[0],'tip');
 at(12,()=>controller.refresh());
 event(14,'other-model-not-limited',MODELS[1],'subscribed');
}});
assert.ok(limited.starts.get(MODELS[0])[1]>=90*SECOND,'signal/focus bypassed Retry-After');
assert.ok(limited.detections.get('other-model-not-limited')<=20*SECOND,'limit crossed model scope');

const badSignature=await simulate({notificationEvents:true,prepare:({at,provider,controller})=>{
 at(22,()=>{
  const wake=provider.emit({id:'bad-signature-purchase',model:MODELS[0],type:'purchases'});
  wake.signature[0]^=1;
  assert.equal(provider.passSignal(controller,wake),false);
 });
}});
assert.equal(badSignature.detections.get('bad-signature-purchase'),98*SECOND);

const hidden=await simulate({notificationEvents:true,prepare:({at,event,setVisible,controller})=>{
 at(5,()=>setVisible(false));
 event(10,'hidden-purchase',MODELS[0],'purchases');
 at(90,()=>{setVisible(true);controller.refresh()});
}});
for(const starts of hidden.starts.values())assert.deepEqual(starts.filter(at=>at<90*SECOND),[0]);
assert.equal(hidden.detections.get('hidden-purchase'),80*SECOND);

async function compareWithChat(notificationEvents) {
 const clock = virtualClock();
 const scheduler = createReadScheduler({
  now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
  visible: () => true, maxConcurrent: 2, backgroundIdle: 4000, startupGrace: 1500,
 });
 const providerDelay = () => new Promise(resolve => clock.schedule(resolve, 75));
 let notificationReads = 0;
 const controller = startModelPolling({
  ids: MODELS, notificationEvents, now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
  poll: () => scheduleLiveRead(scheduler, 'notification_heads', async () => {
   notificationReads++;
   await providerDelay();
  }, {priority: 'background'}),
 });
 if (notificationEvents) for (const id of MODELS) controller.setEventReady(id, true);
 const chat = [];
 for (const moment of [5, 30000, 60000, 90000, 119000]) {
  clock.schedule(() => {
   if (notificationEvents) {
    for (const id of MODELS) for (let i = 0; i < 6; i++) controller.signal(id);
   }
  }, moment);
  clock.schedule(() => {
   const requested = clock.now();
   void scheduleLiveRead(scheduler, 'messages', async () => {
    const started = clock.now();
    await providerDelay();
    chat.push({queueMs: started - requested, totalMs: clock.now() - requested});
   }, {priority: 'conversation'});
  }, moment);
 }
 try {
  await clock.runBefore(120 * SECOND);
 } finally {
  controller.stop();
 }
 assert.equal(chat.length, 5);
 return {notificationReads, chat};
}

const baselineChat = await compareWithChat(false);
const eventsChat = await compareWithChat(true);
assert.ok(eventsChat.chat.every((read, index) => read.queueMs <= baselineChat.chat[index].queueMs));

function counters({detections,starts,...summary}){return summary}
console.log(JSON.stringify({
 measurement:'Deterministic one-hour simulation with three synthetic models and no network',
 quiet:{baseline:counters(baselineQuiet),events:counters(eventQuiet)},
 sparse:{baseline:counters(baselineSparse),events:counters(eventSparse)},
 burst:{baseline:counters(baselineBurst),events:counters(eventBurst)},
 channelLoss:counters(lost),
 retryAfter:counters(limited),
 invalidSignature:counters(badSignature),
 hiddenAndResume:counters(hidden),
 sharedChatScheduler:{baseline:baselineChat,events:eventsChat},
},null,2));
