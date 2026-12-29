'use strict';
// Count outer Gateway attempts, not HTTP requests. Agent events number retries
// from 1; chat.status numbers the next model attempt from 2. Never infer an
// attempt from elapsed time, a duplicated event, or the content of a reply.
const MAX_RETRIES = 3;
function retryNumber(f) {
  const p = f?.payload;
  const agent = f?.event === 'agent' && p?.stream === 'run_status' && p.data?.phase === 'retrying';
  const d = agent ? p.data : f?.event === 'chat' && p?.state === 'status' ? p.retry : null;
  if (d?.reason !== 'rate_limit') return 0;
  const n = agent && Number.isSafeInteger(d.retryAttempt) ? d.retryAttempt : d.attempt - 1;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
const fs=require('node:fs'),crypto=require('node:crypto');
const LIMITS={retries:MAX_RETRIES,http:9,ms:60000,cooldowns:[60000,120000,300000]};
const DAY=86400000;
function route(s={}){
 const p=s.modelProvider||s.provider,m=s.model;
 const id=p&&m?(m.startsWith(p+'/')?m:p+'/'+m):m;
 return typeof id==='string'&&/^[\w.:-]+\/[\w./:+-]{1,200}$/.test(id)?id:'';
}
function scopeOf(s={}){
 const tag=s.authProfileOverride||s.authProfileId||s.authProfile||'';
 return typeof tag==='string'&&tag?crypto.createHash('sha256').update(tag).digest('hex').slice(0,16):'default';
}
function providerReset(d,now){
 const abs=d?.rateLimitResetAt??d?.resetAt;
 if(Number.isSafeInteger(abs)&&abs>now&&abs<now+30*DAY)return abs;
 return Number.isSafeInteger(d?.retryAfterMs)&&d.retryAfterMs>0&&d.retryAfterMs<=30*DAY?now+d.retryAfterMs:0;
}
function trafficGuard(abort,{clock=Date.now,logDir,store,limits=LIMITS}={}){
 const runs=new Map(),circuits=new Map(),details=new WeakMap(),aliases=new Map();
 const id=(k,r)=>JSON.stringify([k,r]);const bucket=(m,scope)=>scope+'|'+m;
 const logs=logDir&&require('./traffic-log').create(logDir,http429,clock);
 let records=[],saveTimer,persistError=false,started=clock();
 if(store)try{const j=JSON.parse(fs.readFileSync(store,'utf8'));if(j.v===2&&Array.isArray(j.records)){
  records=j.records.filter(e=>e.at>clock()-7*DAY).slice(-6000);started=j.started||started;
  for(const [k,v] of j.circuits||[])if(v.at>clock()-DAY||v.until>clock())circuits.set(k,{...v,probe:null});
 }}catch(e){persistError=e.code!=='ENOENT'}
 function flush(){if(!store)return;clearTimeout(saveTimer);saveTimer=null;
  try{const tmp=store+'.tmp';fs.writeFileSync(tmp,JSON.stringify({v:2,started,records,circuits:[...circuits]}),{mode:0o600});fs.renameSync(tmp,store);persistError=false}catch{persistError=true}}
 function log(r,kind,reason=''){
  const at=clock();records.push({kind,at,model:r.model,key:r.key,run:r.run,reason,retries:r.count||0,http:r.http||0,elapsed:at-r.start,first:r.first||null,last:r.last||null,until:r.until||0});
  if(records.length>6000||records[0].at<at-7*DAY)records=records.filter(e=>e.at>=at-7*DAY).slice(-6000);
  if(store&&!saveTimer){saveTimer=setTimeout(flush,250);saveTimer.unref()}
 }
 function before(model,scope='default',token=''){
  if(!model)return;const k=bucket(model,scope),v=circuits.get(k),now=clock();if(!v)return;
  if(v.until<=now&&!v.probe&&now-v.at>DAY){circuits.delete(k);return}
  const probing=v.probe&&v.probe!==token&&runs.has(v.probe);
  if(v.until>now||probing){const msg=v.until>now?'本地冷却中，约 '+Math.ceil((v.until-now)/1000)+' 秒后可再试':'已有一次恢复验证进行中';
   throw Object.assign(Error(model+' '+msg+'。本条未发送，可切换模型。'),{code:'TRAFFIC_COOLDOWN',rateLimited:true,traffic:{model,until:v.until,providerReset:v.providerReset||0,probing:!!probing}})}
 }
 function release(r){const v=circuits.get(r.bucket);if(v?.probe===r.id)v.probe=null}
 function remove(r){clearTimeout(r.expiry);clearTimeout(r.timer);clearTimeout(r.verify);release(r);runs.delete(r.id);if(r.alias)aliases.delete(r.alias);if(!runs.size)logs?.stop()}
 function track(key,run,sid,model='',scope='default',onStop){
  if(!key||!run||!sid)return;const k=id(key,run);if(runs.has(k))return runs.get(k);
  for(const r of runs.values())if(clock()-r.start>6*3600000)remove(r);
  before(model,scope,k); const b=bucket(model,scope),v=circuits.get(b);
  const r={id:k,key,run,sid,model,scope,bucket:b,start:clock(),http:0,count:0,streak:0,seen:new Set(),onStop};
  if(v){v.probe=k;r.probe=true}runs.set(k,r);r.expiry=setTimeout(()=>{if(runs.get(k)===r){log(r,'unconfirmed','expired');remove(r)}},6*3600000);r.expiry.unref();logs?.start();return r;
 }
 function canonical(r,run){if(!r||!run||run===r.run||!runs.has(r.id))return;const a=id(r.key,run);if(runs.has(a)||aliases.has(a))return;r.alias=a;aliases.set(a,r);r.run=run}
 function find(key,run){const k=id(key,run);const r=runs.get(k)||aliases.get(k);return r?.run===run?r:null}
 function forget(r){if(r&&runs.get(r.id)===r)remove(r)}
 function open(r){if(!r.model||r.opened)return;r.opened=true;const now=clock(),v=circuits.get(r.bucket);
  const level=v?Math.min(v.level+1,limits.cooldowns.length-1):0;
  r.until=Math.max(now+limits.cooldowns[level],r.reset||0,v?.until||0);
  circuits.set(r.bucket,{level,until:r.until,at:now,providerReset:r.reset||0,model:r.model});
 }
 function stop(r,why){
  if(r.stopping||r.misses>=3||runs.get(r.id)!==r)return;
  r.stopping=true;r.reason=why;clearTimeout(r.timer);clearTimeout(r.verify);open(r);log(r,'stop_requested',why);
  const check=()=>{if(runs.get(r.id)!==r)return;log(r,'unconfirmed',why);r.stopping=false;
   if(++r.misses<3){r.verify=setTimeout(()=>stop(r,why),5000);r.verify.unref()}};
  r.misses??=0;
  Promise.resolve().then(async()=>{if(runs.get(r.id)!==r)return;
    const ack=await (r.onStop?r.onStop():abort(r.key,r.run,r.sid));
    if(runs.get(r.id)!==r)return;
    if(!ack?.aborted)return check();
    r.verify=setTimeout(check,12000);r.verify.unref();
  }).catch(check);
 }
 function limited(r,at,d,explicit=false){
  r.first=r.first?Math.min(r.first,at):at;r.last=Math.max(r.last||0,at);r.reset=Math.max(r.reset||0,providerReset(d,clock()));
  if(r.stopping)return;
  if(at<=(r.progress||0)&&!explicit)return;
  r.since??=at;
  if(!r.timer&&(explicit||++r.streak>=3)){
   r.timer=setTimeout(()=>stop(r,'duration'),Math.max(0,r.since+limits.ms-clock()));r.timer.unref();
  }
 }
 function http429(e){const r=find(e.key,e.run);if(!r||e.at<r.start||r.model&&e.model!==r.model)return;
  if(!r.model){r.model=e.model;r.bucket=bucket(e.model,r.scope)}
  r.http++;limited(r,e.at);if(r.http>=limits.http)stop(r,'http');
 }
 function progress(r){clearTimeout(r.timer);r.timer=null;r.since=null;r.streak=0;r.progress=clock()}
 function terminal(r,state,d={},frame){
  const at=clock();const isLimit=state!=='final'&&(r.stopping||r.reason||d.failoverReason==='rate_limit'||d.errorKind==='rate_limit'||d.status===429||d.code==='RESOURCE_EXHAUSTED');
  if(isLimit){if(!r.model){r.model=route(d);r.bucket=bucket(r.model,r.scope)}r.first??=at;r.last??=at;r.reset=Math.max(r.reset||0,providerReset(d,at));open(r);
   if(r.reset>r.until&&circuits.has(r.bucket)){const v=circuits.get(r.bucket);v.until=r.until=r.reset;v.providerReset=r.reset}
   if(frame)details.set(frame,{provider:r.model.split('/')[0],model:r.model.split('/').slice(1).join('/'),failoverReason:'rate_limit',rateLimitResetAt:r.reset||undefined,guard:{runId:r.run,at,first:r.first,last:r.last,started:r.start,http:r.http,retries:r.count,until:r.until||0,reason:r.reason||'provider',confirmed:state==='aborted'}});
  }else if(state==='final'&&r.probe&&circuits.get(r.bucket)?.probe===r.id){circuits.delete(r.bucket);log(r,'recovered')}
  log(r,isLimit?(state==='aborted'?'stopped':'limited'):state,r.reason);remove(r);return !!isLimit;
 }
 function observe(f){const p=f?.payload;if(!p?.sessionKey||!p.runId)return;
  const r=find(p.sessionKey,p.runId);if(!r)return;if(clock()-r.start>6*3600000){remove(r);return}
  if(f.event==='chat'&&['final','error','aborted'].includes(p.state))return terminal(r,p.state,{...p.errorDetail,errorKind:p.errorKind},f);
  if(f.event==='agent'&&p.stream==='lifecycle'&&p.data?.phase==='fallback'){
   const m=route({provider:p.data.activeProvider,model:p.data.activeModel});if(!r.stopping&&m&&m!==r.model){progress(r);release(r);r.probe=false;r.model=m;r.bucket=bucket(m,r.scope);r.count=r.http=0;r.seen.clear();r.first=r.last=null;r.reset=0}return;
  }
  if((f.event==='chat'&&p.state==='delta')||(f.event==='agent'&&['tool','assistant'].includes(p.stream))){progress(r);return}
  const n=retryNumber(f);if(!n||r.stopping)return;const data=f.event==='agent'?p.data:p.retry;
  const stamp=Number.isSafeInteger(data.retryAt)?data.retryAt:0;
  const key=n+':'+stamp;if(r.seen.has(key)||r.prev===n&&clock()-r.noted<1500&&(!stamp||!r.prevStamp))return; r.prevStamp=stamp;
  r.seen.add(key);r.prev=n;r.noted=clock();r.count++;limited(r,r.noted,data,true);log(r,'retry');
  if(n>limits.retries||r.count>limits.retries)stop(r,'retries');
 }
 function summary(hours=24){const now=clock(),since=now-hours*3600000;
  const events=records.filter(e=>e.at>=since),map=new Map();
  for(const e of events){if(!e.model)continue;let m=map.get(e.model);if(!m){m={model:e.model,success:0,failed:0,retries:0,stopped:0,blocked:0,totalMs:0};map.set(e.model,m)}
   if(e.kind==='retry')m.retries++;
   if(e.kind==='final'){m.success++;m.totalMs+=e.elapsed}
   if(['limited','error','stopped'].includes(e.kind))m.failed++;
   if(e.kind==='stopped')m.stopped++;
   if(e.kind==='blocked')m.blocked++;
   m.status=e.kind;m.at=e.at;
  }
  for(const [k,v] of circuits){if(v.at<now-DAY&&v.until<=now&&!v.probe){circuits.delete(k);continue}
   const m=map.get(v.model)||{model:v.model};if(!m.until||v.until>m.until)Object.assign(m,{until:v.until,probing:!!v.probe,providerReset:v.providerReset,level:v.level});map.set(v.model,m)}
  return {version:2,started,now,hours,limits,models:[...map.values()],events:events.slice(-100).reverse(),persistError};
 }
 return {track,canonical,forget,observe,detail:f=>details.get(f),http429,before,summary,flush,
  async report(hours){await logs?.refresh();return {...summary(hours),logs:logs?.snapshot(clock()-hours*3600000)}},
  external(r,state,d){if(r&&runs.get(r.id)===r)return terminal(r,state,d)},
  blocked(key,run,model){log({key,run,model,start:clock()},'blocked')}
 };
}
module.exports={MAX_RETRIES,retryNumber,trafficGuard,route,scopeOf,LIMITS};
