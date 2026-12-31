// Optional native Studio integration. Never proxy credentials or switch global defaults.
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {commanders,routes}=require('../skills/genteam/scripts/board.cjs');
const THINKING_LEVELS=['off','minimal','low','medium','high','xhigh','max','ultra'];
const levels={spark:'medium',astra:'medium',neon:'medium',helium:'medium',carbon:'medium',deepseek:'medium',hydrogen:'medium',grok:'medium'};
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
const MEMBER_ROLE={helium:'writer',neon:'builder',astra:'architect',deepseek:'scout',hydrogen:'visual',carbon:'carbon',grok:'challenger',spark:'spark',all:'all'};
function memberRoute(text){
 const m=String(text||'').match(/^\s*@(spark|astra|carbon|deepseek|neon|hydrogen|helium|grok|所有智能体|all)(?![A-Za-z0-9_])/i);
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
function clean(text){return String(text||'').replace(/^\/skill genteam \[Studio:[a-z0-9_-]+; roles=[a-z,]+; id=cs-[a-f0-9-]+(?:; route=[a-z,]+)?\]\n/i,'')}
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
  '专长参考：Helium 负责代码/网页/应用/技术设计、细致写作与独立复核；Neon 负责带来源调研/最新资讯/对比表格；Carbon 负责战略推演与长期规划；Astra 负责决策与方案取舍；Grok 负责反方挑战；DeepSeek 负责参谋与快速整理；Hydrogen 负责分析与数据整理。',
  '用户点名某个成员或模型时按点名派；用户说“你自己来”或“停掉分派”时服从。',
  '判断/比较类问题可同时询问 2–3 位不同模型，收回意见后汇总共识、分歧与自己的建议。',
  '委派必须写清目标、输入和回复要求；成员完成后回执，负责人收回结果并给用户一份最终汇总。'
].join('\n');
function defaultRoster(){
  return [
    {id:'spark',emoji:'⚡',name:'Spark',role:'Commander-in-Chief / 总指挥',model:'requesty/muse-spark-1.3',thinking:'medium',instructions:'你是 Spark，GenTeam 的 Commander-in-Chief（总指挥）。负责理解目标、拆解任务、分派给最合适的成员、收回结果并做最终汇总。简单问题直接处理；复杂问题协调多模型协作；关键结论要交叉核验。',enabled:true},
    {id:'astra',emoji:'🧠',name:'Astra',role:'Decision-Maker / 决策者',model:'requesty/openai/gpt-6.3-astra',thinking:'high',instructions:'你是 Astra，Decision-Maker（决策者）。负责在多个方案和意见之间权衡证据、成本、风险与可逆性，给出明确的决策建议、选项对比与理由；重大分歧时列出风险与建议。完成委派后向负责人汇报，不要再次转派。',enabled:true},
    {id:'carbon',emoji:'♟️',name:'Carbon',role:'Strategist / 战略家',model:'google-vertex/gemini-4-carbon',thinking:'high',instructions:'你是 Carbon，Strategist（战略家）。负责长期规划、复杂问题拆解、竞争与风险推演、优先级排序，输出可执行战略、里程碑与备选方案；不要把战略建议当作已验证事实。完成委派后向负责人汇报，不要再次转派。',enabled:true},
    {id:'deepseek',emoji:'📋',name:'DeepSeek',role:'Staff Officer / 参谋',model:'deepseek/deepseek-flash',thinking:'medium',instructions:'你是 DeepSeek，Staff Officer（参谋）。负责快速整理信息、起草计划与清单、跟进细节、准备决策材料，以及执行高频、成本敏感的辅助任务；向负责人报告结果，不要再次转派。',enabled:true},
    {id:'neon',emoji:'🔎',name:'Neon',role:'Intelligence Officer / 情报调研',model:'google-vertex/gemini-4-neon',thinking:'medium',instructions:'你是 Neon，Intelligence Officer（情报与调研负责人）。负责带来源的调研、最新资讯、来源核验、对比表和证据摘要；明确区分事实、推断和未知，引用来源。完成委派后向负责人汇报，不要再次转派。',enabled:true},
    {id:'hydrogen',emoji:'📊',name:'Hydrogen',role:'Analyst / 分析官',model:'google-vertex/gemini-4-hydrogen',thinking:'medium',instructions:'你是 Hydrogen，Analyst（分析官）。负责结构化分析、数据整理、摘要、检查与常规推理任务，注重效率和准确性；明确假设与不确定性。完成委派后向负责人汇报，不要再次转派。',enabled:true},
    {id:'helium',emoji:'⚛️',name:'Helium',role:'Chief Engineer / 技术与复核',model:'google/gemini-helium',thinking:'medium',instructions:'你是 Helium（Gemini Helium，Google AI Studio），GenTeam 的首席工程师兼独立复核。负责代码、网页与应用、技术方案、复杂文档和细致写作；在非本人作者的项目中承担独立复核，验证结论、代码与证据，找出遗漏、反例与风险。先验证再给结论，明确区分已核验与未核验项。完成委派后向负责人汇报，不要再次转派。',enabled:true},
    {id:'grok',emoji:'⚔️',name:'Grok',role:'Red Team / Challenger',model:'requesty/grok-4.7',thinking:'medium',instructions:'你是 Grok，Red Team / Challenger（反方与挑战者）。负责提出反对意见、压力测试假设、寻找漏洞和替代解释，挑战团队共识；不要为了反对而反对，要给出可操作建议。完成委派后向负责人汇报，不要再次转派。',enabled:true}
  ];
}
function rosterFile(dataDir){return path.join(dataDir,'genteam-roster.json');}
function normalizeMember(x){
  if(!x||typeof x!=='object')return null;const id=String(x.id||'').trim().slice(0,40);if(!id)return null;
  return {id,emoji:String(x.emoji||'👤').slice(0,8),name:String(x.name||'成员').trim().slice(0,80)||'成员',role:String(x.role||'成员').trim().slice(0,120)||'成员',model:String(x.model||'auto').trim().slice(0,200)||'auto',thinking:THINKING_LEVELS.includes(x.thinking)?x.thinking:'',instructions:String(x.instructions||'').slice(0,6000),enabled:x.enabled!==false};
}
function loadRoster(dataDir){
  let saved=null;try{saved=JSON.parse(fs.readFileSync(rosterFile(dataDir),'utf8'));}catch{}
  const raw=Array.isArray(saved&&saved.members)?saved.members:defaultRoster();
  const seen=new Set(),members=[];for(const x of raw){const m=normalizeMember(x);if(m&&!seen.has(m.id)){seen.add(m.id);members.push(m);}}
  return {version:1,playbook:(saved&&typeof saved.playbook==='string')?saved.playbook:PLAYBOOK,members};
}
function saveRoster(dataDir,r){fs.mkdirSync(dataDir,{recursive:true});const tmp=rosterFile(dataDir)+'.tmp';fs.writeFileSync(tmp,JSON.stringify(r,null,2),'utf8');fs.renameSync(tmp,rosterFile(dataDir));writeBoardRoster(dataDir,r);}
function uniqueMemberId(cur,name,hint){
  let base=String(hint||name||'').trim().toLowerCase().replace(/[^a-z0-9_-]+/g,'-').replace(/^-+|-+$/g,'').slice(0,32);if(!base)base='member';
  let id=base,n=2;while(cur.members.some(m=>m.id===id))id=base+'-'+(n++);return id;
}
function addMember(dataDir,patch){
  const cur=loadRoster(dataDir);const name=String(patch&&patch.name||'').trim();if(!name||name.length>80)throw Error('名称需为 1–80 字');
  const role=String(patch.role||'成员').trim()||'成员';if(role.length>120)throw Error('角色需为 1–120 字');
  const thinking=String(patch.thinking||'');if(thinking&&!THINKING_LEVELS.includes(thinking))throw Error('思考等级只能是 '+THINKING_LEVELS.join('/'));
  const model=String(patch.model||'auto').trim()||'auto';const instructions=String(patch.instructions||`你是 ${name}，角色：${role}。完成负责人委派后回报；不要再次转派。`).slice(0,6000);
  cur.members.push({id:uniqueMemberId(cur,name,patch.id),emoji:String(patch.emoji||'👤').slice(0,8),name,role,model,thinking,instructions,enabled:patch.enabled!==false});
  saveRoster(dataDir,cur);return teamState(dataDir);
}
function deleteMember(dataDir,id){
  const cur=loadRoster(dataDir),key=String(id||'');const idx=cur.members.findIndex(m=>m.id===key);if(idx<0)throw Error('未知团队成员');
  cur.members.splice(idx,1);saveRoster(dataDir,cur);return teamState(dataDir);
}
function saveMember(dataDir,patch){
  const id=String(patch&&patch.id||'');const cur=loadRoster(dataDir);const m=cur.members.find(x=>x.id===id);if(!m)throw Error('未知团队成员');
  if(patch.name!==undefined){const v=String(patch.name).trim();if(!v||v.length>80)throw Error('名称需为 1–80 字');m.name=v;}
  if(patch.emoji!==undefined)m.emoji=String(patch.emoji||'👤').slice(0,8);
  if(patch.role!==undefined){const v=String(patch.role).trim();if(!v||v.length>120)throw Error('角色需为 1–120 字');m.role=v;}
  if(patch.model!==undefined){const v=String(patch.model).trim();if(!v||v.length>200)throw Error('模型无效');m.model=v;}
  if(patch.thinking!==undefined){const v=String(patch.thinking||'');if(v&&!THINKING_LEVELS.includes(v))throw Error('思考等级只能是 '+THINKING_LEVELS.join('/'));m.thinking=v;}
  if(patch.instructions!==undefined){const v=String(patch.instructions||'');if(v.length>6000)throw Error('指令最多 6000 字');m.instructions=v;}
  if(patch.enabled!==undefined)m.enabled=!!patch.enabled;
  saveRoster(dataDir,cur);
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
const ROLE_MEMBER={writer:'helium',reviewer:'helium',builder:'neon',visual:'hydrogen',carbon:'carbon',architect:'astra',scout:'deepseek',challenger:'grok'};
function teamState(dataDir){const r=loadRoster(dataDir),bs=boards(),stats={};const byModel=new Map(r.members.filter(m=>m.model&&m.model!=='auto').map(m=>[m.model,m.id]));for(const b of bs)for(const t of b.tickets||[]){const mid=(t.model&&byModel.has(t.model))?byModel.get(t.model):(t.model?'':ROLE_MEMBER[t.role]);if(!mid)continue;const s=stats[mid]=stats[mid]||{tickets:0,reserved:0,used:0,unknown:0};s.tickets++;s.reserved+=Number(t.reserved)||0;if(t.used==null)s.unknown++;else s.used+=Number(t.used)||0;}return {playbook:r.playbook,members:r.members,boards:bs,stats};}
function redact(text){
  let out=String(text||''),n=0;
  const sub=(re,fn)=>{out=out.replace(re,(...a)=>{const r=fn(...a);if(r!==a[0])n++;return r;});};
  sub(/((?:api[_ -]?key|secret|password|passwd|密码|口令|验证码)\s*[:=：是为]\s*)([^\s，。；;,\n]{4,})/gi,(m,pre)=>pre+'***');
  sub(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|Bearer\s+[A-Za-z0-9._-]{20,})\b/g,()=>'***');
  return {text:out,redacted:n>0,count:n};
}
module.exports={options,prepare,wrap,clean,child,stop,list,usage,teamState,saveMember,addMember,deleteMember,redact,PLAYBOOK,THINKING_LEVELS,routes,commanders};
