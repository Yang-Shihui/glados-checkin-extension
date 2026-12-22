const $banner = document.getElementById("banner");
const $accounts = document.getElementById("accounts");
const $list = document.getElementById("list");
const $btn = document.getElementById("run");
const $autoToggle = document.getElementById("auto-toggle");
const $refresh = document.getElementById("refresh-points");
const $themeBtn = document.getElementById("theme-toggle");
const $hidden = document.getElementById("hidden-accounts");
const $addAccount = document.getElementById("add-account");

// 弹窗会话内状态（刷新积分的进行中/反馈；最近移出的账号用于即时撤销）
let refreshPending = false;
let refreshLabel = "";
let refreshTitle = "";
let refreshLabelAt = 0;
let lastRemoved = "";

// 刷新积分按钮的图标（内联 SVG，跟文字同色）
const IC_REFRESH =
  '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>';

// 主题拨钮的状态与提示：深色时 aria-checked=true，文案指向"点击后会切到的主题"
function syncThemeBtn(dark) {
  if (!$themeBtn) return;
  const label = dark ? "切换到浅色主题" : "切换到深色主题";
  if ($themeBtn.setAttribute) {
    $themeBtn.setAttribute("aria-checked", dark ? "true" : "false");
    $themeBtn.setAttribute("aria-label", label);
  }
  $themeBtn.title = label;
}

function hhmm(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function todayStr() {
  return new Date().toLocaleDateString("sv-SE");
}

function isToday(ts) {
  return !!ts && new Date(Number(ts)).toLocaleDateString("sv-SE") === todayStr();
}

function esc(t) {
  return String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
}

// 只有 HTML 真的变了才重写 DOM——1.5s 定时刷新时若内容未变，保留原节点，
// 避免冲掉键盘焦点（如「去点验证」按钮）与用户选中的文本/滚动位置
function setHtml(el, html) {
  if (el.__html !== html) {
    el.__html = html;
    el.innerHTML = html;
    return true;
  }
  return false;
}

function okRow(r) {
  return r.status === "success" || r.status === "already" || r.status === "restored" || r.status === "synced";
}

// 兑换档位（GLaDOS Shop：100 分=10 天 / 200 分=30 天 / 500 分=100 天）
// 只做面板常显「可兑 X 天」标签，不弹通知
const REDEEM_TIERS = [
  [500, 100],
  [200, 30],
  [100, 10],
];
function redeemDays(bal) {
  if (bal == null || bal === "") return 0;
  const n = Number(bal);
  if (!Number.isFinite(n)) return 0;
  for (const [min, days] of REDEEM_TIERS) if (n >= min) return days;
  return 0;
}

// 状态 → [文案, 药丸色, 是否进行中（转圈）]
const STATUS = {
  pending: ["排队中", "muted", true],
  signing: ["签到中", "warn", true],
  switching: ["切换中", "warn", true],
  success: ["签到成功", "ok", false],
  already: ["今日已签", "ok", false],
  synced: ["已同步", "ok", false],
  restored: ["已还原", "ok", false],
  "restore-failed": ["未还原", "warn", false],
  "not-logged-in": ["未登录", "warn", false],
  rejected: ["被拒绝", "err", false],
  error: ["出错", "err", false],
  "no-response": ["无响应", "err", false],
  "page-timeout": ["超时", "err", false],
  "parse-error": ["解析失败", "err", false],
  "parse-accounts": ["账号列表失败", "err", false],
  failed: ["失败", "err", false],
  busy: ["进行中", "warn", true],
  unknown: ["未知", "warn", false],
};

// 历史行 / 隔天旧结果里 already 的"今日"相对过去某天会误导 → 用不带时间指向的文案
const ALT_LABEL = { already: "已签过" };

function pillHtml(s, alt) {
  const m = STATUS[s] || [s || "未知", "warn", false];
  const label = alt && ALT_LABEL[s] ? ALT_LABEL[s] : m[0];
  return `${m[2] ? '<span class="spin"></span>' : ""}<span class="pill ${m[1]}">${esc(label)}</span>`;
}

function fullMsg(r) {
  return [r.message, r.reason, r.detail, r.raw].filter(Boolean).map(String).join(" · ");
}

// 状态横幅：页面第一眼看到的就是它（签到中 / 今日全部已签 / 未完成 / 待签到）
function renderBanner(st, rows, live, todayGain) {
  let cls = "idle";
  let title = "待签到";
  let sub = "每天 12:15~12:45 / 19:00~19:20 随机自动运行";
  let spin = false;

  if (live || st.running) {
    const total = rows.length;
    const done = rows.filter((r) => ["success", "already", "failed"].includes(r.status)).length;
    const act = rows.find((r) => ["signing", "switching", "pending"].includes(r.status));
    cls = "run";
    spin = true;
    title = `签到中 ${done}/${total}`;
    sub = act && act.detail ? esc(act.detail) : esc((st.progress || "").split(" ").slice(1).join(" "));
  } else if (
    rows.length &&
    rows.filter((r) => r.status !== "restore-failed").every(okRow) &&
    st.lastSuccessDate === todayStr()
  ) {
    cls = "ok";
    title = "今日全部已签";
    const parts = [];
    if (todayGain > 0) parts.push(`<span class="b-gain">今日 +${todayGain}</span>`);
    // 完成时间取今天真正签到成功的那一行（重跑的"今日已签"行不算），没有成功行再退回今天第一条
    const todayHist = (st.history || []).filter((h) => h.date === todayStr());
    const t = todayHist.find((h) => h.status === "success") || todayHist[0];
    if (t && t.time) parts.push(`${esc(t.time)} 完成`);
    sub = parts.join('<span class="b-sep">·</span>') || "全部账号签到完成";
  } else if (rows.length && st.lastResultsDate === todayStr()) {
    // 只有"今天的"运行失败才标红——次日早上看到的昨天的全绿结果不吓人
    cls = "err";
    title = "今日未完成";
    sub = rows.some((r) => r.status === "not-logged-in")
      ? "需要先在控制台登录，再点下方按钮重试"
      : "将自动重试，也可点下方按钮立即签到";
  }

  if (cls === "idle" && st.enabled === false) {
    sub = "自动签到已暂停 · 点下方按钮可手动签到";
  }
  $banner.className = "banner " + cls;
  setHtml(
    $banner,
    `<div class="b-title">${spin ? '<span class="spin"></span>' : ""}${esc(title)}</div>${
      sub ? `<div class="b-sub">${sub}</div>` : ""
    }`
  );
}

// 账号卡：两行式——第一行邮箱+状态药丸，第二行积分/连签/当日增量（或失败原因）
// stale=true 表示这是上次（非今天的）运行结果：already 药丸用"已签过"，避免写成"今日已签"
function acctHtml(r, stale) {
  const liveRow = ["signing", "switching", "pending"].includes(r.status);
  let sub = "";
  if (okRow(r)) {
    const parts = [];
    if (r.status === "success" && r.points != null && Number(r.points) > 0) {
      parts.push(`<span class="pts">+${esc(r.points)}</span>`);
    }
    // 已签行补显今日收益（来自当天历史的成功行汇总；真签成功行自带 +X 不重复）
    if (r.status === "already" && r.todayGain != null && Number(r.todayGain) > 0) {
      parts.push(`<span class="pts">今日 +${esc(r.todayGain)}</span>`);
    }
    if (r.balance != null && r.balance !== "") parts.push(`<span class="stat">积分 ${esc(r.balance)}</span>`);
    if (r.streak != null && Number(r.streak) > 0) parts.push(`<span class="stat">连签 ${esc(r.streak)} 天</span>`);
    const rd = redeemDays(r.balance);
    if (rd && r.status !== "restored") parts.push(`<span class="redeem">可兑 ${rd} 天</span>`);
    if (r.status === "restored" && r.detail) parts.push(esc(r.detail));
    sub = parts.join("");
  } else if (liveRow) {
    sub = esc(r.detail || "");
  } else if (r.status === "restore-failed") {
    // 非致命：灰色提示而非红色报错
    const t = fullMsg(r);
    if (t) {
      const short = t.length > 46 ? t.slice(0, 46) + "…" : t;
      sub = `<span class="muted" title="${esc(t)}">${esc(short)}</span>`;
    }
  } else {
    const t = fullMsg(r);
    if (t) {
      const short = t.length > 46 ? t.slice(0, 46) + "…" : t;
      sub = `<span class="reason" title="${esc(t)}">${esc(short)}</span>`;
    }
  }
  const title = !okRow(r) && !liveRow && fullMsg(r) ? ` title="${esc(fullMsg(r))}"` : "";
  const lowDays = r.leftDays != null && r.leftDays !== "" && Number(r.leftDays) <= 7;
  const leftHtml =
    r.leftDays != null && r.leftDays !== ""
      ? `<span class="left-days${lowDays ? " low" : ""}">剩余 ${esc(r.leftDays)} 天</span>`
      : "";
  const rmHtml = String(r.who || "").includes("@")
    ? `<button type="button" class="acct-remove" data-remove="${esc(r.who)}" title="移出签到列表（不解除 GLaDOS 绑定）" aria-label="移出 ${esc(r.who)}">移出</button>`
    : "";
  return `<div class="acct"${title}><div class="acct-top"><span class="who">${esc(
    r.who
  )}</span>${leftHtml}${pillHtml(r.status, !!stale)}${rmHtml}</div>${sub ? `<div class="acct-sub">${sub}</div>` : ""}</div>`;
}

// 历史行的积分余额 + 连签 + 剩余天数（取不到就不显示；.detail 限宽防挤爆）
function balanceHtml(r) {
  const bits = [];
  if (r.balance != null && r.balance !== "") bits.push(`积分 ${esc(r.balance)}`);
  if (r.streak != null && Number(r.streak) > 0) bits.push(`连签 ${esc(r.streak)} 天`);
  if (r.leftDays != null && r.leftDays !== "") bits.push(`剩余 ${esc(r.leftDays)} 天`);
  if (!bits.length) return "";
  return `<span class="stat detail">${bits.join(" · ")}</span>`;
}

// 会话还原的独立提示行（非账号卡）
function restoreNoteHtml(rows) {
  const r = rows[rows.length - 1];
  if (!r) return "";
  if (r.status === "restored") {
    const to = (r.message || "").replace(/^已切回\s*/, "");
    return `<div class="restore-note ok">↩ 会话已切回运行前账号（${esc(to)}）</div>`;
  }
  return `<div class="restore-note warn">↩ 未能切回运行前账号，可在控制台手动切换</div>`;
}

function histHtml(h) {
  // 自动运行的历史行带 [自动] 标注，与手动点击区分
  const when = `${h.trigger === "auto" ? "[自动] " : ""}${(h.date || "").slice(5)} ${h.time || ""}`;
  const gain =
    h.status === "success" && h.points != null && Number(h.points) > 0
      ? `<span class="pts">+${esc(h.points)}</span>`
      : "";
  // 还原行把"切回到谁"亮出来（成功类默认不显示详情，还原是唯一有信息量的例外）
  const restoredNote =
    h.status === "restored" && h.message ? `<span class="muted">${esc(h.message)}</span>` : "";
  const sub = [balanceHtml(h), restoredNote, gain].filter(Boolean).join("");
  const title = okRow(h) && h.status !== "restored" ? "" : ` title="${esc(fullMsg(h))}"`;
  return `<div class="item"${title}><div class="item-top"><span class="when">${esc(
    when
  )}</span><span class="who">${esc(h.who || "")}</span>${pillHtml(
    h.status,
    true
  )}</div>${sub ? `<div class="item-sub">${sub}</div>` : ""}</div>`;
}

async function render() {
  const st = await chrome.storage.local.get([
    "lastResults",
    "lastResultsDate",
    "history",
    "lastSuccessDate",
    "progress",
    "runState",
    "running",
    "enabled",
    "darkTheme",
    "livePoints",
    "refreshingPoints",
    "ignoredAccounts",
  ]);

  // 深色主题开关（存 storage；这里把 html.dark 同步上）
  if (document.documentElement && document.documentElement.classList) {
    document.documentElement.classList.toggle("dark", !!st.darkTheme);
  }
  syncThemeBtn(!!st.darkTheme);

  // 运行中：实时步骤条；结束：上一次结果；运行被中断（lastResults 为空）时展示中断现场
  const live =
    st.runState &&
    st.runState.active &&
    Array.isArray(st.runState.accounts) &&
    st.runState.accounts.length > 0;
  const ignoredList = Array.isArray(st.ignoredAccounts) ? st.ignoredAccounts : [];
  const ignoredSet = new Set(ignoredList.map((x) => String(x || "").toLowerCase()));
  let rows = live
    ? st.runState.accounts
    : st.lastResults && st.lastResults.length
      ? st.lastResults
      : st.runState && Array.isArray(st.runState.accounts)
        ? st.runState.accounts
        : [];
  // 本地移出的账号不上卡片/不计入横幅/不参与实时覆盖
  rows = rows.filter((r) => !ignoredSet.has(String((r && r.who) || "").toLowerCase()));

  // 实时积分刷新结果（后台逐个账号读的 /api/user/points）：只认今天刷新的，隔天快照不覆盖
  const lpRaw = st.livePoints;
  const lp =
    lpRaw && isToday(lpRaw.updatedAt) && lpRaw.byWho && typeof lpRaw.byWho === "object"
      ? lpRaw.byWho
      : null;
  if (lp) {
    if (!rows.length) {
      for (const [who, v] of Object.entries(lp)) {
        if (v && !ignoredSet.has(String(who).toLowerCase())) {
          rows.push({ who, status: "synced", balance: v.balance, streak: v.streak, leftDays: v.leftDays });
        }
      }
    } else {
      for (const r of rows) {
        const v = lp[r.who];
        if (v && r.status !== "restored" && r.status !== "restore-failed") {
          if (v.balance != null) r.balance = v.balance;
          if (v.streak != null) r.streak = v.streak;
          if (v.leftDays != null) r.leftDays = v.leftDays;
        }
      }
    }
  }

  // 今日收益：从历史里汇总今天所有"签到成功"行的 point（重跑的"今日已签"行不计）
  const todayRows = (st.history || []).filter(
    (h) => h.date === todayStr() && h.status === "success"
  );
  let todayGain = 0;
  const gainsByWho = {};
  for (const h of todayRows) {
    const p = Number(h.points) || 0;
    todayGain += p;
    gainsByWho[h.who || ""] = (gainsByWho[h.who || ""] || 0) + p;
  }
  // 当天每个账号最近一条带余额/剩余天数的历史记录：老数据或缺字段时回填
  const infoByWho = {};
  for (const h of st.history || []) {
    const hasInfo = (h.balance != null && h.balance !== "") || (h.leftDays != null && h.leftDays !== "");
    if (h.date === todayStr() && hasInfo && !infoByWho[h.who]) {
      infoByWho[h.who] = h;
    }
  }
  // 给"今日已签"的账号行补上今日收益（真签成功行自带 +X，不重复加），缺积分/连签/剩余天数时从历史回填
  for (const r of rows) {
    if (r.status === "already") {
      r.todayGain = gainsByWho[r.who];
      const info = infoByWho[r.who];
      if (info) {
        if (r.balance == null || r.balance === "") r.balance = info.balance;
        if ((r.streak == null || Number(r.streak) <= 0) && info.streak != null) r.streak = info.streak;
        if ((r.leftDays == null || r.leftDays === "") && info.leftDays != null && info.leftDays !== "") r.leftDays = info.leftDays;
      }
    }
  }

  renderBanner(st, rows, live, todayGain);
  // 隔天还没跑时展示的是上次结果（lastResults 或中断现场 runState 回退）：标注日期、药丸不带"今日"字眼
  const fallbackRunDate =
    st.runState && Array.isArray(st.runState.accounts) && st.runState.accounts.length > 0
      ? st.runState.startedAt
        ? new Date(st.runState.startedAt).toLocaleDateString("sv-SE")
        : st.lastResultsDate || ""
      : "";
  const staleDate =
    !live && !st.running
      ? st.lastResults && st.lastResults.length
        ? st.lastResultsDate || ""
        : fallbackRunDate
      : "";
  const stale = !!staleDate && staleDate !== todayStr();
  // 还原/还原失败是"会话状态行"，不是账号卡——单独渲染成提示行，避免被当成第三个账号
  const acctRows = rows.filter((r) => r.status !== "restored" && r.status !== "restore-failed");
  const restoreRows = rows.filter((r) => r.status === "restored" || r.status === "restore-failed");
  // 只检测到 1 个账号时的引导提示（开源用户常见困惑点；有本地移出账号时不误报）
  const singleHint =
    !live && ignoredList.length === 0 && acctRows.length === 1 && okRow(acctRows[0])
      ? '<div class="muted single-hint">只检测到 1 个账号——要多账号一起签，请在控制台右上角账号菜单「添加账号」绑定</div>'
      : "";
  const undoHtml =
    lastRemoved && ignoredSet.has(lastRemoved.toLowerCase())
      ? `<div class="muted single-hint">已移出 ${esc(lastRemoved)} · <button type="button" class="link-btn" data-restore="${esc(lastRemoved)}">撤销</button></div>`
      : "";
  const allHiddenHint =
    !live && ignoredList.length > 0 && acctRows.length === 0
      ? '<div class="muted single-hint">所有账号已移出签到列表——展开「使用说明」底部可恢复</div>'
      : "";
  // 等待人工验证时给出直达入口（人工接管：一键打开等待中的验证页；用 button 保证键盘可达）
  const waiting = !!(st.running && st.runState && st.runState.challengeNotified);
  const accountsHtml =
    (stale
      ? `<div class="muted single-hint">上次运行结果（${esc(String(staleDate).slice(5))}）</div>`
      : "") +
    acctRows.map((r) => acctHtml(r, stale)).join("") +
    restoreNoteHtml(restoreRows) +
    (waiting
      ? '<button type="button" class="restore-note warn verify-btn" id="focus-verify">⚠ 等待人工点击 Cloudflare 验证 · 点此打开验证页</button>'
      : "") +
    singleHint +
    undoHtml +
    allHiddenHint;
  if (setHtml($accounts, accountsHtml)) {
    const fv = document.getElementById("focus-verify");
    if (fv) fv.addEventListener("click", () => chrome.runtime.sendMessage({ cmd: "focus" }));
  }
  if ($hidden) {
    setHtml(
      $hidden,
      ignoredList.length
        ? `<div class="hidden-block"><b>已移出的签到账号（仅本扩展忽略，不解除 GLaDOS 绑定）</b>${ignoredList
            .map(
              (e) =>
                `<div class="hidden-item"><span>${esc(e)}</span><button type="button" class="link-btn" data-restore="${esc(e)}">恢复</button></div>`
            )
            .join("")}</div>`
        : ""
    );
  }

  // 自动签到开关（暂停只影响自动调度；手动按钮仍可用）
  const autoOn = st.enabled !== false;
  if (
    setHtml(
      $autoToggle,
      `<span class="sw${autoOn ? " on" : ""}"></span>${autoOn ? "自动签到 开" : "自动签到 暂停"}`
    )
  ) {
    if ($autoToggle.setAttribute) $autoToggle.setAttribute("aria-checked", autoOn ? "true" : "false");
  }
  // 刷新积分按钮：进行中 / 最近结果 / 错误反馈（反馈 30 秒后自动过期，不长期挂旧错误）
  if (refreshLabel && refreshLabelAt && Date.now() - refreshLabelAt > 30000) {
    refreshLabel = "";
    refreshTitle = "";
    refreshLabelAt = 0;
  }
  const refreshing =
    refreshPending || !!(st.refreshingPoints && Date.now() - st.refreshingPoints < 120000);
  let refreshHtml;
  if (refreshing) refreshHtml = '<span class="spin"></span>刷新中…';
  else if (refreshLabel) {
    const cls = refreshLabel === "刷新失败" ? "tool-err" : "tool-warn";
    refreshHtml = IC_REFRESH + `<span class="${cls}">${esc(refreshLabel)}</span>`;
  } else if (lp) {
    refreshHtml = IC_REFRESH + `已刷新 ${hhmm(st.livePoints.updatedAt)}`;
  } else refreshHtml = IC_REFRESH + "刷新积分";
  setHtml($refresh, refreshHtml);
  $refresh.disabled = refreshing || !!st.running;
  $refresh.title = refreshTitle || "逐个账号读取最新积分/连签/剩余天数（不签到）";
  if ($refresh.setAttribute) $refresh.setAttribute("aria-busy", refreshing ? "true" : "false");

  if (st.running) {
    $btn.disabled = true;
    $btn.textContent = "签到中…（后台运行，面板自动刷新）";
  } else if (refreshing) {
    $btn.disabled = true;
    $btn.textContent = "刷新积分中…（请稍候）";
  } else {
    $btn.disabled = false;
    $btn.textContent = "立即签到（全部账号）";
  }

  const hist = st.history || [];
  setHtml(
    $list,
    hist.length
      ? hist.map(histHtml).join("")
      : '<div class="item"><span class="when">暂无记录——每天 12:15~12:45、19:00~19:20 会自动签到，也可点上方按钮立即签到</span></div>'
  );
}

// 本地移出/恢复签到账号（只在本扩展忽略，不解除 GLaDOS 绑定）
async function setIgnoredAccount(who, ignore) {
  const { ignoredAccounts = [] } = await chrome.storage.local.get("ignoredAccounts");
  const list = Array.isArray(ignoredAccounts) ? ignoredAccounts.slice() : [];
  const key = String(who || "").toLowerCase();
  const next = ignore
    ? list.some((x) => String(x).toLowerCase() === key)
      ? list
      : [...list, who]
    : list.filter((x) => String(x).toLowerCase() !== key);
  await chrome.storage.local.set({ ignoredAccounts: next });
  await render();
}

async function onAccountsAction(e) {
  const t = e && e.target;
  const el = t && t.closest ? t.closest("[data-remove],[data-restore]") : null;
  if (!el) return;
  const rm = el.getAttribute("data-remove");
  const rs = el.getAttribute("data-restore");
  if (rm) {
    lastRemoved = rm;
    await setIgnoredAccount(rm, true);
  } else if (rs) {
    if (String(lastRemoved).toLowerCase() === String(rs).toLowerCase()) lastRemoved = "";
    await setIgnoredAccount(rs, false);
  }
}

if ($accounts && $accounts.addEventListener) $accounts.addEventListener("click", onAccountsAction);
if ($hidden && $hidden.addEventListener) $hidden.addEventListener("click", onAccountsAction);
if ($addAccount) {
  $addAccount.addEventListener("click", () => {
    try {
      if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url: "https://glados.rocks/console" });
    } catch (e) {}
  });
}

$btn.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ cmd: "run" });
  await render();
});

$autoToggle.addEventListener("click", async () => {
  const { enabled = true } = await chrome.storage.local.get("enabled");
  await chrome.storage.local.set({ enabled: !(enabled !== false) });
  await render();
});

$themeBtn.addEventListener("click", async () => {
  const { darkTheme = false } = await chrome.storage.local.get("darkTheme");
  const next = !darkTheme;
  await chrome.storage.local.set({ darkTheme: next });
  if (document.documentElement && document.documentElement.classList) {
    document.documentElement.classList.toggle("dark", next);
  }
  syncThemeBtn(next);
});

$refresh.addEventListener("click", async () => {
  if (refreshPending) return;
  refreshPending = true;
  refreshLabel = "";
  refreshTitle = "";
  refreshLabelAt = 0;
  await render();
  let res = null;
  try {
    res = await chrome.runtime.sendMessage({ cmd: "refreshPoints" });
  } catch (e) {
    res = { ok: false, message: String((e && e.message) || e) };
  }
  refreshPending = false;
  if (res && res.ok) {
    if (res.restoreOk === false) {
      refreshLabel = "已刷新 · 未切回";
      refreshTitle = res.message || "未能切回原账号，可在控制台手动切换";
      refreshLabelAt = Date.now();
    } else if (res.partial) {
      refreshLabel = "已刷新 · 部分";
      refreshTitle = res.message || "部分账号未取到最新积分";
      refreshLabelAt = Date.now();
    } else {
      refreshLabelAt = 0;
    }
  } else {
    refreshLabel = "刷新失败";
    refreshTitle = (res && res.message) || "刷新失败";
    refreshLabelAt = Date.now();
  }
  await render();
});

render();
// 弹窗打开期间每 1.5 秒刷新，横幅/步骤条实时跳动
setInterval(render, 1500);
