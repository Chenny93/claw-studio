// Optional native Studio integration. Never proxy credentials or switch global defaults.
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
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
const MEMBER_ROLE={claude:'writer',gemini:'builder',gpt:'architect',genny:'scout',spark:'spark',all:'all'};
function memberRoute(text){
 const m=String(text||'').match(/^\s*@(spark|claude|gemini|gpt|genny|所有智能体|all)(?![A-Za-z0-9_])/i);
 if(!m)return '';
 const k=m[1].toLowerCase();
 return k==='所有智能体'?'all':(MEMBER_ROLE[k]||'');
}
function wrap(text,team,s,id){
 if(!team)return text;
 check(modelRef(s)===team.model,'指挥模型已变化，请重新选择');
 const route=memberRoute(text);
 return `/skill genteam [Studio:${team.alias}; roles=${team.roles.join(',')||'none'}; id=${id}${route?'; route='+route:''}]\n${text}`;
}
function clean(text){return String(text||'').replace(/^\/skill genteam \[Studio:(?:astra|neon|opus); roles=[a-z,]+; id=cs-[a-f0-9-]+(?:; route=[a-z,]+)?\]\n/i,'')}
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
const PLAYBOOK=[
  '默认协调者按用户请求判断：普通问答、快速查询、闲聊和一两句能答完的小事直接自己做，不建工单、不派单。',
  '长任务（调研、长文、文档、方案、跨文件开发）先拆解，再按专长派给最合适的一个角色，不重复派单。',
  '专长参考：Claude 负责代码/网页/应用/技术设计与细致写作分析；Gemini 负责带来源调研/最新资讯/对比表格；GPT 负责文档/邮件/计划/总结；Genny 负责个人助理类日常事务。',
  '用户点名某个成员或模型时按点名派；用户说“你自己来”或“停掉分派”时服从。',
  '判断/比较类问题可同时询问 2–3 位不同模型，收回意见后汇总共识、分歧与自己的建议。',
  '委派必须写清目标、输入和回复要求；成员完成后回执，负责人收回结果并给用户一份最终汇总。'
].join('\n');
function defaultRoster(){
  return [
    {id:'spark',emoji:'⚡',name:'Spark',role:'协调者 / 指挥官',model:'auto',thinking:'',instructions:'你是 Spark，负责统筹团队：先判断任务自己做还是派给最合适的队友；跟踪任务直到完成，收回结果并汇总给用户。简单问题自己处理；复杂或判断类问题可询问多位不同模型后汇总。',enabled:true},
    {id:'claude',emoji:'🤖',name:'Claude',role:'代码 / 技术 / 细致写作',model:routes.reviewer[0],thinking:routes.reviewer[1]||'medium',instructions:'你是 Claude，擅长写代码、做网页和应用、技术方案，也擅长细致的写作与分析。完成 Spark 委派的工作后向对方汇报；不要再次转派。',enabled:true},
    {id:'gemini',emoji:'✨',name:'Gemini',role:'调研 / 来源 / 图表',model:routes.builder[0],thinking:routes.builder[1]||'medium',instructions:'你是 Gemini，擅长带来源的调研、最新资讯、对比表格和图表。完成委派后在当前任务线程回复并 @ 回负责人；不要再次转派。',enabled:true},
    {id:'gpt',emoji:'🧠',name:'GPT',role:'文档 / 方案 / 通用写作',model:routes.architect[0],thinking:routes.architect[1]||'high',instructions:'你是 GPT，擅长文档、邮件、计划和总结，友好的全能型。完成委派后向负责人汇报；不要再次转派。',enabled:true},
    {id:'genny',emoji:'🐣',name:'Genny',role:'个人助理 / 快速协助',model:routes.scout[0],thinking:routes.scout[1]||'low',instructions:'你是 Genny，专属 AI 助理，负责日常事务和快速协助。完成委派后向负责人汇报；不要再次转派。',enabled:true}
  ];
}
function rosterFile(dataDir){return path.join(dataDir,'genteam-roster.json');}
function loadRoster(dataDir){
  let saved=null;try{saved=JSON.parse(fs.readFileSync(rosterFile(dataDir),'utf8'));}catch{}
  const defs=defaultRoster(), byId=new Map((Array.isArray(saved&&saved.members)?saved.members:[]).map(m=>[m.id,m]));
  const members=defs.map(d=>{const x=byId.get(d.id)||{};return Object.assign({},d,{name:typeof x.name==='string'&&x.name.trim()?x.name.trim().slice(0,80):d.name,emoji:typeof x.emoji==='string'&&x.emoji?x.emoji.slice(0,8):d.emoji,role:typeof x.role==='string'&&x.role.trim()?x.role.trim().slice(0,120):d.role,model:typeof x.model==='string'&&x.model.trim()?x.model.trim().slice(0,200):d.model,thinking:typeof x.thinking==='string'?x.thinking.slice(0,20):d.thinking,instructions:typeof x.instructions==='string'?x.instructions.slice(0,6000):d.instructions,enabled:x.enabled!==false});});
  for(const [id,x] of byId){if(id&&!defs.some(d=>d.id===id)&&x.name){members.push({id:String(id).slice(0,40),emoji:String(x.emoji||'👤').slice(0,8),name:String(x.name).slice(0,80),role:String(x.role||'成员').slice(0,120),model:String(x.model||'auto').slice(0,200),thinking:String(x.thinking||'').slice(0,20),instructions:String(x.instructions||'').slice(0,6000),enabled:x.enabled!==false});}}
  return {version:1,playbook:(saved&&typeof saved.playbook==='string')?saved.playbook:PLAYBOOK,members};
}
function saveMember(dataDir,patch){
  const id=String(patch&&patch.id||'');const cur=loadRoster(dataDir);const m=cur.members.find(x=>x.id===id);if(!m)throw Error('未知团队成员');
  if(patch.name!==undefined){const v=String(patch.name).trim();if(!v||v.length>80)throw Error('名称需为 1–80 字');m.name=v;}
  if(patch.emoji!==undefined)m.emoji=String(patch.emoji||'👤').slice(0,8);
  if(patch.role!==undefined){const v=String(patch.role).trim();if(!v||v.length>120)throw Error('角色需为 1–120 字');m.role=v;}
  if(patch.model!==undefined){const v=String(patch.model).trim();if(!v||v.length>200)throw Error('模型无效');m.model=v;}
  if(patch.thinking!==undefined){const v=String(patch.thinking||'');if(v&&!['low','medium','high'].includes(v))throw Error('思考等级只能是 low/medium/high');m.thinking=v;}
  if(patch.instructions!==undefined){const v=String(patch.instructions||'');if(v.length>6000)throw Error('指令最多 6000 字');m.instructions=v;}
  if(patch.enabled!==undefined)m.enabled=!!patch.enabled;
  fs.mkdirSync(dataDir,{recursive:true});const tmp=rosterFile(dataDir)+'.tmp';fs.writeFileSync(tmp,JSON.stringify(cur,null,2),'utf8');fs.renameSync(tmp,rosterFile(dataDir));
  writeBoardRoster(dataDir,cur);
  return teamState(dataDir);
}
function writeBoardRoster(dataDir,r){
  try{const dir=boardDir();fs.mkdirSync(dir,{recursive:true});const f=path.join(dir,'roster.json'),tmp=f+'.tmp';fs.writeFileSync(tmp,JSON.stringify({version:1,members:(r||loadRoster(dataDir)).members||[]},null,2),'utf8');fs.renameSync(tmp,f);}catch{}
}
function boardDir(){return process.env.CS_GENTEAM_BOARDS||path.join(process.env.LOCALAPPDATA||os.homedir(),'ClawStudio','genteam');}
function boards(){
  let names=[];try{names=fs.readdirSync(boardDir()).filter(n=>n.endsWith('.json'));}catch{return [];}
  const out=[];for(const n of names.slice(0,80)){try{const b=JSON.parse(fs.readFileSync(path.join(boardDir(),n),'utf8'));if(!b||!b.id)continue;out.push({id:String(b.id),level:b.level||'',commander:b.commander||'',criteria:String(b.criteria||''),created:Number(b.created)||0,status:b.status||'open',charged:Number(b.charged)||0,budget:Number(b.budget)||120000,tickets:(Array.isArray(b.tickets)?b.tickets:[]).map(t=>({ticket:t.ticket,role:t.role,state:t.state,task:String(t.task||'').slice(0,300),reserved:Number(t.reserved)||0,used:t.used==null?null:Number(t.used),summary:String(t.summary||'').slice(0,300),model:t.spawn&&t.spawn.model||''}))});}catch{}}
  return out.sort((a,b)=>b.created-a.created).slice(0,30);
}
const ROLE_MEMBER={writer:'claude',reviewer:'claude',builder:'gemini',visual:'gemini',carbon:'gemini',architect:'gpt',scout:'genny'};
function teamState(dataDir){const r=loadRoster(dataDir),bs=boards(),stats={};for(const b of bs)for(const t of b.tickets||[]){const mid=ROLE_MEMBER[t.role];if(!mid)continue;const s=stats[mid]=stats[mid]||{tickets:0,reserved:0,used:0,unknown:0};s.tickets++;s.reserved+=Number(t.reserved)||0;if(t.used==null)s.unknown++;else s.used+=Number(t.used)||0;}return {playbook:r.playbook,members:r.members,boards:bs,stats};}
function redact(text){
  let out=String(text||''),n=0;
  const sub=(re,fn)=>{out=out.replace(re,(...a)=>{const r=fn(...a);if(r!==a[0])n++;return r;});};
  sub(/((?:api[_ -]?key|secret|password|passwd|密码|口令|验证码)\s*[:=：是为]\s*)([^\s，。；;,\n]{4,})/gi,(m,pre)=>pre+'***');
  sub(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g,()=>'***');
  return {text:out,redacted:n>0,count:n};
}
module.exports={options,prepare,wrap,clean,child,stop,list,usage,teamState,saveMember,redact,PLAYBOOK,routes,commanders};
