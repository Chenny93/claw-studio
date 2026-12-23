const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const gt=require('./genteam'),{operate,commanders,routes}=require('../skills/genteam/scripts/board.cjs');
const client={models:async()=>({models:Object.values(routes).map(([id])=>({id,levels:['medium','high','low']}))}),call:async()=>({skills:[{name:'genteam',eligible:true}]})};
const body=()=>({create:true,team:'astra',submissionId:'cs-'+require('crypto').randomUUID(),message:'Hello'});
test('Opt-in routing: exact models, no fallback, stable prefix and ordinary requests unchanged',async()=>{
 const x=body();const a=await gt.prepare(client,x);assert.equal(x.model,commanders.astra);assert.equal(x.thinkingLevel,'medium');assert.equal(a.roles.length,8);
 const msg=gt.wrap(x.message,a,{modelProvider:'requesty',model:'openai/gpt-6.3-astra'},x.submissionId);assert.equal(gt.clean(msg),'Hello');assert.equal(gt.wrap('hello',undefined),'hello');assert.throws(()=>gt.wrap('wrong',a,{},x.submissionId));
 for(const change of [{team:'invalid'},{message:'/goal start demo'},{model:'wrong'}])await assert.rejects(gt.prepare(client,{...body(),...change}));
 await assert.rejects(gt.prepare({...client,models:async()=>({models:[]})},body()));await assert.rejects(gt.prepare({...client,call:async()=>({skills:[]})},body()));
});
function board(t,level='L3'){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'gt-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const id=body().submissionId;
 const act=(op,...args)=>operate([op,id,...args],dir);act('init',level,commanders.helium,'tests pass');return act;
}
test('No self review, no duplicate reservations, real acceptance conditions',t=>{const a=board(t);const x=a('reserve','architect',25000,'optimize');assert.equal(x.spawn.thinking,'high');assert.equal(x.spawn.context,'isolated');assert.throws(()=>a('reserve','scout',4000,'scan'));a('finish',1,16000,'pass','diff');assert.throws(()=>a('accept',0,1,1,'tests'));assert.equal(a('reserve','reviewer',10000,'review').spawn.model,routes.carbon[0]);a('finish',2,5000,'pass','checked');assert.throws(()=>a('accept',1,1,1,'bad'));assert.throws(()=>a('accept',0,1,2,'bad'));assert.equal(a('accept',0,2,2,'two passes').status,'accepted');assert.throws(()=>a('reserve','writer',1,'no'));});
test('Initial attempt plus two retries, and hard count/ledger limits',t=>{const a=board(t,'L2');assert.throws(()=>a('reserve','scout',120001,'too costly'));for(let i=1;i<=3;i++){a('reserve','scout',15000,'work');a('finish',i,123,'revise','incomplete')}assert.throws(()=>a('reserve','scout',1,'fourth'));a('reserve','architect',30000,'escalate');a('finish',4,900,'pass','fixed');assert.throws(()=>a('reserve','writer',5,'fifth'));});
test('Unknown cost pauses; no admission on missing proof',t=>{const a=board(t);a('reserve','builder',8000,'work');assert.equal(a('finish',1,'unknown','pass','not metered').status,'paused');assert.throws(()=>a('reserve','writer',5000,'more'));assert.throws(()=>a('accept',0,1,1,'test'));});
test('Stop uses one exact existing hidden child run only',async()=>{let calls=0;const q={key:'agent:main:subagent:example',sessionId:'a',runId:'r'};const b={call:async()=>({sessionId:'a',activeRunIds:['r']}),abort:async(...p)=>{assert.deepEqual(p,[q.key,'r','a']);calls++;}};await assert.rejects(gt.stop(b,{...q,runId:'old'}));await gt.stop(b,q);assert.equal(calls,1)});
