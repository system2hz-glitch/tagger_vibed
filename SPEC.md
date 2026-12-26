# 图片打标器（Image Tagger）— 开发规格书 SPEC

> 本项目：从零构建的本地图片打标器。使用 LM Studio（本机为 Bionic，LM Studio 内核）的 OpenAI 兼容 API，
> 按目标文件夹批量扫描图片，调用本地视觉模型（VLM）生成标签，并写入**与图片同名的 .txt**。
>
> 工作根目录：`C:\Users\Admin\Desktop\tagger`
> 运行环境：Windows，Node.js v24（零第三方依赖，只用 Node 内置模块）；浏览器 Chrome/Edge。
> **禁止**：任何会加载/测试本地模型、占用显存的操作（用户 GPU 正被占用）。测试只能用本 SPEC 定义的 mock 服务器。

---

## 0. 团队分工与文件所有权（写作用域严格分离）

| 负责人 | 可写路径 |
|---|---|
| Lead | `server.js`、`lib/**`、`package.json`、`启动打标器.bat`、`start.bat`、`README.md`、`SPEC.md`、`.gitignore` |
| frontend-dev | `public/**`（`index.html`、`style.css`、`app.js`） |
| test-dev | `test/**`（`mock-lmstudio.js`、`fixtures.js`、`unit.js`、`e2e.js`） |

**当前环境注意**：DSH 的命令执行被卡巴斯基拦截（所有 `pwsh`/子进程报 `spawn EPERM`）。
队友**不要尝试运行任何命令**，只写文件；测试由 Lead 在卡巴斯基放行后统一运行。
写文件、读文件工具正常可用。

## 1. 产品需求

1. GUI 中选择 LM Studio 地址（默认 `http://127.0.0.1:1234`）、API Key（可选）、**本地模型**（从 LM Studio 拉取列表）。
2. 选择**目标文件夹**（服务端目录浏览器 + 手输路径），可选递归、扩展名过滤、数量限制。
3. 批量打标：每张图片调用 VLM，生成标签文本，写入**同目录同名的 `.txt`**（UTF-8，无 BOM，末尾换行）。
4. 可选：跳过已有 txt / 覆盖已有；并发；重试；提示词预设与自定义；输出格式（纯标签 / 描述 / 标签+描述 / JSON / 自定义模板）；前后缀、分隔符、标签数量上限、去重、转小写；结构化 JSON 输出（失败自动回退纯文本）。
5. 实时进度：SSE 推送，进度条、计数、当前文件、日志、结果表；支持**停止**、**重试失败**；刷新页面后能恢复展示最近一次任务。
6. 不自动加载模型：模型未加载时给出明确指引（在 LM Studio 里加载 VLM 或开启 JIT）；绝不调用 `lms load`。
7. 中文 UI，暗色现代风格，无需构建、无外网依赖、双击启动。

## 2. 目录结构

```
tagger/
  server.js                 # HTTP 服务 + 路由 + SSE + 静态资源 + 启动入口（可被测试 require）
  stop.js                   # 停止服务：读 data/server.pid → POST /api/run/cancel → 结束进程 → 清理 pid
  package.json
  lib/
    errors.js               # TaggerError / LMError / ImageError / ConfigError
    util.js                 # 通用工具
    config.js               # 默认配置、合并/规范化、保存、提示词预设
    lmstudio.js             # LM Studio API 客户端
    discover.js             # 图片扫描
    image.js                # MIME、读图、可选 Pillow 缩放
    tags.js                 # 模型输出解析、标签清洗、格式化
    dirs.js                 # 目录浏览（驱动器/快捷方式/子目录）
    job.js                  # RunManager：任务生命周期、并发、SSE 事件、取消、重试
    optimize.js             # 标签优化模式：三步提示词、对比解析、已有 txt 读取与标签差分
  public/                   # 前端（frontend-dev）
    index.html  style.css  app.js
  test/                     # 测试（test-dev）
    mock-lmstudio.js  fixtures.js  unit.js  e2e.js
  data/config.json          # 运行时生成（持久化配置）
  data/server.pid           # 运行时生成（pid + 地址，进程退出时删除）
  启动打标器.bat  start.bat  停止打标器.bat
  README.md
```

代码风格：CommonJS（`require`/`module.exports`），无 build。Node >= 18 语法（可用 fetch/AbortController/>=20 特性谨慎使用）。
所有模块顶层 import 不得产生副作用（不得启动服务/探测进程；Pillow 探测必须懒加载）。

## 3. 配置（`data/config.json`）

### 3.1 默认值（`lib/config.js` 导出 `DEFAULTS`、`defaultConfig()`）

```js
{
  lmstudio: { baseUrl: "http://127.0.0.1:1234", apiKey: "" },
  model: "",
  prompt: {
    preset: "tags",
    systemPrompt: "You are a precise image tagger for AI art training datasets. Output ONLY the requested format, without explanations or markdown fences.",
    userPrompt: "Analyze this image. Output 15-30 comma-separated English tags describing: subject/character, hair, eyes, expression, clothing, pose, background/scene, art style, quality. Tags must be lowercase English words; use underscores for multi-word tags (danbooru-style). Output only the comma-separated tags."
  },
  output: {
    mode: "tags",              // tags | caption | tags_caption | json | custom
    separator: ", ",
    prefix: "",
    suffix: "",
    customTemplate: "{tags}",
    maxTags: 0,                // 0 = 不限制
    dedupe: true,
    lowercase: false
  },
  run: {
    recursive: true,
    extensions: ["jpg","jpeg","png","webp","bmp","gif"],
    ifExists: "skip",          // skip | overwrite
    limit: 0,                  // 0 = 不限制
    concurrency: 1,            // 1..4
    retries: 2,                // 0..5
    timeoutSec: 180,           // 5..1800
    temperature: 0.2,          // 0..2
    maxTokens: 512,            // 16..8192
    maxFileMB: 25,             // 1..200
    structured: false,         // 请求 JSON Schema 结构化输出
    resize: { enabled: true, maxSide: 1280, quality: 85 }  // only if Pillow available
  },
  ui: { lastFolder: "", port: 7862, openBrowser: true }
}
```

`normalizeConfig(partial)`：深合并默认值；字符串 trim；数字 clamp/取整；`extensions` 仅保留 `jpg jpeg png webp bmp gif tif tiff`，小写去重，空则回默认；`baseUrl` 规范化见 `normalizeBaseUrl`；`model` 可为空；未知字段忽略。
`loadConfig(filePath)`：文件不存在/损坏 → 用默认值（不抛错）。`saveConfig(filePath, cfg)`：规范化后原子写（`util.writeJsonAtomic`），返回规范化结果。
导出 `PROMPT_PRESETS`（数组，元素 `{id, name, systemPrompt, userPrompt}`），至少：
- `tags`：默认（同 3.1）
- `general`：通用图像描述/标签混合（中文名「通用标签」）
- `anime`：动漫角色向（character, hair, eyes, expression, clothing, pose, background, style, quality；danbooru 风格；中文名「动漫角色」）
- `photo`：真实摄影向（subject, scene, lighting, camera, mood；中文名「摄影场景」）
- `caption`：自然语言一句/两句英文描述；输出建议 caption（中文名「自然语言描述」）

系统提示词统一要求只输出结果；caption 预设的 userPrompt 要求输出纯描述句。

### 3.2 `normalizeBaseUrl(url)`

- 空 → `""`；无协议前缀 → 补 `http://`；仅允许 http/https；去尾部 `/`；去尾部 `/v1`；去空白。
- 例：`127.0.0.1:1234` → `http://127.0.0.1:1234`；`http://127.0.0.1:1234/v1/` → `http://127.0.0.1:1234`。

## 4. LM Studio API 客户端（`lib/lmstudio.js`）

导出：
- `class LMStudioClient { constructor({ baseUrl, apiKey, timeoutMs=8000 }) }`
- `client.listModels()` → `{ models: Model[], source: "native"|"openai" }`
- `client.chat({ model, messages, temperature, maxTokens, structured, signal, timeoutMs })` → `{ content, usage, raw }`
- `client.ping()` → `{ ok, latencyMs, error? }`
- `normalizeBaseUrl(url)`
- `class LMError extends TaggerError`（见 4.3）

Model 对象（两路 API 统一）：
```js
{ id, type: "vlm"|"llm"|"embeddings"|"unknown", state: "loaded"|"not-loaded"|"unknown",
  quantization: string|null, arch: string|null, publisher: string|null,
  contextLength: number|null, vision: true|false|null }
```

### 4.1 模型列表
1. `GET {base}/api/v0/models`（LM Studio 原生）。200 时解析 `data[]`，字段：`id,type,state,quantization,arch,publisher,max_context_length,loaded_context_length`；`vision = (type === "vlm")`；`contextLength = loaded_context_length || max_context_length`；`source:"native"`。
2. 原生 404/非 JSON → 回退 `GET {base}/v1/models`，解析 `data[].id`；`type:"unknown", state:"unknown", vision:null`；`source:"openai"`。
3. 连接失败/超时 → 抛 `LMError`：`kind:"connection"`，`hint` 说明检查 LM Studio 的 Local Server 是否已启动及端口（默认 1234）。
4. 401/403 → `kind:"auth"`，`hint` 提示 API Key。

### 4.2 对话
`POST {base}/v1/chat/completions`，headers `Content-Type: application/json`，有 apiKey 时 `Authorization: Bearer <key>`。
body：
```js
{ model, messages, temperature, max_tokens: maxTokens, stream: false,
  ...(structured ? { response_format: { type: "json_schema", json_schema: {
      name: "image_tags", strict: true,
      schema: { type: "object", properties: {
          tags:   { type: "array", items: { type: "string" } },
          caption:{ type: "string" } },
        required: ["tags"], additionalProperties: false } } } } : {}) }
```
返回 `choices[0].message.content`（string；若为数组则取 `text` 拼接）。空内容 → `LMError kind:"empty"`。
超时用 AbortController + `signal` 组合；被外部 cancel 触发时抛 `LMError kind:"cancelled"`。

### 4.3 错误分类（供重试/中止/提示）
`LMError` 字段：`message`, `kind`, `status`, `hint`, `retryable`。
- 连接错误（ECONNREFUSED/ENOTFOUND/EHOSTUNREACH/ECONNRESET/UND_ERR_CONNECT_TIMEOUT/超时）：`kind:"connection"`, retryable=true, hint=`无法连接 LM Studio（{baseUrl}）。请确认 LM Studio/Bionic 已启动，并在「Developer → Local Server」开启服务（默认端口 1234）。`
- 401/403：`kind:"auth"`, retryable=false, hint=`API Key 无效或缺失，请检查设置。`
- 400 且 message 含 `not loaded`/`no model loaded`/`load the model`：`kind:"model_not_loaded"`, retryable=false, hint=`模型未加载。请在 LM Studio 中先加载所选视觉模型，或开启 Developer → Settings 里的「Just-In-Time model loading」后重试。`
- 404 或 400 且 message 含 `model` + (`not found`/`does not exist`)：`kind:"model_not_found"`, retryable=false, hint=`所选模型不存在，请刷新模型列表后重新选择。`
- 429：`kind:"rate_limited"`, retryable=true。
- 5xx：`kind:"server_error"`, retryable=true。
- 400 且含 `response_format`/`json_schema`/`structured`：`kind:"structured_unsupported"`, retryable=false（调用方回退纯文本重试一次）。
- 其它：`kind:"http"`, status, retryable = (status>=500)。

`classifyError(err, {baseUrl})` 可导出供测试。

### 4.4 健康检查
`ping()`：`GET {base}/v1/models`，5s 超时；成功 `{ok:true, latencyMs}`；失败 `{ok:false, latencyMs, error:{message, kind, hint}}`（不抛）。

## 5. 图片扫描（`lib/discover.js`）

- `IMAGE_EXTENSIONS = ["jpg","jpeg","png","webp","bmp","gif","tif","tiff"]`
- `async discoverImages({ folder, recursive=true, extensions=默认, limit=0 })` →
```js
{ folder, total, images: [{ path, relPath, name, ext, size }], warnings: [] }
```
规则：递归时跳过隐藏目录（`.` 开头）、`node_modules`、`$RECYCLE.BIN`、`System Volume Information`；只收文件；扩展名不区分大小写；`total` 为过滤后全量数量，`limit>0` 时 `images` 截断但 `total` 保留全量；按 `relPath` 自然排序（数字感知，`localeCompare(..., {numeric:true, sensitivity:"base"})`）；folder 不存在/不是目录 → 抛 `TaggerError`（code `FOLDER_INVALID`）。单个目录不可读仅计入 warnings 不中断。
- 另导出 `txtPathForImage(imagePath)` → 同目录同名 `.txt`。
- 测试可直接 require 该模块。

## 6. 图片读取与可选缩放（`lib/image.js`）

- `getImageMime(ext)` → 映射：jpeg/jpg→`image/jpeg`，png→`image/png`，webp→`image/webp`，bmp→`image/bmp`，gif→`image/gif`，tif/tiff→`image/tiff`；未知→`application/octet-stream`。
- `probePillow()` → `Promise<{ available, python: string|null, version: string|null, error: string|null }>`，**模块级缓存**，首次调用才探测。候选 python 依次：
  1. `process.env.TAGGER_PYTHON`
  2. `%USERPROFILE%\.dsh\dsh-runtimes\*\dependencies\python\python.exe` 中存在的（用 fs 读目录枚举）
  3. `python`、`python3`（PATH）
  每个用 `spawn(python, ["-c", "import PIL; print(PIL.__version__)"])`，5s 超时；第一个成功者即用。全部失败 → `{available:false, python:null, version:null, error:"..."}`。不得在模块加载时探测。
- `async readImageDataUrl(filePath, { resize={enabled,maxSide,quality}, maxFileMB=25 })` →
```js
{ dataUrl, mime, bytes, originalBytes, resized: boolean, warning: string|null }
```
流程：stat 大小 → 超过 `maxFileMB*1024*1024` 抛 `ImageError`（code `TOO_LARGE`，消息中文「图片过大（{n}MB），超过上限 {max}MB」）；`resize.enabled && Pillow 可用` 时调用 python 生成缩放 JPEG（最长边 `maxSide`，quality，输出临时文件，读完删除），成功则 `mime:"image/jpeg"`、`resized:true`；失败/不可用 → 降级读原文件，`resized:false`, `warning` 记录原因（不抛错）。缩放临时目录用 `os.tmpdir()` 下唯一子目录，结束清理。Python 脚本用 `-c` 传入（参数经 spawn 数组传递，避免转义问题），20s 超时。
- 导出 `resetPillowProbe()` 供测试。

## 7. 标签解析与格式化（`lib/tags.js`，纯函数，无 IO）

### 7.1 `parseModelOutput(raw, { structured=false, outputMode="tags" })`
→ `{ tags: string[], caption: string, warnings: string[] }`
步骤：
1. 去 markdown 代码围栏（```json ... ``` / ``` ... ```）。
2. 若 `structured` 或文本中能提取 JSON 对象：从第一个 `{` 到最后一个 `}` 尝试 `JSON.parse`；对象含 `tags`（数组或逗号字符串）或 `caption` → 取用，`caption` 缺省 `""`。
3. 自由文本：逐行处理；去掉行首常见前缀（`tags?|标签|关键词|keywords|描述|caption|description` + `:`/`：`），去掉行首 `-`/`*`/`•`/数字编号；若模式为 `caption` → `caption` = 全文清理（合并空白、保留句子），`tags` 从行内逗号切分仅在「≥2 个逗号且无句末标点」时尝试，否则 `tags=[]`；其它模式 → 以 `[,，、;；\n]` 切分收集候选标签，`caption` 取「描述/caption」行内容（若有）。
4. 清洗每个标签：去首尾空白/引号/顿号/句点/`#`；合并内部连续空白为单空格；丢弃空串与长度 > 80 的串；不区分大小写去重（保留首次出现）。`warnings` 记录如「未能从模型输出中提取标签」等。
5. 不限制条数（limit 由格式化阶段处理）。

### 7.2 `normalizeTags(tags, { dedupe=true, lowercase=false, maxTags=0 })`
→ `string[]`：清洗、去重、转小写（可选）、截断前 N（maxTags>0）。

### 7.3 `formatOutput({ tags, caption, output, structuredRaw })`
`output` 为配置里的 output 对象。→ `string`（**不含**末尾换行；写入时统一追加 `\n`）
- `tags`：`tags.join(separator)`；无 tags 但有 caption → caption；两者皆空 → 抛 `TaggerError` code `EMPTY_TAGS`（消息「模型未返回有效标签」）。
- `caption`：`caption || tags.join(" ")`；空 → 同上抛错。
- `tags_caption`：`tagsLine + "\n" + caption`（caption 为空则只输出 tagsLine）。
- `json`：`JSON.stringify({ tags, caption }, null, 2)`；prefix/suffix 忽略。
- `custom`：`customTemplate` 中替换 `{tags}`（join separator）、`{caption}`、`{raw}`（模型原文）；替换后仍含空占位不影响；结果为空 → 抛错。
- 非 json 模式应用 prefix/suffix：`prefix` 非空 → `prefix + separator + body`；`suffix` 非空 → `body + separator + suffix`。
- 额外导出 `previewText(text, maxLen=120)`：压成单行、超长加 `…`（前端预览用服务端已生成 text 即可，可不依赖此函数）。

### 7.4 `buildMessages({ systemPrompt, userPrompt, imageDataUrl })`
→ OpenAI messages 数组：
```js
[ { role:"system", content: systemPrompt },
  { role:"user", content: [
      { type:"text", text: userPrompt },
      { type:"image_url", image_url: { url: imageDataUrl } } ] } ]
```
（这样拆分便于测试断言；image 放在 text 之后。）

## 8. 目录浏览（`lib/dirs.js`）

- `async listDirectory({ path })` → 
```js
{ path, parent, name,
  dirs: [{ name, path }],            // 子目录，自然排序
  shortcuts: [{ name, path }],       // 桌面/文档/下载/图片/用户目录（存在的）
  drives: [{ name: "C:", path: "C:\\" }],
  error: null | { message } }
```
`path` 为空 → 默认 `%USERPROFILE%`；不可读 → `error` 且 dirs 空，path 原样回显。只返回目录（不返回文件）。
- `async listDrives()` → 驱动器数组（fs.access 探测 A-Z）。
- `async homeDir()`、`async shortcuts()`。
- 路径一律用 `path.win32` 语义（Node 的 `path` 在 Windows 上即 win32）。

## 9. 任务引擎（`lib/job.js`）

### 9.1 `class RunManager`
构造：`new RunManager({ config, logger })`（`logger` 可选 `console.log`）。
- `async startRun({ folder, onlyFiles=null, config=null })` → `Promise<{ runId }>`
  - 对传入 `config` 做 `normalizeConfig` 后替换 manager 当前配置（server 负责持久化）。
  - 校验：`model` 非空（否则 400 风格 `TaggerError` code `MODEL_REQUIRED`）、folder 存在（`FOLDER_INVALID`）；已有运行中任务 → 抛 `TaggerError` code `BUSY`。
  - 立即返回 `runId`，扫描/执行异步进行（先 emit log「正在扫描文件夹…」）。
  - 若 `onlyFiles` 非空数组：只处理这些绝对路径（忽略扩展名过滤与 limit，仍按 ifExists）。
- `cancel(runId)` → `{ ok: boolean }`：置取消标记、abort 所有 in-flight fetch；未开始/已完成任务返回 false。
- `getRun(runId)` → snapshot 或 `null`；`getLatestRun()` → 最近一次 snapshot 或 null；`getActiveRun()` → 运行中 snapshot 或 null。
- `subscribe(listener)` / 取消订阅：listener 接收事件对象（9.3）。SSE 由 server 层订阅后转发。
- 生命周期状态：`preparing` → `running` → `completed` | `failed` | `cancelled`。
- 并发：`run.config.run.concurrency`（1..4）个 worker 共享队列。
- 逐图处理：
  1. 读取图片（`readImageDataUrl`，失败 → item failed，继续）。
  2. 若 `ifExists==="skip"` 且 txt 已存在（复核）→ item skipped。
  3. `buildMessages` → `client.chat`；结构化请求若抛 `structured_unsupported` → 回退一次非结构化（记 warning，全局只回退一次/任务）。
  4. `parseModelOutput` → `normalizeTags` → `formatOutput` → 文本加 `\n`；失败 → item failed（error.message 中文）。
  5. 写 txt：`util.writeTextAtomic`（先写 `*.txt.tmp` 再 rename，失败重试 3 次）。
  6. item ok，记录 `ms`（该图总耗时）、`tags`、`caption`、`text`、`txtPath`、`warnings`。
- 重试：可重试错误最多 `retries` 次，退避 `800*2^n` ms（上限 5000），受取消中断。
- 致命错误（kind ∈ connection / auth / model_not_loaded / model_not_found）连续出现 **3** 次 → 任务 `failed`，`error = { message, hint, code }`，剩余未处理项标记 `failed`（error「任务已中止」）。图片读取错误不算致命。
- 完成：`completed`（允许部分失败）。
- 进度统计：`total`（扫描出的图片数）、`processed`（含跳过）、`okCount`、`failedCount`、`skippedCount`、`pending`；`current` 当前处理项。
- 条目上限：items 最多保留 5000 条（超出只累计计数，日志提示）。
- 日志环形缓冲 1000 条，字段 `{ ts: ISO, level: "info"|"warn"|"error"|"success", message }`。

### 9.2 run snapshot（`getRun`/`getLatestRun`/SSE 返回）
```js
{
  id: "run_<timestamp>_<rand>",
  status, folder, startedAt, endedAt,
  model, config: <运行用配置（脱敏：apiKey 不返回）>,
  total, processed, okCount, failedCount, skippedCount, pending,
  current: null | { index, relPath },
  items: [ { index, path, relPath, name, size, status: "pending"|"running"|"ok"|"failed"|"skipped",
             ms, tags: [], caption, text, error: null|{message, code, hint}, warning: null|string,
             txtPath: null|string } ],
  logs: [ { ts, level, message } ],
  error: null | { message, code, hint },
  stats: { elapsedMs, avgMs: number|null, etaMs: number|null }
}
```
`etaMs` 由已完成项平均耗时 × 剩余数估算。

### 9.3 SSE 事件（`subscribe` 收到，server 原样转发）
- 任务开始（订阅时立即发）：`{ kind:"snapshot", run: snapshot }`
- 状态变更：`{ kind:"state", status, counters:{total,processed,okCount,failedCount,skippedCount,pending}, current, startedAt, endedAt, error }`
- 逐项开始：`{ kind:"item-start", index, item }`  — 或直接合并进 `item-done`（见实现，允许两种，前端只消费 item-done；但 **必须** 有 item-done）
- 逐项完成：`{ kind:"item-done", index, item, counters:{...} }`
- 日志：`{ kind:"log", log:{ts,level,message} }`
- 结束：`{ kind:"done", run: snapshot }`

## 10. HTTP 服务（`server.js`）

### 10.1 导出
```js
module.exports = { startTagger, createTaggerApp };
// startTagger(options) -> Promise<{ url, port, server, close(), manager, configPath }>
// options: { port=0, host="127.0.0.1", configPath=<app>/data/config.json,
//            openBrowser=false, config=null（初始覆盖配置，深合并到默认值并保存）,
//            logger=console }
```
`startTagger` 负责 listen；`close()` 关闭 SSE 连接、server。直接 `node server.js` 时：读环境变量 `PORT`（默认取配置 `ui.port`，再默认 7862）、`HOST=127.0.0.1`、`TAGGER_NO_OPEN=1` 禁用自动开浏览器；端口占用时依次尝试 +1（最多 +20）；启动后 `console.log` 输出包含 `图片打标器已启动: http://127.0.0.1:<port>`（Windows 用 `cmd /c start "" <url>` 打开浏览器，失败忽略）。
静态资源从 `<app>/public` 提供（`/` → index.html，`/static/<file>`）；`Cache-Control: no-store`。

### 10.2 统一约定
- 仅监听 `127.0.0.1`。
- JSON 请求体上限 4MB（图片不经 HTTP 上传，服务端读本地文件）。
- 错误响应：HTTP 4xx/5xx + `{ error: { message, code, hint? } }`。
- 未知 `/api/*` → 404 JSON。所有处理函数 try/catch，未捕获 → 500 JSON。
- 响应 `Content-Type: application/json; charset=utf-8`。

### 10.3 路由（全部为 **Black-box 契约**，前端/测试按此实现）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | `{ ok:true, version:"1.0.0", node, uptimeMs, pillow:{available,python,version} }`（Pillow 探测懒加载，首次可能 ~1s） |
| GET | `/api/config` | `{ config, presets: PROMPT_PRESETS, defaults }`（config 不含 apiKey 明文？→ **保留 apiKey**，本地应用需要回显；前端 password 框展示） |
| PUT | `/api/config` | body=部分配置；合并规范化保存 → `{ ok:true, config }` |
| GET | `/api/models` | 200：`{ ok, source, models, server:{ok,latencyMs,error?} }`；连接失败也 200（`ok:false, models:[]`，error 含 message/hint） |
| POST | `/api/test-connection` | body `{ baseUrl?, apiKey? }`（缺省用已存配置）→ `{ ok, latencyMs, models:[...最多50], source, error? }` |
| GET | `/api/folders?path=` | 目录浏览，见 `dirs.listDirectory` 返回 |
| GET | `/api/drives` | `{ drives }` |
| GET | `/api/scan?path=&recursive=0|1&extensions=jpg,png&limit=` | `{ folder, total, images:[{name,relPath,size}] 前 100 个, warnings }` |
| POST | `/api/run` | body `{ folder, onlyFiles?, config? }` → 202 `{ runId, run }`；参数错误 400 |
| POST | `/api/run/cancel` | body `{ runId }` → `{ ok }` |
| GET | `/api/run?runId=` | `{ run }`（快照，含 items） |
| GET | `/api/run/latest` | `{ run }` 或 `{ run:null }` |
| GET | `/api/run/events?runId=` | SSE：`text/event-stream`；连上先发 `snapshot`，之后 `state/item-done/log/done`；每 15s 发 `: ping\n\n` 心跳；`runId` 不存在 → 404 |
| GET | `/api/image?path=` | 返回图片二进制（`Content-Type` 由扩展名），仅允许已扫描/浏览/运行过的文件夹内文件；否则 403；不存在 404 |

**图片白名单**：内存 Set（大小写不敏感、Windows 路径规范）。`/api/folders`、`/api/scan`、`/api/run` 成功时把其 folder 加入白名单；`config.ui.lastFolder` 启动时加入。`/api/image` 要求目标文件在任一白名单根目录内。

### 10.4 SSE 实现要点
`res.writeHead(200, { "Content-Type":"text/event-stream; charset=utf-8", "Cache-Control":"no-cache, no-transform", Connection:"keep-alive", "X-Accel-Buffering":"no" })`；每条事件 `data: <JSON>\n\n`；连接关闭清理订阅；服务 close 时结束所有 SSE。

### 10.5 进程管理（`data/server.pid` 与 `stop.js`）
- `main()` 启动成功后写入 `data/server.pid`（两行：`<pid>` 与 `http://127.0.0.1:<port>/`），并注册 `exit` 清理；SIGINT/SIGTERM/SIGHUP 时先删 pid 文件再退出（3s 兜底强制退出）。
- `stop.js`（无第三方依赖）：读 pid 文件 → `POST {url}/api/run/cancel`（800ms 超时，忽略错误）→ `process.kill(pid,"SIGTERM")` → 最多 2s 轮询 `process.kill(pid,0)` → 删除 pid 文件；pid 文件缺失或进程已不存在时给出中文提示并返回非 0。Windows 上 SIGTERM 等同强制结束进程，pid 由 `stop.js` 删除。

## 11. 前端（`public/`，frontend-dev 实现）

单页中文界面，**零依赖、无 CDN、无外部字体/图片**，由 `server.js` 静态提供。文件：`index.html`（结构 + `<link>/<script>`）、`style.css`、`app.js`。

### 11.1 布局
- 顶栏：左侧标题「🖼️ 图片打标器」+ 副标题「本地 LM Studio 视觉模型批量打标」；右侧连接状态 pill（绿=已连接/灰=未连接/黄=检测中）与「使用说明」折叠提示。
- 主体两栏（宽 <1100px 时单栏堆叠）：左栏设置（可滚动），右栏任务面板。
  - 桌面端为**固定视口布局**（`html,body{height:100%}`、`body{height:100vh;overflow:hidden}`），左/右两栏各自独立滚动；窄屏（<1100px）恢复整页滚动、单栏堆叠。
  - 左栏末尾固定一条**吸底操作栏** `.col-actions`（`position:sticky; bottom:0`）：主按钮「开始打标」、次按钮「停止」与动态提示 `#startHint`；提示为空时该行不占位。这样滚动浏览设置时启动按钮始终可见。
- 底部状态条：输出说明「标签将写入与图片同名的 .txt（UTF-8）」+ 安全提示「打标只使用已加载的模型，不会自动加载模型或额外占用显存」。

### 11.2 左栏区块（卡片式，可折叠）
1. **LM Studio 连接**
   - 服务地址 input（默认 `http://127.0.0.1:1234`）、API Key password input（带显示切换）；按钮「测试连接」「刷新模型」。
   - 状态行：显示 `✓ 已连接 · 12ms` 或错误信息 + hint（红/黄文字）。
   - 模型下拉：label 例 `qwen2.5-vl-7b-instruct ｜ vlm · Q4_K_M · 8.0K · 已加载`；按「已加载」优先排序（loaded 在前），非 vlm 标注 `⚠ 非视觉模型`；选中非 vlm 时显示警告「该模型不是视觉模型（vlm），无法读取图片。请选择类型为 vlm 的模型。」；模型为空时禁用开始按钮。
   - 小字提示：模型需在 LM Studio 中加载（或开启 JIT）；本工具不会自动加载模型。
2. **目标文件夹**
   - 只读路径 input + 「选择文件夹」按钮（打开目录浏览器弹窗）；支持粘贴路径后回车校验。
   - 目录浏览器弹窗：驱动器下拉/列表 + 快捷方式（桌面/文档/下载/图片）+ 面包屑/上级按钮 + 子目录列表（双击进入，单击选中）+ 「使用此文件夹」确认；输入框可手输路径跳转。
   - 选项：递归子文件夹 checkbox；扩展名多选 chips（jpg/jpeg/png/webp/bmp/gif）；数量上限 number（0=全部）；已存在 txt 处理 radio（跳过/覆盖）。
   - 「扫描图片」按钮 → 显示 `共 N 张图片`、警告（若有）、前 5 个文件名预览。
3. **提示词与输出**
   - 预设 select（来自 `/api/config.presets`，切换时填入对应 systemPrompt/userPrompt）。
   - systemPrompt textarea（3行）、userPrompt textarea（5行）。
   - 输出格式 select：纯标签 / 自然语言描述 / 标签+描述 / JSON / 自定义模板；选「自定义模板」时显示模板 input（默认 `{tags}`，占位说明 `{tags} {caption} {raw}`）。
   - 分隔符 input（默认 `, `）、前缀 input、后缀 input、标签上限 number（0=不限）、去重 checkbox、转小写 checkbox。
   - 「结构化 JSON 输出（推荐）」checkbox + 小字说明（部分模型不支持会自动回退）。
   - 温度 number（0-2，step 0.05）、max_tokens number。
4. **执行设置**
   - 并发数 number（1-4，默认1）、失败重试 number（0-5）、单图超时秒 number、单图大小上限 MB number、请求超时；缩放 checkbox「发送前缩放图片」+ 最长边 number + Pillow 可用性小字（来自 `/api/health`：`已启用（Pillow x.y）` 或 `不可用，将发送原图`）。
   - 主按钮「开始打标」；次按钮「停止」（运行中可用，二次确认）。二者位于左栏底部吸底操作栏 `.col-actions`，滚动浏览设置时始终可见。
5. **运行中**显示 `当前：xxx.png（12/50）`、进度条、计数、耗时与预计剩余；日志框（自动滚动开关、清空）；结果筛选按钮 全部/成功/失败/跳过 + 「重试失败」（把失败项 path 列表作为 `onlyFiles` 重新 POST /api/run）+ 「重试全部」（仅当前筛选失败）。
   - 结果表列：# / 文件（相对路径，tooltip 完整路径）/ 状态徽标 / 输出预览（单行，点击行看详情）/ 耗时。行点击弹详情：图片预览（`/api/image?path=`）+ 完整输出文本 + 复制按钮 + 错误详情。
   - 行数渲染上限 2000（超出提示「仅显示前 2000 条」）。

### 11.3 行为
- 初始化：`GET /api/config`（填充全部控件）→ `GET /api/models`（自动连接）→ `GET /api/health`（Pillow 状态）→ `GET /api/run/latest`（若有任务，展示结果；若运行中，自动接管 SSE）。若 `config.ui.lastFolder` 非空，自动执行一次扫描。
- 任何设置变更 → 防抖 500ms `PUT /api/config`（只发送 `{lmstudio,model,prompt,output,run,ui:{lastFolder,port,openBrowser}}`），失败 toast 不阻塞。
- 开始：校验模型/文件夹 → 若模型非 vlm 或未选择扩展名等给出提示；POST `/api/run` `{ folder, onlyFiles?, config: 当前完整配置 }` → 用返回 runId 开 `EventSource('/api/run/events?runId='+id)`；`snapshot` 全量渲染；`item-done` 增量更新；`log` 追加；`done` 收尾并关闭 ES。
- 停止：确认后 POST `/api/run/cancel`，等 done 事件；按钮状态在 preparing/running 时切到运行态（禁用开始、启用停止）。
- 网络错误：toast（右上角，3s 消失）+ 连接状态 pill 变灰；SSE error 时提示并尝试 `GET /api/run` 兜底刷新。
- 表格/日志上限 2000/500 行；大任务不卡顿。
- 所有 fetch 用统一 `api(method,path,body)` 封装，非 2xx 抛错并 toast。

### 11.4 视觉
暗色主题：背景 `#0f1117` 渐变，卡片 `#171a23`、边框 `#252a38`、主色 `#6ea8fe`/`#7c5cff`，成功 `#3fb950`、失败 `#f85149`、警告 `#d29922`；等宽字体用于路径/日志。中文优先 `"Microsoft YaHei","PingFang SC",system-ui,sans-serif`。按钮 hover/disabled 态、focus 可见、进度条渐变、滚动条细化、弹窗遮罩 blur。响应式：1100px 断点。
所有文字中文（`lang="zh-CN"`）。

## 12. 测试（`test/`，test-dev 实现）

### 12.1 `test/mock-lmstudio.js`
导出 `startMockLMStudio(overrides)` → `Promise<{ url, port, state, configure(patch), reset(), close(), getRequests(), requestCount }>`
（默认监听 `127.0.0.1` 随机端口；`state` 含：`models`、`failuresRemaining:0`、`failStatus:500`、`failMessage`、`delayMs:0`、`requireApiKey:false`、`modelNotLoaded:false`、`structuredUnsupported:false`、`requests:[]`。）
默认模型列表（2 个）：
- `mock-vlm-7b`：type `vlm`，state `loaded`，quantization `Q4_K_M`，arch `qwen2vl`，publisher `mock`，max_context_length 8192，loaded_context_length 4096
- `mock-llm-7b`：type `llm`，state `not-loaded`，quantization `Q4_K_M`
端点：
- `GET /api/v0/models` → `{ object:"list", data:[...] }`（原生格式；`modelNotLoaded` 不影响此端点）
- `GET /v1/models` → `{ object:"list", data:[{id,object:"model",owned_by:"mock"}] }`（`requireApiKey` 且 Authorization 不匹配 → 401）
- `POST /v1/chat/completions`：
  - `requireApiKey` 校验 → 401 `{error:{message:"Invalid API key provided."}}`
  - `delayMs` → 延迟（支持被请求中断）
  - `structuredUnsupported` 且 body 带 `response_format` → 400 `{error:{message:"response_format is not supported by this model"}}`
  - `failuresRemaining>0` → 减一，返回 `failStatus` 与 `{error:{message: failMessage || "mock transient failure"}}`
  - `modelNotLoaded` → 400 `{error:{message:"Model '<model>' is not loaded. Please load the model in LM Studio or enable JIT model loading."}}`
  - 请求 model 不在列表 → 404 `{error:{message:"Model '<model>' not found."}}`
  - 正常：解析 messages，提取 image_url data URL（记录 `bytesLen`、`imageHash=sha256(base64).slice(0,8)`、`hasImage`）；`structured = !!body.response_format`；返回内容：
    - structured：`JSON.stringify({ tags: ["mock_tag_a","mock_tag_b","mock_tag_c","img_"+hash,"bytes_"+bytesLen], caption: "A mock caption for "+hash+"." })`
    - 否则：`mock_tag_a, mock_tag_b, mock_tag_c, img_<hash>, bytes_<bytesLen>`
    - 响应体：`{ id:"chatcmpl-mock", object:"chat.completion", created, model, choices:[{index:0,message:{role:"assistant",content},finish_reason:"stop"}], usage:{prompt_tokens:100,completion_tokens:20,total_tokens:120} }`
  - 记录每次请求 `{ model, hasImage, structured, auth, bytesLen, hash, ts }`
- `POST /__mock/configure` body→合并 state（返回 `{ok:true}`）；`GET /__mock/state` → `{...state, requestCount}`；`GET /__mock/requests` → 请求数组。
- 运行时不打印日志（除非 `MOCK_DEBUG=1`）。

### 12.2 `test/fixtures.js`
`createFixtures(root)`：创建子目录并写文件（**纯 JS 生成真实大小 PNG**，zlib 可用；不要引入图片库）。
- 根目录：`a.png`、`b 中文 名称.png`、`c.png`、`h_existing.png` + `h_existing.txt`（内容 `OLD-CONTENT\n`）、`note.txt`、`readme.md`、`x.bmp`（后缀 bmp，可为任意字节；测试缩放开时用 `resize.enabled:false` 的用例规避）
- `sub/e.png`、`sub/f 子目录.png`
- `sub/deep/g.png`
返回 `{ root, images: [{path,relPath}], existingTxtPath, expectedTotal: <默认扩展名递归总数 9>, pngBytes }`（以实际实现计数为准，测试内自行计算断言）。
PNG 编码器放 `fixtures.js` 内（IHDR/IDAT/IEND，8bit RGB，尺寸随机 8-32px）。`createFixtures` 对已存在目录先清空。

### 12.3 `test/unit.js`
纯单元测试（node:assert，自定义简单 runner 统计 PASS/FAIL，失败退出码 1）。覆盖：
- `util.js`：naturalCompare、clamp、writeTextAtomic/writeJsonAtomic（临时目录）、mime 判定。
- `config.js`：默认值完整性、normalizeConfig（clamp/未知字段/扩展名过滤/baseUrl 规范化）、loadConfig 损坏文件容错、saveConfig 往返、PROMPT_PRESETS 结构。
- `tags.js`：JSON 提取（纯 JSON / 代码围栏 / 前后夹杂文字）、自由文本解析（前缀标签、逗号/顿号/分号、markdown 项目符号、caption 行）、去重/小写/maxTags、五种 output.mode 格式化、prefix/suffix、custom 模板、空标签抛错、previewText。
- `lmstudio.js`：normalizeBaseUrl 用例、classifyError（构造 error 对象/模拟 HTTP 错误 → kind/hint/retryable）。
- `discover.js`：临时目录扫描（递归/扩展名/limit/total/自然排序/无效目录抛错/txtPathForImage）。
- `dirs.js`：listDirectory 在临时目录返回子目录、parent、drives 非空、错误路径有 error。
- `image.js`：getImageMime 映射（不触发 Pillow 探测）。
- **不得发网络请求、不得依赖真实 LM Studio、不得启动服务**。

### 12.4 `test/e2e.js`
黑盒端到端（真实 HTTP + 本地 mock，**绝不连接 1234 真实服务**）。步骤：
1. 临时目录 `os.tmpdir()/tagger-e2e-<rand>`，`createFixtures`，`startMockLMStudio()`。
2. `require("../server.js").startTagger({ port:0, openBrowser:false, configPath:<temp>/config.json, config:{ lmstudio:{baseUrl: mock.url}, run:{ resize:{enabled:false} } }, logger: silent })`。
3. 断言清单（顺序执行，独立临时文件夹避免互相污染）：
   - `GET /api/health` → ok，node 版本；pillow 字段存在。
   - `GET /api/config` → 默认配置结构、presets 数组非空。
   - `PUT /api/config` → 修改 `model`/`output.separator` 等，读回一致；非法值被规范化（如 concurrency=99 → 4）。
   - `GET /api/models` → ok:true，包含 `mock-vlm-7b`（type vlm, vision true, state loaded），`mock-llm-7b`（vision false）。
   - `POST /api/test-connection`（坏端口 `http://127.0.0.1:1`）→ ok:false 且 error.hint 存在。
   - `GET /api/folders?path=<fixtures>` → dirs 含 `sub`，parent 正确；`GET /api/drives` 非空。
   - `GET /api/scan?path=<fixtures>&recursive=1&extensions=png,bmp` → total 正确。
   - **完整运行**：POST /api/run（model mock-vlm-7b、递归、ifExists skip、结构化 false、resize 关闭、extensions 默认）→ 订阅 SSE 至 `done`（60s 超时）；断言：status completed；total=9、okCount=8、skippedCount=1（h_existing.txt 存在）；每张图旁生成同名 txt；`h_existing.txt` 内容仍为 `OLD-CONTENT\n`；`note.txt`/`readme.md` 不被处理；子目录 txt 位置正确；txt 内容以 `mock_tag_a, mock_tag_b, mock_tag_c, img_` 开头且含 `bytes_`；mock `requestCount === 8`。
   - **结构化输出**：新文件夹 + `structured:true` → 断言 txt 为 `JSON.parse` 后含 tags 数组（含 `mock_tag_a`）。
   - **覆盖模式**：`ifExists:"overwrite"` 仅 `onlyFiles:[h_existing.png]` → h_existing.txt 被改写且不再等于 `OLD-CONTENT`。
   - **重试**：新建 2 张图文件夹，`configure({failuresRemaining:2})` → 运行后 ok（mock 请求数 = 2 + 2 重试成功，或按实现断言 okCount==2 且 requests 总数≥4）。
   - **致命错误中止**：`configure({modelNotLoaded:true})` + 10 张图文件夹 → 任务 `failed`，error.message 含「未加载」或「not loaded」，且失败/中止后不再有大量请求（requestCount ≤ 5）。
   - **取消**：`configure({delayMs:150})` + 5 张图 → 运行中 300ms 后 cancel → status cancelled，items 中 ok + failed/cancelled 情况合理、无 pending 无限挂起；恢复 `delayMs:0`。
   - **onlyFiles**：指定单文件运行 → 只有该文件生成 txt。
   - **API Key**：`configure({requireApiKey:true})`，配置 `lmstudio.apiKey:"secret"` → `/api/models` ok；改成错误 key → ok:false 且错误含 API Key/401 提示；恢复。
   - **SSE 事件**：完整运行中收集事件，断言出现 snapshot / item-done / log / done 四类；item-done 数量 == 扫描图片数。
   - **图片接口**：`GET /api/image?path=<已扫描图片>` → 200 且 content-type 为 image/*；未白名单路径 → 403。
4. 结束后 `close()` 所有服务、尽力清理临时目录，输出 PASS/FAIL 汇总，失败退出码 1。
5. 测试内所有时间等待用轮询 + 超时（避免 flaky）；总时长目标 < 40s。

### 12.5 package.json scripts
```json
{ "start": "node server.js",
  "test": "node test/unit.js && node test/e2e.js",
  "test:unit": "node test/unit.js",
  "test:e2e": "node test/e2e.js" }
```

## 13. 安全与边界

- 服务只绑定 `127.0.0.1`；图片接口有目录白名单；静态目录防路径穿越。
- 配置里的 API Key 只在本地保存，前端 password 输入。
- 不实现模型加载/卸载；不调用 lms CLI；不访问外网。
- 删除/覆盖行为仅限同名 `.txt`；覆盖模式只覆盖标签文件。
- 写入使用临时文件 + rename 原子替换，避免半截文件。
- Windows 文件名含中文/空格/超长路径需正常处理。

## 14. 交付物

- 可运行应用（双击 `启动打标器.bat` 打开浏览器 UI；双击 `停止打标器.bat` 停止）。
- `README.md`：功能、快速开始、LM Studio/Bionic 设置（启动 Local Server、加载 VLM、JIT 说明）、提示词技巧、输出格式、常见问题（卡巴斯基拦截 node/python 怎么办、模型未加载、连不上、显存提示）、测试说明（`npm test`，mock 不占显存）、目录结构。
- 全部测试通过（`node test/unit.js`、`node test/e2e.js`）。

---

## 15. 标签优化模式（Tag Optimize，独立于基础打标）

> 目标：在不破坏基础打标的前提下，新增一个**独立的「标签优化」模式**。对每张图片执行三步流水线：
> ① 模型看图生成自然语言提示词 → ② 将提示词与已有同名 `.txt` 对比 → ③ 结合两者生成更完善的标签并写回同名 `.txt`。

### 15.1 产品与交互

- 顶栏新增模式切换（分段按钮 / tab）：**基础打标**（默认）与 **标签优化**。两个模式共用「LM Studio 连接」「目标文件夹」「执行设置」，但设置区、提示词、输出策略与任务历史按模式独立。
- 基础模式保持现有行为不变。
- 优化模式流程：
  1. 读取图片同名 `.txt`（若存在且非空）作为参考；解析已有标签。
  2. **步骤 1 · 生成提示词**：VLM 看图 + `optimize.promptGen` 提示词，输出英文自然语言提示词。
  3. **步骤 2 · 对比已有 txt**：若存在非空已有 `.txt`，模型对比「生成的提示词」与「已有 txt」，输出 JSON 对比结果（`generatedTags` / `keepTags` / `missingTags` / `conflictTags` / `analysis`）；无已有 txt 或内容为空时跳过步骤 2。
  4. **步骤 3 · 融合生成标签**：VLM 再次看图，结合生成的提示词、已有 txt、已有标签与对比结果，输出最终标签，按 `optimize.output` 格式化并写回同名 `.txt`。
- 优化模式的写回与备份：
  - 始终以同名 `.txt` 为参考并写回同名 `.txt`；不使用 `run.ifExists` 的跳过/覆盖语义。
  - `optimize.onlyExisting=true` 时，没有非空已有 `.txt` 的图片记为 `skipped`；否则无已有 txt 时仅根据提示词生成标签（步骤 2 跳过），并在 `warning` 中说明。
  - `optimize.backupOriginal=true` 且存在非空已有 `.txt` 时，在覆盖前把**原始完整内容**备份到 `<txt>.bak`；若 `.bak` 已存在则不覆盖它（保留最初版本）。
- 运行面板：
  - 运行元信息显示模式（基础打标 / 标签优化）。
  - 优化模式显示当前阶段：`当前阶段：1/3 生成提示词` 等（来源 `run.current.stage` / `item-progress` 事件）。
  - 结果详情弹窗：最终输出（保留原「输出文本」区域）、步骤 1 生成提示词、步骤 2 对比分析、已有 txt、标签变化（新增/保留/移除）、备份路径。
  - 失败项可「重试失败」；重试沿用当前模式提交 `onlyFiles`。
- 模式切换与历史：
  - 前端使用 `localStorage` 记忆上次模式（不写入后端配置，保持 `ui` 配置结构不变）。
  - 空闲时切换模式：加载该模式最近一次任务（`GET /api/run/latest?mode=...`）；无则显示模式对应的空状态。
  - 有任务运行/提交中时禁用模式切换，避免跨模式操作混乱。
  - 刷新页面时先查 `GET /api/run/active`：有运行中任务则自动切到它的模式并接管 SSE；否则按 localStorage 模式加载最近任务。
- 优化卡片包含：
  - 三步流程说明。
  - 步骤 1/2/3 的 system/user 提示词 textarea（均可在界面修改并自动保存）；步骤 2/3 显示可用占位符说明；「恢复默认提示词」按钮；步骤 1 提供「沿用基础模式提示词」一键复制当前基础模式提示词（复制后两种模式仍相互独立）。
  - 输出设置：分隔符、前缀、后缀、标签数量上限、去重、转小写（映射 `optimize.output`）。
  - 选项：仅处理已有 `.txt` 的图片、改写前备份原 `.txt`、已有 txt 最大读取字符数。
  - 步骤 2/3 的提示词占位符：`{generated_prompt}`、`{existing_text}`、`{existing_tags}`、`{comparison}`。若用户提示词中一个占位符都没有，服务端自动把所有上下文附在末尾，保证自定义提示词仍然可用。
  - 基础卡片中的 `temperature` / `maxTokens` 移到共用「执行设置」卡片，两种模式都可使用；结构化开关仍只属于基础模式（优化模式内部自动请求 JSON 并支持回退）。

### 15.2 配置（`data/config.json` 新增 `optimize`，不改动已有字段）

```js
optimize: {
  onlyExisting: false,
  backupOriginal: true,
  maxExistingChars: 12000,        // 200..50000；限制送入模型的已有 txt 字符数
  promptGen: {
    systemPrompt: "...",          // 只输出英文提示词
    userPrompt: "..."
  },
  compare: {
    systemPrompt: "...",
    userPrompt: "...{generated_prompt}...{existing_text}...{existing_tags}..."
  },
  merge: {
    systemPrompt: "...",
    userPrompt: "...{generated_prompt}...{existing_text}...{existing_tags}...{comparison}..."
  },
  output: {
    separator: ", ",
    prefix: "",
    suffix: "",
    maxTags: 0,
    dedupe: true,
    lowercase: false
  }
}
```

- 只在 `DEFAULTS` / `normalizeConfig` 中**新增** `optimize`；`ui`、`run`、`prompt`、`output`、`lmstudio` 的默认值与结构保持不变。
- 优化输出固定为标签（等价于 `output.mode="tags"`），不使用基础模式的 `output.mode` / `customTemplate` / `run.structured`。
- `normalizeConfig` 对上述字段做默认值、布尔、字符串与数字 clamp（`maxExistingChars` 200..50000、`maxTags` 0..1000、`output` 规则同基础输出字段）。

### 15.3 `lib/optimize.js`（纯函数 + 读文件；便于单测）

导出：
- `STAGES = [{key:"generate",n:1,label:"生成提示词"},{key:"compare",n:2,label:"对比已有 txt"},{key:"merge",n:3,label:"融合生成标签"}]`
- `COMPARE_SCHEMA`：JSON Schema（`generatedTags`, `keepTags`, `missingTags`, `conflictTags`, `analysis`；全部 required，additionalProperties:false）。
- `fillTemplate(template, vars)`：替换 `{generated_prompt}` `{existing_text}` `{existing_tags}` `{comparison}`；若模板不含任何占位符，则把完整上下文块附在末尾。
- `buildGenerateMessages({ optimize, imageDataUrl })` / `buildCompareMessages({ optimize, generatedPrompt, existingText, existingTags })` / `buildMergeMessages({ optimize, generatedPrompt, existingText, existingTags, comparison, imageDataUrl })`：按 `optimize.promptGen/compare/merge` 构造 OpenAI messages；生成/融合带图（text 在前、image 在后），对比不带图。
- `readExistingText(txtPath, maxChars)` → `{ exists, text, fullText, rawLength, truncated, empty }`；ENOENT → `{exists:false,...}`；其他读取错误抛 `TaggerError`。
- `extractExistingTags(raw)` → 清洗后的标签数组（支持 JSON tags/caption、逗号/顿号/分号/换行、bullet、`tags:` 前缀；大小写不敏感去重）。
- `cleanGeneratedPrompt(raw)`：去代码围栏、常见 `Prompt:` 前缀与首尾空白。
- `parseComparison(raw)` → `{ parsed: boolean, comparison: {generatedTags, keepTags, missingTags, conflictTags, analysis} }`；JSON 解析失败时 `parsed:false`，`analysis` 存原文，供步骤 3 继续使用；兼容 snake_case 字段名。
- `computeTagDiff(existingTags, finalTags)` → `{added, kept, removed}`；按 `lowercase + 空白转下划线` 作为比较键。

### 15.4 LM Studio 客户端扩展

`client.chat({ ..., structured, schema, schemaName, signal, timeoutMs })`：
- `structured=true` 且未传 `schema`：保持现有 `image_tags`（`tags` + `caption`）结构不变。
- 传入 `schema`（对象）时：`response_format = { type:"json_schema", json_schema:{ name: schemaName || "custom", strict:true, schema } }`。
- `structured` 为 false 且无 `schema`：不发送 `response_format`。

### 15.5 任务引擎扩展（`lib/job.js`）

- `new RunManager({config, logger})` 不变。
- `startRun({ folder, onlyFiles=null, config=null, mode="basic" })`：
  - `mode` 仅允许 `"basic"` / `"optimize"`；非法值抛 `TaggerError` code `BAD_REQUEST`（HTTP 400）。
  - 全局同时只允许一个运行中任务（跨模式共享 BUSY 语义）。
  - 快照新增 `mode: "basic"|"optimize"`；`getLatestRun(mode=null)` 支持按模式取最近任务；记录 `lastRunByMode`。
- 优化模式逐图流程：
  1. 读已有同名 txt；不存在/为空且 `onlyExisting` → `skipped`（`warning` 说明原因，steps 全部 `skipped`）。不存在/为空且非 onlyExisting → warning + 步骤 2 跳过。
  2. 读取图片（与基础模式相同的 `readImageDataUrl`、resize、maxFileMB 逻辑；图片只读一次，步骤 1/3 复用 dataUrl）。
  3. 步骤 1：调用模型（非结构化，带图）；`cleanGeneratedPrompt` 后为空 → item 失败。
  4. 步骤 2：仅当已有非空 txt；结构化请求 `schema=COMPARE_SCHEMA, schemaName="tag_compare"`（不带图）；`parseComparison`；若模型不支持结构化，自动回退非结构化（同一阶段内不消耗重试次数，本次运行后续步骤不再请求结构化）；解析非 JSON 不失败，记 warning。
  5. 步骤 3：结构化请求默认 `image_tags` schema（带图）；`parseModelOutput` → `normalizeTags(optimize.output)` → 要求 tags 非空 → `formatOutput({output:{...optimize.output, mode:"tags"}})`；为空/失败则 item 失败。
  6. 先备份（若启用且已有非空 txt；`.bak` 已存在则保留原备份），再原子写入同名 `.txt`（末尾换行）；记录 `diff`、`backupPath`、steps、warning。
- 每一步都可重试（`run.retries`，退避同基础模式，可被取消打断）；失败错误信息带阶段前缀，如 `步骤 2（对比已有 txt）失败：...`；item.error 带 `stage` 与 `stageLabel`。
- 致命错误继续沿用基础模式：连续 3 次 fatal → 任务中止。取消逻辑复用现有 abort 机制。
- 步骤 1/2/3 的 `structured` 回退在本次运行内全局记忆（`run.optimizeStructuredFallback`），回退时记录 warn 日志。
- 完成日志示例：`完成：a.png（优化后 12 个标签，新增 3 / 保留 8 / 移除 1，1234ms）`。
- 无已有 txt 且非 onlyExisting：日志 `未找到可用已有 .txt，已跳过对比：a.png`。

**优化 item 字段**（在基础字段 `index/path/relPath/name/size/status/ms/error/warning/txtPath/tags/caption/text` 之上追加）：

```js
{
  generatedPrompt: string,           // 步骤 1 结果
  existingText: string,              // 已有 txt（送入模型的部分，可能截断）；无则 ""
  existingTags: string[],            // 从已有 txt 解析出的标签
  existingTxtPath: string|null,      // 同名 txt 路径（无论是否存在）
  comparison: {                      // 步骤 2 解析结果；跳过/未执行时 null
    generatedTags: string[],
    keepTags: string[],
    missingTags: string[],
    conflictTags: string[],
    analysis: string,
    parsed: boolean
  } | null,
  comparisonText: string,            // 步骤 2 原始输出；跳过时 ""
  diff: { added: string[], kept: string[], removed: string[] } | null,
  backupPath: string|null,           // 实际用于保留原稿的 .bak 路径
  steps: [                           // 固定 3 项，顺序同 STAGES
    {
      key: "generate"|"compare"|"merge",
      n: 1|2|3,
      label: string,
      status: "pending"|"running"|"ok"|"failed"|"skipped",
      ms: number|null,
      text: string,                  // generate=提示词；compare=对比原文；merge=最终格式化文本
      error: null | { message, code, hint }
    }
  ]
}
```

- 基础模式 item 不新增这些字段；`publicItem` 仅在优化模式下输出它们（避免改变基础契约）。
- 优化 item 的 `error` 允许额外带 `stage`（`generate|compare|merge`）与 `stageLabel`。
- 优化 item 的 `tags` 为最终标签数组，`text` 为最终格式化文本（不含末尾换行），`caption` 为步骤 3 解析到的 caption（可能为 ""）。

**SSE 事件**：
- 原有 `snapshot / state / item-start / item-done / log / done` 保持不变。
- 新增 `item-progress`（仅优化模式触发；基础模式不发送）：
```js
{
  kind: "item-progress",
  runId,
  index,
  stage: { key: "generate"|"compare"|"merge", n: 1|2|3, label, status: "running" },
  current: { index, relPath, stage: { key, n, label } }
}
```
  在每张图片的每个阶段开始时发送（步骤 2 被跳过时不发送）；`item-done` 的 `item.steps` 为最终状态。
- `run.current` 在优化模式下为 `{ index, relPath, stage:{key,n,label} }`；基础模式仍为 `{ index, relPath }`。

### 15.6 HTTP 服务扩展（`server.js`，保持旧接口兼容）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/run` | body `{ folder, onlyFiles?, config?, mode? }`；`mode` 缺省 `"basic"`，非法值 400 `BAD_REQUEST`；其余行为不变 |
| GET | `/api/run/latest?mode=basic\|optimize` | 返回该模式最近一次任务 `{run}`；无则 `{run:null}`；不带 `mode` 时行为与旧版一致（全局最近任务）；非法 mode → 400 |
| GET | `/api/run/active` | 返回当前运行中任务 `{run}` 或 `{run:null}`（新增） |

其余路由、SSE 端点、错误格式与静态资源规则不变。`GET /api/config` 的 `defaults` 会自动包含 `optimize`。

### 15.7 前端验收要点（`public/`）

- 顶栏模式切换可键盘聚焦，`aria-selected` 正确；两种模式设置面板互斥显示。
- 优化模式开始按钮文案「开始优化」；基础模式仍为「开始打标」。运行中/提交中模式切换禁用。
- 所有优化配置项能往返 `GET/PUT /api/config`，切换模式不丢另一模式设置。
- 优化任务运行中显示阶段与进度；完成后结果表、详情弹窗包含差分/步骤/已有 txt/备份信息。
- 刷新页面能恢复优化任务；无运行时按模式显示各自最近任务；另一模式历史不会串到当前模式。
- 不引入任何外部依赖/CDN；样式沿用现有暗色主题。
