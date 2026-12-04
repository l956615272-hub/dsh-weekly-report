# dsh-weekly-report

[![npm](https://img.shields.io/npm/v/dsh-weekly-report.svg)](https://www.npmjs.com/package/dsh-weekly-report)

按时间段挑选 DSH 会话 + 项目 git 提交，参考**你自己以前写的报告**，生成日报 / 周报 / 月报（Markdown）。

## 特性

- 按**会话最后一次对话时间**筛选（不是创建时间），并且只使用所选时间段内产生的对话
- 按工作区分组、搜索、默认排除 subagent 与归档会话、fork/resume 副本自动合并
- 会话名显示侧边栏里的**会话标题**（读不到标题的空会话才退回首条消息摘要）
- 窗口内没有任何对话的空壳会话（只打开没说话、或对话早已结束只剩关闭事件）不会出现在列表里
- 可选结合 git 记录：单工作区内多仓库自动发现、按 git 用户名（姓名或邮箱）过滤、当前分支/全部分支、默认排除 merge
- 报告格式由你粘贴的历史报告样例驱动，样例可保存复用
- 生成前可预览并直接修改提示词，确认后新建会话自动发送并跳转
- 默认产出 Markdown，落到 `$DSH_HOME/dsh-weekly-report/reports/`

## 安装

### 从 npm（推荐）

在 DSH Desktop 侧边栏的「插件」页里，把包名填进安装框：

```
dsh-weekly-report
```

### 从源码安装（开发用）

先克隆仓库：

```sh
git clone https://github.com/l956615272-hub/dsh-weekly-report.git
```

在同一个页面选择「安装本地路径」，填克隆后的目录（例如 `~/code/dsh-weekly-report`）。

安装后 **重启 DSH Desktop**（宿主代码需要重启；只有客户端改动时刷新页面即可）。之后在「设置 → 周报生成」里使用。

## 使用流程

1. 选报告类型（日报/周报/月报）和时间范围（今天 / 近 7 天 / 本周 / 上周 / 本月 / 上月 / 自定义）
2. 勾选要纳入的会话（按工作区分组，可搜索、可全选）
3. 需要时勾选「结合 git 记录」，选工作区、仓库、填 git 用户名
4. 粘贴一份以前的报告作为格式样例（可保存为常用样例）
5. 点「生成提示词预览」→ 可直接改提示词 → 选报告生成会话落地的工作区 → 「新建会话并发送」（由插件宿主创建会话并发送提示词；**成功后自动关闭设置面板**，直接落到新会话；新会话也会自动出现在侧边栏）
6. 新会话会跑证据命令、读证据、写报告，并通过 `save-report.mjs` 存进报告库；面板底部可以看到已保存的报告

## 命令行工具（也可以手动跑）

```sh
# 会话证据（只读，只取时间窗内的回合）
node scripts/collect.mjs sessions --from 2026-10-08T00:00:00+08:00 --to 2026-10-16T00:00:00+08:00 \
  --ids session-a,session-b --out .dsh-weekly-report/sessions.md

# git 证据（多仓库、按作者、默认排除 merge）
node scripts/collect.mjs git --workspace /path/to/workspace --from 2026-10-08 --to 2026-10-16 \
  --author "你的名字" --author "you@example.com" --out .dsh-weekly-report/git.md

# 把报告存进报告库（需要 DSH 正在运行）
node scripts/save-report.mjs --name 2026-W41.md --file report.md

# 也可以显式指定宿主地址（宿主监听在哪个端口就写哪个）
node scripts/save-report.mjs --name 2026-W41.md --file report.md --url http://127.0.0.1:19387
```

不传 `--url` 时，脚本会读插件缓存的宿主地址 `<DSH home>/dsh-weekly-report/endpoint.json`，再退到环境变量 `DSH_WEEKLY_REPORT_URL`。

### 保存脚本为什么需要令牌

DSH 的 Web 路由默认要浏览器会话 Cookie（`auth: 'required'`），而 `save-report.mjs` 是独立的 node 进程，天生没有那个 Cookie——按老办法 POST 一定被宿主回 `401 unauthorized`。插件因此在宿主里生成一枚只属于自己的令牌：`<DSH home>/dsh-weekly-report/token`（权限 0600，32 字节随机数）。`/dsh-weekly-report/reports` 路由拿到带这枚令牌的 `POST` 才按 `anonymous` 放行，读请求和面板自己的写入仍然走浏览器鉴权。脚本会自动读取并带上 `x-dsh-weekly-report-token` 头，正常使用无需关心。

令牌是给本机 `node` 脚本用的，不要外传；它只对本机的周报写入生效，删掉后重新打开一次周报面板即可重建。报 401 时输出会直接说明「令牌缺失或不匹配」，不再是被 `JSON.parse` 掩盖的 `Unexpected token 'u'`。

> 只接受 `http` / `https` 地址。桌面版页面的 origin 是 `dsh-app://app`，node 的 `fetch` 无法访问这个自定义协议，所以插件不会把页面 origin 写进保存命令；显式传了不可 fetch 的地址时脚本会直接报错并提示改成 `--url http://127.0.0.1:<port>`。

## 开发

```sh
node --test test/*.test.mjs
```

详细设计、已确认的决策和数据来源见 [docs/PRD.md](docs/PRD.md)。
