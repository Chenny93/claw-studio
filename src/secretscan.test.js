// secretscan 单测：应命中 / 不应命中（误报陷阱，多数取自 magpie 的测试思路和我们自己的聊天内容）
const S = require('./secretscan');
const fake = (p, n, ch = 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9') => p + ch.repeat(Math.ceil(n / ch.length)).slice(0, n);
const HIT = [
  ['openai', 'my key is ' + fake('sk-proj-', 48)],
  ['anthropic', fake('sk-ant-api03-', 60)],
  ['github pat', 'token: ' + fake('github_pat_', 82)],
  ['ghp', fake('ghp_', 36)],
  ['genspark', 'GSK_API_KEY=' + fake('gsk-', 60)],
  ['google', fake('AIza', 35)],
  ['aws', 'AKIAIOSFODNN7EXAMPLE'],
  ['jwt', 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['url password', 'postgres://admin:S3cretPass99@db.example.com:5432/app'],
  ['assign password', 'DB_PASSWORD="Tr0ub4dor&3xyz"'],
  ['assign token json', '"token": "a1b2c3d4e5f6g7h8i9j0"'],
  ['x_KEY env', 'STRIPE_KEY=pk9xQ2mL7vB4nR8tY1'],
  ['x-api-key header', 'x-api-key: ' + fake('sk-J', 47)],
  ['private key', '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\n-----END OPENSSH PRIVATE KEY-----'],
  ['relay oc_sk', fake('oc_sk_', 32)],
  ['cloudflare', fake('cfut_', 44)],
  ['自然语言 private key（用户 2026-11-28 实测漏报）', 'test to send a msg with private key 525263twq-twt352452-vsf5256qq'],
  ['private key: 值', 'private key: 525263twq-twt352452-vsf5256qq'],
  ['api key is 值', 'my api key is Zx81kLm20Qp7rT'],
  ['password 空格 值', 'the password Summer2026!x'],
  ['token：值（全角）', 'token：ab12cd34ef56gh78'],
  ['中文 密码是', '我的密码是 Abc12345xyz'],
  ['中文 密钥为', '密钥为 9f8e7d6c5b4a3210zz'],
  ['中文 令牌：', '令牌：a1b2c3d4e5f6'],
  ['中文 纯数字密码', '密码是 12231241'],
  ['中文 私钥 空格', '私钥 Kx9mQ2pL7vB4nR8t'],
];
const MISS = [
  ['普通中文', '帮我看看这个报错：连接被拒绝，127.0.0.1:28900'],
  ['sk-learn 短语', 'install scikit-learn: pip install sk-learn-is-not-the-name'],
  ['变量占位', 'export OPENAI_API_KEY=${OPENAI_API_KEY}'],
  ['尖括号占位', 'password: <your-password-here>'],
  ['星号遮罩', 'token = ********'],
  ['已脱敏', 'key [REDACTED:API_KEY] 已移除'],
  ['magpie 占位', 'the password is {{SECRET_k3v9x2mq}}'],
  ['process.env', 'apiKey: process.env.KEY'],
  ['纯数字 token 词', 'token count = 12345678'],
  ['文件路径', 'C:\\Users\\alice\\AppData\\Roaming\\Genspark Claw\\users\\0b9c2e4a-1f3d-4a5b-9c8d-7e6f5a4b3c2d\\openclaw.json'],
  ['git sha', 'commit 026685ab1a037b4fff496ebf78057f0e72d26306'],
  ['uuid', 'session 7a5e43b8-2bb6-46b1-9c77-d7ed25ce6c2d'],
  ['token 自然语言', 'the token expired yesterday, password reset please'],
  ['url 无密码', 'https://github.com/example/claw-studio'],
  ['token 自然语言 2', 'my token expired, password reset sent to email'],
  ['私钥路径', '私钥 ~/.ssh/id_ed25519 权限要 600'],
  ['密钥长度', '密钥为 2048 位 RSA'],
  ['版本号', 'token 是 0.15.0-rc1'],
  ['时间戳', '令牌是 2026-08-30T11:44:31 过期'],
  ['password 字段说明', 'password field is required'],
  ['api key 说明', 'the api key settings page'],
  ['token 计数', 'token count 12345678'],
  ['private key 文件路径', 'private key C:\\keys\\id_rsa'],
  ['secret santa', 'secret santa gifts'],
  ['sha512 base64', 'qGibQfwGipFTz2uzln+YB5kR07SXUuVIly+Itx2SHdWI35yarvv6YaWPJ1aA3XvJM1h94T2Vc5rIbUC/coik2A=='],
];
let fail = 0;
for (const [n, t] of HIT) { const h = S.scan(t); if (!h.length) { fail++; console.log('FAIL 应命中:', n); } else console.log('PASS 命中', n.padEnd(18), h.map(x => x.label + ' ' + x.preview).join(' | ')); }
for (const [n, t] of MISS) { const h = S.scan(t); if (h.length) { fail++; console.log('FAIL 误报:', n, '→', h.map(x => x.label + ' ' + x.preview).join(' | ')); } else console.log('PASS 不报', n); }
// redact 行为
const t = 'a ' + fake('sk-proj-', 48) + ' b';
const r = S.redact(t);
if (r !== 'a [REDACTED:API_KEY] b') { fail++; console.log('FAIL redact →', r); } else console.log('PASS redact');
if (S.preview(fake('sk-proj-', 48)).includes(fake('sk-proj-', 48).slice(6, 20))) { fail++; console.log('FAIL preview 泄露中段'); } else console.log('PASS preview 只露头尾');
console.log(fail ? `\n${fail} 项失败` : `\n全部通过（命中 ${HIT.length}，误报陷阱 ${MISS.length}）`);
process.exit(fail ? 1 : 0);
