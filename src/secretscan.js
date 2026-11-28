// secretscan.js — 发送前密钥检测（纯本地，浏览器与 Node 通用）
// 规则移植自 yetone/magpie internal/redact/redact.go（MIT, https://github.com/yetone/magpie/blob/main/internal/redact/redact.go）
// 只移植"确定性高"的那部分（带固定前缀的密钥 / 私钥块 / JWT / URL 密码 / 「名字=值」赋值），并保留它的误报过滤：
//   notASlug（sk- 后面像普通短语的不算）、secretValue（要同时有字母和数字）、notAVariable（${X}、<password>、**** 不算）。
// 不做邮箱/手机号/身份证等个人信息（聊天里大量正常出现，警告会变噪音）。
(function (root) {
  const TOKEN_CH = 'A-Za-z0-9_-';
  const SECRET_CH = '[A-Za-z0-9_\\-./+=~!@#%^&*]';
  const QUOTE = '(?:\\\\?["\'])?';
  const SECRET_NAMES = '(?:password|passwd|passphrase|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|priv[_-]?key|credential)';

  const notAVariable = v => !!v && !'$%{<[*'.includes(v[0]) && v.replace(/^[*xX.]+|[*xX.]+$/g, '') !== '';
  const secretValue = v => notAVariable(v) && !/^(process\.env|os\.)/.test(v) && /\d/.test(v) && /[A-Za-z]/.test(v);
  const notASlug = v => {                      // magpie: sk-… 若有大写、或去掉 sk- 后含非 hex 字母、或有 ≥16 的连续段 → 是密钥
    if (/[A-Z]/.test(v)) return true;
    if (/[^\-_0-9a-f]/.test(v.replace(/^sk-/, ''))) {
      // 含非 hex 字母：还要排除 "sk-learn-is-a-python-library" 这种短语
      return v.split(/[-_]/).some(w => w.length >= 16) || /\d/.test(v.replace(/^sk-/, ''));
    }
    return true;
  };
  // magpie fieldvalue.go 的思路：路径、版本号、时间戳、网址不是密钥
  const pathish = v => /^(?:[A-Za-z]:[\\/]|~?[\\/]|\.{1,2}[\\/])/.test(v) || /[\\/][^\\/]+[\\/]/.test(v) || /^https?:/i.test(v);
  const versionish = v => /^v?\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?$/.test(v);
  const timeish = v => /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?/.test(v);
  // 自然语言写法的值：至少 8 位，字母和数字都要有（或 ≥16 位非纯数字），且不是路径/版本/时间/占位符
  const namedValue = v => v.length >= 8 && !pathish(v) && !versionish(v) && !timeish(v) && keyValue(v) && !/^[a-z]+$/i.test(v);
  // 中文名 + 为/是/：/= 后的纯数字（≥6 位）也算（密码是 12231241），但后面跟单位的不算（密钥为 2048 位）
  const UNITS = /^\s*(?:位|比特|字节|个|次|秒|毫秒|分钟|小时|天|年|bit|byte|ms|sec|min)/i;
  const keyValue = v => notAVariable(v) && ((/\d/.test(v) && /[A-Za-z]/.test(v)) || (v.length >= 16 && !/^\d+$/.test(v)));

  // [kind, label, regex(必须 g), 取值组号, 校验函数]
  const RULES = [
    ['PRIVATE_KEY', '私钥', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]+?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g, 0],
    ['API_KEY', 'OpenAI/Anthropic 等 sk- 密钥', /(?<![A-Za-z0-9_-])sk-(?:ant-|proj-|or-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g, 0, notASlug],
    ['API_KEY', '网关/中转密钥 xx_sk_', /(?<![A-Za-z0-9_-])[a-z]{2,4}_sk_[A-Za-z0-9_-]{20,}/g, 0, secretValue],
    ['API_KEY', 'GitHub 令牌', /(?<![A-Za-z0-9_-])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}|glpat-[A-Za-z0-9_-]{20,})/g, 0],
    ['API_KEY', 'Genspark 密钥', /(?<![A-Za-z0-9_-])gsk-[A-Za-z0-9_-]{40,}/g, 0],
    ['API_KEY', 'Google API 密钥', /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{35}/g, 0],
    ['API_KEY', 'Slack 令牌', /(?<![A-Za-z0-9_-])xox[abposr]-[0-9A-Za-z-]{10,}/g, 0],
    ['API_KEY', 'Stripe 密钥', /(?<![A-Za-z0-9_-])(?:sk|rk)_live_[0-9A-Za-z]{20,}/g, 0],
    ['API_KEY', 'AWS 访问密钥', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])/g, 0],
    ['API_KEY', 'HF/Groq/xAI/npm/PyPI 等令牌', /(?<![A-Za-z0-9_-])(?:hf_[A-Za-z0-9]{30,}|gsk_[A-Za-z0-9]{40,}|xai-[A-Za-z0-9]{40,}|npm_[A-Za-z0-9]{36}|pypi-[A-Za-z0-9_-]{50,}|dop_v1_[a-f0-9]{64}|SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43})/g, 0],
    ['API_KEY', 'Cloudflare 令牌', /(?<![A-Za-z0-9_-])cf(?:ut|at|k|oat)_[A-Za-z0-9_-]{40,}/g, 0],
    ['TOKEN', 'JWT 令牌', /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, 0],
    ['PASSWORD', '网址里的密码', /[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s:@/?#"'<>]*:([^\s@/?#"'<>]{3,})@/g, 1, notAVariable],
    ['SECRET', '「密码/token/key = 值」', new RegExp('[A-Za-z0-9_.-]*' + SECRET_NAMES + '[A-Za-z0-9_.-]*' + QUOTE + '[ \\t]*[:=][ \\t]*' + QUOTE + '(' + SECRET_CH + '{8,})', 'gi'), 1, keyValue],
    ['SECRET', '「XXX_KEY = 值」', new RegExp('(?:^|[^A-Za-z0-9_.-])[A-Za-z0-9_.-]*_(?:KEY|PASS)' + QUOTE + '[ \\t]*[:=][ \\t]*' + QUOTE + '(' + SECRET_CH + '{8,})', 'g'), 1, keyValue],
    // 英文名 + 空格 / 冒号 / = / is / 为 / 是 + 值：private key 525263twq-…、api key is xxx、token：xxx
    ['SECRET', '「private key / token / password + 值」', /(?<![A-Za-z0-9_])(?:private[ _-]?key|priv[ _-]?key|secret[ _-]?key|access[ _-]?key|api[ _-]?key|api[ _-]?token|access[ _-]?token|auth[ _-]?token|bearer|password|passwd|passphrase|pwd|secret|token|credential|pin(?:[ ]?code)?)(?:[ \t]*(?:[:=：]|is|was|为|為|是)[ \t]*|[ \t]+)["'“「]?([A-Za-z0-9_\-./+=~!@#%^&*]{8,}[A-Za-z0-9_\-/+=~!@#%^&*])/gi, 1, v => namedValue(v)],
    // 中文名 + 可选分隔 + 值：密码 Abc12345、密钥为 xxx、令牌：xxx、私钥是 xxx
    ['SECRET', '「密码 / 密钥 / 令牌 + 值」', /(?:密码|密碼|口令|PIN码|安全码|密钥|密鑰|秘钥|私钥|私鑰|令牌|授权码|授權碼|api ?key|API ?Key)[ \t]*(?:[:：=]|为|為|是)?[ \t]*["'“「]?([A-Za-z0-9_\-./+=~!@#%^&*]{4,63}[A-Za-z0-9_\-/+=~!@#%^&*])/g, 1, null],
    ['SECRET', 'Authorization / Cookie 头', /^[ \t]*(?:authorization|cookie|x-api-key)[ \t]*:[ \t]*(\S[^\r\n]{7,})/gim, 1, keyValue],
  ];

  // 返回 [{kind,label,start,end,value,preview}]，区间不重叠（先到先得，长的优先）
  function scan(text) {
    if (!text || text.length < 8) return [];
    const hits = [];
    for (const [kind, label, re, grp, ok] of RULES) {
      re.lastIndex = 0; let m;
      while ((m = re.exec(text))) {
        const v = m[grp]; if (!v) continue;
        const start = m.index + (grp ? m[0].lastIndexOf(v) : 0), end = start + v.length;
        if (ok && !ok(v)) continue;
        if (!ok && label.startsWith('「密码 / 密钥')) {
          if (!(namedValue(v) || (/^\d{6,}$/.test(v) && /[:：=为為是]\s*["'“「]?$/.test(text.slice(m.index, start)) && !UNITS.test(text.slice(end))))) continue;
        }
        if (/^\[REDACTED|^\{\{[A-Z_]+_[a-z2-7]{8}\}\}$/.test(v)) continue;   // 已经脱敏过的
        hits.push({ kind, label, start, end, value: v });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    hits.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
    const out = []; let last = -1;
    for (const h of hits) if (h.start >= last) { out.push(h); last = h.end; }
    for (const h of out) h.preview = preview(h.value);
    return out;
  }
  // 只显示头尾，中间遮住：sk-p…(51 位)…9xQ
  function preview(v) {
    if (v.includes('\n')) return v.split('\n')[0].slice(0, 40) + ' …（' + v.split('\n').length + ' 行）';
    // 露出的字符随长度缩放：< 24 位只露头 2 尾 1（短密码露一半等于泄露）；带前缀的长密钥露 4+3
    return v.length < 24 ? v.slice(0, 2) + '…(' + v.length + ' 位)…' + v.slice(-1) : v.slice(0, 4) + '…(' + v.length + ' 位)…' + v.slice(-3);
  }
  // 把命中的值替换为 [REDACTED:类型]
  function redact(text, hits) {
    let out = '', i = 0;
    for (const h of (hits || scan(text))) { out += text.slice(i, h.start) + '[REDACTED:' + h.kind + ']'; i = h.end; }
    return out + text.slice(i);
  }
  const api = { scan, redact, preview, RULES };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.SecretScan = api;
})(typeof window !== 'undefined' ? window : globalThis);
