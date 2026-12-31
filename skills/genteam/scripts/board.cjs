const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const root=path.join(process.env.LOCALAPPDATA||os.homedir(),'ClawStudio','genteam');
const routes={scout:['deepseek/deepseek-flash','medium'],builder:['google-vertex/gemini-4-neon','medium'],visual:['google-vertex/gemini-4-hydrogen','medium'],architect:['requesty/openai/gpt-6.3-astra','high'],reviewer:['google/gemini-helium','medium'],writer:['google/gemini-helium','medium'],carbon:['google-vertex/gemini-4-carbon','medium'],challenger:['requesty/grok-4.7','medium']};
try{const r=JSON.parse(fs.readFileSync(path.join(root,'roster.json'),'utf8'));const m=new Map((r.members||[]).map(x=>[x.id,x]));const set=(role,id)=>{const x=m.get(id);if(x&&x.model&&x.model!=='auto'){const th=['off','minimal','low','medium','high','xhigh','max','ultra'].includes(x.thinking)?x.thinking:routes[role][1];routes[role]=[x.model,th];}};set('reviewer','helium');set('writer','helium');set('builder','neon');set('visual','hydrogen');set('carbon','carbon');set('architect','astra');set('scout','deepseek');set('challenger','grok');}catch{}
const commanders={spark:'requesty/muse-spark-1.3',astra:routes.architect[0],neon:routes.builder[0],helium:routes.reviewer[0],carbon:routes.carbon[0],deepseek:routes.scout[0],hydrogen:routes.visual[0],grok:routes.challenger[0]};
function check(ok,msg){if(!ok)throw Error(msg)}
function brief(s){check(typeof s==='string'&&s.trim()&&s.length<=500,'Provide 1–500 characters of non-sensitive evidence');return s.trim()}
function num(n){n=Number(n);check(Number.isSafeInteger(n)&&n>=0,'bad count');return n}
function operate(args,dir=root){
 const [op,id,a,b,c,d,e]=args;check(/^(cs-)?[a-f0-9-]{16,64}$/i.test(id||''),'bad task ID');
 fs.mkdirSync(dir,{recursive:true});const file=path.join(dir,id+'.json'),lock=file+'.lock';
 if(op==='show')return JSON.parse(fs.readFileSync(file,'utf8'));
 const fd=fs.openSync(lock,'wx');try{
 let state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;
 if(op==='init'){
   check(!state&&['L2','L3'].includes(a)&&Object.values(commanders).includes(b),'invalid or duplicate board');
   state={id,level:a,commander:b,criteria:brief(c),created:Date.now(),budget:120000,charged:0,tickets:[],status:'open'};
 }else{
   check(state&&state.status==='open','missing, paused or closed board');const tickets=state.tickets,last=tickets.at(-1);
   if(op==='reserve'){
     check(last?.state!=='running'&&tickets.length<4,'dispatch limit or in flight');
     check(Object.hasOwn(routes,a)&&tickets.filter(t=>t.role===a).length<3,'invalid role or retry limit');
     const cost=num(b);check(cost>0&&state.charged+cost<=state.budget,'token reservation exceeded');
     const audit=['reviewer','carbon'].includes(a);let [model,thinking]=routes[a];
     const authors=new Set([state.commander,...tickets.filter(t=>['architect','builder'].includes(t.role)).map(t=>t.spawn.model)]);
     if(audit&&authors.has(model))[model,thinking]=routes.carbon;
     if(audit)check(!authors.has(model),'independent reviewer required');
     if(state.level==='L3'&&!audit)check(tickets.length<3&&state.charged+cost<=state.budget-10000,'reserve last slot and 10k for review');
     const ticket=tickets.length+1;state.charged+=cost;
     tickets.push({ticket,role:a,task:brief(c),reserved:cost,state:'running',spawn:{model,thinking,context:'isolated',runTimeoutSeconds:600,label:`GT:${id.slice(-8)}:${a}:${ticket}`}});
   }else if(op==='finish'){
     check(last?.state==='running'&&last.ticket===num(a)&&['pass','revise','blocked'].includes(c),'ticket mismatch');
     last.used=b==='unknown'?null:num(b);last.state=c;last.summary=brief(d);
     if(last.used!=null)state.charged+=Math.max(0,last.used-last.reserved);
     if(last.used==null||state.charged>state.budget||c==='blocked'||(c==='revise'&&tickets.length===4))state.status='paused';
   }else if(op==='accept'){
     check(last?.state==='pass'&&num(a)===0&&num(c)>0&&num(b)===num(c),'verification failed');
     if(state.level==='L3')check(['reviewer','carbon'].includes(last.role),'final independent review missing');
     state.verification={exit:0,passed:num(b),total:num(c),evidence:brief(d)};state.status='accepted';
   }else throw Error('unknown operation');
 }
 const temp=file+'.tmp';fs.writeFileSync(temp,JSON.stringify(state,null,2));fs.renameSync(temp,file);
 return op==='reserve'?state.tickets.at(-1):state;
 }finally{fs.closeSync(fd);fs.unlinkSync(lock)}
}
module.exports={operate,routes,commanders};
if(require.main===module){try{console.log(JSON.stringify(operate(process.argv.slice(2))))}catch(e){console.error(e.message);process.exitCode=1}}
