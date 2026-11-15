import test from 'node:test';import assert from 'node:assert/strict';import {readFile} from 'node:fs/promises';import {createLiveHandler as sourceHandler} from '../supabase/functions/bruff-live/handler.js';
const createLiveHandler=process.env.BRUFF_TEST_BUNDLE?await(async()=>{const code=await readFile(process.env.BRUFF_TEST_BUNDLE,'utf8');return (await import('data:text/javascript;base64,'+Buffer.from(code.slice(0,code.lastIndexOf('Deno.serve('))).toString('base64'))).createLiveHandler})():sourceHandler;
const w='00000000-0000-4000-8000-000000000001',c='00000000-0000-4000-8000-000000000002',json=(v,status=200)=>new Response(JSON.stringify(v),{status});
function fixture(status){return createLiveHandler({url:'https://auth.test',anonKey:'fake',providerKey:'fake',fetcher:async(url)=>{if(url.endsWith('/auth/v1/user'))return json({id:'actor',email_confirmed_at:'yes'});return json({},status)}})}
const request=operation=>new Request('https://fake.test',{method:'POST',headers:{Authorization:'Bearer fake','Content-Type':'application/json'},body:JSON.stringify({workspace_id:w,creator_id:c,operation,conversation_id:'123'})});
test('database outages in startup reads are 503 retryable loading errors, not denied access or uncertain sends',async()=>{for(const operation of ['accounts','inbox','messages']){const r=await fixture(503)(request(operation)),body=await r.json();assert.equal(r.status,503);assert.equal(body.code,'READ_UNAVAILABLE');assert.equal(body.retryAfter,10);assert.equal(r.headers.get('Retry-After'),'10');assert.equal(body.error.includes('enviando'),false);assert.equal(body.error.includes('Se reintentará automáticamente'),true)}});
test('actual permission denial stays forbidden and cannot turn into a retryable loading state',async()=>{for(const operation of ['accounts','inbox','messages']){const r=await fixture(403)(request(operation)),body=await r.json();assert.equal(r.status,403);assert.equal(body.code,undefined)}});
test('a Supabase quota restriction in startup permission reads returns 402 without a retry directive',async()=>{
 for(const operation of ['accounts','inbox','messages']){
  const response=await fixture(402)(request(operation));
  assert.equal(response.status,402);
  assert.equal((await response.json()).code,'SERVICE_RESTRICTED');
  assert.equal(response.headers.get('Retry-After'),null);
 }
});
test('write authorization errors keep the existing fail-closed behavior',async()=>{for(const status of [402,503]){const r=await fixture(status)(request('send_message'));assert.equal(r.status,403);assert.equal((await r.json()).code,undefined);assert.equal(r.headers.get('Retry-After'),null)}});
test('authentication infrastructure outage is not mistaken for an invalid session or an executed send',async()=>{let downstream=0;const handler=createLiveHandler({url:'https://auth.test',anonKey:'fake',providerKey:'fake',fetcher:async url=>{if(url.endsWith('/auth/v1/user'))return new Response('unavailable',{status:503});downstream++;throw Error('must not run')}});for(const op of ['accounts','send_message']){const r=await handler(request(op)),body=await r.json();assert.equal(r.status,503);assert.equal(body.code,'AUTH_UNAVAILABLE');assert.equal(body.error.includes('enviando'),false)}assert.equal(downstream,0)});
test('Auth 402 stops before permission and provider calls without treating the session as expired',async()=>{
 const calls=[];
 const handler=createLiveHandler({url:'https://auth.test',anonKey:'fake',providerKey:'fake',fetcher:async url=>{
  calls.push(url);
  return new Response('private backend restriction details',{status:402});
 }});
 for(const operation of ['accounts','notification_heads','send_message']){
  const response=await handler(request(operation));
  assert.equal(response.status,402);
  assert.equal(response.headers.get('Retry-After'),null);
  const body=await response.json();
  assert.equal(body.code,'SERVICE_RESTRICTED');
  assert.ok(!JSON.stringify(body).includes('private backend'));
 }
 assert.deepEqual(calls,Array(3).fill('https://auth.test/auth/v1/user'));
});
test('explicit Auth denial stays a session error even when the upstream error body is plain text',async()=>{
 for(const status of [401,403]){
  let calls=0;
  const handler=createLiveHandler({url:'https://auth.test',anonKey:'fake',providerKey:'fake',fetcher:async url=>{
   assert.equal(url,'https://auth.test/auth/v1/user');calls++;
   return new Response('private backend denial details',{status});
  }});
  const response=await handler(request('accounts'));
  assert.equal(response.status,401);
  assert.equal(response.headers.get('Retry-After'),null);
  assert.deepEqual(await response.json(),{error:'Sesión no válida'});
  assert.equal(calls,1);
 }
});
