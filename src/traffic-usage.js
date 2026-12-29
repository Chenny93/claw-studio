'use strict';
// Provider usage is calendar-day data, not a minute-accurate per-run metric.
function usage(call){const cache=new Map();return function load(days){
 const date=n=>new Date(n+28800000).toISOString().slice(0,10);
 const t=Date.now(),endDate=date(t),startDate=date(t-(days-1)*86400000),key=days+endDate;
 const old=cache.get(key);if(old&&t-old.at<120000)return old.p;
 if(cache.size>6)cache.clear();
 const p=Promise.resolve().then(()=>call('sessions.usage',{startDate,endDate,mode:'specific',timeZone:'+08:00',limit:500},14000)).then(d=>{
 const rows=d?.aggregates?.byModel;if(!Array.isArray(rows))throw Error('no usage');
 return {startDate,endDate,at:d.updatedAt,models:rows.slice(0,1000).map(r=>{const count=k=>Number.isFinite(r.totals?.[k])?r.totals[k]:null;return {model:r.provider+'/'+r.model,input:count('input'),cacheRead:count('cacheRead'),cacheWrite:count('cacheWrite'),output:count('output'),tokens:count('totalTokens')}})};
 }).catch(()=>({unavailable:true,startDate,endDate}));cache.set(key,{p,at:t});return p;
}}
module.exports=usage;
