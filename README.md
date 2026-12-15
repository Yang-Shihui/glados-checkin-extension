<p align="center">
  <img src="icons/icon128.png" width="112" alt="GLaDOS 自动签到扩展图标">
</p>

<h1 align="center">GLaDOS 自动签到扩展（Chrome MV3）</h1>

<p align="center">GLaDOS 多账号自动签到 · 真浏览器过 Cloudflare Turnstile · 无需服务器 · 无需账号密码</p>

[GLaDOS](https://glados.rocks) 自动签到 Chrome 扩展（Manifest V3）：利用 GLaDOS **官方多账号切换接口**，在单个浏览器里轮流给所有已绑定账号签到——无需多开浏览器、无需服务器、无需账号密码。

<details>
<summary>English README</summary>

**GLaDOS Auto Check-in — Chrome Extension (Manifest V3)**

A Chrome MV3 extension that automatically checks in on [GLaDOS](https://glados.rocks) for multiple linked accounts. It uses GLaDOS's official account-switch API in a real browser session — Cloudflare Turnstile is passed by the browser itself, and when verification needs a human click, the extension focuses the check-in tab and sends a notification so one click resumes the flow. No server, no password, no telemetry.

- Multi-account daily check-in (official `/api/user/accounts/switch` API) and automatic session restore
- Randomized daily schedule (12:15–12:45 / 19:00–19:20 local time), retry on failure (≤3/day), watchdog for service-worker restarts
- Human-in-the-loop Cloudflare verification: notification with one-click tab focus
- Popup shows per-account email, points, streak, daily gain and history

Unofficial third-party tool — not affiliated with or endorsed by GLaDOS.

</details>

## 特性

- **单浏览器多账号**：`/api/user/accounts` 枚举绑定账号 + `/api/user/accounts/switch` 官方切换，逐账号签到，结束切回原账号
- **真浏览器流程**：完整页面渲染，Cloudflare Turnstile 由真实浏览器通过——不做 HTTP 模拟（纯 HTTP 请求会被判 `device-mismatch`）
- **还原现场**：切回原账号采用官方切换接口 + 身份核实，cookie 快照兜底；还原为锦上添花，失败不影响签到成败
- **稳健调度**：每天 12:15～12:45 / 19:00～19:20 窗口内随机时刻运行（行为更自然）；成功日全天只发一轮（重跑自动跳过已签账号，不重复点击）；次日启动补签；失败自动重试（≤3 次/天）
- **看门狗**：签到运行期间每分钟巡逻；Service Worker 被浏览器回收导致中断时，约 1~2 分钟内自动清理现场并标记，绝不卡死
- **人工验证兜底**：遇到 Cloudflare 人机验证时（勾选框、点击后约 12 秒无结果、页面卡在「验证中」——三种形态都会触发），自动置顶签到页 + 弹系统通知，人工点一下后流程自动继续（验证不可被脚本替代，这是有意的）
- **人味化**：按钮出现后随机停留 0.8~2.5 秒再点击
- **面板**：状态横幅（签到中 / 今日全部已签 / 今日未完成 / 待签到）+ 每账号邮箱·积分·连签·当日增量 + 今日收益汇总 + 历史记录 + 实时进度

## 截图

| 签到进行中 | 签到完成 |
|:---:|:---:|
| ![签到进行中](docs/shot-running.png) | ![签到完成](docs/shot-done.png) |

## 安装

1. 下载并解压 [最新版 ZIP](https://github.com/Yang-Shihui/glados-checkin-extension/releases/latest)（Release 资产，解压即用；开发者也可 `git clone` 本仓库取源码）
2. Chrome 打开 `chrome://extensions` → 右上角开启 **开发者模式**
3. 点 **加载已解压的扩展程序** → 选择解压出来的目录
4. 在 GLaDOS 控制台右上角账号菜单 **「添加账号」** 绑定你的其他账号（只有一个账号也能用，会只签当前账号）
5. 之后更新代码：回到 `chrome://extensions` 点本扩展卡片上的 **↻ 重新加载** 即可

## 工作原理（简）

1. 闹钟唤醒后台 Service Worker → 快照当前 glados cookie
2. 后台标签页打开签到页；并行请求账号列表与身份/积分（`/api/user/info`、`/api/user/points`）
3. 向页面注入两段代码：MAIN world 补丁拦截签到接口响应；隔离探针每秒探测页面状态
4. 按钮出现 → 随机停留 → 点击（当天已签的账号直接跳过，不点击不切换）；Turnstile/proof 全由页面自身完成，拦截响应记录结果
5. 官方接口切换到下一账号 → 重载签到页 → 重复；全部完成后切回原账号
6. 结果/历史/角标落盘；失败挂随机重试闹钟；SW 被回收由看门狗清理

## 隐私与安全

- 只与 `glados.rocks` 通信（`host_permissions` 仅此一个域），**无任何遥测或第三方请求**
- 不存储、不上传密码（GLaDOS 登录为邮箱 + OTP），代码中不含任何凭证
- cookie 快照仅保存在你本机浏览器的扩展存储里，签到结束自动还原

## 常见问题

- **面板显示"未登录"**：会话被官方踢掉了，在控制台重新登录即可，无需其他操作
- **收到"需要人工点击验证"的通知**：Cloudflare 这次要求人工确认——点通知上的「去点验证」按钮（或面板上的同名入口）一键直达验证页，勾选人机验证框即可，签到会自动继续。验证解决后通知自动消失。有时页面不出现勾选框、自己显示「验证中」，这种形态同样会在约 12 秒后触发通知与置顶。这类验证不是每天都出现，且验证不可也不应被脚本替代
- **签到失败会怎样**：失败当天自动重试（≤3 次），另有 19:00～19:20 第二窗口兜底；全部失败会在面板和角标上标红，次日启动还会再补签
- **运行期间 glados.rocks 页面会临时切到别的账号**：正常现象，一轮结束后自动切回（约 1 分钟）
- **为什么用后台标签页而不是直接调接口**：新签到流程需要浏览器通过 Cloudflare Turnstile 并在页面内计算 proof，纯 HTTP 请求会被判定为自动化

## 免责声明

- 本项目为**非官方第三方工具**，与 GLaDOS 官方无任何关联，亦未获官方认可或背书
- 图标中的 GLaDOS 品牌标识元素（深色底 + 倾斜条纹）著作权/商标权归其权利人所有，此处仅用于标识本项目所服务的站点（非商业使用）；如权利人提出异议，将立即更换
- 自动化签到可能违反 GLaDOS 服务条款，请自行评估并承担风险
- 本项目仅供学习研究与个人使用，请勿用于商业用途或大规模部署
- GLaDOS 前端改版可能导致接口变化，本项目会尽力跟进但不保证始终可用

## License

[MIT](LICENSE)
