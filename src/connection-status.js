'use strict';
const http=require('node:http');
const NODE='698c570aa2f7e19c9d93fdc2d15c72d7ced77443adaf44be98273f66380ca4ce';
const STATES=new Set('disabled online paused waiting unknown conflict backoff unhealthy checking reconnecting starting unpaired missing inventory auth'.split(' '));
function probe(port){return new Promise(resolve=>{
 const req=http.get({hostname:'127.0.0.1',port,path:'/health',agent:false},r=>{
  let text=''; if(r.statusCode!==200){r.resume();return finish(null)}
  r.on('data',b=>{text+=b;if(text.length>65536){r.destroy();finish(null)}});
  r.on('error',()=>finish(null));r.on('end',()=>{try{finish(JSON.parse(text))}catch{finish(null)}});
 });const timer=setTimeout(()=>{req.destroy();finish(null)},1800);
 function finish(data){clearTimeout(timer);resolve(data)}
 req.on('error',e=>finish(e.code==='ECONNREFUSED'?false:null));
})}
function sanitize(list,cua,h,now){
 const row=Array.isArray(list?.nodes)?list.nodes.find(n=>n?.nodeId===NODE):null;
 const bool=x=>typeof x==='boolean'?x:null;
 const result={schema:1,ok:true,device:'Chenny-Windows',checkedAt:now,node:{paired:bool(row?.paired),connected:bool(row?.connected)},cua:cua===false?false:cua?.ok===true&&Number.isInteger(cua.pid)&&!!cua.metrics&&typeof cua.geminiRelay==='boolean'?true:null,instance:null,heartbeat:'unavailable',components:{}};
 if(!h||h.version!=='1.0.0'||!Number.isSafeInteger(h.at)||!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(h.instance)||!h.components)return result;
 if(now-h.at>60000||h.at>now+15000){result.heartbeat='stale';return result}
 result.heartbeat='live';result.instance=h.instance;result.at=h.at;result.paused=h.paused===true;result.invalidControl=h.invalidControl===true;
 for(const k of ['studio','gateway','node','cua','reverse','guard','telemetry']){
   const d=h.components[k];const stamp=v=>Number.isSafeInteger(v)&&v>0&&v<=now+360000? v:null;
   result.components[k]={state:STATES.has(d?.state)?d.state:'unknown',owned:d?.owned===true,lastGood:stamp(d?.lastGood),next:stamp(d?.next)};
   if(k==='guard'&&['2.0.0','legacy'].includes(d?.version))result.components[k].version=d.version;
 }return result;
}
function create(call,read=probe){let pending,cache;
 return function get(){if(cache&&Date.now()-cache.checkedAt>=0&&Date.now()-cache.checkedAt<2500)return Promise.resolve(cache);
 if(!pending){let timer;
 const nodes=Promise.race([Promise.resolve().then(()=>call('node.list',{},2700)).catch(()=>null),new Promise(ok=>{timer=setTimeout(()=>ok(null),3200)})]);
 const safeRead=port=>Promise.resolve().then(()=>read(port)).catch(()=>null);
 pending=Promise.all([nodes,safeRead(28992),safeRead(28994)]).then(args=>cache=sanitize(...args,Date.now())).finally(()=>{clearTimeout(timer);pending=null})}
 return pending;};
}
module.exports={create,sanitize,probe};
