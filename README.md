# XINHU 数字中枢 · v0.9.24

> 本地优先的数字中枢：文件搜索、工作区、记忆、整理、弧梦互通桥，以及一张可交互的星云首页。  
> 数据不出本机；零第三方运行时依赖；独立运行，不接入 DSH 会话。

![星云首页](docs/screenshots/star-map.png)

## 这一版有什么

- **星云首页**：全屏 Canvas 关系网，工作区 / 文件 / 记忆分层聚簇；真实索引和真实共用记忆，不是装饰图
- **真实搜索**：顶栏输入即出文件和记忆结果，点文件直接预览，点记忆直接看正文
- **文件搜索**：文件名、路径、正文全文检索，支持文本 / 代码 / 图片 / 视频 / 音频 / PDF 安全打开
- **工作区**：选择要管目录，显示文件数、大小、项目标记；移除只清索引，不动文件
- **记忆区**：新建、编辑、检索、Markdown / TXT / JSON / JSONL 导入，旧资料只读导入
- **整理台**：大文件、长期未动、同名同大小候选；移动、重命名可撤销，绝不覆盖
- **弧梦互通桥**：最近工作区、认路、共用记忆召回 / 导入 / 记住 / 读文件 / 打开
- **DSH 插件**：`plugin/dsh-xinhu-hub` 安装后自动部署并启动 Hub，提供 `xinhu_*` / `xinhu_bridge_*` 工具，支持从 GitHub Release 自动更新 Hub

## 快速开始

环境：Windows + Node.js 24 或更高（使用内置 `node:sqlite`）。

```powershell
git clone https://github.com/499596849-jpg/arcdream-hub.git
cd arcdream-hub
node app/server.mjs
```

或双击 `启动数字中枢.cmd`，浏览器打开 `http://127.0.0.1:4787/`。

首次打开按向导选择工作区；不选就点“跳过”使用默认根。星云首页会先展示已接入工作区和共用记忆，再随索引增长。

## DSH 插件

插件源码在 `plugin/dsh-xinhu-hub`，包含可直接安装的 Hub payload。

```text
DSH → 插件管理 → 从本地目录安装 → plugin/dsh-xinhu-hub
```

或：

```js
plugin_manager({ action: "install_bundle", target: "<仓库绝对路径>\\plugin\\dsh-xinhu-hub" })
```

安装后插件会：

- 部署 Hub 到 `%USERPROFILE%\.dsh\xinhu-hub` 并自动启动
- 注册互通桥工具（认路 / 搜索 / 记忆召回 / 读文件 / 打开）
- 自动完成首次引导，星云首页直接可见
- 从本仓库的 GitHub Release 检查 Hub 新版本；校验 SHA256，失败回滚

插件配置：复制 `plugin/dsh-xinhu-hub/config.example.json` 为 `config.json` 后按需修改；`config.json` 不提交。

## 目录

```text
arcdream-hub/
├─ app/
│  ├─ server.mjs                本地 HTTP 服务 + API
│  └─ public/index.html         单页界面（星云首页 / 文件 / 记忆 / 工作区 / 桥 / 整理）
├─ tests/
│  ├─ selftest.mjs              零依赖离线自检
│  └─ build-package.ps1         干净打包
├─ plugin/dsh-xinhu-hub/        DSH 插件源码
├─ docs/screenshots/            界面截图
├─ 启动数字中枢.cmd
├─ 创建桌面快捷方式.cmd
├─ package.json
└─ LICENSE (MIT)
```

运行时数据写入项目根目录 `data/`，已被 `.gitignore` 排除；仓库不包含索引、记忆、凭据或本机配置。

## 自检与打包

```powershell
node tests/selftest.mjs
powershell -NoProfile -ExecutionPolicy Bypass -File tests/build-package.ps1
```

自检会把项目复制到临时目录运行，不碰真实工作区；当前 60/60 通过。

## 数据与隐私

- 只监听 `127.0.0.1`，拒绝非本机 Host / 跨站 Origin
- 不联网、不上传、不调用模型；互通桥只有明确点“记住”时才写共用记忆
- 旧部署资料只读检测、只读导入；旧备份不删除、不改名
- 不读取 DSH 会话 / 账号 / 密钥

## 发布

- Releases: <https://github.com/499596849-jpg/arcdream-hub/releases>
- 最新包：`XINHU-Hub-0.9.24.zip`
- 插件包：`dsh-xinhu-hub-0.1.1.zip`

## License

MIT。示例/演示截图不含真实用户数据；运行时生成的 `data/` 不进入仓库。
