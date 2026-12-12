// rulecheck 单测：node rulecheck.test.js
const R = require('./rulecheck');
let ok = 0, bad = 0;
const ids = (t, o) => R.check(t, o).map(x => x.id).sort().join(',');
const T = (name, got, want) => { if (got === want) ok++; else { bad++; console.log('✗ ' + name + '  得到[' + got + '] 期望[' + want + ']'); } };
const ZH = { lang: 'zh' };
const P = 'C:\\Users\\me\\proj\\out.png';

// —— 语言
T('纯英文长回复', ids('The self-test passed and I pushed the commit to origin. Next I will refresh the window and check the banner again for regressions.', ZH), 'lang');
T('中文夹术语', ids('自检 18/18 通过，commit a191e38 已 push 到 origin/main。前端用 EventSource 订阅，tok/s 按 output ÷ modelMs 计算。', ZH), '');
T('英文全在代码块里', ids('改动如下：\n```js\nconst x = await fetch(url).then(r => r.json()); // fetch the config and parse the json body now\n```\n以上。', ZH), '');
T('短英文不报', ids('Done. Pushed.', ZH), '');
T('NO_REPLY 跳过', ids('NO_REPLY', ZH), '');
T('lang=off 不查', ids('The self-test passed and I pushed the commit to origin. Next I will refresh the window and check again.', { lang: 'off' }), '');
T('auto 跟随英文用户', ids('自检全部通过，已经推送到远端仓库，刷新窗口即可看到新的横幅提示效果，欢迎再测试一次。', { lang: 'auto', userText: 'Please check whether the banner works after refresh and tell me the result.' }), 'lang');
T('auto 跟随中文用户', ids('The self-test passed and I pushed the commit to origin. Next I will refresh the window.', { lang: 'auto', userText: '帮我看看刷新以后横幅还在不在，然后告诉我结果' }), 'lang');
T('英文链接文字不计', ids('参考 [Understanding LSTM Networks and other essays by Chris Olah](https://colah.github.io/posts/2015-08-Understanding-LSTMs/) 这篇文章。', ZH), '');

// —— 路径
T('裸路径', ids('文件在 ' + P + ' 里。', ZH), 'path_bare');
T('反引号路径', ids('文件在 `' + P + '` 里。', ZH), '');
T('代码块里的路径', ids('运行：\n```\ncd ' + P + '\n```', ZH), '');
T('URL 不算路径', ids('见 https://github.com/x/y/blob/main/a.js 。', ZH), '');
T('~ 缩写', ids('配置在 `~/.claude/settings.json`。', ZH), 'path_abbr');
T('… 缩写', ids('图片在 `C:\\Users\\…\\workspace\\a.png`。', ZH), 'path_abbr');
T('相对路径', ids('看 `../assets/logo.png`。', ZH), 'path_abbr');
T('owner/repo 不算', ids('仓库 `yetone/magpie` 的写法。', ZH), '');
T('命令不算', ids('运行 `node rulecheck.test.js` 即可。', ZH), '');
T('盘符后冒号结尾', ids('保存到 `D:\\claw-studio\\promo\\`。', ZH), '');

// —— 完成无证据
T('完成无证据', ids('功能已经完成，你刷新一下就能用。', ZH), 'done_noev');
T('完成有自检', ids('功能已经完成，自检 18/18。', ZH), '');
T('完成有截图', ids('已修复，截图见上。', ZH), '');
T('"未完成"不算', ids('第二步还未完成，等你确认。', ZH), '');
T('工具里有测试', R.check('已完成，刷新即可。', { lang: 'zh', tools: [{ name: 'exec', args: 'node selftest.js' }] }).length + '', '0');

// —— 按轮
const turn = (a, o) => R.checkTurn(a, o).map(x => x.id).join(',');
T('轮：过程消息英文', turn(['Now I will patch server.js and restart it so the new route is available for the frontend.', '改好了，自检 18/18 通过。'], ZH), 'lang');
T('轮：全中文', turn(['先改 server.js。', '改好了，自检 18/18 通过。'], ZH), '');
T('轮：路径只查最后一条', turn(['看 ' + P, '改好了，自检通过，文件 `' + P + '`。'], ZH), '');
T('轮：count', String((R.checkTurn(['The patch applied cleanly and the server restarted without any errors at all today.', 'Self-test passed and the commit has been pushed to the origin remote branch.'], ZH)[0] || {}).count), '2');

console.log(`rulecheck: ${ok} 通过, ${bad} 失败`);
process.exit(bad ? 1 : 0);
