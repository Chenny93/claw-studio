'use strict';
// Read only structured provider fetch records. No request bodies, error text, headers or URLs are retained.
const fs=require('node:fs'), path=require('node:path');
function parse(line){
 if(!line.includes('[model-fetch] response ')||!line.includes('status=429 ')||line.length>16384)return;
 let d;try{d=JSON.parse(line)}catch{return}
 const s=d?.[1];if(d?.[0]!=='{"subsystem":"provider-transport-fetch"}'||typeof s!=='string'||!s.startsWith('[model-fetch] response '))return;
 const route=/^\[model-fetch\] response provider=([\w.:-]+) api=\S+ model=([\w./:+-]+) status=429 /.exec(s);
 const pair=/ sessionKey="([^"\s]{1,200})" runId="([\w.:-]{1,128})" requestId="([\w.:-]{1,220})"/.exec(s);
 const at=Date.parse(d.time);if(!route||!pair||!Number.isFinite(at))return;
 return {at,model:route[1]+'/'+route[2],key:pair[1],run:pair[2],req:pair[3]};
}
function create(dir,notify,clock=Date.now){
 const files=new Map();let events=[],busy,last=0,available=false,truncated=false,watch;
 async function load(){
 const now=clock(),start=now-7*86400000;
 const paths=(await fs.promises.readdir(dir)).filter(x=>/^openclaw-\d{4}-\d\d-\d\d\.log$/.test(x)).sort().slice(-9);
 available=false;
 for(const name of paths){
 const file=path.join(dir,name);let f;
 try{
 f=await fs.promises.open(file,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));const st=await f.stat();if(!st.isFile()||st.mtimeMs<start)continue;
 available=true;let cursor=files.get(name);
 if(!cursor||cursor.ino!==st.ino||cursor.pos>st.size){if(cursor)events=events.filter(e=>e.file!==name);cursor={pos:0,ino:st.ino,rest:''};files.set(name,cursor)}
 if(cursor.pos===st.size)continue;
 if(st.size-cursor.pos>8*1024*1024){cursor.pos=st.size-8*1024*1024;cursor.rest='';truncated=true}
 const buf=Buffer.alloc(65536);
 while(cursor.pos<st.size){const {bytesRead}=await f.read(buf,0,Math.min(buf.length,st.size-cursor.pos),cursor.pos);if(!bytesRead)break;
 cursor.pos+=bytesRead;const lines=(cursor.rest+buf.toString('utf8',0,bytesRead)).split('\n');cursor.rest=lines.pop().slice(-16384);
 for(const line of lines){const e=parse(line);if(!e||e.at<start||e.at>clock()+2000)continue;events.push({...e,file:name});notify(e)}
 }
 }catch{truncated=true}finally{if(f)await f.close()}
 }
 for(const name of files.keys())if(!paths.includes(name))files.delete(name);
 if(events.length>30000)truncated=true;
 events=events.filter(e=>e.at>=start).slice(-30000);last=clock();
 }
 function refresh(){return busy||=load().catch(()=>{available=false}).finally(()=>{busy=null})}
 function start(){if(watch)return;refresh();watch=setInterval(refresh,2000);watch.unref()}
 function stop(){clearInterval(watch);watch=null}
 function snapshot(since){const totals=new Map(),recent=[];for(const e of events){if(e.at<since)continue;let m=totals.get(e.model);if(!m){m={model:e.model,http429:0,first:e.at,last:e.at,reqs:new Set(),buckets:{}};totals.set(e.model,m)}
 m.http429++;m.reqs.add(e.req);m.first=Math.min(m.first,e.at);m.last=Math.max(m.last,e.at);const h=Math.floor(e.at/3600000)*3600000;m.buckets[h]=(m.buckets[h]||0)+1;
 recent.push({at:e.at,model:e.model,run:e.run,key:e.key,kind:'http429'})}
 return {available,truncated,checkedAt:last,files:[...files.keys()].sort(),models:[...totals.values()].map(({reqs,...m})=>({...m,requests:reqs.size})),recent:recent.sort((a,b)=>b.at-a.at).slice(0,100)};}
 return {refresh,start,stop,snapshot};
}
module.exports={parse,create};
