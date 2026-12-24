# Google Flow MCP

[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue.svg)](https://www.python.org/)
[![MCP](https://img.shields.io/badge/Protocol-MCP-purple.svg)](https://modelcontextprotocol.io/)
[![Chrome MV3](https://img.shields.io/badge/Chrome-MV3%20Extension-orange.svg)](chrome_extension/manifest.json)

> Full MCP automation for **Google Flow (`https://flow.google.com`)** & **Nano Banana 3 exclusive Flow Tools** via local MCP Server + Chrome MV3 Extension + CDP trusted clicks (`isTrusted=true`). Zero manual clicking, instant rate-limit circuit breaker, **multi-account Chrome worker pool with automatic failover**, custom `split_prompt` layer extraction, automatic tab garbage collection, and 6 production tools tailored for game art, UI slicing, and 2D/2.5D asset pipelines.

通过「**本地 MCP Server + Chrome MV3 扩展 + CDP 内核级真实点击 (`isTrusted=true`)**」全自动驱动本机已登录的 **Google Flow**，彻底解决人工手点提交、限流卡死与页签堆积三大痛点，支持**多 Chrome 浏览器 / 多 Google 账号热备保底池（主号满槽或触限自动无缝切备用号）**，并全面打通 **Nano Banana 3 独占的 5 大创作工具小程序**！

---

## Architecture / 工作原理

```text
AI Client (Antigravity / Cursor / Claude Desktop / Windsurf)
        │  stdio (JSON-RPC / MCP)
        ▼
server.py (FastMCP + aiohttp Bridge @ 127.0.0.1:18924)
   ├── Leader / Follower 自动多窗口共享 + 256MiB 大图 HTTP POST 通道
   ├── 5 路真并发信号量 + 本地限流冷却熔断器
   └── 无损 RGBA PNG 封装 + JSON 坐标/深度清单自动落盘
        │  Local WebSocket (/ws) + HTTP POST (/api/result)
        ▼
Chrome MV3 Extension (chrome_extension/)
   ├── chrome.debugger (CDP)：内核级 isTrusted=true 点击 & OOPIF 沙箱穿透
   ├── webRequest：实时捕获 429/403/503 秒级熔断
   ├── reservedTabIds + 45s 新生页保护：5 路并发零撞页 + 自动回收空闲多余页
   └── 真实已登录 https://flow.google.com 网页与 Flow Tools 沙箱小程序
```

> **为什么需要 `chrome.debugger`（CDP）？**
> 1. Google Flow 的生成提交按钮校验 `event.isTrusted === true`，普通 JS `.click()` 会被静默忽略；CDP 发送真实内核鼠标事件彻底实现零手点；
> 2. Flow Tools（`Image Extract` 等）运行在跨域沙箱 `iframe`（OOPIF）内，CDP 可零弹窗注入本地图片并无损提取所有透明图层与精确坐标；
> 3. 每次仅短暂附加执行操作后立即 `detach`，绝不长期占用调试器。

---

## Companion Project / 配套开源项目

需要高并发日常批量生图（驱动 `https://gemini.google.com`，支持 10 路并发）？欢迎同时搭配：

👉 **[gemini-web-image-mcp](https://github.com/fenghaiyang1121/gemini-web-image-mcp)**

---

## Installation / 详细安装步骤

### Step 1. 克隆仓库并安装 Python 依赖（Python 3.10+）

```bash
git clone https://github.com/fenghaiyang1121/google-flow-mcp.git
cd google-flow-mcp
pip install -r requirements.txt
```

### Step 2. 安装 Chrome MV3 扩展

1. 打开已登录 Google 账号并可正常访问 `https://flow.google.com/` 的 **Chrome 浏览器**（使用 Flow Tools 需要账号已具备 Google Flow / AI 订阅访问权限）；
2. 访问 `chrome://extensions/`，打开右上角 **开发者模式（Developer mode）**；
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择本仓库内的 `chrome_extension` 文件夹；
4. 建议固定 **Google Flow Bridge** 图标到工具栏以便查看连接状态。

### Step 3. 在 AI 客户端配置 MCP

将以下配置加入 `mcp_config.json`（替换为你的实际绝对路径）：

```json
{
  "mcpServers": {
    "google-flow": {
      "command": "python",
      "args": ["/absolute/path/to/google-flow-mcp/server.py"]
    }
  }
}
```

保存后**重载 MCP / 重启客户端**，扩展角标变为绿色 **`ON`** 即就绪！可先调用 `flow_status` 确认连接。

---

## MCP Tools Reference / 全部 9 个工具详解

### 1. `flow_generate_image` — 文生图 / 图生图（1 对 1 项目续写）
自动在 Flow 首页进入 `Create Image`（或复用已绑定的 `/project/<uuid>` 项目画布），支持上传参考图、自动真点击提交、自动拉取 `=s0` 最高清原图（如 `2720×1530`）并无损封装为 RGBA PNG。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | `string` | ✅ | - | 生图提示词（推荐英文；透明底写明 `pure transparent background, PNG with true alpha`） |
| `output_path` | `string` | ✅ | - | 输出路径（如 `/out/slime.png`，多张自动加 `_1`、`_2`） |
| `reference_images` | `string[]` | ❌ | `None` | 参考图绝对路径列表（优先走 CDP 原生文件选择器注入，自动回退 paste） |
| `aspect_ratio` | `string` | ❌ | `None` | 画幅比例提示（如 `"1:1"`、`"16:9"`、`"9:16"`、`"4:3"`） |
| `session_id` | `string` | ❌ | 随机 | **强烈建议传当前会话 ID**：1 对 1 持久化绑定专属 Flow 项目，后续同项目续写不新建垃圾项目 |
| `new_project` | `boolean` | ❌ | `False` | 设为 `True` 强制新建空白 Flow 项目 |
| `timeout_seconds` | `integer` | ❌ | `160` | 最大等待秒数（30 ~ 480） |
| `ignore_cooldown` | `boolean` | ❌ | `False` | 是否跳过本地限流冷却期 |

---

### 2. `flow_split_layers` — `Image Extract` 一键拆透明图层（支持 5 路并行 + 自定义拆分指令）
调用 Flow 内置 Nano Banana 3 的 **`Image Extract`** 小程序：把任意一张平面图（**UI 效果图、角色立绘、场景原画**）自动拆分为多个独立透明背景（RGBA）PNG 图层，**AI 自动补全被前景遮挡的区域**，并输出带精确像素坐标 `(x, y, width, height, zOrder)` 的 `layers_manifest.json`！

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `image_path` | `string` | ✅ | - | 待拆分图片的本地绝对路径（PNG/JPG/WEBP） |
| `output_dir` | `string` | ✅ | - | 输出目录绝对路径（自动创建，输出 `00_background.png`、`01_layer_1.png` ... 与 `layers_manifest.json`） |
| `split_prompt` | `string` | ❌ | `None` | **进阶：自定义拆分指令**（需配合下方 1 分钟 Flow 工具构建台改造，可明确指定拆成哪几层、是否擦净空底框等，1 次到位大幅省额度；留空则按默认自动拆分） |
| `tool_url` | `string` | ❌ | 自动读取 | 可选，指定自定义增强版 `Image Extract` 的工具页 URL（默认读取 `GOOGLE_FLOW_EXTRACT_TOOL_URL` 或本地 `custom_extract_tool_url.txt`） |
| `account` | `integer` | ❌ | `None`（自动主备） | 可选，显式指定走哪个在线 Chrome 账号（如 `1` / `2`）；留空默认**主号优先、备用号自动热备保底** |
| `session_id` | `string` | ❌ | 自动分配 | **留空即可开启单号最高 5 路（多号自动叠加 `5×N` 路）真并行拆图**（每路独占独立工具页不撞车） |
| `timeout_seconds` | `integer` | ❌ | `180` | 最大等待秒数 |

**输出 `layers_manifest.json` 示例**（可直接给 Godot / Unity / Photoshop 脚本按像素坐标 1:1 还原拼装）：
```json
{
  "canvasSize": { "width": 1200, "height": 675 },
  "layerCount": 4,
  "layers": [
    { "zOrder": 0, "name": "Background", "file": "00_background.png", "x": 0, "y": 0, "width": 1200, "height": 675, "hasAlpha": true },
    { "zOrder": 1, "name": "Layer 1", "file": "01_layer_1.png", "x": 305, "y": 121, "width": 590, "height": 460, "hasAlpha": true }
  ]
}
```

#### 进阶玩法：1 分钟用 Flow 工具构建台解锁「自定义拆分指令 (`split_prompt`)」

> **为什么推荐改一下？**
> Google Flow 底层拆层接口 `Flow.generate.imageLayers({ mediaId, prompt })` **原生就支持自定义 `prompt` 参数**，但官方原版 `Image Extract` 前端在首次整图拆分时默认传了 `undefined`（盲拆），导致复杂 UI 或角色经常要连拆 2~3 轮浪费配额。
> 只要用 Flow 自带的「工具构建台」花 1 分钟给它加上一个输入框，就能让 `flow_split_layers(split_prompt=...)` **按需 1 次精准拆出你指定的图层**（实测可把整页游戏 UI 一次精准拆为：全屏补全背景 / 顶底 HUD / 无字空弹窗底框 / 内部卡片 / 底部按钮 5 层！）。

**操作步骤（4 步搞定）：**

1. **打开官方工具并进入构建台**：在 Chrome 打开 Google Flow 任意项目 → 左侧 **工具 (Tools)** → 打开 **`Image Extract`** → 点击页面顶部的 **「修改 / Edit」** 进入右侧工具构建台；
2. **发送改造指令给构建台**：把下面这段提示词直接发给右侧构建台助手，等它自动编译完成：
   ```text
   请为 Image Extract 增加“自定义拆分指令”功能：
   1. 在开始上传图片的初始弹窗中新增一个“指定拆分方式（可选）”多行文本框（textarea，id="splitPromptInput"）；
   2. 在调用 Flow.generate.imageLayers({ mediaId, prompt }) 进行初始整图拆分时，如果用户输入了内容，就将该文本作为 prompt 参数传入；留空则保持原有默认自动拆分行为。
   3. 不要改变原有的 #fileInput 文件上传入口与最终图层展示 DOM 结构（.fl-plane-content）。
   ```
3. **保存并复制专属工具链接**：改造完成后点击页面右上角 **「完成 / Done」**，复制浏览器地址栏里形如 `https://flow.google.com/project/<project_id>/tool/<tool_id>` 的链接（去掉 `?mode=...` 参数）；
4. **绑定到本 MCP（二选一，均自动生效）**：
   - **方式 A（环境变量）**：在 `mcp_config.json` 的 `env` 中配置 `"GOOGLE_FLOW_EXTRACT_TOOL_URL": "https://flow.google.com/project/.../tool/..."`（多账号时可追加 `GOOGLE_FLOW_EXTRACT_TOOL_URL_2`）；
   - **方式 B（本地文件，支持单账号或多账号 JSON 隔离映射）**：在 `server.py` 同目录新建 `custom_extract_tool_url.txt`（已加入 `.gitignore` 不会泄露），单账号直接写一行 URL，多账号写成 JSON 即可严格防串号 403：
     ```json
     {
       "1": "https://flow.google.com/project/<account1_project>/tool/<account1_tool>",
       "2": "https://flow.google.com/project/<account2_project>/tool/<account2_tool>"
     }
     ```

#### 多账号热备保底模式（双浏览器共享 `:18924` 不互踢）

当单账号拆图每日配额紧张时，可以开启第 2 个独立 Chrome Profile（如 `chrome.exe --user-data-dir="D:\ChromeProfiles\account_2"`）登录备用 Google 账号并加载**同一个 `chrome_extension` 目录**：
- 两个浏览器共用 `ws://127.0.0.1:18924/ws`，各自自动持久化独立 `workerId`，自动固定分配为 **`账号1`（角标 `#1`）** 和 **`账号2`（角标 `#2`）**；
- **主备保底路由**：默认优先使用 `账号1`，当 `账号1` 满槽、触限冷却或离线时，无缝自动切换到 `账号2` 保底接管（每个账号拥有独立 5 路拆图并发与独立冷却熔断器）；
- 支持 `python server.py --bridge-only` 独立常驻运行 `:18924` Leader，避免单个 IDE 窗口重启导致多账号断连。

> 扩展 `v1.1.17+` 会在每次拆图前自动同步填入本次 `split_prompt`（未传则自动清空输入框防串指令），并永久保护 `?mode=EDIT` 编辑页不被自动回收；不改造也完全兼容官方原版 `Image Extract`！

---

### 3. `flow_grid_architect` — `Grid Architect` 批量多格图集 & 自动拆单图
一次生成风格高度一致的多格图集（道具图标套组、技能图标、角色多表情/多动作、剧情分镜），自动按格提取独立单图并生成 `grid_manifest.json`。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `prompt` | `string` | ✅ | - | 主题或分镜提示词 |
| `output_dir` | `string` | ✅ | - | 独立单图保存目录（`01_shot_1.png` ~ `04_shot_4.png` + `grid_manifest.json`） |
| `aspect_ratio` | `string` | ❌ | `"16:9"` | 画幅比例 |
| `mode` | `string` | ❌ | `"unified"` | `"unified"`（统一主题）/ `"sequence"`（分镜序列）/ `"wizard"`（脚本自动分镜） |
| `enhance_to_1k` | `boolean` | ❌ | `False` | 设为 `True` 自动触发 `ENHANCE ALL TO 1K` 将全部单格超分到 1K 高清（约多耗时 40s） |

---

### 4. `flow_sticker_maker` — `Sticker Maker` 原生透明底贴纸 / 图标 / 徽章
专攻透明底贴纸、RPG 道具图标、成就徽章与 Q 版贴花，支持纯文生 & 图转两种模式。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `output_path` | `string` | ✅ | - | 输出 PNG 文件绝对路径 |
| `prompt` | `string` | 条件必填 | `None` | 文生模式必填；图转模式可选（用于描述风格改动） |
| `image_path` | `string` | 条件必填 | `None` | 传入本地图片则进入「图转贴纸」模式 |
| `style` | `string` | ❌ | `"no_style"` | `"no_style"` / `"die_cut_vinyl"` / `"risograph"` / `"woven_patch"` / `"polymer_clay"` / `"emblem"` |
| `material` | `string` | ❌ | `"flat"` | `"flat"` / `"glossy"` / `"matte"` / `"puffy_3d"` / `"holographic"` / `"gold_foil"` / `"chrome_foil"` / `"glitter"` |
| `border` | `boolean` | ❌ | `True` | 贴纸白色外描边开关（纯游戏图标不想带白边可设为 `False`） |

---

### 5. `flow_parallax_poster` — `Parallax Poster` 2D 场景拆 2.5D 景深视差层
适合横版卷轴/跑酷/登录界面的多层视差滚动背景！支持传已有 2D 图拆层，或纯文字直出海报并自动拆成 3~6 个超清透明景深层 + `parallax_manifest.json`（含每层语义名与精确 `zDepth` 深度值）。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `output_dir` | `string` | ✅ | - | 输出目录（按 Z 深度从远到近保存 `00_background.png` ... + `parallax_manifest.json`） |
| `image_path` | `string` | 条件必填 | `None` | 传入本地 2D 图直接拆 2.5D 视差层 |
| `prompt` | `string` | 条件必填 | `None` | 不传图时，按描述文字先生成海报再自动点 `Use poster` 拆层 |
| `aspect_ratio` | `string` | ❌ | `"3:4"` | 文生模式比例：`"2:3"` / `"3:4"` / `"4:5"` / `"9:16"` / `"1:1"` |

---

### 6. `flow_mask_magic` — `Mask Magic` SMART 语义选区 + 局部精准重绘
内置 Nano Banana Pro（Flow 自动升级为 Nano Banana 3），适合角色局部换装/换帽子/换武器、修局部穿帮而不改动原图其余任何像素！

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :---: | :--- | :--- |
| `image_path` | `string` | ✅ | - | 待局部编辑的原图本地绝对路径 |
| `prompt` | `string` | ✅ | - | 局部修改指令（英文效果最佳，如 `"replace the wizard hat with a golden crown"`） |
| `output_path` | `string` | ✅ | - | 重绘结果 PNG 保存绝对路径 |
| `select_points` | `number[][]` | ❌ | `[[0.5, 0.5]]` | 归一化点击坐标 `[[x_ratio, y_ratio], ...]`（`0.0~1.0`）；若落在透明背景上会自动吸附到最近的实心物体像素 |

---

### 7. 辅助工具
- `flow_status`：查看 Bridge 状态、扩展版本、并发占用、打开标签页与限流冷却剩余时间；
- `flow_get_result(job_id)`：查询超过 150s 转为后台执行的 `pending` 任务结果；
- `flow_probe_dom(session_id)`：实时诊断 Flow DOM 选择器与底层网络请求。

---

## Production Workflows & Best Practices / 实战使用规范

### 1. 游戏 UI 效果图 → 引擎可用透明切件（两轮递归拆图法）
1. **第 1 轮粗拆**：对整张定稿 UI 效果图调用 `flow_split_layers(image_path=mockup.png, output_dir=round1/)`，直接拆出背景层、大面板、角色立绘、顶栏/底栏与主按钮组，同时拿到 `layers_manifest.json` 精确坐标；
2. **第 2 轮细拆**：如果第 1 轮某个层里还粘连着多个小按钮或图标，直接把那张单独的层图（如 `02_layer_2.png`）再送进 `flow_split_layers` 跑第 2 轮，即可拆出完全独立的单个按钮/图标；
3. **无损入引擎**：严禁用代码对切件二次抠图或拉伸放大；直接拿原生透明 PNG + `layers_manifest.json` 坐标在 Godot / Unity 中还原排版。

### 2. 游戏道具/技能图标批量生产规范
- 需要 **一组画风完全统一** 的图标（如 4 种元素宝石 / 4 瓶药水）→ 用 **`flow_grid_architect`**（需要高清单图时开 `enhance_to_1k=True`）；
- 需要 **单个带质感/描边/透明底** 的精致道具或徽章 → 用 **`flow_sticker_maker`**（纯 UI 图标建议设 `border=False`）；
- 需要 **只改角色局部配饰而不重画整个人** → 用 **`flow_mask_magic`**，通过 `select_points` 精确点选帽子/武器/衣服位置。

### 3. 并发与防限流规范（重要！）
- 默认最大并发为 **`5` 路**（支持最多 5 个 `flow_split_layers` 并行拆图）。
- **避免瞬时过载触发「异常活动」风控**：如果短时间内连续高强度并行发十几个请求，Google Flow 可能弹出「发现异常活动」或返回 HTTP 429；一旦触发限流，服务端会自动进入 **300 秒冷却熔断** 避免卡死对话，建议合理控制批量任务节奏（例如每批 2~4 路）。
- **正确处理 `pending: true`**：耗时超过 150 秒返回 `pending + jobId` 时，请等待 20~40 秒调用 `flow_get_result(job_id)` 取回结果，**不要立刻重复发起相同任务**。
- **自动页签管理**：扩展内置自动回收——空闲时 `Image Extract` 最多常驻留 2 张、其余工具最多留 1 张、闲置空首页自动关闭（同时对新建 45 秒内的标签页加保护锁防止误杀），一般无需手动关标签页。

### 4. 给 AI 代理写系统提示词的推荐模板

```markdown
## 使用 google-flow MCP 规范
1. 普通生图调用 `flow_generate_image` 时传入固定 `session_id` 复用专属项目页；需要透明底时在 Prompt 写明 `pure transparent background, PNG with true alpha channel`。
2. UI 效果图拆切件或角色拆部件时，优先使用 `flow_split_layers`（留空 `session_id` 支持并发，并可对粘连层执行两轮递归拆图），并读取生成的 `layers_manifest.json` 获取准确坐标。
3. 批量同风格图标用 `flow_grid_architect`；透明底徽章/道具用 `flow_sticker_maker`；2.5D 视差背景用 `flow_parallax_poster`；局部换装/修穿帮用 `flow_mask_magic`。
4. 遇到 `pending: true` 必须等待 30 秒后调用 `flow_get_result(job_id)`，严禁立刻重发；遇到 `rateLimited: true` 请等待冷却结束。
```

---

## Configuration / 环境变量（可选）

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GOOGLE_FLOW_PORT` | `18924` | 本地 WebSocket / HTTP Bridge 监听端口 |
| `GOOGLE_FLOW_MAX_CONCURRENCY` | `10` | 生图最大并发数（与拆图独立解耦） |
| `GOOGLE_FLOW_SPLIT_MAX_CONCURRENCY` | `5` | `flow_split_layers` 图层拆分独立并发数 |
| `GOOGLE_FLOW_EXTRACT_TOOL_URL` | `None` | 可选，自定义增强版 `Image Extract` 工具页 URL（解锁 `split_prompt` 按需拆图） |
| `GOOGLE_FLOW_COOLDOWN_SECONDS` | `180` | 触发限流后的熔断冷却秒数 |
| `GOOGLE_FLOW_TOOL_BUDGET` | `150` | 单次工具等待预算秒数（超出转后台 `pending`） |

---

## FAQ / 常见问题排查

1. **首次调用 `flow_split_layers` 或其他 Flow 工具耗时稍长？**
   - 首次调用时扩展会自动前往你的 Flow `/tools` 工具市场定位该小程序并永久缓存直达链接（且 Flow 首次运行小程序需在浏览器端编译几秒），之后每次调用都会秒级直达复用。
2. **提示「未能自动进入 Flow Image Extract 工具页」？**
   - 请先在当前 Chrome 手动打开一次 `https://flow.google.com/` 确认 Google 账号已登录且能正常进入任意项目的左侧「工具 / Tools」面板。
3. **Chrome 顶部偶尔短暂闪一下「Google Flow Bridge 开始调试此浏览器」横幅？**
   - 这是正常现象！扩展通过官方 `chrome.debugger` API 发送真实点击或穿透沙箱 `iframe` 传图，每次操作几百毫秒完成后立刻自动 `detach` 消失。
4. **如何升级扩展？**
   - 拉取新代码后，在 `chrome://extensions/` 点击 **Google Flow Bridge** 的刷新按钮即可；如果 `server.py` 有更新，同时在 AI 客户端里重载 `google-flow` MCP。

---

## Disclaimer & License

This project automates your own local browser session for personal productivity and game/art development workflows. All credentials remain strictly inside your local Chrome browser. Please use responsibly and comply with Google's Terms of Service.

Licensed under the [MIT License](LICENSE).
