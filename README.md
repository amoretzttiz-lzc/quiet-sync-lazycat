# Quiet Sync + Offline Web Client for LazyCat

将开源本地笔记应用 [Quiet (`s1dashu/quiet-md`)](https://github.com/s1dashu/quiet-md) 的**自托管同步服务端**与**开源 GPUI WASM 离线网页客户端**完整脱离 Cloudflare Workers，原生运行在懒猫微服的 `node:24-alpine` 容器上。

## 架构设计

- **同步服务端（上游业务零改写）**：直接拉取固定 commit（`bdbc1464d0a0` / `v0.2.20`）的上游 `cloud/selfhost/worker.js`，仅将 `cloudflare:workers` 导入指向本地基类垫片（[src/cf-workers-shim.mjs](src/cf-workers-shim.mjs)）。
  - D1 → Node 内置 `node:sqlite`（`/lzcapp/var/data/quiet-sync.sqlite`）
  - Durable Objects（`Account` / `Library` / `Limiter` / `Blobs`）→ 独立 SQLite 文件 + 并发互斥 + 持久化定时 Alarm + WebSocket 实时推送桥接（`ws`）
  - R2 → 本地原子文件存储（`/lzcapp/var/data/objects/`，支持 Range 读取与分片 ZIP 导出，默认配额 100 GB）
- **离线 Web 客户端（同域零外网）**：从上游 `s1dashu/quiet-md` 源码编译开源 GPUI WASM 编辑器（`quiet_md` WebGL2+WebGPU / `quiet_md_webgpu` / `quiet_sync` OPFS 同步引擎 / `katex` / `mermaid` + 字体与多语言包），直接托管在 `/`、`/a/*`、`/z/*.br`、`/sw.js`；原服务器信息与密钥连接页保留在 `/server`。
- **密钥与安全**：首次启动自动生成 260-bit `qk_*` 密钥落盘至 `/lzcapp/var/data/quiet-key`（`0600`），不写入镜像、不打印日志；默认放行 `https://app.quiet.md` 与当前微服应用域名。

## 构建、自测与部署

```bash
# 1. （可选）从上游 Rust 源码重新编译离线 GPUI WASM 网页端
bash scripts/build-web-wasm.sh

# 2. 构建 content/ 并运行 12 项端到端协议、WebSocket 与 Web 静态托管测试
bash scripts/build.sh
node src/test-selfhost.mjs

# 3. 打包 LPK V2 并安装至默认懒猫微服
lzc-cli project lint
lzc-cli project build
lzc-cli app install dist/community.lazycat.app.quiet-sync-v0.2.20.lpk
```
