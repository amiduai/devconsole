# MVP Dev Console

一个人做产品时的开发驾驶舱。不是 Bug 管理系统，是回答一个问题的地方：

> **现在有什么东西需要我判断？**

零依赖、零构建、零 API Key。只有 `node server.js`。

```bash
cd ~/devconsole && npm start
```

打开 http://127.0.0.1:7788

---

## 它服务的那条循环

```
你测小程序 → 发现问题 → 随口说一句 → AI 整理成工单
                                        ↓
                          点「交给 AI」→ Prompt 进剪贴板
                                        ↓
                       粘给 Claude / Codex → 它改完
                                        ↓
                              「待我验证」→ 你验 → 完成
```

「待我验证」是一等公民：它排在首页最上面，右上角有常驻计数，
每条都直接带 `通过` / `仍有问题` 两个按钮。

## 用法

**记录**：在顶部输入框随口说一句，`⌘↵`。工单立刻生成可用，
AI 在后台把它整理成标题 / 类型 / 优先级 / 环境 / 复现步骤 / 实际 / 预期。
AI 挂了不影响你——原话一直留在工单里。

**贴截图**：在输入框里直接 `⌘V`。抽屉里也能继续贴。

**交给 AI**：列表行上的「交给 AI」一键复制修复 Prompt 并把状态置为「AI 处理中」。
Prompt 里带了根因优先、别乱改、跑检查、别自己关单这几条要求。

**关联 commit**：抽屉里「取当前 HEAD」直接读项目仓库的最新提交。

**快捷键**：`n` 记录 · `/` 搜索 · `Esc` 关闭

## 状态机

```
待处理 → AI 处理中 → 待我验证 → 完成
   ↘ 以后再说
```

类型只有四个：`Bug` / `新功能` / `优化` / `任务`。优先级只有 `P0` / `P1` / `P2`。
没有 Sprint、没有 Epic、没有 Story Point、没有指派人——因为只有你一个人。

## 配置

顶部的项目名和版本号**直接点开就能改**。其余走环境变量：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DC_PORT` | `7788` | 端口 |
| `DC_AI_MODEL` | 跟随 claude 默认 | 传给 `claude --model` |
| `DC_AI_TIMEOUT` | `180000` | AI 整理超时（毫秒）|

项目路径（「取当前 HEAD」读哪个仓库）存在 settings 表里，默认指向 Treasurehunt：

```bash
curl -X PATCH http://127.0.0.1:7788/api/settings \
  -H 'Content-Type: application/json' \
  -d '{"project_path":"/path/to/repo"}'
```

## 结构

```
server.js          HTTP + 路由（只监听 127.0.0.1，无鉴权，本机自用）
lib/db.js          node:sqlite，建表 / 读写
lib/ai.js          spawn claude -p，把一句话变成结构化 JSON
lib/prompt.js      生成给 Claude / Codex 的修复 Prompt
public/            单页前端，无框架无打包
data/console.db    你的数据（已 gitignore）
data/shots/        截图
```

## 边界

第一版**不做**：多人协作、权限、Sprint、甘特图、Roadmap、评论、通知、
工时、GitHub 同步、多项目、登录、SaaS。

不接 Agent API。第一版验证的是「这个系统能不能让我开发舒服一点」，
不是「全自动开发能不能实现」。所以只做到「复制 Prompt」为止。
