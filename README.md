<p align="center">
  <img src="icons/icon128.png" width="112" alt="GLaDOS 自动签到插件图标">
</p>

<h1 align="center">GLaDOS 自动签到插件（Chrome 扩展 · MV3）</h1>

<p align="center">多账号每天自动签到 · 遇到人机验证喊你点一下 · 完全在你自己的浏览器里跑</p>

一个给 [GLaDOS](https://glados.rocks) 用的 Chrome 插件（扩展）：每天到了点，自动帮你把所有绑定的账号都签到一遍，不用你再打开网页手动点。不用服务器，不用账号密码，装好之后它就在后台自己干活。

<details>
<summary>English README</summary>

**GLaDOS Auto Check-in — Chrome Extension / Plugin (Manifest V3)**

A Chrome MV3 extension (browser plugin) that automatically checks in on [GLaDOS](https://glados.rocks) for multiple linked accounts. It uses GLaDOS's official account-switch API in a real browser session — Cloudflare Turnstile is passed by the browser itself, and when verification needs a human click, the extension focuses the check-in tab and sends a notification so one click resumes the flow. No server, no password, no telemetry.

- Multi-account daily check-in (official `/api/user/accounts/switch` API) and automatic session restore
- Randomized daily schedule (12:15–12:45 / 19:00–19:20 local time), retry on failure (≤3/day), watchdog for service-worker restarts, catch-up on browser start within 09:00–23:00
- Human-in-the-loop Cloudflare verification: notification with one-click tab focus
- Popup shows per-account email, points, streak, remaining days, daily gain and history, plus pause/resume, read-only points refresh, redeem hints, a light/dark switch and local account management (open console to add; hide/restore accounts locally without unbinding them on GLaDOS)

Unofficial third-party tool — not affiliated with or endorsed by GLaDOS.

</details>

## 它能做什么

- **多账号一起签，签完切回来**：用 GLaDOS 自带的账号切换功能，一个账号一个账号轮流签到，全部签完自动切回你原来的账号
- **像真人一样操作**：不绕开网页直接调接口，而是真的打开签到页、让浏览器自己走完 Cloudflare 验证；点签到按钮前也会像人一样停 0.8~2.5 秒
- **遇到人机验证会叫你**：Cloudflare 要确认你是真人时（出现勾选框、点击后 12 秒没结果、或页面卡在「验证中」），会把签到页顶到前面并弹个系统通知，你点一下验证，它自己接着跑
- **不用管时间**：每天中午和傍晚（12:15～12:45、19:00～19:20 之间随机挑个时刻）自动跑；当天已经签过的账号直接跳过、不会重复点；失败了会自动重试（一天最多 3 次）；次日 9:00~23:00 之间打开 Chrome 发现还没签也会补上
- **不会卡死**：万一浏览器中途把后台停了，一两分钟内也会自动清理干净并记下来
- **一眼看清结果**：点开扩展图标，顶部直接写着今天签没签完（全部签完时还会显示今天一共赚了多少分）；下面每个账号的邮箱、积分、连签天数、剩余天数、最近记录都列着
- **面板上的小工具**：可以暂停/恢复自动签到（暂停后手动签仍可用）；点「刷新积分」会逐个账号读最新的积分、连签和剩余天数再切回原账号（只读、不签到）；右上角拨动开关切换深色/浅色主题；积分攒够时账号卡直接标出「可兑 X 天」；点「添加账号」打开 GLaDOS 控制台（右上角账号菜单 → 添加账号，走官方邮箱验证码，绑定后自动识别）；账号卡右侧的「移出」可把账号移出签到列表（只在本扩展本地忽略，不解除 GLaDOS 绑定，展开「使用说明」底部可恢复）

## 界面预览

点开浏览器工具栏上的扩展图标，看到的就是这个面板：

| 签到进行中 | 签到完成 |
|:---:|:---:|
| ![签到进行中](docs/shot-running.png) | ![签到完成](docs/shot-done.png) |

## 怎么安装

1. 到 [Releases 页面](https://github.com/Yang-Shihui/glados-checkin-extension/releases/latest) 下载最新版 ZIP，解压到一个文件夹里（也可以直接 clone 本仓库取源码）
2. 打开 Chrome，地址栏输入 `chrome://extensions` 回车，打开右上角的**开发者模式**
3. 点**加载已解压的扩展程序**，选中刚才解压出来的文件夹
4. 要多账号一起签：在 GLaDOS 控制台右上角的账号菜单里点**「添加账号」**把其他账号绑上（只用一个账号也行，那就只签当前这个）
5. 以后有新版本：下载新版 ZIP 覆盖原文件夹，再回到 `chrome://extensions`，点这个扩展卡片上的 **↻** 重新加载就行

## 它是怎么工作的

1. 到了时间，扩展在后台悄悄打开一个标签页，进入 GLaDOS 的签到页
2. 往页面里放两小段脚本：一段负责盯着签到接口的返回、拿到真实结果；另一段每秒看一眼页面状态（按钮出来没有、有没有验证框）
3. 看到签到按钮，随机停 0.8~2.5 秒再点下去（今天已经签过的账号不点按钮；重跑时会只读切过去刷新最新积分/连签/剩余天数再切回）
4. Cloudflare 验证和签到凭证都交给页面自己完成，脚本只负责记录结果
5. 这个账号签完，切到下一个账号重新来过；全部签完切回你原来的账号
6. 结果写进本地面板和角标；失败了会安排过一会儿重试；万一浏览器中途把后台停了，还有定时检查兜底清理

## 隐私与安全

- 扩展只和 `glados.rocks` 这一个网站通信，不做任何统计上报，也不向第三方发请求
- 不碰你的密码（GLaDOS 本来就是邮箱验证码登录），代码里也没有任何密钥、凭证
- 签到过程中会临时存一份登录 cookie 用来还原现场，用完就删，且只存在你本机的浏览器扩展存储里
- 本地移出的账号名单只保存在本机扩展存储；添加账号走 GLaDOS 官方控制台流程，扩展不接触密码和邮箱验证码

## 常见问题

- **面板显示“未登录”**：说明你在 GLaDOS 的登录被踢掉了，去控制台重新登录一下就好
- **收到“需要人工点一下验证”的通知**：Cloudflare 这次想确认你是真人。点通知上的「去点验证」按钮（或面板里的验证入口）直接跳过去，勾一下验证框，签到会自动继续；验证解决后通知会自己消失。有时页面不显示勾选框、只显示“验证中”，这种等十来秒也会提醒你。这类验证不是天天有，而且本来也不该由脚本代点
- **签到失败了会怎样**：当天会自动重试（最多 3 次），晚上 19:00 之后还有一次机会；要是全失败了，面板和角标会变红提醒你，次日 9:00~23:00 之间打开浏览器还会补签
- **签到的时候页面换成了别的账号？**：正常的，它在挨个给账号签到呢，全部签完（大约 1 分钟）会自动切回来
- **为什么要在后台开网页，不直接调接口？**：因为新的签到流程要浏览器自己完成 Cloudflare 验证、在页面里算出凭证，直接发请求会被判定为机器
- **怎么删除/新增签到账号？**：新增请点面板的「添加账号」打开控制台，在右上角账号菜单里走官方邮箱验证码添加，绑定后扩展会自动识别。删除方面 GLaDOS 没有「解绑已绑定账号」的接口（只有永久注销账号），所以面板账号卡右侧的「移出」是**本地移出签到列表**：之后签到、刷新积分、面板都会跳过它，但不会解除 GLaDOS 绑定；展开「使用说明」底部可以随时恢复

## 免责声明

- 本项目是**非官方**第三方工具，与 GLaDOS 官方没有任何关联，也未获官方认可或背书
- 图标里用到了 GLaDOS 的品牌标识元素（深色底 + 倾斜条纹），著作权/商标权归其权利人所有，此处仅用于标明本扩展所服务的站点（非商业使用）；如权利人提出异议，会立即更换
- 自动签到可能违反 GLaDOS 服务条款，请自行评估并承担风险
- 本项目仅供学习研究与个人使用，请勿用于商业用途或大规模部署
- GLaDOS 前端改版可能导致接口变化，本项目会尽力跟进但不保证始终可用

## License

[MIT](LICENSE)
