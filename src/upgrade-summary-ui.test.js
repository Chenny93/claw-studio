'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const {compareVersions} = require('./upgrade-monitor');
const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
function policy(saved = new Map()) {
  const a = html.indexOf('  // Summary policy:'), b = html.indexOf('  // End summary policy',a);
  assert.ok(a > 0 && b > a);
  return vm.runInNewContext(html.slice(a,b)+'\n({nextSummary, isHistorical, compareVersions});', {
    autoPopupPausedIds:new Set(), localStorage:{getItem:key=>saved.get(key)}
  });
}
const rollback={component:'openclaw',from:'2026.12.20',to:'2026.12.21',id:'failed-21',status:'rolled_back',unread:true};
const success={...rollback,id:'success-21',status:'passed'};
const latest={...success,from:success.to,to:'2026.12.22',id:'success-22'};
function state(history,current='2026.12.22') {
  return {components:{openclaw:{current},dsh:{current:'0.4.0-rc.10'}},history,unread:history.filter(r=>r.unread)};
}
test('an older unread rollback cannot surface after a newer successful report is acknowledged',()=>{
  const p=policy(),st=state([{...latest,unread:false},{...success,unread:false},rollback]);
  assert.equal(p.nextSummary(st),undefined);assert.equal(p.isHistorical(st,rollback),true);
  assert.equal(st.unread.length,1);assert.equal(rollback.unread,true);
});
test('same-target retry, manual upgrade and fresh failed upgrade are distinguished',()=>{
  const p=policy();
  assert.equal(p.nextSummary(state([{...success,unread:false},rollback],success.to)),undefined);
  assert.equal(p.nextSummary(state([rollback])),undefined);
  assert.equal(p.nextSummary(state([success])),undefined);
  assert.equal(p.nextSummary(state([rollback],'2026.12.20')),rollback);
  const failed={...rollback,from:latest.to,to:'2026.12.23',id:'failed-23'};
  assert.equal(p.nextSummary(state([failed,latest,rollback])),failed);
});
test('dismissal is per report and component, without consuming unread state',()=>{
  const p=policy(new Map([['cs.upg.dismissed.openclaw',latest.id]]));
  const other={...success,id:'dsh',component:'dsh',to:'0.4.0-rc.10'};
  assert.equal(p.nextSummary(state([latest,other,rollback])),other);
  assert.equal(p.nextSummary(state([latest,rollback])),undefined);
  const fresh={...latest,id:'repeat'};
  assert.equal(p.nextSummary(state([fresh,latest])),fresh);
});
test('browser version comparison matches upgrade monitor including rc.10, calendar versions and metadata',()=>{
  const p=policy();
  for (const pair of [['v2026.12.9','2026.12.22'],['0.4.0-rc.10','0.4.0-rc.2'],['0.4.0-rc.1','0.4.0'],['1.0.1+test','1.0.1']]) {
    assert.equal(p.compareVersions(...pair),compareVersions(...pair));
  }
  const old={...rollback,component:'dsh',to:'0.4.0-rc.2'};
  assert.equal(p.nextSummary(state([old])),undefined);
});
