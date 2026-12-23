// 集成测试：模拟 chrome.* 与 GLaDOS 页面，端到端跑 background.js 的完整状态机
// 运行：node tests/integration.test.js（约 2 分钟，纯 Node 无依赖）
//
// 模拟的"服务端"行为：
//   - 两个绑定账号 orig(111222)/other(333444)，other 今天已签
//   - /api/user/accounts 只返回 other（与真实站点一致）
//   - /api/user/info 返回当前会话账号的 email/id；/api/user/points 返回积分/连签
//   - 点击签到按钮 1.2 秒后页面产生签到响应（写入 marker 属性）
//   - /api/user/accounts/switch 真正切换 mock 会话（可断言"切回"是否生效）
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.join(__dirname, "..", "background.js"), "utf8");

const CHECKIN_URL = "https://glados.rocks/console/checkin";
let fail = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log("PASS", name, extra || "");
  else { console.log("FAIL", name, extra || ""); fail++; }
};

function mkLC() {
  const ls = [];
  return { addListener(cb) { ls.push(cb); }, async fire(...a) { for (const cb of ls) await cb(...a); } };
}

function makeEnv(opts = {}) {
  const store = {};
  const alarms = {};
  const switchLog = [];
  const notifLog = [];
  const notifCleared = [];
  const badgeLog = [];
  const activeLog = [];
  const tabs = {};
  let nextTabId = 1;
  let sessionAccount = "orig";
  const accountsState = {
    orig: { email: "orig@example.com", uid: 111222, signed: false, points: 108, streak: 1, leftDays: 192 },
    other: { email: "other@example.com", uid: 333444, signed: true, points: 340, streak: 5, leftDays: 45 },
  };
  const cookieStore = {
    "gld:sess|glados.rocks|/": { name: "gld:sess", value: "orig_sess", domain: "glados.rocks", path: "/", secure: true },
    "gld:sess.sig|glados.rocks|/": { name: "gld:sess.sig", value: "orig_sig", domain: "glados.rocks", path: "/", secure: true },
  };

  // 模拟页面（按当前会话账号的"已签状态"生成）
  function pageFor() {
    const acct = accountsState[sessionAccount];
    if (opts.loggedOut || !acct) {
      return { bodyText: "Create a free account Log in", hasCheckinButton: false, marker: null, clicked: false };
    }
    if (acct.signed) {
      return { bodyText: "console body Return tomorrow for more points.", hasCheckinButton: false, marker: null, clicked: false };
    }
    if (opts.autoVerify) {
      // 新版 UI：未签账号的页面自动进入"验证中"状态，无按钮、DOM 探测不可见
      return { bodyText: "Points Trend Checking in ... Verifying Cloudflare check is slow on this network", hasCheckinButton: false, marker: null, clicked: false };
    }
    return { bodyText: "console body Check in", hasCheckinButton: true, marker: null, clicked: false };
  }

  function simulateCheckin(page) {
    const acct = accountsState[sessionAccount];
    acct.signed = true;
    if (!opts.failMarker) {
      acct.points += 7;
      acct.streak += 1;
    }
    page.marker = opts.failMarker
      ? JSON.stringify({ code: 5, reason: "turnstile", message: "Cloudflare verification failed" })
      : JSON.stringify({ code: 0, message: "Check-in success", points: 7 });
    page.bodyText += " 签到成功";
  }

  function docFor(page) {
    return {
      // marker 属性映射 page.marker——真实站点里由 patchNet 的 mark() 写入，语义一致
      documentElement: {
        getAttribute(n) { return n === "data-glados-checkin" ? page.marker || null : null; },
        setAttribute(n, v) { if (n === "data-glados-checkin") page.marker = v; },
      },
      title: "GLaDOS",
      body: { get innerText() { return page.bodyText; } },
      querySelector(sel) {
        if (sel.includes("challenges.cloudflare.com")) {
          return page.challenge ? { src: "https://challenges.cloudflare.com/x" } : null;
        }
        if (sel.includes("cf-turnstile-response")) {
          return page.challenge ? { value: page.turnstileSolved ? "tok" : "" } : null;
        }
        return null;
      },
      querySelectorAll() {
        if (page.hasCheckinButton && !page.clicked) {
          return [{
            innerText: "Check in",
            click() {
              page.clicked = true;
              if (opts.challenge) { page.challenge = true; } // 点击后出现 Turnstile，等人工点击
              else if (opts.slowPunch) { setTimeout(() => simulateCheckin(page), 20000); } // 慢响应：模拟无法被 DOM 探测的验证等待
              else { setTimeout(() => simulateCheckin(page), 1200); }
            },
          }];
        }
        return [];
      },
    };
  }

  function worldFor(tab, isMain) {
    // window 全局按 world 缓存（模拟隔离世界的持久性），
    // 但 document 必须每次重绑——整页导航后旧 document 的 marker 不能残留
    if (isMain) {
      if (!tab.mainWorld) tab.mainWorld = { window: {} };
      tab.mainWorld.document = tab.doc;
      return tab.mainWorld;
    }
    if (!tab.isoWorld) tab.isoWorld = { window: {} };
    tab.isoWorld.document = tab.doc;
    return tab.isoWorld;
  }

  async function fetchMock(u, o) {
    u = String(u);
    const json = (d) => ({ ok: true, status: 200, json: async () => d, text: async () => JSON.stringify(d) });
    const notFound = { ok: false, status: 404, json: async () => { throw new Error("404"); }, text: async () => "Not Found" };
    if (u === "/api/user/accounts") {
      if (opts.loggedOut || !accountsState[sessionAccount]) return json({ code: -2, message: "session invalid" });
      return json({ code: 0, data: [{ userId: 333444, email: "other@example.com" }] });
    }
    if (u === "/api/user/info") {
      if (opts.loggedOut || !accountsState[sessionAccount]) return json({ code: -2 });
      const a = accountsState[sessionAccount];
      return json({ code: 0, data: { email: a.email, id: a.uid } });
    }
    if (u === "/api/user/status") {
      if (opts.loggedOut || !accountsState[sessionAccount]) return json({ code: -2 });
      const a = accountsState[sessionAccount];
      return json({ code: 0, data: { email: a.email, leftDays: a.leftDays } });
    }
    if (u === "/api/user/points") {
      if (opts.loggedOut || !accountsState[sessionAccount]) return json({ code: -2 });
      const a = accountsState[sessionAccount];
      return json({ code: 0, points: a.points, streak: a.streak });
    }
    if (u === "/api/user/accounts/switch" && o && o.method === "POST") {
      const body = JSON.parse(o.body);
      const key = Object.keys(accountsState).find((k) => accountsState[k].uid === body.userId);
      if (!key) return json({ code: -1, message: "no such account" });
      sessionAccount = key;
      switchLog.push(body.userId);
      cookieStore["gld:sess|glados.rocks|/"].value = "sess_" + key;
      return json({ code: 0, message: "switched" });
    }
    return notFound;
  }

  const msgLC = mkLC();
  const alarmLC = mkLC();
  const chrome = {
    storage: {
      local: {
        async get(keys) {
          const out = {};
          for (const k of [].concat(keys)) if (store[k] !== undefined) out[k] = store[k];
          return out;
        },
        async set(o) { Object.assign(store, o); },
        async remove(keys) { for (const k of [].concat(keys)) delete store[k]; },
      },
    },
    alarms: {
      create(name, opts2) { alarms[name] = opts2; },
      clear(name) { const had = name in alarms; delete alarms[name]; return had; },
      onAlarm: alarmLC,
    },
    runtime: {
      onInstalled: mkLC(),
      onStartup: mkLC(),
      onMessage: msgLC,
      getManifest: () => ({ version: "0.0.0-test" }),
    },
    tabs: {
      async create(o) {
        const id = nextTabId++;
        tabs[id] = { id, url: o.url, status: "complete", active: !!o.active, page: pageFor(), doc: null };
        tabs[id].doc = docFor(tabs[id].page);
        return { id };
      },
      async get(id) { const t = tabs[id]; if (!t) throw new Error("No such tab " + id); return t; },
      async update(id, o) {
        const t = tabs[id];
        if (!t) throw new Error("No such tab");
        if (o.url) { t.url = o.url; t.page = pageFor(); t.doc = docFor(t.page); }
        if ("active" in o) { t.active = o.active; activeLog.push(o.active); }
        return t;
      },
      async remove(id) { delete tabs[id]; },
    },
    cookies: {
      async getAll() { return Object.values(cookieStore).map((c) => ({ ...c })); },
      async set(d) {
        const key = `${d.name}|${d.domain || "glados.rocks"}|${d.path || "/"}`;
        cookieStore[key] = { name: d.name, value: d.value, domain: d.domain || "glados.rocks", path: d.path || "/", secure: !!d.secure };
        return { ...cookieStore[key] };
      },
      async remove(d) {
        for (const k of Object.keys(cookieStore)) if (cookieStore[k].name === d.name) delete cookieStore[k];
        return {};
      },
    },
    scripting: {
      async executeScript(opts) {
        const t = tabs[opts.target.tabId];
        if (!t) throw new Error("No such tab " + opts.target.tabId);
        const w = worldFor(t, opts.world === "MAIN");
        const fn = new Function(
          "window", "document", "location", "fetch", "__args",
          `return (${opts.func.toString()})(...__args);`
        );
        const result = await fn(w.window, w.document, { href: t.url }, fetchMock, opts.args || []);
        return [{ result }];
      },
    },
    action: {
      async setBadgeText(o) { badgeLog.push(o.text); },
      async setBadgeBackgroundColor() {},
    },
    notifications: {
      create(...args) { notifLog.push(args.length > 1 ? args[1] : args[0]); },
      clear(id) { notifCleared.push(id); return true; },
      onClicked: mkLC(),
      onButtonClicked: mkLC(),
    },
  };

  async function waitDone(timeoutMs = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (store.running === false) return;
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error("运行超时未结束，progress=" + store.progress);
  }

  return { chrome, store, alarms, switchLog, notifLog, notifCleared, badgeLog, activeLog, tabs, cookieStore, accountsState, msgLC, alarmLC, waitDone };
}

// ===== 场景 1：新鲜日，两账号，真签到 + 切换 + 还原（主路径）=====
async function scenarioFreshSuccess() {
  console.log("--- 场景 1：新鲜日全流程 ---");
  const E = makeEnv({});
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone();

  const res = E.store.lastResults;
  console.log("[S1-RES]", JSON.stringify(res));
  ok(res.length === 3, "结果行数 3（账号0+账号1+还原）", `实际 ${res.length}`);
  ok(
    res[0].status === "success" && res[0].points === 7,
    "账号0 真签到成功 +7",
    JSON.stringify(res[0]).slice(0, 200)
  );
  ok(res[0].who === "orig@example.com", "row0 邮箱来自身份接口");
  ok(res[0].balance === 115 && res[0].streak === 2, "row0 签到后积分/连签刷新为最新（108+7=115，连签 2）");
  ok(res[0].leftDays === 192, "row0 剩余天数来自 /user/status（192）");
  ok(res[0].balance !== 108, "row0 不再停留在签到前余额 108");
  ok(res[1].status === "already" && res[1].who === "other@example.com", "账号1 切换后已签（身份核实）");
  ok(res[1].balance === 340, "账号1 积分 340");
  ok(res[1].leftDays === 45, "账号1 剩余天数 45");
  ok(res[2].status === "restored" && /orig@example.com/.test(res[2].message), "还原行已切回原账号");
  ok(E.switchLog.join(",") === "333444,111222", "切换序列：先切他人 333444，再切回 111222");
  ok(E.store.lastSuccessDate === new Date().toLocaleDateString("sv-SE"), "lastSuccessDate=今日");
  ok(!("glados-retry" in E.alarms), "成功后无重试闹钟");
  ok(E.notifLog.some((n) => /完成/.test(n.title)), "成功系统通知");
  ok(!("failNotifiedDate" in E.store), "无失败通知记录");
  ok(Object.keys(E.tabs).length === 0, "后台标签页已关闭");
  ok(E.cookieStore["gld:sess|glados.rocks|/"].value === "sess_orig", "cookie 会话已切回 orig（官方切回生效）");
  ok(E.badgeLog.includes("✓"), "角标 ✓");
  ok(!("glados-watchdog" in E.alarms), "看门狗运行结束已撤岗（按需值班）");
}

// ===== 场景 2：会话失效（未登录）=====
async function scenarioNotLoggedIn() {
  console.log("--- 场景 2：会话失效 ---");
  const E = makeEnv({ loggedOut: true });
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone();

  const res = E.store.lastResults;
  ok(res.some((x) => x.status === "not-logged-in"), "报未登录");
  ok(!("glados-retry" in E.alarms), "未登录不自动重试");
  ok(E.store.failNotifiedDate === new Date().toLocaleDateString("sv-SE"), "失败通知去重日期已记");
  ok(E.notifLog.some((n) => n.title.includes("需要重新登录")), "通知提示重新登录");
  ok(E.badgeLog.includes("✗"), "角标 ✗");
}

// ===== 场景 3：Turnstile 拒绝（瞬态失败 → 重试）=====
async function scenarioRejected() {
  console.log("--- 场景 3：Turnstile 拒绝 ---");
  const E = makeEnv({ failMarker: true });
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone();

  const res = E.store.lastResults;
  console.log("[S3-RES]", JSON.stringify(res));
  ok(res.some((x) => x.status === "rejected" && x.reason === "turnstile"), "被 Turnstile 拒绝（code 5）");
  ok("glados-retry" in E.alarms, "瞬态失败挂了重试闹钟");
  ok(E.store.failNotifiedDate === new Date().toLocaleDateString("sv-SE"), "失败通知日期已记");
  ok(E.notifLog.some((n) => n.title === "GLaDOS 签到失败"), "失败系统通知");
  ok(res.some((x) => x.status === "already"), "另一个账号仍正常已签");
}

// ===== 场景 5：Cloudflare 人工点击验证（提亮前台 + 通知 + 人点完自动续）=====
async function scenarioChallenge() {
  console.log("--- 场景 5：人工点击验证 ---");
  const E = makeEnv({ challenge: true });
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  // 模拟人类在第 16 秒点击 Cloudflare 验证框（通知/提亮之后）
  setTimeout(() => {
    for (const t of Object.values(E.tabs)) {
      t.page.turnstileSolved = true;
      t.page.marker = JSON.stringify({ code: 0, message: "Check-in success", points: 7 });
      t.page.bodyText += " 签到成功";
    }
  }, 16000);
  await E.waitDone(120000);

  const res = E.store.lastResults;
  ok(res.some((x) => x.status === "success"), "人工点击验证后签到成功");
  const suc = res.find((x) => x.status === "success");
  ok(suc.balance === 115, "接口未即时更新时按 签到前积分+本次增量 兜底（108+7=115）");
  ok(suc.streak === 2, "接口未即时更新时连签也兜底 +1（1→2）");
  ok(E.notifLog.some((n) => n.title.includes("需要人工")), "提亮前台 + 系统通知");
  ok(
    E.notifLog.some((n) => /需要人工/.test(n.title) && Array.isArray(n.buttons) && n.buttons.length === 2),
    "验证通知带「去点验证」按钮（人工接管一键直达）"
  );
  ok(E.notifCleared.includes("glados-challenge"), "验证解决后通知自动清除");
  ok(E.activeLog.includes(true), "标签页自动提亮前台");
  ok(E.activeLog.includes(false), "签完归还后台");
  ok(res.some((x) => x.status === "restored"), "还原正常");
}

// ===== 场景 7：行为兜底——点击后长时间无结果（DOM 探测不可见的验证）→ 通知 + 置顶 =====
async function scenarioBehavioralChallenge() {
  console.log("--- 场景 7：行为兜底验证 ---");
  const E = makeEnv({ slowPunch: true });
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone(120000);

  const res = E.store.lastResults;
  ok(res.some((x) => x.status === "success"), "慢响应最终签到成功");
  ok(E.notifLog.some((n) => /需要人工/.test(n.title)), "行为兜底触发通知");
  ok(E.notifCleared.includes("glados-challenge"), "慢响应自愈成功后验证通知自动清除");
  ok(E.activeLog.includes(true), "标签页被置顶");
  ok(res.some((x) => x.status === "restored"), "还原正常");
}

// ===== 场景 8：页面自动进入"验证中"（新版 UI 无按钮）→ 12s 后通知+置顶，人工通过后成功 =====
async function scenarioVerifyingStuck() {
  console.log("--- 场景 8：验证中卡住（无按钮）---");
  const E = makeEnv({ autoVerify: true });
  new Function("chrome", src)(E.chrome);
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  // 模拟 20 秒后人工勾选验证框 → 页面 POST → marker
  setTimeout(() => {
    for (const t of Object.values(E.tabs)) {
      t.page.marker = JSON.stringify({ code: 0, message: "Check-in success", points: 5 });
      t.page.bodyText += " 签到成功";
    }
  }, 20000);
  await E.waitDone(150000);

  const res = E.store.lastResults;
  ok(res.some((x) => x.status === "success"), "验证卡住后人工通过 → 签到成功");
  ok(E.notifLog.some((n) => /需要人工/.test(n.title)), "验证卡住触发通知");
  ok(E.notifCleared.includes("glados-challenge"), "验证卡住解决后通知自动清除");
  ok(E.activeLog.includes(true), "标签页被置顶");
}

// ===== 场景 6：当天已签后的重跑（不点按钮；只读切过去刷新积分/连签再切回，防误触押注按钮）=====
async function scenarioRerun() {
  console.log("--- 场景 6：当天已签重跑 ---");
  const E = makeEnv({});
  new Function("chrome", src)(E.chrome);
  const today = new Date().toLocaleDateString("sv-SE");
  E.store.history = [
    { date: today, time: "14:27", who: "orig@example.com", status: "success", points: 6 },
    { date: today, time: "14:27", who: "other@example.com", status: "already", points: 0 },
  ];
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone();

  const res = E.store.lastResults;
  ok(res.length === 3, "两行已签 + 一行还原", `实际 ${res.length}`);
  const alr = res.filter((x) => x.status === "already");
  ok(alr.length === 2, "全部账号记为今日已签");
  const oth = res.find((x) => x.who === "other@example.com");
  ok(oth && oth.balance === 340 && oth.streak === 5, "已签的其他账号只读切换刷新最新积分/连签（不再用旧历史）");
  ok(oth && oth.leftDays === 45, "已签的其他账号只读切换刷新剩余天数（45）");
  ok(E.switchLog.join(",") === "333444,111222", "只读切换读取后切回原账号", E.switchLog.join(","));
  ok(E.accountsState.orig.signed === false && E.accountsState.other.signed === true, "没有点击任何签到按钮（不触发押注）");
  ok(!("glados-retry" in E.alarms), "无重试闹钟");
  ok(Object.keys(E.tabs).length === 0, "标签页已关闭");
  ok(E.notifLog.some((n) => n.message.includes("2/2")), "通知 2/2 个账号签到成功");
  ok(E.store.runState.done === 2, "跳过账号也计入已完成（done=2）");
}

// ===== 场景 4：看门狗清理死运行 =====
async function scenarioWatchdog() {
  console.log("--- 场景 4：看门狗 ---");
  const E = makeEnv({});
  new Function("chrome", src)(E.chrome);
  const tab = await E.chrome.tabs.create({ url: CHECKIN_URL, active: false });
  const ystStr = new Date(Date.now() - 86400000).toLocaleDateString("sv-SE");
  E.store.runState = {
    active: true,
    trigger: "auto",
    tabId: tab.id,
    startedAt: Date.now() - 86400000, // 跨午夜：前一天开始、今天才被看门狗清理
    heartbeat: Date.now() - 100000, // 心跳已死 100 秒
    challengeNotified: true, // 死前正在等人工验证 → 通知也挂着
    accounts: [
      { who: "other@example.com", status: "success", detail: "+7", balance: 347, streak: 6, points: 7, time: "12:30" },
      { who: "orig@example.com", status: "signing" },
    ],
    snapshot: [{ name: "gld:sess", value: "orig_sess", domain: "glados.rocks", path: "/", secure: true }],
  };
  E.store.running = true;
  await E.alarmLC.fire({ name: "glados-watchdog" });

  ok(E.store.runState.active === false, "看门狗判死运行");
  ok(E.store.runState.accounts[1].status === "failed", "中断行标记失败");
  ok(E.store.running === false, "运行锁已释放");
  ok("glados-retry" in E.alarms, "中断挂重试闹钟");
  ok(Object.keys(E.tabs).length === 0, "残留标签页已关");
  ok(E.badgeLog.includes("✗"), "角标 ✗");
  ok(E.notifCleared.includes("glados-challenge"), "看门狗清理时验证通知一并清除");
  ok(E.store.runState.challengeNotified === false, "challengeNotified 状态复位");
  ok(E.store.lastResultsDate === ystStr, "跨午夜中断的 lastResultsDate 用开始日期（不误报今日失败）");
  ok(
    E.store.history.some((h) => h.who === "other@example.com" && h.status === "success" && h.points === 7 && h.balance === 347),
    "中断前已成功账号写入历史（当日积分不丢）"
  );
  ok(E.store.history[0].who === "看门狗" && E.store.history[0].date === ystStr, "看门狗中断行在最前且日期为开始日");

  // 扩展重载/更新后不残留 cookie 快照与刷新锁，并撤掉可能残留的看门狗闹钟
  E.store.runSnapshot = [{ name: "gld:sess", value: "orig_sess" }];
  E.store.refreshingPoints = Date.now();
  E.alarms["glados-watchdog"] = { periodInMinutes: 1 };
  await E.chrome.runtime.onInstalled.fire();
  ok(!("runSnapshot" in E.store) && !("refreshingPoints" in E.store), "重载时清理残留 cookie 快照与刷新锁");
  ok(!("glados-watchdog" in E.alarms), "重载时撤掉残留看门狗闹钟");

  // 角标跨天校正：昨天签过、今天未签 → 重载/午夜闹钟都应清掉 ✓；今天已签则保留 ✓
  E.store.lastSuccessDate = ystStr;
  E.badgeLog.length = 0;
  await E.chrome.runtime.onInstalled.fire();
  ok(E.badgeLog.includes(""), "隔天重载清掉昨天的 ✓ 角标");
  ok("glados-day-reset" in E.alarms, "重载后安排午夜清角标闹钟");
  E.badgeLog.length = 0;
  await E.alarmLC.fire({ name: "glados-day-reset" });
  ok(E.badgeLog.includes(""), "午夜闹钟清掉昨天的 ✓ 角标");
  ok("glados-day-reset" in E.alarms, "午夜闹钟触发后重新排下一天");
  E.store.lastSuccessDate = new Date().toLocaleDateString("sv-SE");
  E.badgeLog.length = 0;
  await E.chrome.runtime.onInstalled.fire();
  ok(E.badgeLog.includes("✓"), "今天已签时重载仍保留 ✓ 角标");

  // 重载/重启时进行中的运行（心跳仍新）也强制按中断清理，不留 stale active/running/标签页
  const E3 = makeEnv({});
  new Function("chrome", src)(E3.chrome);
  const t3 = await E3.chrome.tabs.create({ url: CHECKIN_URL, active: false });
  E3.store.runState = {
    active: true, trigger: "auto", tabId: t3.id, startedAt: Date.now(), heartbeat: Date.now(),
    accounts: [{ who: "orig@example.com", status: "signing" }],
  };
  E3.store.running = true;
  await E3.chrome.runtime.onInstalled.fire();
  ok(E3.store.running === false && E3.store.runState === null, "重载时进行中的运行被清理（不依赖 90s 心跳超时）");
  ok(Object.keys(E3.tabs).length === 0, "中断运行的标签页被关闭");
  ok((E3.store.history || []).some((h) => h.who === "看门狗"), "中断运行写入失败历史");
  ok(!("glados-watchdog" in E3.alarms), "中断清理后无残留看门狗闹钟");
}

// ===== 场景 9：刷新积分（只读：逐个官方切换读全部账号，再切回原账号；不签到）=====
async function scenarioRefreshPoints() {
  console.log("--- 场景 9：刷新积分（全账号只读） ---");
  const E = makeEnv({});
  new Function("chrome", src)(E.chrome);
  let resp = null;
  await E.msgLC.fire({ cmd: "refreshPoints" }, null, (r) => { resp = r; });
  const t0 = Date.now();
  while (!resp && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 100));
  ok(!!resp && resp.ok === true, "刷新返回 ok", JSON.stringify(resp).slice(0, 160));
  ok(!!resp && resp.byWho && resp.byWho["orig@example.com"] && resp.byWho["orig@example.com"].balance === 108, "当前账号积分 108");
  ok(!!resp && resp.byWho && resp.byWho["orig@example.com"] && resp.byWho["orig@example.com"].leftDays === 192, "当前账号剩余天数 192");
  ok(!!resp && resp.byWho && resp.byWho["other@example.com"] && resp.byWho["other@example.com"].balance === 340, "其他账号积分 340（切换读取）");
  ok(!!resp && resp.byWho["other@example.com"].streak === 5, "其他账号连签 5 天");
  ok(!!resp && resp.byWho["other@example.com"].leftDays === 45, "其他账号剩余天数 45");
  ok(E.switchLog.join(",") === "333444,111222", "切换读取后已切回原账号", E.switchLog.join(","));
  ok(E.store.livePoints && E.store.livePoints.byWho && E.store.livePoints.byWho["other@example.com"].balance === 340, "livePoints 已落盘");
  ok(!("refreshingPoints" in E.store) && !("refreshLockId" in E.store), "刷新锁已释放");
  ok(resp && resp.partial === false, "全部账号成功时不标 partial");
  ok(!E.store.lastResults || E.store.lastResults.length === 0, "没有产生签到结果（只读不签）");
  ok(E.accountsState.orig.signed === false && E.accountsState.other.signed === true, "两个账号的签到状态未被改变");
  ok(Object.keys(E.tabs).length === 0, "标签页已关闭");
  ok(E.cookieStore["gld:sess|glados.rocks|/"].value === "sess_orig", "会话 cookie 已回到 orig");

  // 彻底失败（未登录）：清掉旧 livePoints，不让旧快照冒充最新；锁也释放
  const E2 = makeEnv({ loggedOut: true });
  E2.store.livePoints = { updatedAt: Date.now(), byWho: { "orig@example.com": { balance: 999, streak: 9 } } };
  new Function("chrome", src)(E2.chrome);
  let resp2 = null;
  await E2.msgLC.fire({ cmd: "refreshPoints" }, null, (r) => { resp2 = r; });
  const t1 = Date.now();
  while (!resp2 && Date.now() - t1 < 30000) await new Promise((r) => setTimeout(r, 100));
  ok(!!resp2 && resp2.ok === false, "未登录刷新返回失败");
  ok(!("livePoints" in E2.store), "刷新彻底失败时清掉旧 livePoints");
  ok(!("refreshingPoints" in E2.store) && !("refreshLockId" in E2.store), "失败后刷新锁已释放");
}

// ===== 场景 10：本地移出账号（ignoredAccounts）——跳过签到/切换/刷新 =====
async function scenarioIgnored() {
  console.log("--- 场景 10：本地移出账号 ---");
  const E = makeEnv({});
  new Function("chrome", src)(E.chrome);
  E.store.ignoredAccounts = ["other@example.com"];
  await E.msgLC.fire({ cmd: "run" }, null, () => {});
  await E.waitDone();

  const res = E.store.lastResults;
  ok(res.every((x) => x.who !== "other@example.com"), "移出账号不出现在结果/卡片");
  ok(E.switchLog.length === 0, "移出账号不被切换（只签当前账号）");
  ok(E.accountsState.orig.signed === true, "当前账号正常签到");
  ok(E.accountsState.other.signed === true, "移出账号未被触碰");
  ok(!(E.store.history || []).some((h) => h.who === "other@example.com"), "移出账号不写今天历史");
  ok(
    !(E.store.runState.acctInfo || []).some((x) => x.email === "other@example.com"),
    "移出账号不计入进度分母（acctInfo 已过滤）"
  );

  let resp = null;
  await E.msgLC.fire({ cmd: "refreshPoints" }, null, (r) => { resp = r; });
  const t0 = Date.now();
  while (!resp && Date.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 100));
  ok(!!resp && resp.ok === true && !resp.byWho["other@example.com"], "刷新积分跳过移出账号");
  ok(!!resp && resp.byWho["orig@example.com"] && resp.byWho["orig@example.com"].balance === 115, "刷新积分仍刷新当前账号（115）");
}

(async () => {
  await scenarioFreshSuccess();
  await scenarioNotLoggedIn();
  await scenarioRejected();
  await scenarioChallenge();
  await scenarioBehavioralChallenge();
  await scenarioVerifyingStuck();
  await scenarioRerun();
  await scenarioWatchdog();
  await scenarioRefreshPoints();
  await scenarioIgnored();
  console.log(fail === 0 ? "=== 集成测试全部通过 ===" : fail + " 处失败");
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error("测试崩溃:", e); process.exit(1); });
