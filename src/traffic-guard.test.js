const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { trafficGuard, retryNumber } = require('./traffic-guard');
const tick = () => new Promise(r => setImmediate(r));
const frame = (n, runId='one', sessionKey='a') => ({event:'chat', payload:{state:'status',runId,sessionKey,retry:{reason:'rate_limit',attempt:n+1}}});
test('limits only tracked runs after three retries; repeated and foreign events are safe', async () => {
  const calls=[]; const guard=trafficGuard(async (...args)=>{calls.push(args);return {aborted:true};});
  guard.track('a','one','sid');
  for(const f of [frame(3),frame(4,'other'),frame(5,'one','b'),frame(4),frame(4)]) guard.observe(f);
  await tick(); assert.deepEqual(calls,[['a','one','sid']]);
  assert.equal(guard.observe({event:'chat',payload:{state:'aborted',sessionKey:'a',runId:'one'}}),true);
  guard.observe(frame(5)); await tick(); assert.equal(calls.length,1);
});
test('agent and chat counters agree; ignore timeouts and unnumbered waits',()=>{
  const f={event:'agent',payload:{stream:'run_status',data:{phase:'retrying',reason:'rate_limit',retryAttempt:4}}};
  assert.equal(retryNumber(f),retryNumber(frame(4)));
  delete f.payload.data.retryAttempt;assert.equal(retryNumber(f),0);
  const e=frame(5);e.payload.retry.reason='timeout';assert.equal(retryNumber(e),0);
});
async function fixture(t,{slow=false}={}){
  const dataDir=fs.mkdtempSync(path.join(os.tmpdir(),'sd-abort-'));t.after(()=>fs.rmSync(dataDir,{force:true,recursive:true}));
  const api={events:[],ack:'ok',aborts:[], call:async(method,p)=>{
    if(method==='sessions.describe')return {sessionId:'sid'};
    if(method==='chat.send'){
      api.key=p.sessionKey;api.id=p.idempotencyKey;
      if(slow)return new Promise(resolve=>{api.sent=resolve;});
      return {runId:api.id};
    }
    if(method==='agent.wait')return {status:api.ack,runId:p.runId};
    return {};
  }, subscribe:async(key,fn)=>{api.notify=fn;return ()=>{};},abort:async(...args)=>{api.aborts.push(args);return {aborted:true};}};
  const sd=require('./stardive')({newBackend:api,dataDir});
  await sd.updateSettings({useMock:true,model:'test/fixture',mode:'guide'});
  const plan=sd.plan({instruction:'test'});
  for(let i=0;i<30&&!api.id;i++)await tick();
  assert.ok(api.id);return {sd,api,plan};
}
test('stop waits for matching terminal state, unverified stops block new work and allow recheck',async t=>{
  const {sd,api,plan}=await fixture(t);api.ack='timeout';
  const r=await sd.stop();assert.equal(r.verified,false);assert.equal(r.stopState,'unverified');
  assert.deepEqual(api.aborts,[[api.key,api.id,'sid']]);assert.equal((await plan).stopped,true);
  await assert.rejects(sd.plan({instruction:'another'}),/未确认/);
  api.ack='error';assert.equal((await sd.stop()).verified,true);assert.equal(sd.activity().stopState,'idle');
});
test('late chat.send receipt is cancelled with canonical run id, not a different session',async t=>{
  const {sd,api,plan}=await fixture(t,{slow:true});
  assert.equal((await sd.stop()).verified,false);await plan;
  api.sent({runId:'canonical'});await tick();
  assert.deepEqual(api.aborts,[[api.key,'canonical','sid']]);assert.equal(sd.activity().stopState,'idle');
});
test('StarDive ignores other runs, cancels on fourth rate-limit retry, then cools down',async t=>{
  const {sd,api,plan}=await fixture(t);
  api.notify(frame(5,'alien',api.key)); api.notify(frame(3,api.id,api.key));
  assert.equal(api.aborts.length,0);api.notify(frame(4,api.id,api.key));
  await plan;await tick();assert.equal(api.aborts.length,1);assert.ok(sd.activity().cooldownUntil>Date.now());
  await assert.rejects(sd.plan({instruction:'next'}),/冷却/);
});
test('fast planner 429: no second submission to Gateway',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-fast-'));
  const old=process.env;process.env={...old,GOOGLE_CLOUD_PROJECT:'offline',GOOGLE_APPLICATION_CREDENTIALS:path.join(dir,'fake.json')};
  t.after(()=>{process.env=old;fs.rmSync(dir,{force:true,recursive:true});});
  fs.writeFileSync(process.env.GOOGLE_APPLICATION_CREDENTIALS,JSON.stringify({type:'authorized_user'}));
  let gateway=0, attempts=0;
  t.mock.method(globalThis,'fetch',async url=>{
    if(String(url).includes('oauth2.googleapis.com'))return Response.json({access_token:'fake',expires_in:300});
    if(String(url).includes('aiplatform.googleapis.com')){attempts++;return new Response('',{status:429});}
    throw Error('offline');
  });
  const sd=require('./stardive')({dataDir:dir,newBackend:{call(){gateway++;throw Error('offline');}}});
  await sd.updateSettings({useMock:true,model:'auto',mode:'guide'});
  await sd.plan({instruction:'test'});
  assert.equal(attempts,1);assert.equal(gateway,0);assert.ok(sd.activity().cooldownUntil>Date.now());
});
test('new backend handles chat.status even without active UI; terminal carries rate_limit',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'studio-gw-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.mkdirSync(path.join(dir,'connector')); const file=path.join(dir,'connector/gw-new.mjs');
  fs.writeFileSync(file,`export const listeners=[],aborts=[];export const createNewGateway=()=>({connect:async()=>({}),on:fn=>listeners.push(fn),call:async(m,p)=>{if(m==='chat.abort'){aborts.push(p);return {aborted:true}}return {runId:p.idempotencyKey}}})`);
  const b=require('./backend-new')({runtimeDir:dir}),g=await import(file);
  await b.send({key:'a',message:'fixture',submissionId:'one',sessionId:'sid'});
  g.listeners.forEach(fn=>fn(frame(4)));await tick();assert.deepEqual(g.aborts,[{sessionKey:'a',runId:'one',sessionId:'sid',userInitiated:true}]);
  const out=[];await b.subscribe('a',o=>out.push(o),true);
  const f={event:'chat',payload:{sessionKey:'a',runId:'one',state:'aborted'}};
  g.listeners.forEach(fn=>fn(f));assert.equal(out.at(-1).payload.errorKind,'rate_limit');
});
