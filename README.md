# Quiet Sync for LazyCat (Native Node.js + SQLite + Local FS)

将开源本地笔记应用 [Quiet (`s1dashu/quiet-md`)](https://github.com/s1dashu/quiet-md) 的官方自托管同步服务端（`cloud/selfhost/worker.js`）脱离 Cloudflare Workers 运行时，原生运行在懒猫微服的 `node:24-alpine` 容器上。

## 架构设计

- **上游业务零改写**：直接拉取固定 commit 的上游 `cloud/selfhost/worker.js`，仅将 `cloudflare:workers` 模块导入指向本地基类垫片（[src/cf-workers-shim.mjs](src/cf-workers-shim.mjs)）。
- **原生持久化替代**：
  - D1 → Node 内置 `node:sqlite`（`/lzcapp/var/data/quiet-sync.sqlite`）
  - Durable Objects（`Account` / `Library` / `Limiter` / `Blobs`）→ 独立 SQLite 文件 + 并发互斥 + 持久化定时 Alarm + WebSocket 实时推送桥接（`ws`）
  - R2 → 本地原子文件存储（`/lzcapp/var/data/objects/`，支持 Range 读取与分片 ZIP 导出，默认配额 100 GB）
- **密钥与安全**：首次启动自动生成 260-bit `qk_*` 密钥落盘至 `/lzcapp/var/data/quiet-key`（`0600`），不写入镜像、不打印日志；默认仅放行 `https://app.quiet.md` 跨域。

## 构建、自测与部署

```bash
# 1. 构建 content/ 并运行 11 项端到端协议与 WebSocket/重启持久化测试
bash scripts/build.sh
node src/test-selfhost.mjs

# 2. 打包 LPK V2
lzc-cli project lint
lzc-cli project build

# 3. 安装至默认懒猫微服
lzc-cli app install dist/community.lazycat.app.quiet-sync-0.2.20.lpk
```
