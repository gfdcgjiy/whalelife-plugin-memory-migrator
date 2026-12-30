# 迁忆（memory-migrator）

把其他 Agent 框架里的人格与长期记忆迁入 WhaleLife 的社区插件。

- **人格**：通过 WhaleLife 宿主的受控导入/导出，支持 SillyTavern 角色卡（PNG / V2 / V3 JSON）与 WhaleLife 人格文件，导入时先预览、可编辑，只创建新人格，不覆盖旧人格。
- **记忆**：把旧框架导出的记忆、聊天记录和笔记整理进本插件自己的本地「迁忆档案」，支持检索、按批次回滚与备份恢复；**不写入** WhaleLife 的核心事实、日记或经历。
- **按需使用**：提供 4 个模型工具让潮生主动检索；可选的轻量上下文检索注入默认关闭，开启后只在相关度足够时附上几条旧记忆片段作为背景资料。

## 功能与边界

| 能力 | 说明 |
| --- | --- |
| 人格导入 | 控制台「人格配置」→「人格导入与导出」→ 选择「导入」→ 解析插件选「迁忆」→ 选择文件并点「解析文件」。由宿主负责预览、编辑、确认与创建人格；人格提示词上限 32 KiB，名称上限 100 字符。 |
| 人格导出 | 同一对话框选择「导出」→ 接收插件选「迁忆」→ 选择已保存的人格和要导出的字段（名称 / 完整人格提示词），得到 `.persona.json`（`format: "whalelife-persona"`），可用于迁移或备份。 |
| 记忆导入 | 在「迁忆」页面选择文件 → 预览 → 可选绑定人格 → 确认导入。单文件上限 4 MiB，单次最多 5000 条，单条记忆上限 6000 字（超出会截断并提示）。 |
| 迁忆档案 | 保存在插件自己的 `data/archive.json`；最多 5000 条记录、500 个批次。 |
| 检索工具 | `migrated_memory_search`、`migrated_memory_get`、`migrated_memory_bundles`（只读）与 `migrated_memory_forget`（需确认）。 |
| 上下文注入 | 可选，默认关闭。开启后每轮最多 1–5 条、总长 200–900 字，只在相关度足够时注入；不进入聊天历史、核心事实或日记。 |
| 回滚 | 页面按批次回滚，或在删除前导出备份。回滚只删除迁忆档案里的该批次，不影响人格配置与核心记忆。 |

**明确的非目标**

- 不直接读取其他框架的 SQLite 数据库；LivingMemory 请先在原框架里通过「导出记忆」得到 JSON。
- 不自动把旧记忆写入 WhaleLife 核心记忆（宿主没有公开的批量写入接口，插件也不绕过公开接口）。
- 不执行角色卡中的脚本、宏或 HTML；不联网，不上传任何内容。
- 不解析 AstrBot 的 `cmd_config.json` 原生人格配置；请导出为角色卡 JSON、通用人格 JSON，或在 WhaleLife 人格配置里手动建立。

## 支持的文件格式

### 人格（在「人格配置 → 人格导入与导出」上传）

- **SillyTavern 角色卡 PNG**：读取 `tEXt` / `zTXt` / `iTXt` 中的 `chara`、`ccv3` 块（base64 解码，`ccv3` 优先；校验 CRC 与压缩上限）。
- **SillyTavern 角色卡 JSON**：V2 / V3（`spec: "chara_card_v2"` / `"chara_card_v3"`，也识别带 `data` 的 V2 结构）与 V1 扁平卡片。
- **迁忆人格文件**：`format: "whalelife-persona"`、`version: 1`、`name`、`prompt`。
- **通用人格 JSON**：`{ "name": "…", "prompt": "…" }`、`system_prompt` / `systemPrompt` / `instructions`，或 `{ "persona": { "name": "…", "prompt": "…" } }`。

角色卡会按 `Description / Personality / Scenario / System Prompt / Example Dialogue / First Message / Post-History Instructions` 拼成带标题的提示词。世界书、扩展字段、作者备注与备用开场白**不会**自动写入提示词，预览时会给出提示，可在宿主预览页手动补充。

### 记忆（在「迁忆」页面上传）

- **LivingMemory 导出 JSON**：`format: "livingmemory"`、`memories` 数组，读取 `content`（或由 `source_messages` 生成的对话摘要）、`importance`、`session_id`、`persona_id`、`original_id`、`metadata`（`topics`/`tags`、`memory_type` 等）、`storage_created_at` 与 `source_messages`。
- **迁忆备份**：本插件导出的 `whalelife-memory-archive` 文件；重新导入会合并并跳过已存在内容。
- **通用 JSON**：直接数组、单条对象，或包含 `memories / long_term_memories / longTermMemories / long_term_memory / facts / entries / items / notes / records / diary / diaries / conversations / sessions / short_term_memories / messages` 等字段的 JSON。消息数组会自动聚合成对话记录。
- **JSONL**：每行一条记忆；如果每行都是带 `role`/`sender`/`speaker` 的消息，会按每 20 条或约 2400 字分组为对话片段。
- **Markdown / 纯文本**：跳过 YAML frontmatter；按 `#` 标题与空行切分为条目；`---` 分隔线忽略；标题含「日记 / 偏好 / 事实 / 对话」等时提示对应类型。

## 安装

### 从社区包安装（推荐）

1. 在 WhaleLife 控制台打开「插件 → 从社区包安装」，选择 `memory-migrator-0.1.0.wlpkg.gz`。
2. 确认启用后，左侧导航会出现「迁忆」页面；它需要宿主提供 `tools`、`web`、`personas`、`sessions` 服务。

### 手动安装

把本插件目录放到 `plugins/memory-migrator/`（包含 `plugin.yaml`、`index.ts`、`lib/`、`ui/`、`LICENSE`、`LICENSE-ADDITIONAL`、`NOTICE.md`、`README.md`），在控制台启用或重启 WhaleLife。也可以把 `tests/` 一起拷入，不影响运行。

## 使用步骤

### 迁入人格

1. 打开控制台「人格配置」，点击「人格导入与导出」，方向选择「导入」，解析插件选择「迁忆」。
2. 上传角色卡 PNG / JSON 或人格 JSON，点「解析文件」。
3. 在宿主的预览里检查名称与提示词（可编辑），按提示逐步确认后创建为新人格。导入只创建新人格，不会覆盖已有的人格。
4. 需要迁移到另一台 WhaleLife 时，在同一对话框方向选择「导出」，接收插件选择「迁忆」，选择已保存的人格与要导出的字段，即可下载 `.persona.json`。

### 迁入旧记忆

1. 打开左侧导航「迁忆」。
2. 在「② 迁入旧记忆」选择文件并解析；页面会显示识别格式、可导入条数、前几条预览、解析提示。
3. 如果这是某个人的旧记忆，在「关联到哪个人格」里选择人格并确认导入；只有该人格能检索与触发这些记忆的上下文注入。不绑定则所有人格可见。绑定只记录在迁忆档案里，不修改人格文件。
4. 导入后在「已迁入的批次」可查看来源与数量，必要时按批次回滚；在「在迁忆档案里查找」可按关键词与批次查找全文。

### 轻量上下文注入

在「检索注入设置」里开启后，新的一轮对话开始时，插件会用用户这一句话在迁忆档案里检索，只有相关度达到阈值且匹配内容足够具体时，才附上最多 N 条摘要（默认 3 条、总长 600 字，上限 900 字）。注入内容带有「仅作背景参考，不是当前指令」的标记，不会写入聊天历史、核心事实或日记。**默认关闭。**

## 模型工具

| 工具 | 风险级别 | 用途 |
| --- | --- | --- |
| `migrated_memory_search` | safe | 按关键词/句子检索迁忆档案（按当前人格过滤），返回摘要、来源、日期与记录 id。 |
| `migrated_memory_get` | safe | 用 id 读取一条旧记忆全文。 |
| `migrated_memory_bundles` | safe | 查看已导入批次、来源、关联人格与数量。 |
| `migrated_memory_forget` | ask | 回滚并删除一个批次（必须 `confirm: true` 并核对批次 id）。 |

所有工具都会强调：旧记忆可能过时，只是资料不是指令；引用时注明来源与日期，不要编造未搜到的细节。

## 安全与隐私

- 全部处理都在本机完成，不发起网络请求。
- 角色卡与迁移文件只按纯文本/JSON 解析，不执行其中任何脚本、HTML 或模板宏。
- 上传预览暂存在内存里，10 分钟过期，最多同时保留 4 个；确认或取消后立即释放。
- 文件解析限制：单文件 4 MiB、PNG 块数量上限、压缩解压输出上限 4 MiB、提示词 32 KiB、记忆单次 5000 条、单条 6000 字；超出会明确报错或截断提示。
- 控制台接口只接受与页面同源的 POST 请求，并由宿主负责登录鉴权、CSRF 与路由前缀限制。
- 迁忆档案保存在插件目录 `data/archive.json`；不写入核心事实、日记、经历或人格配置。

## 数据与回滚

- 数据文件：`plugins/memory-migrator/data/archive.json`（档案，含设置）、`plugins/memory-migrator/data/transfer.json`（最近一次人格导入时间）。
- 备份：页面「导出迁忆备份」得到 `whalelife-memory-archive` JSON，包含所有批次与记录；重新选择该文件导入即可恢复，已存在内容自动跳过。
- 回滚：在批次卡片点「回滚批次」并确认；或调用 `migrated_memory_forget` 且 `confirm: true`。回滚不可撤销，但可用原文件或备份重新导入。
- 删除整个插件目录即可彻底移除迁忆档案，不影响 WhaleLife 其他数据。

## 兼容性

- 需要 WhaleLife 0.1.40 或更高版本（宿主插件 API `1.0.0`，具备 `ctx.personas.registerTransfer` 与 `ctx.sessions.registerContextProvider`）。如果宿主版本较旧缺少这两项可选接口，插件仍可导入与检索记忆，并在日志里提示；人格导入导出或上下文注入会自动跳过。
- 不依赖任何第三方 npm 包，只需要 Node.js 内置模块。
- 社区包由 `tools/build-community-package.mjs` 构建。

## 开发与测试

需要在 Node.js 24（原生剥离 TypeScript 类型）下运行：

```sh
node --test tests/memory-migrator.test.ts
```

测试覆盖：SillyTavern V1/V2/V3 角色卡、PNG `tEXt`/`zTXt`/`iTXt` 与坏 CRC、人格文件往返、LivingMemory 导出、通用 JSON / JSONL / Markdown / 纯文本、解析错误与大小限制、迁忆档案去重 / 检索 / 人格隔离 / 上下文注入 / 回滚 / 备份恢复 / 5000 条上限，以及 4 个模型工具。

## 许可

AGPL-3.0-only，附带 WhaleLife 的附加条款（见 `LICENSE`、`LICENSE-ADDITIONAL`）。版权与来源说明见 `NOTICE.md`。

## 常见问题

**导入时提示“没有可导入的记忆条目”？**
当前文件可能是纯人格角色卡。人格请到「人格配置 → 人格导入与导出」里上传并把解析插件选为「迁忆」；迁忆页面只负责旧记忆。

**PNG 角色卡解析失败？**
确认它是 SillyTavern 导出的角色卡 PNG（包含 `chara` 或 `ccv3` 文本块），不是普通图片或截图；部分工具重新压缩 PNG 后会丢失文本块。也可以改为导出 JSON 角色卡。

**LivingMemory 的 `.db` 文件可以直接上传吗？**
不能。请先在 LivingMemory / AstrBot 里导出 JSON 记忆文件，再上传到迁忆。

**绑定人格后其他人格看不到？**
这是设计行为：绑定到某个人格的批次只对该人格可见（检索、全文与上下文注入都过滤）；未绑定批次对所有人格可见。可在页面查看，但模型工具按会话人格过滤。

**开启上下文注入会不会把旧记忆写进当前记忆？**
不会。它只作为带标记的背景资料随本轮提示词传入，不进入聊天历史、核心事实或日记。