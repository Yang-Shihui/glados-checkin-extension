// GLaDOS 多账号自动签到（Chrome MV3 service worker）
// 架构说明：
//   - 签到运行 = 状态机（runState 持久化在 storage，每步镜像；心跳供看门狗判活）
//   - 看门狗闹钟每分钟检查心跳：Service Worker 被浏览器回收导致运行中断时，
//     90 秒后自动清理现场、标记失败原因，不会卡死
//   - 多账号：利用 GLaDOS 官方多账号系统（/api/user/accounts 列表 + switch 切换）
const CHECKIN_URL = "https://glados.rocks/console/checkin";
const ALARM = "glados-probe";      // 每天签到窗口（DAILY_WINDOWS 内随机时刻）的签到闹钟
const WATCHDOG = "glados-watchdog"; // 每分钟的运行看门狗
const RETRY = "glados-retry";      // 失败后 25~40 分钟的一次性重试
const DAY_RESET = "glados-day-reset"; // 每天 00:00:05 清掉昨天的 ✓ 角标（跨天后不再显示已签）
const COOKIE_DOMAIN = "glados.rocks";

chrome.runtime.onInstalled.addListener(async () => {
  // 重载会终止正在进行的运行：先按中断清理（还原 cookie/记历史/关标签页），再重置
  try { await watchdog(true); } catch (e) {}
  await chrome.storage.local.set({ running: false, runState: null, progress: "就绪（扩展已重载）" });
  try { await chrome.storage.local.remove(["refreshingPoints", "refreshLockId", "runSnapshot"]); } catch (e) {}
  try { chrome.alarms.clear(WATCHDOG); } catch (e) {} // 撤掉可能残留的每分钟看门狗
  try { chrome.notifications.clear("glados-challenge"); } catch (e) {}
  scheduleNext();
  scheduleMidnightReset();
  await syncBadgeForToday();
  // 看门狗按需值班：仅签到运行期间由 startRun 上岗，结束后撤岗（不全天巡逻）
});

chrome.runtime.onStartup.addListener(async () => {
  try { chrome.notifications.clear("glados-challenge"); } catch (e) {}
  scheduleNext();
  scheduleMidnightReset();
  await syncBadgeForToday(); // 启动时按「今天是否已签」校正角标，别把昨天的 ✓ 带到今天
  // 浏览器重启后上一轮 active 运行必然已死：强制按中断清理（先用 runSnapshot 还原 cookie、记历史、挂重试）
  try { await watchdog(true); } catch (e) {}
  try { chrome.alarms.clear(WATCHDOG); } catch (e) {}
  try { await chrome.storage.local.remove(["refreshingPoints", "refreshLockId", "runSnapshot"]); } catch (e) {}
  await sleep(10000); // 等 Chrome 启动后网络就绪
  await maybeRun();   // 当天未签则立即补签
});

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name === ALARM) {
    try { await maybeRun(); } finally { scheduleNext(); }
  }
  if (a.name === WATCHDOG) await watchdog();
  if (a.name === RETRY) await maybeRun();
  if (a.name === DAY_RESET) {
    await syncBadgeForToday();
    scheduleMidnightReset();
  }
});

// 聚焦正在等待人工验证的标签页（人工接管 human-in-the-loop：通知/面板一键直达验证框）
async function focusWaitingTab() {
  const { runState } = await chrome.storage.local.get("runState");
  if (!runState || !runState.active || !runState.tabId) return false;
  try {
    await chrome.tabs.update(runState.tabId, { active: true });
    return true;
  } catch (e) {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.cmd === "run") {
    startRun("manual");
    sendResponse({ ok: true, started: true });
    return false;
  }
  if (msg && msg.cmd === "state") {
    chrome.storage.local
      .get(["lastResults", "history", "lastSuccessDate", "progress", "runState", "running"])
      .then(sendResponse);
    return true;
  }
  if (msg && msg.cmd === "focus") {
    focusWaitingTab().then((ok) => sendResponse({ ok }));
    return true;
  }
  if (msg && msg.cmd === "refreshPoints") {
    refreshAllPoints().then(sendResponse);
    return true;
  }
});

// 点系统通知：人工验证类 → 直达等待中的验证页；其他（成功/失败）→ 打开控制台
chrome.notifications.onClicked.addListener(async (id) => {
  if (id === "glados-challenge") {
    await focusWaitingTab();
    return;
  }
  try { chrome.tabs.create({ url: "https://glados.rocks/console" }); } catch (e) {}
});

// 通知上的「去点验证」按钮：直达验证页后自动关闭通知
chrome.notifications.onButtonClicked.addListener(async (id, btnIdx) => {
  if (id === "glados-challenge" && btnIdx === 0) {
    await focusWaitingTab();
  }
  try { chrome.notifications.clear(id); } catch (e) {}
});

// 每天两个签到窗口，实际时刻在窗口内随机——固定整点长期看太机械
const DAILY_WINDOWS = [
  [12 * 60 + 15, 12 * 60 + 45], // 12:15 ~ 12:45
  [19 * 60, 19 * 60 + 20],      // 19:00 ~ 19:20
];

function scheduleNext() {
  const now = new Date();
  let next = Infinity;
  for (const [lo, hi] of DAILY_WINDOWS) {
    for (let off = 0; off <= 1; off++) {
      const d = new Date(now);
      d.setDate(d.getDate() + off);
      const mins = lo + Math.floor(Math.random() * (hi - lo + 1));
      d.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
      if (d.getTime() > now.getTime() + 5000 && d.getTime() < next) next = d.getTime();
    }
  }
  if (next !== Infinity) chrome.alarms.create(ALARM, { when: next });
}

function todayStr() {
  return new Date().toLocaleDateString("sv-SE");
}

async function maybeRun() {
  const { enabled = true, lastSuccessDate = "" } = await chrome.storage.local.get(["enabled", "lastSuccessDate"]);
  if (!enabled) return;
  const h = new Date().getHours();
  if (h < 9 || h >= 23) return;
  if (lastSuccessDate === todayStr()) {
    await setBadge("✓", "#1a7f37");
    return;
  }
  await startRun("auto");
}

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch (e) {}
}

// 跨天后角标不能还挂着昨天的 ✓：按 lastSuccessDate 对齐今天
async function syncBadgeForToday() {
  const { lastSuccessDate = "" } = await chrome.storage.local.get("lastSuccessDate");
  if (lastSuccessDate === todayStr()) await setBadge("✓", "#1a7f37");
  else await setBadge("");
}

function scheduleMidnightReset() {
  const next = new Date();
  next.setHours(24, 0, 5, 0);
  chrome.alarms.create(DAY_RESET, { when: next.getTime() });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 失败自动重试：当天最多 3 次（反复自动尝试太多反而显机械），间隔 25~40 分钟随机
async function scheduleRetry() {
  const today = todayStr();
  const { retryDate = "", retryCount = 0 } = await chrome.storage.local.get(["retryDate", "retryCount"]);
  if (retryDate !== today) {
    await chrome.storage.local.set({ retryDate: today, retryCount: 1 });
  } else if (retryCount >= 3) {
    return;
  } else {
    await chrome.storage.local.set({ retryCount: retryCount + 1 });
  }
  chrome.alarms.create(RETRY, { when: Date.now() + (25 + Math.floor(Math.random() * 16)) * 60000 });
}

async function setProgress(msg) {
  await chrome.storage.local.set({ progress: `${new Date().toTimeString().slice(0, 5)} ${msg}` });
}

// 把运行状态镜像到 storage（可选附带进度文本，一次写入同时更新两者）：
// popup 据此实时渲染步骤条，看门狗据此判断心跳
async function mirror(runState, progressMsg) {
  runState.heartbeat = Date.now();
  const o = { runState };
  if (progressMsg !== undefined) o.progress = `${new Date().toTimeString().slice(0, 5)} ${progressMsg}`;
  await chrome.storage.local.set(o);
}

// ===== 看门狗：按需值班（运行期间每分钟触发），SW 被回收导致运行中断时清理现场 =====
async function watchdog(force = false) {
  const { runState, runSnapshot } = await chrome.storage.local.get(["runState", "runSnapshot"]);
  if (!runState || !runState.active) return;
  if (!force && Date.now() - (runState.heartbeat || 0) < 90000) return; // 心跳正常（force：重载/重启时强制按中断处理）
  // 心跳停止 → 运行已死：标记中断行、还原 cookie 现场、关标签页、记历史、撤岗
  const startDate = runState.startedAt ? new Date(runState.startedAt).toLocaleDateString("sv-SE") : todayStr();
  runState.active = false;
  runState.challengeNotified = false;
  try { chrome.notifications.clear("glados-challenge"); } catch (e) {}
  const orphans = [];
  for (const a of runState.accounts || []) {
    if (["pending", "signing", "switching"].includes(a.status)) {
      a.status = "failed";
      a.detail = "运行被浏览器中断";
      orphans.push(a);
    }
  }
  if (runSnapshot && runSnapshot.length) {
    try { await restoreCookies(runSnapshot); } catch (e) {}
  }
  const { history = [] } = await chrome.storage.local.get("history");
  // 中断前已签完的账号先落进历史：今日收益/已签去重不能因为 SW 被杀而丢
  const partial = (runState.accounts || [])
    .filter((a) => a && (a.status === "success" || a.status === "already") && a.who)
    .map((a) => ({
      date: startDate,
      time: a.time || new Date(runState.startedAt || Date.now()).toTimeString().slice(0, 5),
      trigger: runState.trigger,
      who: a.who,
      balance: a.balance ?? "",
      streak: a.streak,
      leftDays: a.leftDays ?? "",
      status: a.status,
      message: a.detail || "",
      points: a.points ?? "",
    }));
  const entry = {
    date: startDate,
    time: new Date().toTimeString().slice(0, 5),
    trigger: runState.trigger,
    who: "看门狗",
    status: "error",
    message: "运行中断（SW 被回收）" + (orphans.length ? `，${orphans.length} 个账号未完成` : ""),
    points: "",
  };
  await chrome.storage.local.set({
    runState,
    running: false,
    runningSince: 0,
    lastResultsDate: startDate,
    history: [entry, ...partial, ...history].slice(0, 60),
    progress: "运行被浏览器中断，已重置——下个时段自动重试",
  });
  await chrome.storage.local.remove("runSnapshot").catch(() => {});
  await setBadge("✗", "#b91c1c");
  chrome.alarms.clear(WATCHDOG); // 现场已清理，撤岗
  // 中断属瞬态故障：自动重试（当天有上限）
  await scheduleRetry();
  if (runState.tabId) { try { await chrome.tabs.remove(runState.tabId); } catch (e) {} }
}

// ===== 运行入口 =====
let startGuard = false; // 同一 SW 上下文内的防重入（storage 运行锁负责跨 SW 重启的场景）

async function startRun(trigger) {
  if (startGuard) return;
  startGuard = true;
  try {
    await startRunInner(trigger);
  } finally {
    startGuard = false;
  }
}

async function startRunInner(trigger) {
  const { running = false, runningSince = 0, refreshingPoints = 0 } = await chrome.storage.local.get(["running", "runningSince", "refreshingPoints"]);
  if (running && Date.now() - runningSince < 300000) return; // 5 分钟内的运行锁
  if (refreshingPoints && Date.now() - refreshingPoints < 120000) return; // 正在刷新积分（会切换账号），避免并发
  const runState = {
    active: true,
    trigger,
    tabId: null,
    startedAt: Date.now(),
    heartbeat: Date.now(),
    accounts: [], // [{who, status: pending|signing|switching|success|already|failed, detail}]
  };
  await chrome.storage.local.set({ running: true, runningSince: Date.now(), runState, lastResults: [], progress: "启动…" });
  await setBadge(""); // 新一轮开始先清掉旧角标，结束后按结果置 ✓/✗
  await chrome.storage.local.remove("livePoints"); // 新一轮开始：旧的实时积分快照作废
  chrome.alarms.create(WATCHDOG, { periodInMinutes: 1 }); // 看门狗按需上岗：仅运行期间每分钟巡逻
  let finalResults = [];
  try {
    finalResults = await runMultiCheckin(trigger, runState);
  } catch (e) {
    finalResults = [{ who: "运行", status: "error", message: String((e && e.message) || e) }];
    try { await finalizeRun(finalResults, runState, false); } catch (e2) {}
  } finally {
    runState.active = false;
    runState.heartbeat = Date.now();
    if (runState.challengeNotified) {
      // 运行结束（含超时失败）：验证通知不留残影——标签页即将关闭，按钮已无处可去
      runState.challengeNotified = false;
      try { chrome.notifications.clear("glados-challenge"); } catch (e) {}
    }
    chrome.alarms.clear(WATCHDOG); // 运行结束撤岗
    await chrome.storage.local.set({ runState, running: false, runningSince: 0 });
    await chrome.storage.local.remove("runSnapshot").catch(() => {});
    if (runState.tabId) { try { await chrome.tabs.remove(runState.tabId); } catch (e) {} }
  }
}

// ===== 实时刷新积分/连签（只读：不签到、不点按钮）=====
// 弹窗点「刷新积分」时：开后台签到页 → 读当前登录账号 → 逐个官方切换读其他账号 → 切回原账号并核实
async function refreshAllPoints() {
  const st0 = await chrome.storage.local.get(["running", "refreshingPoints", "ignoredAccounts"]);
  if (st0.running) return { ok: false, message: "正在签到中，稍后再试" };
  if (st0.refreshingPoints && Date.now() - st0.refreshingPoints < 120000) {
    return { ok: false, message: "正在刷新中，请稍候" };
  }
  const ignoredSet = new Set(
    (Array.isArray(st0.ignoredAccounts) ? st0.ignoredAccounts : []).map((x) => String(x || "").toLowerCase())
  );
  const lockId = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  let lastBeat = Date.now();
  await chrome.storage.local.set({ refreshingPoints: lastBeat, refreshLockId: lockId });
  // 长流程（多账号/慢网）定期续租，避免 120 秒租约在运行中被误判过期；锁被接管后不再抢写
  const touchLock = async () => {
    try {
      const cur = await chrome.storage.local.get(["refreshLockId"]);
      if (cur.refreshLockId !== lockId) return;
      lastBeat = Date.now();
      await chrome.storage.local.set({ refreshingPoints: lastBeat });
    } catch (e) {}
  };
  let tab = null;
  let snapshot = null;
  let original = {};
  let switchedAny = false;
  let restoreOk = true;
  let message = "";
  let listUnknown = false;
  let failures = 0;
  let expected = 1;
  const byWho = {};
  try {
    // 并发保护：设完标志再确认没有刚开始的签到运行
    const st1 = await chrome.storage.local.get("running");
    if (st1.running) return { ok: false, message: "正在签到中，稍后再试" };
    snapshot = await chrome.cookies.getAll({ domain: COOKIE_DOMAIN });
    tab = await chrome.tabs.create({ url: CHECKIN_URL, active: false });
    await waitTabComplete(tab.id, 40000);
    await touchLock();
    try { await exec(tab.id, startAccountsFetch); } catch (e) {}
    const readCurrent = async () => {
      try { await exec(tab.id, startUserFetch); } catch (e) {}
      const ui = parseUserInfo(await awaitResult(tab.id, readUserResult, 12000));
      await touchLock();
      return ui;
    };
    original = await readCurrent();
    const origIgnored = !!(original.email && ignoredSet.has(String(original.email).toLowerCase()));
    expected = origIgnored ? 0 : 1;
    if (original.email && original.balance != null && !origIgnored) {
      byWho[original.email] = { balance: original.balance, streak: original.streak, leftDays: original.leftDays };
    } else if (!origIgnored) failures++;
    if (original.uid == null) {
      // 取不到原账号 uid 就不切换其他账号，避免无法切回
      if (!original.email && original.balance == null) message = "未登录或会话已失效";
    } else {
      const accRaw = await pollInjected(tab.id, startAccountsFetch, [], readAccountsResult, 15000);
      await touchLock();
      let others = [];
      try {
        const acc = JSON.parse(accRaw || "null");
        if (acc && acc.code === 0 && Array.isArray(acc.data)) {
          others = acc.data
            .filter((a) => a && (a.userId != null || a.id != null))
            .map((a) => ({ userId: a.userId ?? a.id, email: a.email || a.username || a.nickname || "" }))
            .filter((a) => a.userId != null && a.email && !ignoredSet.has(String(a.email).toLowerCase()) && !byWho[a.email]);
        } else listUnknown = true;
      } catch (e) {
        listUnknown = true;
      }
      expected += others.length;
      for (const acc of others) {
        await touchLock();
        let ok = false;
        try {
          const swRaw = await pollInjected(tab.id, startSwitch, [acc.userId], readSwitchResult, 15000);
          const sw = swRaw ? JSON.parse(swRaw) : {};
          ok = sw.http === 200 && (sw.code == null || sw.code === 0);
        } catch (e) {}
        if (!ok) {
          failures++;
          continue;
        }
        switchedAny = true;
        const info = await readCurrent();
        const email = info.email || acc.email;
        if (email && info.balance != null && !ignoredSet.has(String(email).toLowerCase())) {
          byWho[email] = { balance: info.balance, streak: info.streak, leftDays: info.leftDays };
        } else if (!(email && ignoredSet.has(String(email).toLowerCase()))) failures++;
      }
    }
  } catch (e) {
    message = String((e && e.message) || e);
  } finally {
    await touchLock();
    // 还原原账号（与签到还原同口径）：官方切回 + 身份核实，cookie 快照兜底
    if (switchedAny && tab) {
      let restored = false;
      try {
        const swRaw = await pollInjected(tab.id, startSwitch, [original.uid], readSwitchResult, 15000);
        let sw = {};
        try { if (swRaw) sw = JSON.parse(swRaw); } catch (e) {}
        restored = sw.http === 200 && (sw.code == null || sw.code === 0);
      } catch (e) {}
      try {
        const back = await fetchUserInfo(tab.id);
        if (back.email && original.email && back.email === original.email) restored = true;
      } catch (e) {}
      if (!restored && snapshot) {
        try { await restoreCookies(snapshot); } catch (e) {}
        try {
          const back = await fetchUserInfo(tab.id);
          if (back.email && original.email && back.email === original.email) restored = true;
        } catch (e) {}
      }
      restoreOk = restored;
      if (!restored) message = message || "未能切回原账号，可在控制台手动切换";
    }
    if (tab) { try { await chrome.tabs.remove(tab.id); } catch (e) {} }
    try {
      const cur = await chrome.storage.local.get(["refreshLockId"]);
      if (cur.refreshLockId === lockId) await chrome.storage.local.remove(["refreshingPoints", "refreshLockId"]);
    } catch (e) {}
  }
  const updatedAt = Date.now();
  const count = Object.keys(byWho).length;
  const ok = count > 0;
  const partial = ok && (failures > 0 || listUnknown);
  if (ok) await chrome.storage.local.set({ livePoints: { updatedAt, byWho } });
  else await chrome.storage.local.remove("livePoints").catch(() => {}); // 彻底失败：旧快照不再冒充最新
  if (partial && !message) {
    message = listUnknown ? "账号列表获取失败，只刷新了当前账号" : `部分账号未刷新（${count}/${expected}）`;
  }
  return {
    ok,
    byWho,
    updatedAt,
    restoreOk,
    partial,
    count,
    total: expected,
    message: ok ? (restoreOk ? message : message || "未能切回原账号，可在控制台手动切换") : message || "未取到积分，请先确认已登录",
  };
}

// ===== 多账号主流程 =====
async function runMultiCheckin(trigger, runState) {
  const results = [];

  // 当天已有成功记录的账号集合：重跑时直接记"今日已签"，不再点击任何按钮——
  // 防止误触 GLaDOS 新上线的 Daily Punch 押注打卡（消耗积分）
  const { history: prevHistory, ignoredAccounts = [] } = await chrome.storage.local.get(["history", "ignoredAccounts"]);
  const ignoredSet = new Set(
    (Array.isArray(ignoredAccounts) ? ignoredAccounts : []).map((x) => String(x || "").toLowerCase())
  );
  const signedToday = new Set(
    (prevHistory || [])
      .filter((h) => h.date === todayStr() && (h.status === "success" || h.status === "already"))
      .map((h) => h.who)
  );
  // 当天每个账号最近一条带余额的历史记录：重跑跳过的账号不切换、拿不到实时积分/连签，用它补上
  const lastKnown = {};
  for (const h of prevHistory || []) {
    if (h.date === todayStr() && h.balance != null && h.balance !== "" && !lastKnown[h.who]) lastKnown[h.who] = h;
  }

  // 0) 快照当前 cookie（结束后还原，保证浏览现场不变）——单独存放，
  //    不随每秒的 runState 镜像反复写入
  const snapshot = await chrome.cookies.getAll({ domain: COOKIE_DOMAIN });
  await chrome.storage.local.set({ runSnapshot: snapshot });
  await setProgress(`已快照 ${snapshot.length} 条 cookie`);
  await mirror(runState);

  const tab = await chrome.tabs.create({ url: CHECKIN_URL, active: false });
  runState.tabId = tab.id;
  await mirror(runState);
  await waitTabComplete(tab.id, 40000);

  await mirror(runState); // 心跳：下面的纠偏等待最长 30s
  // SPA 偶尔落在 /console 根页而非签到页：确认并纠偏，避免探测空转到超时
  try {
    const t = await chrome.tabs.get(tab.id);
    if (!(t.url || "").includes("/console/checkin")) {
      await chrome.tabs.update(tab.id, { url: CHECKIN_URL });
      await waitTabComplete(tab.id, 30000);
    }
  } catch (e) {}

  await mirror(runState); // 心跳：账号列表轮询最长 15s，别让看门狗误判
  // 1) 两路并发：先发出身份+积分请求，再拉账号列表——两者同时进行，省一次串行等待
  let others = [];
  let switchedAny = false;
  try { await exec(tab.id, startUserFetch); } catch (e) {}
  try {
    const accRaw = await pollInjected(tab.id, startAccountsFetch, [], readAccountsResult, 15000);
    try {
      if (!accRaw) throw new Error("接口 15 秒无响应");
      const acc = JSON.parse(accRaw);
      if (acc && acc.code === 0 && Array.isArray(acc.data)) {
        // 顺手提取每个账号的积分余额（零额外请求；字段名未逆向确认，按含 point 的数字字段宽松探测）
        const info = acc.data
          .filter((a) => a && (a.userId != null || a.id != null))
          .map((a) => ({
            userId: a.userId ?? a.id,
            email: a.email || a.username || a.nickname || "",
            current: !!(a.current || a.isCurrent || a.is_current),
            balance: findPoints(a),
          }));
        runState.acctInfo = info.filter((x) => !(x.email && ignoredSet.has(String(x.email).toLowerCase())));
        others = info
          .filter((x) => !x.current && !(x.email && ignoredSet.has(String(x.email).toLowerCase()))) // 跳过当前账号与本地移出的账号
          .map((x) => ({ userId: x.userId, email: x.email, balance: x.balance }));
      } else {
        const detail = "接口返回异常: " + JSON.stringify(acc).slice(0, 120);
        results.push({ who: "账号列表", status: "error", message: detail });
        runState.accounts.push({ who: "账号列表", status: "failed", detail });
        await mirror(runState);
      }
    } catch (e) {
      const detail = "账号列表失败: " + String((e && e.message) || accRaw || "空响应").slice(0, 120);
      results.push({ who: "账号列表", status: "error", message: detail });
      runState.accounts.push({ who: "账号列表", status: "failed", detail: detail.replace("账号列表失败: ", "") });
      await mirror(runState);
    }
  } catch (e) {
    const detail = String((e && e.message) || e);
    results.push({ who: "账号列表", status: "error", message: detail });
    runState.accounts.push({ who: "账号列表", status: "failed", detail });
    await mirror(runState);
  }

  // 2) 当前账号签到：账号列表只含其他绑定账号（实测无 current 标记），
  //    当前账号的邮箱/积分要从用户信息接口拿；接口全部落空才退回"当前账号"。
  //    请求已在第 1 步并行发出，这里只等结果（通常已就绪，≈0 延迟）
  await mirror(runState); // 心跳
  const userInfo = parseUserInfo(await awaitResult(tab.id, readUserResult, 12000));
  runState.originalUid = userInfo.uid != null ? userInfo.uid : undefined;
  runState.originalEmail = userInfo.email || "";
  // 当天已成功签过的账号 / 本地移出的账号：直接记"今日已签"或跳过，不开点击流程
  const curIgnored = !!(userInfo.email && ignoredSet.has(String(userInfo.email).toLowerCase()));
  const skip0 = !!(userInfo.email && (signedToday.has(userInfo.email) || curIgnored));
  runState.accounts.push({
    who: userInfo.email || "当前账号",
    status: skip0 ? "already" : "signing",
    detail: curIgnored ? "已移出签到列表" : skip0 ? "今日已签（此前已成功）" : "页面加载中",
    balance: userInfo.balance != null ? userInfo.balance : undefined,
    streak: userInfo.streak != null ? userInfo.streak : undefined,
    leftDays: userInfo.leftDays != null ? userInfo.leftDays : undefined,
  });
  await mirror(runState);
  let r = skip0
    ? { status: "already", message: curIgnored ? "已移出签到列表" : "今日已签（此前已成功）" }
    : await clickFlowWithRetry(tab.id, 0, runState);
  if (r.status === "not-logged-in") {
    results.push({ who: runState.accounts[0].who, ...r });
    await finalizeRun(results, runState, false);
    return results;
  }
  applyResult(runState, 0, r);
  if (r.status === "success") await refreshPointsAfterCheckin(tab.id, runState.accounts[0], r);
  results.push({ who: runState.accounts[0].who, balance: runState.accounts[0].balance, streak: runState.accounts[0].streak, leftDays: runState.accounts[0].leftDays, ...r });

  // 3) 逐个切换 → 签到（当天已签过的账号不点按钮，只读切过去刷新最新积分/连签再切下一个）
  try {
    for (const acc of others) {
      if (signedToday.has(acc.email)) {
        const prev = lastKnown[acc.email];
        let bal = acc.balance != null ? acc.balance : prev ? prev.balance : undefined;
        let strk = prev ? prev.streak : undefined;
        let ldays = prev && prev.leftDays != null && prev.leftDays !== "" ? prev.leftDays : undefined;
        // 只读切换读取最新积分/连签/剩余天数：不加载点击流程、不点任何按钮（不触发 Daily Punch）
        let swOk = false;
        try {
          const swRaw = await pollInjected(tab.id, startSwitch, [acc.userId], readSwitchResult, 15000);
          let sw = {};
          try { if (swRaw) sw = JSON.parse(swRaw); } catch (e) {}
          swOk = sw.http === 200 && (sw.code == null || sw.code === 0);
        } catch (e) {}
        if (swOk) {
          switchedAny = true;
          try {
            const info = await fetchUserInfo(tab.id);
            if (info.balance != null) bal = info.balance;
            if (info.streak != null) strk = info.streak;
            if (info.leftDays != null) ldays = info.leftDays;
          } catch (e) {}
        }
        results.push({ who: acc.email, status: "already", message: "今日已签（此前已成功）", balance: bal, streak: strk, leftDays: ldays });
        runState.accounts.push({
          who: acc.email,
          status: "already",
          detail: "今日已签（此前已成功）",
          balance: bal,
          streak: strk,
          leftDays: ldays,
          points: "",
          time: new Date().toTimeString().slice(0, 5),
        });
        runState.done = (runState.done || 0) + 1;
        await mirror(runState);
        continue;
      }
      const idx = runState.accounts.length;
      runState.accounts.push({
        who: acc.email || `用户 ${acc.userId}`,
        status: "switching",
        detail: "",
        balance: acc.balance,
      });
      await setProgress(`切换到 ${acc.email || acc.userId} …`);
      await mirror(runState);

      const swRaw = await pollInjected(tab.id, startSwitch, [acc.userId], readSwitchResult, 15000);
      let sw = { http: 0, error: "切换请求 15 秒无响应" };
      try { if (swRaw) sw = JSON.parse(swRaw); } catch (e) { sw = { http: 0, error: "切换响应解析失败" }; }
      if (sw.http !== 200 || (sw.code != null && sw.code !== 0)) {
        runState.accounts[idx].status = "failed";
        runState.accounts[idx].detail = `切换失败: ${sw.message || sw.error || "未知"}`;
        results.push({ who: runState.accounts[idx].who, status: "error", message: runState.accounts[idx].detail });
        runState.done = (runState.done || 0) + 1;
        await mirror(runState);
        continue;
      }
      switchedAny = true;
      // 切换成功 → cookie 已是新账号，身份/积分请求立即并行发出（不必等页面重载）
      const uiP = fetchUserInfo(tab.id);
      // 以新账号身份重新加载签到页
      await chrome.tabs.update(tab.id, { url: CHECKIN_URL });
      await waitTabComplete(tab.id, 40000);
      await sleep(500); // 剩余初始化交给 clickFlow 轮询去等，不必死等
      runState.accounts[idx].status = "signing";
      runState.accounts[idx].detail = "页面加载中";
      // 核实切换后的真实身份（邮箱）+ 顺带拿该账号积分余额
      const ui = await uiP;
      if (ui.email) runState.accounts[idx].who = ui.email;
      if (ui.balance != null) runState.accounts[idx].balance = ui.balance;
      if (ui.streak != null) runState.accounts[idx].streak = ui.streak;
      if (ui.leftDays != null) runState.accounts[idx].leftDays = ui.leftDays;
      await mirror(runState);

      r = await clickFlowWithRetry(tab.id, idx, runState);
      if (r.status === "not-logged-in") {
        runState.accounts[idx].status = "failed";
        runState.accounts[idx].detail = "切换后未登录（异常）";
        results.push({ who: runState.accounts[idx].who, status: "error", message: "切换后未登录（异常）" });
        await mirror(runState);
        continue;
      }
      applyResult(runState, idx, r);
      if (r.status === "success") await refreshPointsAfterCheckin(tab.id, runState.accounts[idx], r);
      results.push({ who: runState.accounts[idx].who, balance: runState.accounts[idx].balance, streak: runState.accounts[idx].streak, leftDays: runState.accounts[idx].leftDays, ...r });
    }
  } catch (e) {
    // 枚举/切换环节的意外错误：记录后继续走还原，保证会话现场不丢
    const detail = String((e && e.message) || e);
    results.push({ who: "后续账号流程", status: "error", message: detail });
    runState.accounts.push({ who: "后续账号流程", status: "failed", detail });
    await mirror(runState);
  }

  // 4) 还原会话现场（切回运行前账号）——只要切换过就还原，前面出错也不例外。
  //    优先用官方切换接口切回原账号（switch 本来就是官方的"切回"机制，比 cookie
  //    手术可靠——cookie set 失败会静默返回 null，此前还原一直没生效）；再核实身份
  if (switchedAny) {
    await setProgress("还原会话现场…");
    runState.phase = "restore";
    let restored = false;
    let back = {};
    try {
      if (runState.originalUid != null) {
        const swRaw = await pollInjected(tab.id, startSwitch, [runState.originalUid], readSwitchResult, 15000);
        let sw = {};
        try { if (swRaw) sw = JSON.parse(swRaw); } catch (e) {}
        restored = sw.http === 200 && (sw.code == null || sw.code === 0);
      }
    } catch (e) {}
    try { back = await fetchUserInfo(tab.id); } catch (e) {}
    if (back.email && runState.originalEmail && back.email === runState.originalEmail) restored = true;
    if (!restored) {
      // 官方切回不可用（或原账号 uid 未知）→ cookie 快照兜底，再核实一次
      try { await restoreCookies(snapshot); } catch (e) {}
      try { back = await fetchUserInfo(tab.id); } catch (e) {}
      if (back.email && runState.originalEmail && back.email === runState.originalEmail) restored = true;
    }
    if (restored) {
      const backWho = (back && back.email) || runState.originalEmail || "原账号";
      results.push({
        who: "还原",
        status: "restored",
        message: `已切回 ${backWho}`,
        balance: back && back.balance,
        streak: back && back.streak,
        leftDays: back && back.leftDays,
      });
      runState.accounts.push({
        who: "还原",
        status: "restored",
        detail: `已切回 ${backWho}`,
        balance: back && back.balance,
        streak: back && back.streak,
        leftDays: back && back.leftDays,
      });
    } else {
      // 还原是锦上添花（切不切都可以）：失败只作提醒，不计成败、不触发重试
      results.push({ who: "会话还原", status: "restore-failed", message: "未能切回原账号，可在控制台手动切换" });
      runState.accounts.push({ who: "会话还原", status: "restore-failed", detail: "未能切回原账号，可在控制台手动切换" });
    }
    await mirror(runState);
  }

  // 5) 汇总
  await finalizeRun(results, runState, true);
  return results;
}

function applyResult(runState, idx, r) {
  const row = runState.accounts[idx];
  row.status = r.status === "success" ? "success" : r.status === "already" ? "already" : "failed";
  row.detail = [
    r.points !== "" && r.points != null ? `+${r.points}` : "",
    r.message || r.reason || "",
  ]
    .filter(Boolean)
    .join(" · ");
  row.points = r.points !== undefined && r.points !== null ? r.points : "";
  row.time = new Date().toTimeString().slice(0, 5);
  runState.done = (runState.done || 0) + 1; // 运行级进度：已完成账号数
}

// 签到成功后刷新该账号的积分/连签：/api/user/points 此时一般已含本次增量；
// 若接口还没刷新（仍等于签到前余额）或请求失败，则用「签到前积分 + 本次增量」兜底
async function refreshPointsAfterCheckin(tabId, row, r) {
  if (!row) return;
  const gain =
    r && r.points !== "" && r.points != null && Number.isFinite(Number(r.points)) ? Number(r.points) : null;
  const before =
    row.balance != null && row.balance !== "" && Number.isFinite(Number(row.balance)) ? Number(row.balance) : null;
  const beforeStreak =
    row.streak != null && row.streak !== "" && Number.isFinite(Number(row.streak)) ? Number(row.streak) : null;
  // 先乐观更新：即使接下来读接口前 SW 恰好被回收，看门狗写入历史的也是签到后的值
  if (before != null && gain != null) row.balance = before + gain;
  if (beforeStreak != null) row.streak = beforeStreak + 1;
  let fresh = {};
  try {
    fresh = await fetchUserInfo(tabId);
  } catch (e) {}
  const freshBal = fresh.balance != null ? Number(fresh.balance) : null;
  const apiStale = freshBal == null || (before != null && freshBal === before);
  if (!apiStale) {
    // 接口已返回最新值：以接口为准
    row.balance = fresh.balance;
    if (fresh.streak != null) row.streak = fresh.streak;
  } else {
    // 接口没刷新或失败：保留乐观兜底；若接口给出不同的连签值以接口为准
    if (fresh.balance != null && before == null) row.balance = fresh.balance;
    if (fresh.streak != null && beforeStreak != null && Number(fresh.streak) !== beforeStreak) {
      row.streak = fresh.streak;
    }
  }
  if (fresh.streak != null && beforeStreak == null) row.streak = fresh.streak;
  if (fresh.leftDays != null) row.leftDays = fresh.leftDays;
}

// 在任意嵌套对象里找第一个含 point 的数字/数字串字段（积分余额；
// /api/user/accounts 元素的字段名未逆向确认，宽松匹配，找不到就返回 null 隐藏展示）
function findPoints(obj, depth = 0) {
  if (depth > 4 || obj == null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const r = findPoints(v, depth + 1);
      if (r != null) return r;
    }
    return null;
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const numeric = typeof v === "number" || (typeof v === "string" && v !== "" && !isNaN(Number(v)));
    if (/point/i.test(k) && numeric) return Number(v);
  }
  for (const k of Object.keys(obj)) {
    const r = findPoints(obj[k], depth + 1);
    if (r != null) return r;
  }
  return null;
}

// 在任意嵌套对象里找第一个含 mail 的字符串字段且形如邮箱（用户信息接口字段名不确定，宽松匹配）
function findEmail(obj, depth = 0) {
  if (depth > 4 || obj == null || typeof obj !== "object") return "";
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const r = findEmail(v, depth + 1);
      if (r) return r;
    }
    return "";
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (/mail/i.test(k) && typeof v === "string" && v.includes("@")) return v;
  }
  for (const k of Object.keys(obj)) {
    const r = findEmail(obj[k], depth + 1);
    if (r) return r;
  }
  return "";
}

// 在任意嵌套对象里找第一个形如用户 id 的字段（官方切换接口要 {userId}，原账号 id 从这里来）
function findUid(obj, depth = 0) {
  if (depth > 4 || obj == null || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const v of obj) {
      const r = findUid(v, depth + 1);
      if (r != null) return r;
    }
    return null;
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    const numeric = typeof v === "number" || (typeof v === "string" && v !== "" && !isNaN(Number(v)));
    if (/^(id|userid|user_id|uid)$/i.test(k) && numeric) return Number(v);
  }
  for (const k of Object.keys(obj)) {
    const r = findUid(obj[k], depth + 1);
    if (r != null) return r;
  }
  return null;
}

// 解析用户信息原始响应（身份 + 积分 + 连签 + 剩余天数 + 原账号 uid——官方切回要用）
function parseUserInfo(raw) {
  if (!raw) return {};
  try {
    const d = JSON.parse(raw);
    if (!d || !d.ok) return {};
    const leftDays =
      d.leftDays != null && d.leftDays !== "" && Number.isFinite(Number(d.leftDays)) ? Number(d.leftDays) : undefined;
    return {
      email: findEmail(d.id) || "",
      uid: findUid(d.id),
      balance: d.balance != null ? d.balance : findPoints(d.id),
      streak: d.streak != null ? d.streak : undefined,
      leftDays,
    };
  } catch (e) {
    return {};
  }
}

// 查当前登录用户：发起 + 轮询取回（切换后逐账号调用）
async function fetchUserInfo(tabId) {
  return parseUserInfo(await pollInjected(tabId, startUserFetch, [], readUserResult, 12000));
}

// 只轮询取回（发起已提前做过）——供并行请求"先发后收"的场景；
// 全局变量丢失（整页导航）时返回空串，由调用方降级
async function awaitResult(tabId, readFn, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 先读后睡：请求常在几百毫秒内就绪，白睡固定间隔是纯浪费
    let v = "";
    try {
      const [rd] = await exec(tabId, readFn);
      v = (rd && rd.result) || "";
    } catch (e) {
      v = "";
    }
    if (v && v !== "PENDING") return v;
    if (v !== "PENDING") return "";
    await sleep(500);
  }
  return "";
}

// 带后台超时重试的点击流程：后台标签页里 Turnstile 可能被浏览器节流/等可见性，
// 首次超时或检测到需要人工验证时把标签页提到前台，结束后归还后台
async function clickFlowWithRetry(tabId, idx, runState) {
  let promoted = false;
  const promote = async () => {
    if (promoted) return;
    try { await chrome.tabs.update(tabId, { active: true }); promoted = true; } catch (e) {}
  };
  let r;
  try {
    r = await clickFlow(tabId, idx, runState, promote);
    if (r.status !== "page-timeout") return r;
    await promote(); // 后台超时 → 前台重试
    if (runState.accounts[idx]) {
      runState.accounts[idx].status = "signing";
      runState.accounts[idx].detail = "后台超时，提到前台重试";
    }
    await mirror(runState);
    r = await clickFlow(tabId, idx, runState, promote);
  } finally {
    if (promoted) {
      try { await chrome.tabs.update(tabId, { active: false }); } catch (e) {}
    }
  }
  return r;
}

// 单账号点击流程（短轮询；每轮更新心跳与该账号的实时状态）
async function clickFlow(tabId, idx, runState, onPromote) {
  let patched = false;
  let clicked = false;
  let clickAt = 0; // 像人一样：按钮出现后随机停留 0.8~2.5s 再点，不在出现的瞬间点
  let challengeSeenAt = 0; // Cloudflare 验证出现时刻（0=未出现）
  let challengePending = false;
  let clickedAt = 0; // 点击签到按钮的时刻（行为兜底：点击后长时间无结果 = 大概率在等人工验证）
  const startAt = Date.now();
  // 验证通知“自动消失”：拿到最终结果（无论成功/已签/被拒/未登录）就清掉——
  // 行为兜底与 verifying 兜底路径是直接 return 结果，不再经过下面的“挑战消失”分支
  const clearChallengeNotice = () => {
    if (runState.challengeNotified) {
      runState.challengeNotified = false;
      try { chrome.notifications.clear("glados-challenge"); } catch (e) {}
    }
  };
  for (let i = 0; i < 50; i++) {
    runState.heartbeat = Date.now(); // 心跳
    const elapsed = Math.round((Date.now() - startAt) / 1000);
    if (runState.accounts[idx] && runState.accounts[idx].status === "signing") {
      runState.accounts[idx].detail = `等待验证结果 (${elapsed}s)`;
    }
    // 运行级进度与状态镜像合并为一次写入（行内步骤条已有账号级状态）
    // 总数 = 切换目标数（他人列表）+ 当前账号
    const total = ((runState.acctInfo && runState.acctInfo.length) || 0) + 1;
    await mirror(runState, `已完成 ${runState.done || 0}/${total} · 当前签到 ${elapsed}s`);

    let st = null;
    try {
      const [r] = await exec(tabId, stepOnce, [clicked]);
      st = r && r.result;
    } catch (e) {
      await sleep(1000);
      continue; // 上下文被 SPA 路由销毁，下一轮恢复
    }
    if (!st) { await sleep(1000); continue; }

    // Cloudflare 整页挑战（"Just a moment..."）：整页都是验证，等待人工点击
    if (st.cfPage) {
      if (!challengeSeenAt) challengeSeenAt = Date.now();
      if (!runState.challengeNotified && Date.now() - challengeSeenAt > 3000) {
        runState.challengeNotified = true;
        if (onPromote) await onPromote();
        if (runState.accounts[idx]) runState.accounts[idx].detail = "等待人工点击 Cloudflare 验证";
        await mirror(runState, "等待人工点击 Cloudflare 验证");
        try {
          const who = (runState.accounts[idx] && runState.accounts[idx].who) || "当前账号";
          chrome.notifications.create("glados-challenge", {
            type: "basic",
            iconUrl: "icons/icon128.png",
            title: "GLaDOS：需要人工点一下验证（就一下）",
            message: `签到页已置顶（${who}）——点「去点验证」直达，勾选后自动继续`,
            buttons: [{ title: "去点验证" }, { title: "忽略" }],
          });
          await setBadge("!", "#b45309");
        } catch (e) {}
      }
      await sleep(3000);
      continue;
    }

    if (st.notLoggedIn) { clearChallengeNotice(); return { status: "not-logged-in", message: "被重定向到登录页/落地页" }; }
    if (st.alreadySigned) { clearChallengeNotice(); return { status: "already", message: st.message || "页面显示今日已签到" }; }
    if (st.marker) {
      clearChallengeNotice();
      try {
        const d = JSON.parse(st.marker);
        return {
          status: d.code === 0 ? "success" : d.code === 1 ? "already" : "rejected",
          code: d.code,
          message: d.message || "",
          points: d.points ?? "",
          reason: d.reason || "",
        };
      } catch (e) {
        return { status: "parse-error", raw: String(st.marker).slice(0, 200) };
      }
    }

    // 人工验证等待判定：DOM 探测（iframe+空令牌）或行为兜底（点击后 12 秒无任何结果——
    // 新版 UI 的 Turnstile 可能无法被 DOM 探测识别，行为判定不依赖页面结构）
    const domChallenge = !!st.challenge;
    const behaviorChallenge = clicked && clickedAt > 0 && Date.now() - clickedAt > 12000;
    // 页面自动进入"验证中"且 12 秒无结果（新版 UI 无按钮可点、DOM 探测不可见）
    const verifyingStuck = !!st.verifying && Date.now() - startAt > 12000;
    const waitingHuman = domChallenge || behaviorChallenge || verifyingStuck;
    if (waitingHuman && !challengePending) {
      challengePending = true;
      challengeSeenAt = Date.now();
    }
    if (!waitingHuman && challengePending && !behaviorChallenge) {
      challengePending = false; // 挑战消失且非行为等待 → 解除（行为等待只能被结果终结）
      clearChallengeNotice();
    }
    if (challengePending && !runState.challengeNotified && Date.now() - challengeSeenAt > (domChallenge ? 8000 : 0)) {
      runState.challengeNotified = true;
      if (onPromote) await onPromote();
      if (runState.accounts[idx]) runState.accounts[idx].detail = "等待人工点击 Cloudflare 验证";
      await mirror(runState, "等待人工点击 Cloudflare 验证");
      try {
        const who = (runState.accounts[idx] && runState.accounts[idx].who) || "当前账号";
        chrome.notifications.create("glados-challenge", {
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: "GLaDOS：需要人工点一下验证（就一下）",
          message: `签到页已置顶（${who}）——点「去点验证」直达，勾选后自动继续`,
          buttons: [{ title: "去点验证" }, { title: "忽略" }],
        });
        await setBadge("!", "#b45309");
      } catch (e) {}
    }

    // 按钮出现又消失 → 重置停留计时；只在"从没见过按钮"时才判 40 秒无按钮
    if (!clicked && clickAt && !st.hasButton) clickAt = 0;
    // 页面迟迟不给按钮（未渲染完/非签到页）：别干等满轮，提前转前台重试
    if (!clicked && !clickAt && i >= 40 && !challengePending) {
      return { status: "page-timeout", message: "40 秒未见可点击的签到按钮，转前台重试" };
    }

    if (!patched) {
      try { await exec(tabId, patchNet, [], "MAIN"); patched = true; } catch (e) {}
    }
    if (st.hasButton && !clicked && patched) {
      if (!clickAt) clickAt = Date.now() + 800 + Math.floor(Math.random() * 1700);
      if (Date.now() >= clickAt) {
        clicked = true;
        clickedAt = Date.now();
        try { await exec(tabId, clickBtn); } catch (e) { clicked = false; clickedAt = 0; }
      }
    }
    await sleep(challengePending ? 3000 : 1000); // 等人工验证时放慢轮询，给人足够的点击时间
  }
  return { status: "page-timeout", message: `约 60 秒内未完成签到流程（点击=${clicked}）` };
}

// 汇总落盘：lastResults + history + 角标 + 通知
async function finalizeRun(results, runState, notify) {
  runState.active = false;
  runState.heartbeat = Date.now();
  // lastResultsDate：结果所属日期——次日早上横幅要据此区分"昨日成功"与"今日失败"
  await chrome.storage.local.set({ runState, lastResults: results, lastResultsDate: todayStr() });
  // 还原是锦上添花（切不切都可以）：restore-failed 不计入成败、不触发重试
  const crit = results.filter((x) => x.status !== "restore-failed");
  const okCount = crit.filter((x) => x.status === "success" || x.status === "already" || x.status === "restored").length;
  const allOk = crit.length > 0 && okCount === crit.length;
  // 通知里的"N/N"只数账号行（还原是会话状态，不是账号）
  const acctRows = results.filter((x) => x.status !== "restored" && x.status !== "restore-failed");
  const acctOk = acctRows.filter((x) => x.status === "success" || x.status === "already").length;
  const historyNew = results.map((x) => ({
    date: todayStr(),
    time: new Date().toTimeString().slice(0, 5),
    trigger: runState.trigger,
    who: x.who,
    balance: x.balance ?? "",
    streak: x.streak,
    leftDays: x.leftDays ?? "",
    status: x.status,
    message: x.message || "",
    points: x.points ?? "",
  }));
  const { history = [] } = await chrome.storage.local.get("history");
  await chrome.storage.local.set({ history: [...historyNew, ...history].slice(0, 60) });

  if (allOk) {
    await chrome.storage.local.set({ lastSuccessDate: todayStr() });
    await setBadge("✓", "#1a7f37");
    chrome.alarms.clear(RETRY); // 成功了就取消挂着的重试
    if (notify) {
      try {
        chrome.notifications.create({
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: "GLaDOS 多账号签到完成",
          message: `${acctOk}/${acctRows.length} 个账号签到成功`,
        });
      } catch (e) {}
    }
  } else {
    await setBadge("✗", "#b91c1c");
    // 瞬态失败 → 自动重试；"未登录"类失败需要人工登录，不自动重试
    const needsLogin = results.some((x) => x.status === "not-logged-in");
    // 失败系统通知：每天只提醒第一次（后续重试不刷屏）——静默失败等于当天积分白丢
    const { failNotifiedDate = "" } = await chrome.storage.local.get("failNotifiedDate");
    if (failNotifiedDate !== todayStr()) {
      await chrome.storage.local.set({ failNotifiedDate: todayStr() });
      try {
        // 未成功计数只算账号行（还原行不是账号，还原失败也不触发本通知路径）
        const failCount = crit.filter(
          (x) => !(x.status === "success" || x.status === "already" || x.status === "restored")
        ).length;
        chrome.notifications.create({
          type: "basic",
          iconUrl: "icons/icon128.png",
          title: needsLogin ? "GLaDOS 签到失败：需要重新登录" : "GLaDOS 签到失败",
          message: needsLogin
            ? "会话已失效，请在控制台重新登录后点面板的「立即签到」"
            : `${failCount} 个账号未成功，将自动重试`,
        });
      } catch (e) {}
    }
    if (!needsLogin) {
      await scheduleRetry();
    }
  }
  await setProgress(`完成：${okCount}/${results.length} 成功`);
}

// ===== Cookie 快照/还原 =====
// 单条 cookie 还原：先带 domain（域 cookie 形态），失败再不带（host-only 形态）。
// chrome.cookies.set 失败时不抛错、只返回 null——必须检查返回值，否则会静默失败
async function setCookieSafe(c) {
  const domain = String(c.domain || COOKIE_DOMAIN).replace(/^\./, "");
  const url = `https://${domain}${c.path || "/"}`;
  const base = {
    url,
    name: c.name,
    value: c.value,
    path: c.path || "/",
    secure: !!c.secure,
    httpOnly: !!c.httpOnly,
  };
  if (c.expirationDate) base.expirationDate = c.expirationDate;
  if (c.sameSite) base.sameSite = c.sameSite;
  let ok = null;
  if (c.domain) {
    try { ok = await chrome.cookies.set({ ...base, domain: c.domain }); } catch (e) {}
  }
  if (!ok) {
    try { ok = await chrome.cookies.set(base); } catch (e) {}
  }
  return ok != null;
}

async function restoreCookies(snapshot) {
  // 先删掉运行期间新增的 cookie（快照里没有的），再逐条还原，保证现场完全一致。
  // 返回是否全部成功——调用方（还原阶段）会再用身份核实做最终判定
  const keep = new Set(snapshot.map((c) => `${c.name}|${c.domain}|${c.path}`));
  let current = [];
  try { current = await chrome.cookies.getAll({ domain: COOKIE_DOMAIN }); } catch (e) {}
  for (const c of current) {
    if (!keep.has(`${c.name}|${c.domain}|${c.path}`)) {
      try {
        await chrome.cookies.remove({
          url: `https://${String(c.domain).replace(/^\./, "")}${c.path || "/"}`,
          name: c.name,
        });
      } catch (e) {}
    }
  }
  let allOk = true;
  for (const c of snapshot) {
    const ok = await setCookieSafe(c);
    if (!ok) allOk = false;
  }
  return allOk;
}

async function waitTabComplete(tabId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === "complete") return;
    await sleep(300);
  }
}

// ===== 注入执行辅助 =====
// 注意：Chrome 的 scripting.executeScript 没有 awaitPromise 属性（那是 Firefox 的），
// 传了直接报 "Unexpected property"。注入函数必须写成同步的；异步结果走两段式（见 pollInjected）
async function exec(tabId, func, args, world) {
  const opts = { target: { tabId }, func, args: args || [] };
  if (world) opts.world = world; // patchNet 必须注入 MAIN world，否则拦截不到页面自己的 fetch/XHR
  return chrome.scripting.executeScript(opts);
}

// 两段式异步取回：注入"发起"函数（fetch 落到 isolated world 的全局变量），
// 再轮询"读取"函数直到结果就绪或超时。整页导航会换新的 isolated world 丢全局变量，
// 此时读取结果为空 → 重新发起（账号列表 GET 幂等；switch 重发无害）
async function pollInjected(tabId, startFn, startArgs, readFn, timeoutMs) {
  await exec(tabId, startFn, startArgs);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 先读后睡：结果常在发起后几百毫秒就绪，固定先睡是纯浪费
    let v = "";
    try {
      const [rd] = await exec(tabId, readFn);
      v = (rd && rd.result) || "";
    } catch (e) {
      v = "";
    }
    if (v && v !== "PENDING") return v;
    if (v !== "PENDING") {
      try { await exec(tabId, startFn, startArgs); } catch (e2) {}
    }
    await sleep(500);
  }
  return "";
}


// ===== 账号列表/切换：同步发起 + 全局变量回传（配合 pollInjected 两段式）=====
function startAccountsFetch() {
  // 前端 axios 实例 baseURL 为 /api，故真实路径带 /api 前缀
  window.__gladosAccts = "PENDING";
  fetch("/api/user/accounts", { headers: { Accept: "application/json" }, credentials: "include" })
    .then((r) => r.text())
    .then((t) => { window.__gladosAccts = t; })
    .catch((e) => { window.__gladosAccts = JSON.stringify({ code: -999, message: String(e) }); });
}

function readAccountsResult() {
  return window.__gladosAccts || "";
}

function startUserFetch() {
  window.__gladosUser = "PENDING";
  // 已逆向确认（console chunk main~21b3c6c3 的 loadPoints）：
  //   GET /api/user/points → { code, points:总积分, history:流水, streak:连签, games, spinsLeft }
  // 剩余天数（console 概览卡片）：GET /api/user/status → { code:0, data:{ leftDays, vip, ... } }
  // 身份（当前账号邮箱）：/api/user/accounts 只含其他账号，需用户信息接口——
  //   /api/user/info 在 bundle 中确认存在，另附常见候选；响应含邮箱/用户名才算命中
  (async () => {
    const statusP = (async () => {
      try {
        const r = await fetch("/api/user/status", { headers: { Accept: "application/json" }, credentials: "include" });
        const d = await r.json();
        return d && d.code === 0 && d.data && typeof d.data === "object" ? d.data : null;
      } catch (e) {
        return null;
      }
    })();
    const identity = (async () => {
      for (const u of ["/api/user/info", "/api/user/status", "/api/user/main", "/api/user/me"]) {
        try {
          let o = null;
          if (u === "/api/user/status") {
            o = await statusP;
          } else {
            const r = await fetch(u, { headers: { Accept: "application/json" }, credentials: "include" });
            const t = await r.text();
            let d = null;
            try { d = JSON.parse(t); } catch (e) { d = null; }
            o = d && typeof d === "object" ? (d.data && typeof d.data === "object" ? d.data : d) : null;
          }
          if (o && (o.email || o.username || o.user_name)) return o;
        } catch (e) {}
      }
      return null;
    })();
    let balance = null;
    let streak = null;
    let leftDays = null;
    try {
      const r = await fetch("/api/user/points", { headers: { Accept: "application/json" }, credentials: "include" });
      const d = await r.json();
      if (d && d.code === 0) {
        if (d.points != null) balance = Number(d.points) || 0;
        if (d.streak != null) streak = d.streak;
      }
    } catch (e) {}
    try {
      const status = await statusP;
      if (status && status.leftDays != null && status.leftDays !== "" && Number.isFinite(Number(status.leftDays))) {
        leftDays = Number(status.leftDays);
      }
    } catch (e) {}
    const id = await identity;
    if (!id && balance == null && leftDays == null) {
      window.__gladosUser = JSON.stringify({ ok: false });
      return;
    }
    window.__gladosUser = JSON.stringify({ ok: true, balance, streak, leftDays, id });
  })();
}

function readUserResult() {
  return window.__gladosUser || "";
}

function startSwitch(userId) {
  window.__gladosSwitch = "PENDING";
  fetch("/api/user/accounts/switch", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    credentials: "include",
    body: JSON.stringify({ userId: Number(userId) }),
  })
    .then((r) =>
      r
        .json()
        .catch(() => ({}))
        .then((d) => JSON.stringify({ http: r.status, code: d.code, message: d.message || "" }))
    )
    .then((s) => { window.__gladosSwitch = s; })
    .catch((e) => { window.__gladosSwitch = JSON.stringify({ http: 0, error: String(e) }); });
}

function readSwitchResult() {
  return window.__gladosSwitch || "";
}

function patchNet() {
  if (window.__gladosPatched) return;
  window.__gladosPatched = true;
  const mark = (v) =>
    document.documentElement.setAttribute("data-glados-checkin", typeof v === "string" ? v : JSON.stringify(v));
  // 只标记最终签到 POST 的响应。签到流程第一步是 GET /user/checkin/challenge（返回
  // nonce 配置而非结果），若一并拦截会被误当成签到结果提前解析
  const isFinal = (u, m) =>
    String(u).includes("/user/checkin") &&
    !String(u).includes("challenge") &&
    String(m || "").toUpperCase() === "POST";
  // fetch 与 XHR 各自独立容错：一段失败不能拖死另一段
  // （例如环境里没有 XMLHttpRequest 时，fetch 拦截仍应保留）
  try {
    const of = window.fetch;
    if (of) {
      window.fetch = async function (...a) {
        const resp = await of.apply(this, a);
        try {
          const u = typeof a[0] === "string" ? a[0] : (a[0] && a[0].url) || "";
          const m = (a[1] && a[1].method) || (a[0] && a[0].method) || "";
          if (isFinal(u, m)) {
            const c = resp.clone();
            c.text().then(mark);
          }
        } catch (e) {}
        return resp;
      };
    }
  } catch (e) {}
  try {
    const oo = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (m, u) {
      this.addEventListener("load", function () {
        try {
          if (isFinal(u, m)) mark(this.responseText);
        } catch (e) {}
      });
      return oo.apply(this, arguments);
    };
  } catch (e) {}
}

function clickBtn() {
  const b = [...document.querySelectorAll("button, a")].find((x) => /签到|check\s?in/i.test(x.innerText || ""));
  if (!b) return;
  try { b.scrollIntoView({ block: "center" }); } catch (e) {}
  b.click();
}

function stepOnce(clicked) {
  const url = location.href;
  // 扫描上限要足够大：控制台导航/弹窗文字多时会挤到"Return tomorrow"之前，
  // 3000 字符曾导致已签状态探测不到、干等超时（67s 卡顿观感的根因）
  const body = document.body ? document.body.innerText.slice(0, 20000) : "";

  // 先判"未登录"（落地页特征明确）——落地页的登录表单里也有 Turnstile 的
  // "Verify you are human" 字样，若先判 cfPage 会把未登录误报成"等待人工验证"
  const notLoggedIn =
    url.includes("authenticate") ||
    url.includes("/login") ||
    (body.includes("Create a free account") && body.includes("Log in"));
  if (notLoggedIn) return { notLoggedIn: true };

  // Cloudflare 整页挑战（验证框铺满整页，站点内容还没加载）
  if (/Just a moment|Verify you are human|Attention Required/i.test(body) || /just a moment/i.test(document.title || "")) {
    return { cfPage: true };
  }

  if (!url.includes("/console")) return {};

  const got = [...document.querySelectorAll("button")].find((b) => /got it/i.test(b.innerText || ""));
  if (got) { try { got.click(); } catch (e) {} }

  // 已拿到签到接口响应时优先返回：真签到成功后页面文本会变成“签到成功”，
  // 若文本检查在前会误报“今日已签”并丢失积分信息
  const marker = document.documentElement.getAttribute("data-glados-checkin") || "";
  if (marker) return { marker };

  if (/Return tomorrow|Come back tomorrow|已签到|签到成功/i.test(body)) {
    return { alreadySigned: true, message: "页面显示今日已签到" };
  }

  const btn = [...document.querySelectorAll("button, a")].find((b) =>
    /签到|check\s?in/i.test(b.innerText || "")
  );
  // Turnstile 内嵌验证：iframe 出现且响应令牌为空 = 等待人工点击；令牌已填 = 已通过
  let challenge = false;
  try {
    const respEl = document.querySelector('[name="cf-turnstile-response"]');
    const frame = document.querySelector('iframe[src*="challenges.cloudflare.com"]');
    challenge = !!frame && !(respEl && respEl.value);
  } catch (e) {}
  // 页面自身卡在"验证中/签到中"状态（新版 UI：Verifying… / Cloudflare check is slow…）
  // —— Cloudflare 检查慢或要求人工时，页面会长时间停留此状态且没有按钮可点
  const verifying = /Verifying|Cloudflare check is slow|still trying|Checking in/i.test(body);
  return { hasButton: !!btn, clickedWas: !!clicked, marker, challenge, verifying };
}
