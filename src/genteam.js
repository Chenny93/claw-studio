// Optional native Studio integration. Never proxy credentials or switch global defaults.
const path=require('node:path');
const {commanders,routes}=require('../skills/genteam/scripts/board.cjs');
const levels={astra:'medium',neon:'medium',opus:'medium'};
const check=(v,m)=>{if(!v)throw Error(m)};
function modelRef(s){return [s.modelProvider,s.model].filter(Boolean).join('/')}
async function options(b){
 const [catalog,skills]=await Promise.all([b.models(),b.call('skills.status',{})]);
 const skill=skills.skills?.some(x=>x.name==='genteam'&&x.eligible&&!x.disabled&&x.userInvocable!==false&&x.commandVisible!==false);
 const available=(id,l)=>catalog.models.some(m=>m.id===id&&m.tools!==false&&m.levels?.includes(l));
 const roles=Object.entries(routes).filter(([,v])=>available(...v)).map(([role])=>role);
 return {skill:!!skill,roles,commanders:Object.entries(commanders).map(([alias,id])=>({alias,id,thinking:levels[alias],available:!!skill&&available(id,levels[alias])}))};
}
async function prepare(b,body){
 if(!body.team)return;
 const alias=body.team;check(typeof alias==='string'&&Object.hasOwn(commanders,alias),'未知团队预设');
 check(/^cs-[0-9a-f-]{16,64}$/i.test(body.submissionId||''),'缺少稳定提交编号');
 check(!body.goalAt&&!/^\s*\//.test(body.message||''),'命令不通过 GenTeam 发送');
 const cfg=await options(b),entry=cfg.commanders.find(m=>m.alias===alias);
 check(entry?.available,'GenTeam 技能或指挥模型不可用，未发送');
 check(!body.model||body.model===entry.id,'模型不一致，未发送');
 body.model=entry.id;
 if(body.create)body.thinkingLevel=entry.thinking;
 return {alias,roles:cfg.roles,model:entry.id};
}
function wrap(text,team,s,id){
 if(!team)return text;
 check(modelRef(s)===team.model,'指挥模型已变化，请重新选择');
 return `/skill genteam [Studio:${team.alias}; roles=${team.roles.join(',')||'none'}; id=${id}]\n${text}`;
}
function clean(text){return String(text||'').replace(/^\/skill genteam \[Studio:(?:astra|neon|opus); roles=[a-z,]+; id=cs-[a-f0-9-]+\]\n/i,'')}
async function list(b){const out=[];let offset=0;for(let i=0;i<40;i++){
 const r=await b.call('sessions.list',{limit:200,offset,archived:'all'},30000);out.push(...(r.sessions||[]));
 if(!r.hasMore)return out;check(r.nextOffset>offset,'会话分页异常');offset=r.nextOffset;
}throw Error('会话分页超过限制');}
function child(s){return {key:s.key,sessionId:s.sessionId,runId:s.activeRunIds?.length===1?s.activeRunIds[0]:null,label:s.label||s.displayName||'',parent:s.spawnedBy||s.parentSessionKey||'',
 role:s.label?.startsWith('GT:')?s.label.split(':')[2]:'',depth:s.spawnDepth||1,updatedAt:s.updatedAt||0,tokens:s.totalTokens??null,model:modelRef(s),input:s.inputTokens??null,output:s.outputTokens??null,cost:s.estimatedCostUsd??null,
 status:s.hasActiveRun||s.hasActiveSubagentRun?'running':s.abortedLastRun?'aborted':s.status==='error'?'error':s.status==='done'?'done':'unknown',tool:'',startedAt:s.startedAt||null,task:s.displayName||'',result:'',error:''};}
async function stop(b,{key,sessionId,runId}){
 check(key?.includes(':subagent:')&&sessionId&&runId,'无法确定子任务，未停止');
 const d=await b.call('sessions.describe',{key}),s=d.session||d;
 check(s.sessionId===sessionId&&s.activeRunIds?.includes(runId),'任务已结束或已变化');
 return b.abort(key,runId,sessionId);
}
// A read-only local rollup. Limit it to IDs visible to the Studio connector and exclude private sources.
function usage(rows,days,runtime){
 const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(path.join(runtime,'state','agents','main','agent','openclaw-agent.sqlite'),{readOnly:true,timeout:1500});
 try{
  const ids=rows.filter(s=>s.key.startsWith('agent:main:')&&s.sessionId).map(s=>s.sessionId);
  const from=new Date();from.setHours(0,0,0,0);from.setDate(from.getDate()-days+1);
  return db.prepare(`SELECT date(m.quarter_time/1000,'unixepoch','localtime') day,m.provider,m.model,
    sum(m.calls) calls,sum(m.input) input,sum(m.output) output,sum(m.cache_read) cacheRead,sum(m.cache_write) cacheWrite,
    sum(m.total_cost) usd,sum(m.missing_cost_entries) missing FROM session_usage_models m
    JOIN session_usage_sources s USING(source_id) WHERE m.quarter_time>=? AND s.session_id IN (SELECT value FROM json_each(?))
    AND coalesce(s.private,0)=0 GROUP BY day,m.provider,m.model ORDER BY day DESC,calls DESC`).all(from.getTime(),JSON.stringify(ids));
 }finally{db.close()}
}
module.exports={options,prepare,wrap,clean,child,stop,list,usage};
