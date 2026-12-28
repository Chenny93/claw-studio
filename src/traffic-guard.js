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
function trafficGuard(abort) {
  const runs = new Map();
  const id = (key, run) => JSON.stringify([key, run]);
  function track(key, run, sessionId) {
    if (!key || !run || !sessionId) return;
    const k = id(key, run);
    if (!runs.has(k)) runs.set(k, { sessionId, until: Date.now()+6*3600000 });
    if (runs.size > 512) runs.delete(runs.keys().next().value);
  }
  function observe(f) {
    const p = f?.payload;
    if (!p?.sessionKey || !p.runId) return;
    const k = id(p.sessionKey, p.runId), r = runs.get(k);
    if (!r) return;
    if (r.until < Date.now()) { runs.delete(k); return; }
    if (f.event === 'chat' && ['final','error','aborted'].includes(p.state)) {
      runs.delete(k);
      return r.stopping && p.state !== 'final';
    }
    if (retryNumber(f) <= MAX_RETRIES || r.stopping) return;
    r.stopping = true;
    Promise.resolve().then(() => {
      if (runs.get(k) !== r) return;
      return abort(p.sessionKey, p.runId, r.sessionId).then(ack => {
        if (!ack?.aborted && runs.get(k) === r) throw Error('unconfirmed');
      });
    }).catch(() => {
      r.stopping = false;
      console.warn('[traffic-guard] scoped abort unconfirmed; waiting for next retry event');
    });
  }
  return { track, observe };
}
module.exports = { MAX_RETRIES, retryNumber, trafficGuard };
