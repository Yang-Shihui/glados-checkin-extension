// popup.js 渲染函数单测（DOM/chrome 桩执行；纯 Node 运行：node tests/popup.test.js）
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "..", "popup.js"), "utf8");

const captured = {};
const elFactory = (id) => ({
  addEventListener() {},
  setAttribute(k, v) { captured[id + ":attr:" + k] = v; },
  set innerHTML(v) { captured[id + ":html"] = v; captured[id + ":writes"] = (captured[id + ":writes"] || 0) + 1; },
  set textContent(v) { captured[id + ":text"] = v; },
  set className(v) { captured[id + ":cls"] = v; },
});
const stubState = { storage: {} };
const stub = {
  document: {
    getElementById: (id) => elFactory(id),
    documentElement: { classList: { toggle(name, on) { captured["html:class:" + name] = on; } } },
  },
  chrome: {
    runtime: { sendMessage: async () => {}, getManifest: () => ({ version: "test" }) },
    storage: {
      local: {
        async get(keys) {
          const d = stubState.storage;
          const out = {};
          for (const k of [].concat(keys)) if (d[k] !== undefined) out[k] = d[k];
          return out;
        },
      },
    },
  },
};
const fn = new Function(
  "document", "chrome",
  src + "\nreturn { esc, pillHtml, fullMsg, okRow, acctHtml, histHtml, renderBanner, render };"
);
const api = fn(stub.document, stub.chrome);
const today = api.esc(new Date().toLocaleDateString("sv-SE"));

let fail = 0;
const check = (name, html, mustHave, mustNotHave) => {
  for (const s of mustHave) if (!String(html).includes(s)) { console.log("FAIL", name, "缺少:", s); fail++; }
  for (const s of mustNotHave) if (String(html).includes(s)) { console.log("FAIL", name, "不应含:", s); fail++; }
  if (!fail) console.log("PASS", name);
};

// 1) 横幅-成功态（今天已签 + 完成时间）
api.renderBanner({ lastSuccessDate: today, history: [{ date: today, time: "14:04", status: "success" }] },
  [{ who: "a@example.com", status: "already", points: 0, balance: 308, streak: 3 }], false);
check("横幅-成功", captured["banner:cls"] + "|" + captured["banner:html"],
  ["banner ok", "今日全部已签", "14:04 完成"], ["今日 +"]);

// 1b) 横幅-重跑后完成时间仍取今天真正签到成功的那一行
api.renderBanner({ lastSuccessDate: today, history: [
  { date: today, time: "15:00", status: "already" },
  { date: today, time: "12:31", status: "success" },
]}, [{ who: "a@example.com", status: "already" }], false);
check("横幅-重跑不覆盖完成时间", captured["banner:html"], ["12:31 完成"], ["15:00 完成"]);

// 2) 横幅-成功态带今日收益（第 4 参数：从历史汇总的今日 point）
api.renderBanner({ lastSuccessDate: today, history: [{ date: today, time: "14:04", status: "success" }] },
  [{ who: "a@example.com", status: "success", points: 7, balance: 315 }], false, 7);
check("横幅-增量", captured["banner:html"], ["今日 +7"], []);

// 3) 横幅-运行态（1/2 + 实时动作）
api.renderBanner({ running: true, progress: "14:04 已完成 1/2 · 当前签到 45s" },
  [{ who: "a@example.com", status: "already" }, { who: "b@example.com", status: "signing", detail: "等待验证结果 (45s)" }], true);
check("横幅-运行", captured["banner:cls"] + "|" + captured["banner:html"],
  ["banner run", "签到中 1/2", "等待验证结果 (45s)"], []);

// 4) 横幅-失败态（仅限今天的运行）/ 跨天不误报 / 未登录提示 / 空闲态
api.renderBanner({ lastResultsDate: today, lastSuccessDate: "2000-01-01" }, [{ who: "a", status: "failed" }], false);
check("横幅-失败(今日)", captured["banner:cls"] + "|" + captured["banner:html"],
  ["banner err", "今日未完成", "将自动重试"], []);
const yst = "2026-11-13";
api.renderBanner({ lastResultsDate: yst, lastSuccessDate: yst },
  [{ who: "a", status: "already" }], false);
check("横幅-跨天不误报", captured["banner:cls"] + "|" + captured["banner:html"],
  ["banner idle", "待签到"], ["今日未完成", "banner err"]);
api.renderBanner({ lastResultsDate: today, lastSuccessDate: "2000-01-01" },
  [{ who: "a", status: "not-logged-in" }], false);
check("横幅-未登录提示", captured["banner:html"], ["需要先在控制台登录"], ["将自动重试"]);
api.renderBanner({}, [], false);
check("横幅-空闲", captured["banner:cls"] + "|" + captured["banner:html"], ["banner idle", "待签到"], []);

// 5) 账号卡：已签 + 今日收益 + 积分/连签（不出现英文样板）
check("账号卡-已签",
  api.acctHtml({ who: "user1@example.com", status: "already", points: 0, balance: 340, streak: 5, todayGain: 5 }),
  ["user1@example.com", "今日已签", "今日 +5", "积分 340", "连签 5 天"],
  ["Today", "+0"]);

// 6) 账号卡：真签到 +7 → 绿色增量
check("账号卡-+7",
  api.acctHtml({ who: "x", status: "success", points: 7, balance: 315 }),
  ["签到成功", "+7", "积分 315"],
  []);

// 6b) 剩余天数：账号卡首行轻文字（≤7 天琥珀提示）+ 历史行拼接
check("账号卡-剩余天数",
  api.acctHtml({ who: "x", status: "already", balance: 939, streak: 35, leftDays: 192 }),
  ['class="left-days"', "剩余 192 天", "积分 939", "连签 35 天"],
  ["left-days low"]);
check("账号卡-剩余天数临期",
  api.acctHtml({ who: "x", status: "already", balance: 25, streak: 39, leftDays: 4 }),
  ['class="left-days low"', "剩余 4 天"],
  []);
check("历史行-剩余天数",
  api.histHtml({ date: "2026-12-19", time: "10:16", who: "x", status: "success", points: 5, balance: 944, streak: 36, leftDays: 192 }),
  ["积分 944 · 连签 36 天 · 剩余 192 天"],
  []);

// 6c) 本地移出签到账号：卡片有移除按钮；被移出账号不显示卡片、进入恢复列表
check("账号卡-移除按钮",
  api.acctHtml({ who: "user1@example.com", status: "already", balance: 10 }),
  ['data-remove="user1@example.com"', "acct-remove", ">移出<"],
  []);
check("非邮箱行无移除按钮",
  api.acctHtml({ who: "账号列表", status: "error", message: "x" }),
  [],
  ["data-remove"]);

// 7) 账号卡：失败 → 截断原因 + tooltip 全文
const longMsg = "Error in invocation of scripting.executeScript(scripting.ScriptInjection injection): Unexpected property";
const fHtml = api.acctHtml({ who: "后续账号流程", status: "error", message: longMsg });
if (!fHtml.includes(">" + longMsg.slice(0, 46) + "…</span>")) { console.log("FAIL 失败原因未按 46 字截断"); fail++; }
else console.log("PASS 失败原因截断");
check("失败药丸", fHtml, ["pill err", 'title="' + longMsg], []);

// 8) 账号卡：进行中 → 转圈 + 详情
check("账号卡-签到中",
  api.acctHtml({ who: "当前账号", status: "signing", detail: "等待验证结果 (8s)" }),
  ["spin", "pill warn", "等待验证结果 (8s)"],
  []);

// 9) XSS 转义
const xss = api.acctHtml({ who: "<script>alert(1)</script>", status: "error", message: '<img onerror=1> x"y' });
if (xss.includes("<script>") || xss.includes("<img")) { console.log("FAIL XSS 未转义"); fail++; }
else console.log("PASS XSS 转义");

// 10) 历史行：日期缩写 + 增量
check("历史行",
  api.histHtml({ date: "2026-11-14", time: "14:04", who: "user1@example.com", status: "success", points: 7 }),
  ["11-14 14:04", "user1@example.com", "签到成功", "+7"],
  []);

// 11) 历史还原行：切回对象可见
check("历史还原行",
  api.histHtml({ date: "2026-11-14", time: "15:00", who: "还原", status: "restored", message: "已切回 user2@example.com" }),
  ["15:00", "还原", "已还原", "已切回 user2@example.com"],
  []);

// 12) 历史行 [自动] 标注：auto 显示、manual 不显示
check("历史行-自动标注",
  api.histHtml({ date: "2026-11-14", time: "21:15", who: "user1@example.com", status: "already", trigger: "auto" }),
  ["[自动] 11-14 21:15"],
  []);
check("历史行-手动无标注",
  api.histHtml({ date: "2026-11-14", time: "14:04", who: "user1@example.com", status: "success", points: 7 }),
  ["11-14 14:04"],
  ["[自动]"]);

// 13) 进行中状态清点：pending/signing/switching/busy 都带 spinner
for (const s of ["pending", "signing", "switching", "busy"]) {
  if (!api.pillHtml(s).includes("spin")) { console.log("FAIL", s, "缺 spinner"); fail++; }
}
console.log("PASS spinner 状态");

// 14) render 级：还原状态渲染为独立提示行（不是账号卡）+ 横幅仍绿
(async () => {
  // 6c-render) 本地移出签到账号：被移出账号不显示卡片、进入恢复列表、不进实时成卡
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already", balance: 19, streak: 35, leftDays: 192 },
      { who: "user2@example.com", status: "already", balance: 939, streak: 34, leftDays: 45 },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
    ignoredAccounts: ["user2@example.com"],
  };
  await api.render();
  check("移出账号不显示卡片", captured["accounts:html"], ["user1@example.com"], ["user2@example.com"]);
  check("移出账号进恢复列表", captured["hidden-accounts:html"],
    ["已移出的签到账号", "user2@example.com", 'data-restore="user2@example.com"', "恢复"], []);
  stubState.storage = {
    running: false, history: [], ignoredAccounts: ["user2@example.com"],
    livePoints: { updatedAt: Date.now(), byWho: {
      "user1@example.com": { balance: 10, streak: 1, leftDays: 20 },
      "user2@example.com": { balance: 99, streak: 9, leftDays: 90 },
    } },
  };
  await api.render();
  check("移出账号不进实时成卡", captured["accounts:html"], ["user1@example.com"], ["user2@example.com"]);

  // 14) render 级：还原状态渲染为独立提示行（不是账号卡）+ 横幅仍绿
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already", balance: 585, streak: 5 },
      { who: "user2@example.com", status: "already", balance: 320, streak: 3 },
      { who: "还原", status: "restored", message: "已切回 user1@example.com", balance: 585, streak: 1 },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
  };
  await api.render();
  check("还原提示行", captured["accounts:html"],
    ["user1@example.com", "user2@example.com", "会话已切回运行前账号（user1@example.com）"],
    ['class="who">还原']);
  check("还原后横幅仍绿", captured["banner:cls"], ["banner ok"], []);
  if (api.okRow({ status: "restored" })) console.log("PASS restored 计入成功");
  else { console.log("FAIL restored 不计成功"); fail++; }

  // 15) render 级：还原失败 → 独立提示行 + 横幅仍绿（不计成败）
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already", balance: 585, streak: 5 },
      { who: "会话还原", status: "restore-failed", message: "未能切回原账号，可在控制台手动切换" },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
  };
  await api.render();
  check("还原失败提示行", captured["accounts:html"],
    ["未能切回运行前账号", "user1@example.com"],
    ['class="who">会话还原']);
  check("还原失败横幅仍绿", captured["banner:cls"], ["banner ok"], []);

  // 16) 单账号引导提示：仅 1 个账号且成功时显示
  stubState.storage = {
    lastResults: [{ who: "user1@example.com", status: "already", balance: 585, streak: 5 }],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
  };
  await api.render();
  check("单账号提示", captured["accounts:html"], ["只检测到 1 个账号"], []);
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already", balance: 585, streak: 5 },
      { who: "user2@example.com", status: "already", balance: 320, streak: 3 },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
  };
  await api.render();
  check("双账号无提示", captured["accounts:html"], ["user2@example.com"], ["只检测到 1 个账号"]);

  // 17) render 级：账号卡显示各自的今日收益（来自当天历史的成功行汇总）
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already", balance: 585, streak: 5 },
      { who: "user2@example.com", status: "already", balance: 320, streak: 3 },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false,
    history: [
      { date: today, time: "14:04", who: "user1@example.com", status: "success", points: 6 },
      { date: today, time: "14:04", who: "user2@example.com", status: "success", points: 2 },
    ],
  };
  await api.render();
  check("账号卡-今日收益", captured["accounts:html"],
    ["今日 +6", "今日 +2"],
    ["今日 +8"]);

  // 18) 重跑跳过的"今日已签"账号行（无实时 balance/streak）：从当天历史回填积分/连签
  stubState.storage = {
    lastResults: [
      { who: "user1@example.com", status: "already" },
      { who: "user2@example.com", status: "already" },
    ],
    lastResultsDate: today, lastSuccessDate: today, running: false,
    history: [
      { date: today, time: "14:04", who: "user2@example.com", status: "already" },
      { date: today, time: "14:04", who: "user1@example.com", status: "success", points: 7, balance: 592, streak: 5 },
      { date: today, time: "14:04", who: "user2@example.com", status: "success", points: 12, balance: 939, streak: 34 },
    ],
  };
  await api.render();
  check("账号卡-已签回填积分连签", captured["accounts:html"],
    ["积分 592", "连签 5 天", "积分 939", "连签 34 天"],
    []);

  // 19) 等待人工验证入口用 <button>（键盘可达，review P1）+ 空态有引导文案
  stubState.storage = {
    running: true,
    runState: { active: true, challengeNotified: true, accounts: [{ who: "user1@example.com", status: "signing" }] },
    history: [], lastResultsDate: today, lastSuccessDate: today,
  };
  await api.render();
  check("等待验证入口-按钮语义", captured["accounts:html"],
    ['<button type="button"', 'id="focus-verify"', "等待人工点击 Cloudflare 验证"],
    ['<div class="restore-note warn" id="focus-verify"']);
  check("空态引导文案", captured["list:html"],
    ["暂无记录——每天 12:15~12:45、19:00~19:20 会自动签到"],
    []);

  // 20) 同状态重复 render 不重写 DOM（1.5s 刷新不冲掉键盘焦点/选中文本）
  stubState.storage = {
    lastResults: [{ who: "user1@example.com", status: "already", balance: 585, streak: 5 }],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
  };
  await api.render();
  const w1 = [captured["banner:writes"], captured["accounts:writes"], captured["list:writes"]];
  await api.render();
  const w2 = [captured["banner:writes"], captured["accounts:writes"], captured["list:writes"]];
  if (w1[0] === w2[0] && w1[1] === w2[1] && w1[2] === w2[2]) console.log("PASS 同状态重复render不重写DOM");
  else { console.log("FAIL 同状态重复render不重写DOM", w1, w2); fail++; }

  // 21) 历史行 already 不再写"今日已签"（跨天看旧记录不误导）
  check("历史行-已签不写今日", api.histHtml({ date: "2026-12-15", time: "16:29", who: "user2@example.com", status: "already", balance: 915, streak: 32 }),
    ["12-15 16:29", "已签过"], ["今日已签"]);

  // 22) 隔天还没跑时展示的是上次结果：加"上次运行结果（日期）"标注，already 用"已签过"
  const ystDate = new Date(Date.now() - 86400000).toLocaleDateString("sv-SE");
  stubState.storage = {
    lastResults: [{ who: "user1@example.com", status: "already", balance: 585, streak: 5 }],
    lastResultsDate: ystDate, lastSuccessDate: ystDate, running: false, history: [],
  };
  await api.render();
  check("隔天旧结果标注", captured["accounts:html"],
    ["上次运行结果（" + ystDate.slice(5) + "）", "已签过"],
    ["今日已签"]);

  // 23) 没有 lastResults、回退显示中断现场 runState 时：隔天同样要有日期标注 + 已签过
  stubState.storage = {
    runState: {
      active: false,
      startedAt: Date.now() - 86400000,
      accounts: [{ who: "user1@example.com", status: "already", balance: 585, streak: 5 }],
    },
    lastResults: [], running: false, history: [],
  };
  await api.render();
  check("隔天中断现场标注", captured["accounts:html"],
    ["上次运行结果（" + ystDate.slice(5) + "）", "已签过"],
    ["今日已签"]);

  // 23b) 中断现场缺 startedAt 时用 lastResultsDate 兜底 stale 标注
  stubState.storage = {
    running: false, history: [], lastResults: [], lastResultsDate: ystDate, lastSuccessDate: ystDate,
    runState: { active: false, accounts: [{ who: "user1@example.com", status: "already", balance: 10, streak: 1 }] },
  };
  await api.render();
  check("中断现场缺 startedAt 用 lastResultsDate 标注", captured["accounts:html"],
    ["上次运行结果（" + ystDate.slice(5) + "）", "已签过"], ["今日已签"]);

  // 24) 自动签到开关：暂停时横幅副文案说明已暂停、开关显示暂停态与 aria-checked=false
  stubState.storage = { running: false, enabled: false, lastSuccessDate: ystDate, lastResultsDate: ystDate, history: [] };
  await api.render();
  check("自动签到暂停文案", captured["banner:html"] + "|" + captured["auto-toggle:html"],
    ["自动签到已暂停", "自动签到 暂停"], ["随机自动运行"]);
  check("自动签到开关-aria", String(captured["auto-toggle:attr:aria-checked"]), ["false"], []);
  stubState.storage = { running: false, enabled: true, lastSuccessDate: ystDate, lastResultsDate: ystDate, history: [] };
  await api.render();
  check("自动签到开启文案", captured["auto-toggle:html"], ["自动签到 开"], ["暂停"]);

  // 25) 可兑标签：按最高可兑档（500/200/100 → 100/30/10 天）；不足不显示
  check("可兑 100 天", api.acctHtml({ who: "u", status: "already", balance: 927, streak: 30 }), ["可兑 100 天"], []);
  check("可兑 30 天", api.acctHtml({ who: "u", status: "already", balance: 250, streak: 30 }), ["可兑 30 天"], []);
  check("可兑 10 天", api.acctHtml({ who: "u", status: "already", balance: 120, streak: 30 }), ["可兑 10 天"], []);
  check("可兑不足", api.acctHtml({ who: "u", status: "already", balance: 99, streak: 30 }), [], ["可兑"]);

  // 26) 实时积分刷新：livePoints 覆盖本轮积分/连签/剩余天数；没有结果行时用实时数据直接成卡（已同步）
  stubState.storage = {
    lastResults: [{ who: "user1@example.com", status: "already", balance: 585, streak: 5, leftDays: 10 }],
    lastResultsDate: today, lastSuccessDate: today, running: false, history: [],
    livePoints: { updatedAt: Date.now(), byWho: { "user1@example.com": { balance: 939, streak: 40, leftDays: 180 } } },
  };
  await api.render();
  check("实时积分覆盖", captured["accounts:html"], ["积分 939", "连签 40 天", "剩余 180 天", "可兑 100 天"], ["积分 585", "剩余 10 天"]);
  stubState.storage = {
    running: false, history: [],
    livePoints: { updatedAt: Date.now(), byWho: { "user1@example.com": { balance: 150, streak: 3, leftDays: 88 } } },
  };
  await api.render();
  check("仅实时积分成卡", captured["accounts:html"], ["已同步", "积分 150", "剩余 88 天", "可兑 10 天"], []);
  check("刷新按钮显示已刷新", captured["refresh-points:html"], ["svg", 'width="16"', "已刷新"], []);

  // 27b) 隔天 livePoints 不覆盖行、不显示已刷新
  stubState.storage = {
    running: false, history: [], lastSuccessDate: yst, lastResultsDate: yst,
    lastResults: [{ who: "a@example.com", status: "already", balance: 10, streak: 1 }],
    livePoints: { updatedAt: Date.now() - 86400000, byWho: { "a@example.com": { balance: 999, streak: 9 } } },
  };
  await api.render();
  check("隔天实时积分不覆盖", captured["accounts:html"], ["上次运行结果", "积分 10", "连签 1 天"], ["999", "连签 9 天", "已同步"]);
  check("隔天刷新按钮不显示已刷新", captured["refresh-points:html"], ["刷新积分"], ["已刷新"]);

  // 27) 刷新中状态（refreshingPoints 时间戳未过期）
  stubState.storage = { running: false, history: [], refreshingPoints: Date.now() };
  await api.render();
  check("刷新中状态", captured["refresh-points:html"], ["刷新中"], []);

  // 28) 深色主题开关：darkTheme=true 加 html.dark + aria-checked=true + 提示切回浅色，false 反之
  stubState.storage = { running: false, history: [], darkTheme: true };
  await api.render();
  check("深色主题开", String(captured["html:class:dark"]) + "|" + captured["theme-toggle:attr:aria-checked"] + "|" + captured["theme-toggle:attr:aria-label"],
    ["true|true|切换到浅色主题"], []);
  stubState.storage = { running: false, history: [], darkTheme: false };
  await api.render();
  check("深色主题关", String(captured["html:class:dark"]) + "|" + captured["theme-toggle:attr:aria-checked"] + "|" + captured["theme-toggle:attr:aria-label"],
    ["false|false|切换到深色主题"], []);

  // 29) popup.html 静态样式：主题拨钮、图标尺寸、工具条无边框、主按钮墨色、可兑琥珀色
  const html = fs.readFileSync(path.join(__dirname, "..", "popup.html"), "utf8");
  const cssChecks = [
    ["主题开关为胶囊拨钮40x24", html.includes('id="theme-toggle" class="theme-sw" role="switch"') && html.includes("width: 40px; height: 24px;")],
    ["主题拨钮滑块行程与图标", html.includes("transform: translateX(16px)") && html.includes('width="13" height="13"')],
    ["开关放大到26x14", html.includes(".sw { position: relative; width: 26px; height: 14px;")],
    ["工具条按钮无边框", html.includes("border: 0; border-radius: 8px; background: transparent;")],
    ["主按钮墨色渐变", html.includes("linear-gradient(180deg, var(--cta-top), var(--cta-bot))") && !html.includes("linear-gradient(180deg, #0A7D53, #086947)")],
    ["可兑标签琥珀色", html.includes("background: var(--amber-tint); color: var(--amber);")],
    ["积分/连签无底色", html.includes(".stat { display: inline-block; color: var(--ink-2);") && !html.includes("background: var(--paper); color: var(--ink-2); font-size: 11.5px;")],
    ["剩余天数无底色+临期琥珀", html.includes(".left-days { display: inline-block; color: var(--muted);") && html.includes(".left-days.low { color: var(--amber); }")],
    ["添加账号入口", html.includes('id="add-account"') && html.includes("添加账号")],
    ["账号移除与恢复样式", html.includes(".acct-remove") && html.includes(".hidden-block")],
  ];
  for (const [name, ok] of cssChecks) {
    if (ok) console.log("PASS", name);
    else { console.log("FAIL", name); fail++; }
  }

  console.log(fail === 0 ? "=== popup 渲染单测全部通过 ===" : fail + " 处失败");
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error("测试崩溃:", e); process.exit(1); });
