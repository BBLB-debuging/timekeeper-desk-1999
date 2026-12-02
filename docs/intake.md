# 自托管附属站

附属站接收材料、次数及可选任务，返回 `TZ-` 开头的委托单号。游戏凭据由管理员在本机录入，由 Windows 加密保存。站点使用 Cloudflare Worker 和 SQLite 兼容的 D1，两个 SQL 迁移位于 `intake/drizzle/`。

## 初始化站点

在自己的 Cloudflare 账户建立 Worker 和 D1 数据库。用 Wrangler 登录后，在 `intake` 目录构建 Worker、生成自己的配置并建立数据库。

```powershell
node scripts/build.mjs
Copy-Item wrangler.example.toml wrangler.toml
npx wrangler@4 d1 create timekeeper-intake
```

将输出的数据库 ID 填入 `wrangler.toml`，保留绑定名 `DB`。使用自己的 Worker 名称。下面的命令只对所选账户中的数据库和 Worker 生效。

```powershell
npx wrangler@4 d1 migrations apply timekeeper-intake --remote
npx wrangler@4 deploy
```

## 配对本机工作台

回到仓库根目录，使用实际 HTTPS 根地址运行配对命令。

```powershell
node scripts/pair-intake.cjs https://your-intake.example
```

命令在当前 Windows 用户的 `%LOCALAPPDATA%/TimekeeperOffice/intake-reader-selfhosted-v1.json` 写入站点地址与 DPAPI 加密的读取密钥，仅输出 SHA-256 摘要。相同站点重复运行会沿用原密钥。回到 `intake` 目录，运行以下命令并在提示时粘贴摘要。

```powershell
npx wrangler@4 secret put INBOX_READ_SHA256
```

在执行器空闲时重新启动，打开工作台的「外来委托审批」。点击「号主填单入口」可打开自己部署的站点。公开提交需要先完成配对，管理员读取需要本机持有的配对密钥。[Wrangler D1 迁移](https://developers.cloudflare.com/d1/reference/migrations/) · [Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/)

## 从提交到运行

1. 号主选择关卡及任务并提交，在回执复制单号交给管理员。
2. 管理员输入单号并点击「按单号导入并预览」。后台也会定期同步。重复输入同一单号会打开同一份记录，原有审批决定和服务期保留。
3. 在审核页选择已授权的本机账号。首次办理可点「录入新账号」，填写登录信息后点「保存并选用此账号」。核对任务和有效期，最后点击「批准委托」。
4. 在本机账号队列中立即运行或按计划运行。服务周期从批准当日按北京时间计算。

公开单在附属站保留 30 天，已导入的本机审批记录独立保存。
