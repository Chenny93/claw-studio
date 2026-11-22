// 生成独立 OpenClaw 2026.11.6 的最小配置（B1：复用 Genspark llm_proxy）。只读取 Genspark 配置，绝不回写。
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const SRC = process.env.CLAW_OPENCLAW_JSON || require('path').join(process.env.APPDATA,'Genspark Claw','users',require('fs').readdirSync(require('path').join(process.env.APPDATA,'Genspark Claw','users'))[0],'openclaw.json');
const STATE = 'D:\\claw-runtime\\state';
const src = JSON.parse(fs.readFileSync(SRC, 'utf8'));
const gp = src.models.providers['genspark-llm-proxy'];
fs.mkdirSync(STATE, { recursive: true });
// 秘密只放 .env（不进配置文件、不进 git）
const envFile = path.join(STATE, '.env');
const gwToken = crypto.randomBytes(24).toString('hex');
fs.writeFileSync(envFile, `GENSPARK_PROXY_KEY=${gp.apiKey}\nOPENCLAW_GATEWAY_TOKEN=${gwToken}\n`, { mode: 0o600 });
const pick = ['claude-opus-5-5', 'claude-fable-5-1', 'claude-fable-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];
const models = gp.models.filter(m => pick.includes(m.id)).map(m => ({ id: m.id, name: m.name, contextWindow: m.contextWindow, maxTokens: m.maxTokens, reasoning: !!m.reasoning, input: m.input || ['text'] }));
const cfg = {
  env: { vars: Object.assign({}, src.env && src.env.vars || {}) },   // 代理设置（HTTPS_PROXY 等），不含秘密
  models: { mode: 'merge', providers: { 'genspark-llm-proxy': { baseUrl: gp.baseUrl, api: gp.api || 'openai-completions', apiKey: '${GENSPARK_PROXY_KEY}', models } } },
  agents: { defaults: { model: { primary: 'genspark-llm-proxy/claude-opus-5-5' }, workspace: 'D:\\claw-runtime\\workspace' } },
  gateway: { mode: 'local', port: 28816, bind: 'loopback', auth: { mode: 'token', token: '${OPENCLAW_GATEWAY_TOKEN}' } },
};
fs.writeFileSync(path.join(STATE, 'openclaw.json'), JSON.stringify(cfg, null, 2));
fs.mkdirSync('D:\\claw-runtime\\workspace', { recursive: true });
console.log('models:', models.map(m => m.id).join(', '), '| env vars:', Object.keys(cfg.env.vars).join(','));
