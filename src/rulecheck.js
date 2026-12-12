// rulecheck.js — 回复后规则核验（纯本地，浏览器与 Node 通用，不调用模型）
// 思路来自 MindMem（arXiv 2611.16223）的发现："知道" ≠ "做到"——记忆就在上下文里，回复仍可能没用上。
// 这里对每条助手回复做确定性检查，把"写在规则里、却没做到"的情况当场标出来。
// 规则：
//   lang      回复语言与要求不符（zh=必须中文；auto=跟随用户上一条消息的语言；off=不查）
//   path_bare 本地绝对路径没有用反引号包起来（Claw 不会把它变成可点击链接）
//   path_abbr 反引号里的路径不完整（~、…、相对路径、%VAR%），点不开
//   done_noev 宣布"完成"却没有任何验证依据（软提醒）
(function (root) {
  const CJK = /[\u3400-\u9fff\uf900-\ufaff]/g;
  const WORD = /[A-Za-z][A-Za-z'’-]{1,}/g;

  // 去掉不参与语言判断的部分：代码块、行内代码、链接、路径、HTML 标签、表格分隔
  function prose(t) {
    return String(t || '')
      .replace(/```[\s\S]*?(```|$)/g, ' ')
      .replace(/`[^`\n]*`/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/https?:\/\/\S+/g, ' ')
      .replace(/[A-Za-z]:\\[^\s，。；、)）]*/g, ' ')
      .replace(/(?:^|\s)[~.]?\/[\w.\-\/]+/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/^\s*\|?[\s:|-]+\|?\s*$/gm, ' ');
  }
  function langStats(t) {
    const p = prose(t);
    const cjk = (p.match(CJK) || []).length;
    const words = (p.match(WORD) || []).length;
    return { cjk, words };
  }
  // 返回 'zh' | 'en' | null（太短无法判断）
  function detectLang(t) {
    const { cjk, words } = langStats(t);
    if (cjk + words < 8) return null;
    // 中文里夹术语很常见：1 个英文词 ≈ 2.5 个汉字的信息量
    return cjk >= words * 1.2 ? 'zh' : (words >= 6 && cjk < words * 0.5 ? 'en' : 'zh');
  }

  const SKIP = /^\s*(NO_REPLY|HEARTBEAT_OK|\*（已停止）\*|⚠️ (出错|发送失败))/;

  function checkLang(text, opt) {
    const mode = opt.lang || 'off';
    if (mode === 'off') return null;
    const want = mode === 'auto' ? detectLang(opt.userText || '') : mode;
    if (!want) return null;
    const { cjk, words } = langStats(text);
    if (want === 'zh') {
      if (words < 12) return null;                    // 太短的英文（如 "Done."）不报
      if (cjk >= words * 0.6) return null;
      return { id: 'lang', level: 'bad', msg: '回复不是中文', detail: `正文约 ${words} 个英文词、${cjk} 个汉字（代码、路径、链接已排除）`, fix: '请把上一条回复完整改用中文重写（代码、文件名、命令保持英文）。' };
    }
    if (want === 'en') {
      if (cjk < 20 || cjk < words * 1.2) return null;
      return { id: 'lang', level: 'bad', msg: '回复语言与你不一致（应为英文）', detail: `正文约 ${cjk} 个汉字、${words} 个英文词`, fix: 'Please rewrite your previous reply entirely in English.' };
    }
    return null;
  }

  // 本地绝对路径：C:\... 或 D:/...（至少一层目录）
  const WINPATH = /(?<![\w`])[A-Za-z]:[\\/](?:[^\s`'"<>|*?，。；、！？）)\]]+)/g;
  function checkPaths(text) {
    const out = [];
    const noFence = String(text || '').replace(/```[\s\S]*?(```|$)/g, m => ' '.repeat(m.length));
    // 1) 反引号外的裸路径
    const outside = noFence.replace(/`[^`\n]*`/g, m => ' '.repeat(m.length)).replace(/\[[^\]]*\]\([^)]*\)/g, m => ' '.repeat(m.length)).replace(/https?:\/\/\S+/g, m => ' '.repeat(m.length));
    const bare = [];
    for (const m of outside.matchAll(WINPATH)) { const p = m[0].replace(/[.:,;]+$/, ''); if (p.length > 4) bare.push(p); }
    if (bare.length) out.push({ id: 'path_bare', level: 'warn', msg: `${bare.length} 处路径没用反引号包裹`, detail: '不能点击打开：' + [...new Set(bare)].slice(0, 3).join('；'), fix: '上一条回复里的本地路径没有用反引号包起来，请用 `完整绝对路径` 的形式重新给出这些路径：' + [...new Set(bare)].slice(0, 5).join('；') });
    // 2) 反引号里像路径、但不完整
    const abbr = [];
    for (const m of noFence.matchAll(/`([^`\n]+)`/g)) {
      const s = m[1].trim();
      if (/\s-{1,2}\w/.test(s) || /^(gsk|node|npm|git|python|pip|powershell|cd|ls|cat)\b/.test(s)) continue;   // 命令，不是路径
      const looksPath = /[\\/]/.test(s) && /(\.\w{1,5}$|[\\/]$)/.test(s) && !/^https?:/.test(s) && !/^[\w.-]+\/[\w.-]+$/.test(s);  // 排除 owner/repo
      if (!looksPath) continue;
      if (/^~[\\/]|…|\.\.\.[\\/]|%\w+%|\$env:|\$HOME|^\.{1,2}[\\/]/.test(s)) abbr.push(s);
    }
    if (abbr.length) out.push({ id: 'path_abbr', level: 'warn', msg: `${abbr.length} 处路径不完整`, detail: '含 ~ / … / 相对路径 / 环境变量，点不开：' + abbr.slice(0, 3).join('；'), fix: '上一条回复里这些路径不是完整绝对路径（点不开），请给出展开后的真实绝对路径：' + abbr.slice(0, 5).join('；') });
    return out;
  }

  const CLAIM = /(已(经)?(全部)?完成|全部完成|搞定了?|已(修复|上线|发布|交付|修好)|大功告成|\ball done\b|\beverything (is )?(done|complete)|\btask (is )?complete|✅\s*(完成|done))/i;
  const EVID = /(验证|校验|自检|单测|测试|实测|截图|核对|对比|通过|\d+\/\d+|passed?|verif|tested|checked|screenshot|sha\d*|exit code|退出码|E2E|smoke)/i;
  function checkDone(text, opt) {
    const t = prose(text);
    if (!CLAIM.test(t)) return null;
    if (/(未完成|没完成|还没|尚未|not (yet )?done|未能)/i.test(t.match(new RegExp('.{0,6}' + CLAIM.source + '.{0,4}', 'i'))?.[0] || '')) return null;
    if (EVID.test(String(text))) return null;
    if (opt.tools && opt.tools.some(x => /test|selftest|verify|check|screenshot|analyze/i.test(JSON.stringify(x).slice(0, 400)))) return null;
    return { id: 'done_noev', level: 'warn', msg: '宣布完成，但没给验证依据', detail: '回复里说"完成"，却没有提到任何测试、自检、截图或核对结果', fix: '你上一条说已完成，但没有给出验证依据。请实际验证交付物（运行/打开/对比），并把验证方式和结果告诉我；做不到就如实说明。' };
  }

  function check(text, opt) {
    opt = opt || {};
    const t = String(text || '');
    if (!t.trim() || SKIP.test(t)) return [];
    const r = [];
    const l = checkLang(t, opt); if (l) r.push(l);
    if (opt.paths !== false) r.push(...checkPaths(t));
    if (opt.done !== false) { const d = checkDone(t, opt); if (d) r.push(d); }
    return r;
  }

  // 按"轮"核验：一轮 = 用户一条消息之后的所有助手消息。语言逐条查、汇总到最后一条；路径与"完成"只查最后一条。
  function checkTurn(texts, opt) {
    opt = opt || {};
    const list = (texts || []).filter(t => t && String(t).trim() && !SKIP.test(t));
    if (!list.length) return [];
    const last = list[list.length - 1];
    const r = check(last, Object.assign({}, opt, { lang: 'off' }));
    if ((opt.lang || 'off') !== 'off') {
      const bad = list.map(t => checkLang(t, opt)).filter(Boolean);
      if (bad.length) {
        const x = Object.assign({}, bad[bad.length - 1]);
        if (list.length > 1) { x.msg = bad.length === 1 && checkLang(last, opt) ? '回复不是中文' : `本轮 ${bad.length}/${list.length} 条消息不是中文`; x.detail = '含工具调用之间的过程说明；' + x.detail; }
        x.count = bad.length; r.unshift(x);
      }
    }
    return r;
  }
  const api = { check, checkTurn, detectLang, langStats, prose };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.RuleCheck = api;
})(typeof window !== 'undefined' ? window : globalThis);
