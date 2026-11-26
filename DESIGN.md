# Design System: Bots — Warm Jade Liquid Glass
**Project:** `bots` (`@bots/ui` · Web / macOS Electron / Mobile)  
**Default Aesthetic Variant:** 暖玉（Warm Jade · Light & Dark Dual Theme）  
**Visual Prototype Reference:** `.impeccable/liquid-glass-demo.html`

---

## 1. Visual Theme & Atmosphere

**Bots** 是一套面向多智能体协作、工具调用与对话内审批流的工作台设计系统。整体美学以 **「暖玉液态玻璃（Warm Jade Liquid Glass）」** 为核心：将 Apple Liquid Glass 的光学折射、悬浮空间层级与 Muse 风格的杂志级编辑留白融为一体。

- **情绪与氛围（Mood）**：温润、静谧、通透且富有生命力（Warm, serene, luminous, alive）。摒弃冷冰冰的深灰黑客面板与高饱和霓虹 AI 套壳感，以羊脂暖白与温润炭褐为底，让界面退到思考与协作之后。
- **材质哲学（Materiality）**：严格区分**内容层**与**液态玻璃控制层**。
  - **底层画布**承载缓慢漂移的低饱和暖色环境光斑（Ambient Orbs），为玻璃材质提供真实的光学折射背景。
  - **控制层与浮层**（悬浮侧边栏、顶部灵动伴侣、工具调用胶囊、审批卡片、底部输入框、画廊弹窗与设备抽屉）采用高饱和毛玻璃（`blur(28px–32px) saturate(175%–180%)`）、**菲涅耳高光描边（Specular Fresnel Rim）**、顶部内折射高光与光标追光反光（Pointer Sheen）。
  - **正文阅读流**去框化、零冗余装饰，保持像纸质画册般的呼吸感与专注度。
- **信息密度（Density）**：克制而精准。单 Bot 采用 **1-Bot-1-Session（一个 Bot 永远只对应一个持久会话）**，单 Bot 与多 Bot 群组完全平铺在同一会话列表中，无需多级 Thread 嵌套或额外 Tab 切换；通过**活体动态形象（Living Avatars）**让用户在扫视瞬间感知所有智能体的实时状态。

---

## 2. Color Palette & Roles

系统以 **暖玉（Warm Jade）** 为默认主题，亮/暗双模式享有同等设计优先级。所有语义色均经过对比度校准，确保在毛玻璃叠加层上清晰可读。

### 2.1 Warm Jade · Light Mode（暖玉亮色 · 默认日间）

| 语义角色 | 自然语言描述与精确色值 | 用途说明 |
| :--- | :--- | :--- |
| **Canvas Base** | Warm Alabaster Parchment (`#F3EFE9`) | 最底层画布底色，取代刺眼纯白，奠定温润暖玉基调 |
| **Ambient Orbs** | Soft Apricot Glow (`rgba(253, 186, 116, 0.34)`), Blush Clay (`rgba(244, 180, 180, 0.26)`), Warm Pebble (`rgba(214, 211, 209, 0.52)`) | 画布背景缓慢漂移的环境光晕，仅用于赋予液态玻璃真实的色彩折射 |
| **Stage Veil** | Translucent Ivory Mist (`rgba(252, 250, 246, 0.54)`) | 覆盖于主对话舞台之上的柔雾纱层，保证长文阅读零视觉干扰 |
| **Glass Surface** | Frosted Warm Ivory (`linear-gradient(155deg, rgba(255, 253, 249, 0.70), rgba(255, 251, 244, 0.42))`) | 悬浮侧边栏、工具胶囊、审批卡片等标准液态玻璃容器背景 |
| **Glass Surface Strong** | Luminous Cream Glass (`linear-gradient(155deg, rgba(255, 253, 249, 0.88), rgba(252, 248, 241, 0.66))`) | 顶部灵动伴侣、底部输入框、模态弹窗与快切菜单的高不透明度浮层 |
| **Glass Active Item** | Porcelain Highlight (`linear-gradient(165deg, rgba(255, 255, 255, 0.94), rgba(255, 252, 246, 0.72))`) | 侧边栏当前选中会话、激活筛选芯片与聚焦搜索框的抬起态表面 |
| **Specular Rim** | Pearlescent Edge Gradient (`rgba(255, 255, 255, 0.98)` → `rgba(214, 202, 186, 0.16)` → `rgba(255, 255, 255, 0.78)`) | 1px 菲涅耳光学描边，模拟真实曲面玻璃的边缘高光折射 |
| **Primary Text** | Deep Espresso Ink (`#1C1917`) | 主标题、正文回复、Bot 名称与核心操作文案 |
| **Secondary Text** | Muted Charcoal Stone (`rgba(28, 25, 23, 0.62)`) | 会话摘要、次级标签、时间戳与辅助说明 |
| **Muted Text** | Soft Ash Taupe (`rgba(28, 25, 23, 0.42)`) | 占位符、分组眉题、快捷键提示 |
| **Hairline Divider** | Whisper Stone Line (`rgba(28, 25, 23, 0.075)`) | 极轻分割线与微弱内描边，绝不使用粗硬边框 |
| **Primary Accent** | Terracotta Amber (`#B85D3B`) | 主发送按钮、批准放量 CTA、用户头像徽章与关键焦点态；文字搭配 Pure White (`#FFFFFF`) |
| **Accent Soft** | Warm Terracotta Wash (`rgba(184, 93, 59, 0.11)`) | 轻量强调底色与账号头像底衬 |
| **Status: Ready / Done** | Botanical Jade Green (`#15803D`), Wash (`rgba(21, 128, 61, 0.12)`), Ink (`#166534`) | 在线机器指示点、任务完成态、工具执行成功 |
| **Status: Approval / Warn** | Burnished Ochre (`#B45309`), Wash (`rgba(180, 83, 9, 0.12)`), Ink (`#92400E`) | 对话内审批等待态、跨 Bot 待审批提醒徽章与注意摘要 |
| **Status: Error / Danger** | Crimson Rose (`#BE123C`), Wash (`rgba(190, 18, 60, 0.10)`), Ink (`#9F1239`) | 异常中断、拒绝审批与高风险警告 |

### 2.2 Warm Jade · Dark Mode（暖玉暗色 · 夜间沉浸）

| 语义角色 | 自然语言描述与精确色值 | 用途说明 |
| :--- | :--- | :--- |
| **Canvas Base** | Deep Warm Obsidian (`#141210`) | 暖炭黑画布，杜绝刺眼纯黑（`#000000`）与冰冷蓝灰 |
| **Ambient Orbs** | Candlelit Amber (`rgba(217, 119, 6, 0.20)`), Deep Copper (`rgba(180, 83, 9, 0.16)`), Warm Smoke (`rgba(168, 162, 158, 0.14)`) | 暗色环境下的低亮度暖烛光斑，维持通透层深而不抢阅读焦点 |
| **Stage Veil** | Smoked Espresso Veil (`rgba(18, 16, 14, 0.42)`) | 主舞台暗色柔雾纱层 |
| **Glass Surface** | Smoked Amber Glass (`linear-gradient(155deg, rgba(255, 248, 238, 0.09), rgba(255, 248, 238, 0.035))`) | 暗色标准液态玻璃容器 |
| **Glass Surface Strong** | Velvety Umber Glass (`linear-gradient(155deg, rgba(36, 32, 28, 0.82), rgba(24, 21, 18, 0.72))`) | 暗色浮层弹窗、顶部灵动伴侣与底部输入框 |
| **Specular Rim** | Warm Champagne Rim (`rgba(255, 246, 232, 0.38)` → `rgba(255, 246, 232, 0.03)` → `rgba(255, 246, 232, 0.22)`) | 暗色玻璃边缘微弱香槟金高光，清晰勾勒悬浮轮廓 |
| **Primary Text** | Warm Linen White (`#F4EFE8`) | 暗色主正文与标题 |
| **Secondary Text** | Soft Sand (`rgba(244, 239, 232, 0.64)`) | 次级文案与消息预览 |
| **Muted Text** | Dim Stone (`rgba(244, 239, 232, 0.40)`) | 占位符与辅助元信息 |
| **Primary Accent** | Sunlit Clay Terracotta (`#E08E67`) | 暗色主 CTA 与焦点态；按钮前景搭配 Deep Umber (`#1C1410`) 以保证高对比度 |
| **Status: Ready / Done** | Luminous Mint Jade (`#4ADE80`), Ink (`#86EFAC`) | 在线与完成态 |
| **Status: Approval / Warn** | Warm Honey Gold (`#FBBF24`), Ink (`#FDE68A`) | 待审批与脉动提醒 |
| **Status: Error / Danger** | Soft Coral Rose (`#FB7185`), Ink (`#FDA4AF`) | 错误与中断态 |

> **可选扩展气质（预留于设置抽屉）**：除默认的 **暖玉（Warm Jade）** 外，Token 架构保留 `冰晶（Crystal，冷调晴空蓝 #0071E3 / #38BDF8）` 与 `水银（Mercury，极简中性银灰）` 两套皮肤扩展位，所有组件均仅消费语义 Token，不硬编码色值。

---

## 3. Typography Rules

采用「**平台原生无衬线主体 + 克制的编辑感衬线点睛 + 精密等宽数据**」的三层字体体系：

- **UI 与对话正文（Sans-Serif）**：`-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Inter", "PingFang SC", "Helvetica Neue", sans-serif`
  - 顺应 macOS / iOS 原生渲染质感，Web 端以 `Inter` + `PingFang SC` 保持一致的几何清晰度。
- **空态与品牌欢迎标题（Editorial Serif）**：`"Newsreader", "Songti SC", Georgia, serif`
  - 仅用于首次空态画布标题（`30px`，字重 `400`，紧字距 `-0.02em`，行高 `1.25`）与登录页品牌主标题，赋予画廊般的高级辨识度，绝不滥用于常规按钮或列表。
- **代码、命令与工具参数（Monospace）**：`"SF Mono", "JetBrains Mono", ui-monospace, Menlo, monospace`
  - 用于行内代码、审批命令预览框与工具调用 JSON 入参/出参。

### 字阶与字重规范

| 层级 | 字号 | 字重 | 行高 / 字距 | 使用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **Empty / Auth Display** | `30px` | `400` (Regular) | `1.25` / `-0.02em` | 空态欢迎语、登录页标题（使用衬线体） |
| **Assistant Prose** | `15.5px` | `400` (Strong `600`) | `1.80` / `-0.006em` | Bot 主回复阅读流，强调长文舒适度 |
| **User Bubble** | `14.5px` | `400` | `1.64` / `normal` | 用户发出的消息气泡 |
| **Island & Brand Title** | `13.5px–14px` | `600` (Semibold) | `1.3` / `-0.02em` | 灵动伴侣标题、侧栏品牌字标 |
| **Session Row & Control** | `12.5px–13px` | `500–600` | `1.35` / `-0.01em` | 会话列表名称、审批按钮、工具胶囊标题 |
| **Preview & Meta** | `11px–11.5px` | `400–500` | `1.4` / `normal` | 会话摘要、发言人角色、筛选芯片 |
| **Badge & Timestamp** | `9.5px–10.5px` | `600` / `400` | `1.2` / `tabular-nums` | 状态徽章、时间戳（强制等宽数字避免抖动） |

---

## 4. Living Bot Avatars & Group Clusters（活体动态 Bot 体系）

每个 Bot 均拥有**独立的动态液态灵球形象**，既是身份标识，也是实时状态仪表盘：

### 4.1 视觉构成
- **独立剪影与双色渐变**：每个 Bot 通过专属双色渐变（`--bot-c1` / `--bot-c2`）、外围微光晕（`--bot-glow`）及独立几何轮廓（圆形 `orb`、圆角方 `squircle`、水滴 `drop`、菱晶 `crystal`、胶囊 `pill`）建立一眼可辨的辨识度。
- **标准尺寸阶梯**：
  - `16px`：群聊 `@提及` 快捷胶囊内嵌微灵球
  - `20px`：群聊主舞台发言人归属条
  - `26px–28px`：顶部灵动伴侣与快切菜单
  - `30px–32px`：侧边栏 3 格置顶常驻条与会话列表行
  - `38px`：`⌘K` 全部机器人画廊卡片
  - `56px–64px`：新伙伴首次空态画布主角

### 4.2 六种实时任务状态动作（State Choreography）

| 状态值 | 语义标签 | 动作编排与视觉反馈 |
| :--- | :--- | :--- |
| `idle` | 待命 | 柔和呼吸悬浮（`4.4s` 上下微浮 `2.5px`）+ 自然随机眨眼（`5.4s`） |
| `thinking` | 思考中 | 轻盈微倾浮动（`2.4s`，`±3deg`）+ 眼神左右搜寻 + 外圈细轨道慢速公转（`4.6s`） |
| `working` | 执行中 | 节奏化脉冲伸缩（`0.95s`）+ 专注凝视 + 外圈轨道加速旋转（`1.35s`）+ 光晕脉动 |
| `awaiting_approval` | 等待审批 | 主动探身歪头吸引注意（`2.2s`，`-8deg → 5deg`）+ 暖琥珀色雷达波纹持续向外扩散（`1.9s`） |
| `done` | 已完成 | 愉悦弹性跳动一次（`1.1s` Spring）+ 弯月笑眼 + 玉绿色光环扩散消散后回归待命 |
| `error` | 已中断 | 水平轻震一次（`0.55s`）+ 警示眼神 + 玫瑰红光环提示 |

### 4.3 群组聚合灵球（Group Orb Cluster）
- **单 Bot 与群组一眼区分**：群组会话不使用文件夹或 Tab 隔离，而是采用 **液态玻璃圆形聚合容器**，内部以品字形排布 **3 颗微型成员活体灵球**（尺寸约为容器的 `48%`，最小 `13px`），每颗微灵球各自独立保持对应成员的配色与实时状态动画。
- **状态汇总规则**：群组整体状态按最高优先级冒泡：`awaiting_approval` > `error` > `working` > `thinking` > `done` > `idle`。

---

## 5. Depth, Elevation & Component Stylings

### 5.1 深度、阴影与同心圆角（Concentric Geometry）
- **柔弥散阴影（Whisper-soft Diffused Shadows）**：亮色模式使用暖棕色调低不透明度多层阴影（`0 14px 38px -10px rgba(45, 34, 22, 0.10)`），暗色模式加深环境遮蔽阴影（`0 22px 52px -12px rgba(0, 0, 0, 0.64)`）并辅以 `inset 0 1px 0.5px` 顶部内高光。
- **同心圆角法则（Concentric Radii）**：外层容器圆角 = 内层子项圆角 + 内边距，确保嵌套时曲率视觉完全平行：
  - 悬浮侧边栏壳体：`24px`（Generously rounded floating sheet）
  - 审批卡片 / 画廊弹窗 / 抽屉：`20px–24px`
  - 会话列表选中行 / 置顶灵球格 / 搜索框：`12px–14px`
  - 灵动伴侣 / 底部输入框 / 工具胶囊 / 筛选芯片 / 按钮：`999px`（Full pill-shaped）

### 5.2 核心共享组件规范（映射 `@bots/ui` 七大组件）

1. **应用壳层与悬浮顶栏（`AppShell.vue`）**
   - 桌面端左侧悬浮 `280px` 液态玻璃侧边栏（外留 `14px` 呼吸边距，支持平滑折叠），右侧为主舞台。
   - 主舞台顶部与底部各覆盖一层柔和渐变柔化遮罩（顶部 `86px`、底部 `128px`），滚动文本在悬浮玻璃控件下方自然消融，避免生硬截断。
   - **三栏对称悬浮顶栏**：左侧为侧边栏折叠胶囊，居中为 **灵动伴侣（Presence Island）**，右侧为当前连接机器状态胶囊（点击呼出 `ProfileDrawer`）。

2. **统一平铺会话侧边栏（`SidebarContent.vue`）**
   - **无 Thread 嵌套**：每个 Bot 对应唯一持久会话，群组与单 Bot 完全平铺。
   - **顶部区**：macOS 桌面端融合红绿灯（Web 端展示极简品牌字标 `Bots`）+ 右侧 `+` 按钮（打开 `⌘K` 全部机器人与群组画廊）。
   - **搜索与轻筛选**：圆角搜索框（内置 `⌘K` 提示）+ 单行轻量胶囊筛选条（`全部` / `活跃` / `待审批` / `群组` 及实时计数）。
   - **3 格置顶常驻灵球条（Pinned Strip）**：默认态置顶展示最常用的 3 个单 Bot 或群组（`30px` 活体灵球/聚合灵球 + 简短名称 + 右上角实时状态光点）；搜索或筛选时自动收起以让出空间。
   - **平铺会话列表**：自动按「活跃与待处理」与「全部会话」轻分组；每行包含 `32px` 灵球、名称（群组附轻成员数微标）、时间、单行摘要（群组带发言人前缀，待审批/异常态以对应语义色高亮）及紧凑状态胶囊。
   - **底部账号入口**：极简单行个人入口，显示首字母柔彩头像、用户名与在线绿点，点击打开 `ProfileDrawer`。

3. **工作台与灵动伴侣快切（`BotsWorkspace.vue`）**
   - **居中灵动伴侣（Presence Island）**：全圆角强液态玻璃胶囊，展示当前会话的活体灵球/聚合灵球、名称（群组显示 `群组名 · 成员数`）、状态芯片、实时副标题；若后台存在其他待审批会话，自动附带 `+N 待审批` 跨会话提醒胶囊。
   - **快切浮层 & `⌘K` 液态玻璃画廊**：点击灵动伴侣展开轻量快切浮层（优先列出待审批/执行中的活跃会话）；按下 `⌘K` 或点击 `+` 打开居中大尺寸液态玻璃网格画廊，支持按关键词/状态/群组过滤，并可一键 Pin/Unpin 至侧边栏置顶条。

4. **主对话舞台与输入框（`ChatStage.vue`）**
   - **编辑级单栏阅读流**：最大内容宽度 `660px` 居中，顶部留白 `82px`、底部留白 `136px`，回合间距 `24px`。
   - **用户消息**：右对齐不对称柔圆角液态气泡（`22px 22px 6px 22px`），最大宽度 `72%`。
   - **Bot 回复**：单 Bot 对话去框化、无冗余头像，直接呈现高可读性正文；**群组对话**在每位成员接力回复上方增加一行极简发言人归属条（`20px` 微灵球 + 名称 + `· 角色`）。
   - **悬浮底部输入框**：居中全圆角强液态玻璃胶囊（最大宽度 `660px`），右侧圆形暖陶土色主发送按钮（`36px`）；进入群组会话时，输入框上方优雅浮现 `@全员` 与群成员液态 `@提及` 快捷胶囊条（最小触控高度 `32px`）。

5. **工具调用胶囊与对话内审批流（`ToolCallCapsule.vue`）**
   - **工具调用胶囊**：全圆角液态玻璃单行折叠条（状态点 + 摘要 + 展开箭头），点击平滑展开等宽字体的执行细节与结果，不打断主阅读节奏。
   - **对话内审批卡片（In-Band Approval Card）**：高优先级 `20px` 圆角液态玻璃卡片，包含：
     - 顶部标题行（脉动琥珀光点 + 审批动作标题 + `待审批` 语义标签）；
     - 中部独立圆角等宽命令预览区（`--code-bg` + 极轻内描边）；
     - 底部元信息行（目标执行机器/环境）+ 右侧双按钮组合（次级磨砂按钮 `暂缓 / 拒绝` + 主陶土色按钮 `批准执行 / 批准放量`）。

6. **个人与执行机器抽屉（`ProfileDrawer.vue`）**
   - 从右侧滑入的悬浮液态玻璃抽屉（宽 `340px–380px`，外留安全边距，`24px` 圆角），集中承载：账号信息、本地/云端执行机器桥接列表（硬件面板式清晰在线态、设备名与一键切换）、亮/暗主题与玻璃气质切换。

7. **认证登录页（`AuthView.vue`）**
   - 继承同一套暖玉液态画布与缓慢漂移环境光斑；居中呈现单张 `28px` 圆角强液态玻璃卡片（最大宽度 `400px`），衬线体品牌标题 + 极简无边框感磨砂输入框 + 全宽暖陶土色主提交按钮，保持安静、克制、无营销噪音的第一印象。

---

## 6. Layout Principles & Multi-Platform Adaptation

### 6.1 留白与对齐策略
- **留白即层级**：优先通过间距（`14px` 壳层悬浮边距、`24px` 对话回合间距、`32px` 舞台水平安全区）和半透明明度阶梯区分结构，避免在每块内容外都套一层实线边框。
- **控制层与阅读流解耦**：顶栏与输入框均悬浮于滚动流之上，配合渐变消融遮罩，最大化垂直阅读视野。

### 6.2 三端适配规范（Web / macOS Electron / Mobile）

| 端侧 | 视口与导航策略 | 平台原生细节（Apple HIG 对齐） |
| :--- | :--- | :--- |
| **macOS Electron（桌面端）** | 默认展开 `280px` 悬浮侧边栏，支持 `⌘\` 折叠与 `⌘K` 唤起全局画廊 | 侧边栏顶部融合原生红绿灯窗口控件（`-webkit-app-region: drag`），按钮区声明 `no-drag`；支持原生快捷键与高密度信息展示 |
| **Web（浏览器桌面端）** | 铺满视口（无模拟窗口外框），侧边栏顶部显示 `Bots` 极简品牌字标 | 保留全部键盘快捷操作、光标追光反光与完整宽屏阅读居中体验 |
| **iOS / Mobile（`< 768px`）** | 侧边栏转为左侧滑入式全高液态抽屉（带背景柔暗遮罩）；顶栏精简为左侧抽屉按钮 + 居中紧凑灵动伴侣 | 严格适配 `env(safe-area-inset-top / bottom)` 安全区；所有可点击按钮与 `@提及` 芯片热区 `>= 36px–44px`；阅读流左右内边距收缩至 `16px` |

### 6.3 动效与可访问性底线
- **统一缓动曲线**：
  - 液态位移与显隐：`--ease-liquid: cubic-bezier(0.22, 1, 0.36, 1)`（`160ms–320ms`）
  - 灵球弹跳与微交互：`--ease-spring: cubic-bezier(0.18, 1.18, 0.32, 1)`
- **键盘焦点与对比度**：所有交互控件必须具备清晰的 `:focus-visible` 暖陶土色外光环；文本与毛玻璃背景对比度满足 WCAG AA 标准。
- **减弱动态效果（`prefers-reduced-motion: reduce`）**：自动停止环境光斑漂移、活体灵球循环浮动与雷达波纹扩散，仅保留静态语义颜色与瞬时状态切换。
