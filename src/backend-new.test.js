const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const create = require('./backend-new');

test('OpenClaw transport: setup, stable retry, queue custody, exact abort and shared streams', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(),'cs-adapter-'));
  t.after(()=>fs.rmSync(runtimeDir,{force:true,recursive:true}));
  fs.mkdirSync(path.join(runtimeDir,'connector'));
  const file = path.join(runtimeDir,'connector/gw-new.mjs');
  fs.writeFileSync(file,`export const calls=[],listeners=[],caps=['chat-input-custody-v1'];
    export function createNewGateway(){return {
      connect:async()=>({features:{capabilities:caps}}),on:f=>listeners.push(f),
      call:async(method,p)=>{calls.push({method,p});
        if(method==='sessions.create')return {key:p.key,sessionId:'sid',entry:{spawnedCwd:p.cwd}};
        if(method==='sessions.describe')return {sessionId:'sid',modelProvider:'example',model:'one'};
        if(method==='models.list')return {models:[{provider:'example',id:'one'},{provider:'example',id:'two',input:['text']}]};
        if(method==='chat.history')return {sessionId:'sid',messages:[{role:'user',content:'test',__openclaw:{id:'msg1'}}],olderCursor:'older',deltaCursor:'next',pendingInputs:{queuedCount:2},inputReceipts:[{runId:'in',state:'pending'}]};
        return {runId:p.idempotencyKey};}
    }}`);
  const {calls,listeners,caps}=await import(require('node:url').pathToFileURL(file).href);
  const b=create({runtimeDir}),key='agent:main:chat-test',sessionId='sid',submissionId='cs-0123456789abcdef';
  await b.prepare({key,create:true,workspace:runtimeDir,model:'example/one',submissionId});
  assert.equal(calls[0].p.model,'example/one');assert.equal(calls[0].p.cwd,runtimeDir);
  await assert.rejects(b.prepare({key,model:'example/two'}));await assert.rejects(b.prepare({key,sessionId:'stale'}));
  const body={key,sessionId,submissionId,message:'test',followup:true};
  await b.send(body);await b.send(body);
  assert.deepEqual(calls.at(-1),calls.at(-2));
  assert.deepEqual(calls.at(-1).p,{sessionKey:key,expectedSessionId:sessionId,idempotencyKey:submissionId,message:'test',queueMode:'followup'});
  const goal={...body,followup:false,message:'/goal start verify results',goalAt:Date.now()};
  await b.send(goal);assert.equal(calls.at(-1).p.message,'verify results');
  assert.deepEqual(calls.at(-1).p.intent,{kind:'session-goal-start',version:1,issuedAtMs:goal.goalAt});
  await assert.rejects(b.send({...goal,followup:true}));
  caps.length=0;await assert.rejects(b.send(body));
  await assert.rejects(b.abort(key,undefined,sessionId));await b.abort(key,'run1',sessionId);
  assert.deepEqual(calls.at(-1).p,{sessionKey:key,sessionId,runId:'run1',userInitiated:true});
  const page=await b.history(key,'cursor',['in']);assert.equal(page.rows[0].id,'msg1');assert.equal(page.queued,2);assert.equal(page.receipts[0].state,'pending');
  assert.deepEqual(calls.at(-1).p.inputRunIds,['in']);assert.equal(calls.at(-1).p.cursor,'cursor');
  assert.deepEqual((await b.models()).models.map(m=>m.vision),[null,false]);
  const text=[];for(const k of ['',key,key])await b.subscribe(k,m=>text.push(m.payload.message.content[0].text));
  for(const part of ['a','b']){const f={event:'chat',payload:{sessionKey:key,runId:'r',state:'delta',deltaText:part}};listeners.forEach(fn=>fn(f));}
  assert.deepEqual(text,['a','a','ab','ab']);
  const thin=[];await b.subscribe(key,x=>thin.push(x),true);
  for(const state of ['delta','delta','delta','final']){
    const event={event:'chat',payload:{sessionKey:key,runId:'test',state,deltaText:'content'}};
    listeners.forEach(fn=>fn(event));
  }
  assert.deepEqual(thin.map(x=>x.payload.state),['delta','final']);
  assert(!JSON.stringify(thin).includes('content'));
  assert.equal(text.at(-1),'content'.repeat(4));
  listeners.at(-1)({event:'progressCard.changed',payload:{sessionKey:key}});
  assert.equal(thin.at(-1).event,'workbench.changed');
});

test('Phase 2: scoped controls, read-back, reset, validation and budget provenance',async t=>{
  const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'cs-controls-'));
  t.after(()=>fs.rmSync(runtimeDir,{force:true,recursive:true}));
  const file=path.join(runtimeDir,'connector','gw-new.mjs');fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file,`export const changes=[],s={key:'agent:main:test',sessionId:'sid',modelProvider:'test',model:'one',thinkingLevels:[{id:'off'},{id:'high'}],thinkingDefault:'off',sessionModelRevision:'rev',contextBudgetStatus:{sessionId:'sid',model:'one',estimatedPromptTokens:300,remainingPromptBudgetTokens:600,effectiveReserveTokens:100,contextTokenBudget:1000},estimatedCostUsd:0};
  export const createNewGateway=()=>({call:async(method,p)=>{
    if(method==='models.list')return {models:[{provider:'test',id:'one',supportsFastMode:true,contextWindows:[{id:'1m'}],thinkingLevels:s.thinkingLevels}]};
    if(method==='sessions.describe')return s;
    if(method==='sessions.patch'){changes.push(p);if(!s.ignore)Object.assign(s,p);return {ok:true};}
    throw Error('unexpected method '+method);
  }});`);
  const {s,changes}=await import(require('node:url').pathToFileURL(file).href);
  const b=create({runtimeDir}),q={key:s.key,sessionId:s.sessionId,revision:'rev',model:'test/one',field:'thinkingLevel',value:'high'};
  for(const patch of [{field:'model'},{sessionId:'wrong'},{revision:'wrong'},{value:'persistent'},{field:'contextWindow',value:'other'}])await assert.rejects(b.tune({...q,...patch}));
  s.hasActiveRun=true;await assert.rejects(b.tune(q));s.hasActiveRun=false;assert.equal(changes.length,0);
  const result=await b.tune(q);assert.equal(result.controls.thinkingLevel,'high');assert.equal(result.controls.budget.remaining,600);assert.equal(result.controls.estimatedCostUsd,0);
  assert.deepEqual(changes[0],{key:q.key,expectedSessionId:'sid',thinkingLevel:'high'});
  s.contextBudgetStatus.model='different';assert.equal((await b.tune({...q,value:null})).controls.budget,null);
  for(const [field,value] of [['fastMode',true],['contextWindow','1m'],['reasoningLevel','off']])assert.equal((await b.tune({...q,field,value})).controls[field],value);
  s.ignore=true;await assert.rejects(b.tune(q));
});

test('Phase 3: fork anchors, stale-session rejection and exact process identity',async t=>{
  const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'cs-desk-'));
  t.after(()=>fs.rmSync(runtimeDir,{force:true,recursive:true}));
  const file=path.join(runtimeDir,'connector','gw-new.mjs');fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file,`export const calls=[],s={key:'test',sessionId:'sid',hasActiveRun:false},proc={processId:'p',instanceId:'i',canStop:true,tail:'not part of summary'};
  export const createNewGateway=()=>({call:async(method,p)=>{
    calls.push({method,p});
    if(method==='sessions.describe')return s;
    if(method==='sessions.fork')return {sessionKey:'child',editorText:'draft'};
    if(method==='sessions.processes.list')return {sessionId:'sid',processes:[proc]};
    if(method==='sessions.processes.stop')return {ok:true};
    if(method==='progressCard.get')return {card:{steps:[{step:'one',status:'completed'}]}};
    if(method==='sessions.groups.list')return {groups:[{name:'sample'}]};
    throw Error('unexpected method '+method);
  }});`);
  const {s,proc,calls}=await import(require('node:url').pathToFileURL(file).href);
  const b=create({runtimeDir}),q={key:'test',sessionId:'sid',action:'fork',entryId:'anchor'};
  const w=await b.workbench(q.key);assert.equal(w.processes[0].tail,undefined);assert.deepEqual(w.groups,['sample']);
  await assert.rejects(b.workAction({...q,sessionId:'wrong'}));s.hasActiveRun=true;await assert.rejects(b.workAction(q));s.hasActiveRun=false;
  assert.equal((await b.workAction(q)).key,'child');assert.deepEqual(calls.at(-1).p,{sessionKey:'test',entryId:'anchor'});
  const stop={...q,action:'stopProcess',processId:'p',instanceId:'i'};
  proc.instanceId='replaced';await assert.rejects(b.workAction(stop));proc.instanceId='i';proc.canStop=false;await assert.rejects(b.workAction(stop));
  assert(!calls.some(x=>x.method==='sessions.processes.stop'));proc.canStop=true;await b.workAction(stop);
  assert.deepEqual(calls.at(-1),{method:'sessions.processes.stop',p:{key:'test',sessionId:'sid',processId:'p',instanceId:'i'}});
  assert(!calls.some(x=>x.method==='chat.send'));
});

test('Queued withdrawal: exact pending input only, never stop a claimed or active run',async t=>{
 const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'cs-queue-'));t.after(()=>fs.rmSync(runtimeDir,{force:true,recursive:true}));
 const file=path.join(runtimeDir,'connector','gw-new.mjs');fs.mkdirSync(path.dirname(file));
 fs.writeFileSync(file,`export const calls=[],receipt={runId:'second',state:'pending',queued:true},ack={aborted:true,runIds:['second']};
 export const createNewGateway=()=>({call:async(method,p)=>{
 if(method==='chat.history')return {sessionId:'sid',sessionInfo:{activeRunIds:['active']},inputReceipts:[receipt],pendingInputs:{queuedCount:2,items:['first','second'].map((id,i)=>({id,runId:id,queued:true,state:'queued',acceptedAt:i,message:{content:[{type:'text',text:id}]}}))}};
 if(method==='chat.abort'){calls.push(p);return ack}throw Error(method)}})`);
 const {calls,receipt,ack}=await import(require('node:url').pathToFileURL(file).href);
 const b=create({runtimeDir}),q={key:'test',sessionId:'sid',runId:'second'};
 assert.deepEqual((await b.history('test')).queuedItems.map(x=>x.preview),['first','second']);
 await assert.rejects(b.withdraw({...q,sessionId:'stale'}));await assert.rejects(b.withdraw({...q,runId:null}));
 assert.equal((await b.withdraw({...q,runId:'active'})).cancelled,false);receipt.state='consumed';assert.equal((await b.withdraw(q)).cancelled,false);assert.equal(calls.length,0);
 receipt.state='pending';assert.equal((await b.withdraw(q)).cancelled,true);assert.deepEqual(calls[0],{sessionKey:'test',sessionId:'sid',runId:'second',discardPendingInput:true});
 ack.aborted=false;assert.equal((await b.withdraw(q)).cancelled,false);assert.equal(calls.length,2);assert(calls.every(p=>p.discardPendingInput&&p.runId==='second'));
});

test('ask_user questions: pending list, event normalization, resolve and cancel',async t=>{
  const runtimeDir=fs.mkdtempSync(path.join(os.tmpdir(),'cs-question-'));
  t.after(()=>fs.rmSync(runtimeDir,{force:true,recursive:true}));
  const file=path.join(runtimeDir,'connector','gw-new.mjs');fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file,`export const calls=[],listeners=[];
    export const createNewGateway=()=>({connect:async()=>({features:{capabilities:[]}}),on:f=>listeners.push(f),call:async(method,p)=>{
      calls.push({method,p});
      if(method==='question.list')return {questions:[{id:'q1',status:'pending',sessionKey:'agent:main:one',questions:[]},{id:'q2',status:'pending',sessionKey:'agent:main:two',questions:[]}]};
      if(method==='question.get')return {question:{id:p.id,status:'pending',questions:[]}};
      if(method==='question.resolve')return {id:p.id,status:p.cancel?'cancelled':'answered',answers:p.answers};
      throw Error('unexpected '+method);
    }});`);
  const mod=await import(require('node:url').pathToFileURL(file).href);
  const b=create({runtimeDir});
  assert.deepEqual((await b.listQuestions('agent:main:one')).map(q=>q.id),['q1']);
  assert.equal((await b.listQuestions('')).length,2);
  assert.equal((await b.getQuestion('q1')).id,'q1');
  const done=await b.resolveQuestion({id:'q1',answers:{choice:['A']}});
  assert.equal(done.status,'answered');
  assert.deepEqual(mod.calls.at(-1),{method:'question.resolve',p:{id:'q1',answers:{answers:{choice:['A']}}}});
  const cancelled=await b.resolveQuestion({id:'q2',cancel:true});
  assert.equal(cancelled.status,'cancelled');
  assert.deepEqual(mod.calls.at(-1),{method:'question.resolve',p:{id:'q2',cancel:true}});
  await assert.rejects(b.resolveQuestion({id:'q1',answers:{}}));
  await assert.rejects(b.resolveQuestion({id:'q1',answers:{'Bad-id':['A']}}));
  await assert.rejects(b.resolveQuestion({id:'q1',answers:{ok:['']}}));
  assert.equal(mod.calls.filter(c=>c.method==='question.resolve').length,2);
  const events=[];await b.subscribe('agent:main:one',e=>events.push(e));
  mod.listeners.forEach(fn=>fn({event:'question.requested',payload:{id:'q1',status:'pending',sessionKey:'agent:main:one',questions:[]}}));
  mod.listeners.forEach(fn=>fn({event:'question.requested',payload:{id:'q2',status:'pending',sessionKey:'agent:main:two',questions:[]}}));
  mod.listeners.forEach(fn=>fn({event:'question.resolved',payload:{id:'q1',status:'answered',sessionKey:'agent:main:one',questions:[],answers:{answers:{}}}}));
  assert.deepEqual(events.map(e=>[e.event,e.payload.id]),[['question.requested','q1'],['question.resolved','q1']]);
});


test('non-image attachment transcript includes real file size on Linux', async (t) => {
  const rt = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-new-att-'));
  t.after(() => fs.rmSync(rt, { recursive: true, force: true }));
  const upDir = path.join(rt, 'state', 'claw-studio', 'uploads');
  fs.mkdirSync(upDir, { recursive: true });
  const zipPath = path.join(upDir, 'test.zip');
  fs.writeFileSync(zipPath, Buffer.from('PK\x03\x04zipdata'));
  const missingPath = path.join(upDir, 'gone.zip');
  const connFile = path.join(rt, 'connector', 'gw-new.mjs');
  fs.mkdirSync(path.dirname(connFile), { recursive: true });
  fs.writeFileSync(connFile, `export const createNewGateway = () => ({ connect: async () => ({ server: { version: '2026.12.17' } }), on: () => () => {}, state: { status: 'ready' }, call: async (m) => m === 'chat.history' ? ({ messages: [{ role: 'user', timestamp: 1, content: [{ type: 'text', text: 'check zip\\n\\n[Attached files]\\n${zipPath.replace(/\\/g, '\\\\')}\\n${missingPath.replace(/\\/g, '\\\\')}' }] }] }) : ({}) });`);
  const backend = create({ runtimeDir: rt, port: 0 });
  const rows = await backend.transcript('agent:main:test-zip');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text, 'check zip');
  assert.equal(rows[0].files.length, 2);
  assert.deepEqual(rows[0].files[0], { path: zipPath, name: 'test.zip', size: 11 });
  assert.deepEqual(rows[0].files[1], { path: missingPath, name: 'gone.zip', size: null });
});

test('v2026.12.17 UI sync: forwards lifecycle.fallback and chat errorDetail/rateLimitResetAt in finalOnly mode', async t => {
  const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-v1217-'));
  t.after(() => fs.rmSync(runtimeDir, { force: true, recursive: true }));
  const file = path.join(runtimeDir, 'connector', 'gw-new.mjs');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, `export const listeners = []; export const createNewGateway = () => ({ connect: async () => ({ server: { version: '2026.12.17' } }), on: fn => { listeners.push(fn); return () => {}; }, call: async () => ({}), state: { status: 'ready' } });`);
  const { pathToFileURL } = require('node:url');
  const mod = await import(pathToFileURL(file).href);
  const backend = create({ runtimeDir });
  const seen = [];
  const off = await backend.subscribe('agent:main:test-fb', o => seen.push(o), true, false);
  const emit = e => mod.listeners.forEach(fn => fn(e));
  emit({ event: 'agent', payload: { runId: 'r1', sessionKey: 'agent:main:test-fb', stream: 'lifecycle', data: { phase: 'fallback', selectedProvider: 'google-vertex', selectedModel: 'gemini-helium', activeProvider: 'deepseek', activeModel: 'deepseek-flash', reason: 'rate_limit', reasonSummary: '429 quota' } } });
  emit({ event: 'agent', payload: { runId: 'r1', sessionKey: 'agent:main:test-fb', stream: 'lifecycle', data: { phase: 'fallback_cleared', previousActiveModel: 'deepseek-flash' } } });
  emit({ event: 'chat', payload: { runId: 'r2', sessionKey: 'agent:main:test-fb', state: 'error', errorMessage: 'Rate limit', errorKind: 'rate_limit', stopReason: 'error', errorDetail: { provider: 'google-vertex', failoverReason: 'rate_limit', rateLimitResetAt: 1999999999000 } } });
  off();
  assert.equal(seen.length, 3);
  assert.equal(seen[0].event, 'lifecycle.fallback');
  assert.equal(seen[0].payload.data.activeModel, 'deepseek-flash');
  assert.equal(seen[1].event, 'lifecycle.fallback');
  assert.equal(seen[1].payload.data.phase, 'fallback_cleared');
  assert.equal(seen[2].event, 'chat');
  assert.equal(seen[2].payload.errorDetail.rateLimitResetAt, 1999999999000);
  assert.equal(seen[2].payload.errorKind, 'rate_limit');
  assert.equal(seen[2].payload.stopReason, 'error');
});
