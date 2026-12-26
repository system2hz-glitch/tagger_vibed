# Image Tagger

**English** | [简体中文](README.zh-CN.md)

> Batch-tag images using a **local LM Studio / Bionic vision-language model (VLM)**: pick a model and folder to automatically generate **matching `.txt`** tag files for every image.
> Also includes a standalone **✨ Tag Optimization mode**: the model inspects the image to write a detailed prompt, compares it with the existing `.txt`, and merges both into cleaner, more accurate tags.
> Fully local, zero third-party dependencies, no internet access required, and never auto-loads models (so it won't eat your VRAM unexpectedly).

> **Note:** This project is purely vibe-coded. Contributors: **DeepSeek**, **Qwen**, and **Gemini**.

---

## ✨ Features

- **Local models**: Connects to an already-loaded vision model via LM Studio's OpenAI-compatible API (default `http://127.0.0.1:1234`), with optional API key support.
- **Batch tagging**: Select a folder, recursively scan subdirectories, and filter image extensions (`jpg`/`jpeg`/`png`/`webp`/`bmp`/`gif`, optional `tif`).
- **Matching `.txt` files**: Writes tags to a same-named `.txt` next to each image (UTF-8, no BOM, trailing newline), with configurable **skip / overwrite** handling for existing files.
- **Tag Optimization mode (standalone)**: One-click toggle in the top bar between Basic Tagging (`基础打标`) and Tag Optimization (`标签优化`), kept independent from each other:
  1. **Generate prompt**: The VLM looks at the image and writes a detailed English prompt.
  2. **Compare with existing `.txt`**: Compares the generated prompt against the existing `.txt` to identify tags to keep, add, or remove/fix.
  3. **Merge & generate tags**: Combines the image, generated prompt, existing tags, and comparison analysis to produce refined tags and write them back to the matching `.txt`.
  - Existing `.txt` files are used as reference and updated in place; before the first overwrite, the original is automatically backed up to `<image>.txt.bak` (existing `.bak` files are never overwritten, preserving the very first version; can be disabled in the UI).
  - Images without an existing `.txt` are still processed by default (skipping step 2 and generating tags from the prompt alone); you can also check **only process images with existing `.txt`**.
  - Prompts for all three steps are customizable in the UI and auto-saved. Result details show the generated prompt, comparison analysis, original `.txt`, added/kept/removed tags, and backup path.
- **Customizable prompts**: Built-in presets (general tags, general caption, anime character, photography scene, natural-language description), plus full custom system/user prompts.
- **Output formats**: Tags only, natural-language caption, tags + caption, JSON, or custom template (`{tags}`, `{caption}`, `{raw}`), with separator, prefix/suffix, max tag count, deduplication, and lowercase options.
- **Live progress**: Server-Sent Events (SSE) push the progress bar, counters, current file, logs, and results table (filterable by success / failed / skipped), supporting stop, retry failed, and state recovery after page refresh.
- **Safety**: Listens only on `127.0.0.1`, never loads or unloads models, makes no external network requests, and tests run against a built-in mock server without using GPU memory.

*(Note: the web UI itself is currently in Chinese; Chinese labels are noted in parentheses below for easy reference.)*

## 🚀 Quick Start

1. Install **Node.js 18+** (20/24 recommended): <https://nodejs.org/>
2. **Double-click `启动打标器.bat`** (Start Tagger); your browser opens `http://127.0.0.1:7862` automatically (if occupied, the port increments by +1).
   - Or via command line: `npm start` or `node server.js`.
   - Silent background launch: double-click `start.bat` (logs go to `server.log`).
   - Stop the server: double-click `停止打标器.bat` (Stop Tagger), or run `node stop.js` (cancels any running job before exiting).
3. In LM Studio (or its local reskin **Bionic**):
   - Open **Developer → Local Server** and click **Start Server** (default port `1234`).
   - Load a **vision model (`type = vlm`)** first, such as Qwen2.5-VL / Qwen3-VL / LLaVA / Gemma-3 multimodal models.
   - Or enable **Just-In-Time model loading** in LM Studio settings; otherwise requests fail when no model is loaded.
   - Note: this app **never** loads models on your behalf, to avoid occupying VRAM you may be using elsewhere.
4. Back in the web UI: enter the server URL → click **Refresh Models** (`刷新模型`) → pick a `vlm` model → select the target folder → (optional) scan images → click **Start Tagging** (`开始打标`).
5. Want to refine existing tags? Click **✨ Tag Optimization** (`✨ 标签优化`) in the top bar, review the three-step prompts and write-back options, and click **Start Optimization** (`开始优化`).

## 🖼️ Workflow

1. **Connect**: Defaults to `http://127.0.0.1:1234`. Click **Refresh Models** (`刷新模型`) to display the model list and connection latency.
   - Models are labeled `vlm` or `⚠ 非视觉模型` (non-vision model). Only `vlm` models can read images; text-only LLMs will fail when called.
2. **Target folder**: Click **Select Folder** (`选择文件夹`) to browse drives, Desktop/Documents/Downloads/Pictures shortcuts, or enter a path manually. Configure recursive scanning, extensions, count limit, and existing-`.txt` behavior.
3. **Prompt & output**: Pick a preset or customize. Suggested Danbooru-style prompt: `15-30 comma-separated lowercase English tags, underscores for multi-word tags`.
4. **Execution settings**: Concurrency (`1–4`; `1` is recommended for local models), retry count, per-image timeout (default `180s`, as the first inference can be slow), and max image size.
5. **Start tagging**: Monitor live progress and results; use **Retry Failed** (`重试失败`) for failed items.
6. Tag files are written right beside each image, e.g., `D:\dataset\cat.png` → `D:\dataset\cat.txt`.

### ✨ Using Tag Optimization Mode

1. Switch to **✨ Tag Optimization** (`✨ 标签优化`) in the top bar (cannot switch while a job is running; mode selection is saved in browser local storage).
2. Shares **LM Studio connection**, **Target folder**, and **Execution settings**. Basic-mode-only prompt/output cards and skip/overwrite options are hidden.
3. In the **Tag Optimization** card, customize the three-step prompts, separator/max tags/dedupe/lowercase, and:
   - **Reuse basic mode prompt** (`沿用基础模式提示词`): One-click copies your tuned basic-mode prompt into step 1 (both modes remain independent afterwards).
   - **Only process images with existing `.txt`** (`仅处理已有 .txt 的图片`): Images without a non-empty matching `.txt` are marked skipped.
   - **Back up original `.txt` before overwrite** (`改写前备份原 .txt`): Enabled by default. Saves the full original as `<image>.txt.bak` before overwriting; existing `.bak` files are preserved untouched.
   - **Max characters read from existing `.txt`** (`已有 txt 最大读取字符数`): Defaults to `12000`; limits only what is sent to the model, while the backup always stores the full original.
4. Click **Start Optimization** (`开始优化`). The right panel tracks `1/3 生成提示词 → 2/3 对比已有 txt → 3/3 融合生成标签` (generate prompt → compare existing `.txt` → merge tags).
5. Click any result row after completion to inspect the final tags, generated prompt, comparison analysis, original `.txt`, tag diff (added / kept / removed), and backup path.
6. Pipeline details:
   - All three steps reuse the same loaded VLM; step 2 sends text only (no image). If the model does not support structured JSON output, it automatically falls back to plain-text parsing without failing the job.
   - If the comparison output is not valid JSON, the raw text is forwarded to step 3 with a notice in the result details.
   - When an image has no `.txt` or an empty `.txt`, step 2 is skipped automatically (running only generate prompt → merge tags), noted in logs and details.
   - If step 1 fails, no file is written. If step 3, backup, or file write fails, the original `.txt` is left untouched.
   - Every step supports retries and cancellation; 3 consecutive fatal errors (connection / auth / model-not-loaded) abort the job.

> Tip: Optimization mode normally makes **2–3 model calls per image** (3 with an existing `.txt`, 2 without), so it is slower than basic tagging. Test on a small folder first before running large batches. Make sure a VLM is already loaded in LM Studio.

### Output Examples

- Tags only: `1girl, black_hair, blue_eyes, smile, school_uniform, classroom, depth_of_field`
- Natural-language caption: `A girl with long black hair and blue eyes smiles in a sunlit classroom, anime style.`
- JSON: `{ "tags": ["1girl", "black_hair"], "caption": "..." }` (2-space indented)
- Custom template: replaces `{tags}`, `{caption}`, and `{raw}` with your format.

## ⚙️ Configuration & Data

- Runtime settings are stored in `data/config.json` (auto-created on first launch; changes in the UI auto-save).
- Top-level keys: `lmstudio.baseUrl`, `lmstudio.apiKey`, `model`, `prompt.*`, `output.*`, `optimize.*`, `run.*`, `ui.lastFolder`.
- `optimize.*` holds Tag Optimization settings: `onlyExisting`, `backupOriginal`, `maxExistingChars`, `promptGen.*`, `compare.*`, `merge.*`, `output.{separator,prefix,suffix,maxTags,dedupe,lowercase}`. Basic-mode `prompt`/`output`/`run` keys remain unchanged.
- Reset to defaults: delete `data/config.json` and restart.
- Port: defaults to `7862` (`ui.port`) and auto-increments if occupied; override with `PORT=7863`.
- Set `TAGGER_NO_OPEN=1` to skip auto-opening the browser on startup.
- While running, `data/server.pid` records the PID and URL. `node stop.js` / `停止打标器.bat` uses it to stop cleanly (calls `/api/run/cancel`, terminates the process, then removes the PID file).

### Image Resizing (Optional, Recommended)

- Large images (e.g., 4000px+ phone photos) slow down inference and may exceed VRAM/context limits. Enabling **Resize before sending** (`发送前缩放图片`) uses **system Python + Pillow** to downscale the longest edge to `1280px` before sending.
- Automatically enabled with version info when Python + Pillow is detected; **falls back gracefully to sending the original image** if unavailable.
- Specify a custom Python binary with `TAGGER_PYTHON=C:\path\to\python.exe`. Install Pillow with `pip install pillow`.
- Fewer image tokens mean faster inference and lower VRAM usage.

## ❓ FAQ

**1. "Refresh Models" fails with cannot connect / `ECONNREFUSED`**
- Start LM Studio / Bionic Local Server: **Developer → Local Server → Start Server**.
- If not running on port `1234`, update the URL (e.g., `http://127.0.0.1:1235`).
- Check if security software is blocking it (see #3).

**2. Error: "Model is not loaded"**
- Load the selected vision model in LM Studio, or enable **Just-In-Time model loading**.
- To protect your VRAM, this app **never loads models automatically**.

**3. Antivirus / Kaspersky blocking Node or Python subprocesses**
- Symptoms: double-clicking `.bat` does nothing, `spawn EPERM` in logs, or image resizing fails.
- Fix: add `node.exe`, the project folder, and (if resizing) `python.exe` to your antivirus trusted apps / exclusions, or temporarily pause protection.
- This app only reads/writes your chosen folder and local config; it does not access the internet or install background services.

**4. Error: "Not a vision model" / HTTP 400**
- Pick a model with `type: vlm`; text-only LLMs cannot process images.
- If a model lacks structured JSON output support, plain-text fallback runs automatically.

**5. Tagging is slow / timing out**
- First inference loads weights into VRAM and is naturally slower; try increasing the per-image timeout.
- Lower concurrency to `1`, enable image resizing, or pick a smaller VLM.
- If another GPU workload is running concurrently, inference slows significantly or may fail—pause other GPU jobs while tagging.

**6. Non-ASCII filenames / spaces in paths**
- Fully supported; `.txt` files keep the exact image basename in the same folder.

**7. How do I rerun only failed items?**
- Filter the results panel to **Failed** (`失败`) → click **Retry Failed** (`重试失败`).

**8. Will it overwrite existing `.txt` files?**
- Basic mode defaults to **skip existing**. Switch to **overwrite** to re-tag.
- Tag Optimization mode always reads existing `.txt` files and writes optimized tags back; by default it backs up the original to `.txt.bak` first (preserving the earliest `.bak`). Uncheck backup in optimization settings to disable it.

**8.1 Why is there no "skip existing" option in Tag Optimization mode?**
- Because existing `.txt` files are the input to optimization: they are read, compared, and rewritten. Images without `.txt` skip comparison and generate from the prompt by default; check **only process images with existing `.txt`** to skip them instead.

**8.2 Why did optimization produce fewer tags / remove some existing tags?**
- Steps 2 and 3 prune contradictory, duplicate, or vague tags as part of optimization. Check the **Removed** (`移除`) list in result details and your `.txt.bak` backup; adjust step 3's prompt and retry if desired.

**9. Port `7862` is already in use**
- Automatically advances to the next available port (up to +20) and prints the actual URL in the console.

**10. Data privacy**
- All requests stay on your local LM Studio server. Image paths and tags are only read/written locally; nothing is sent to external servers.

## 🧪 Tests (No VRAM, No Real Model Needed)

```bash
npm test                # Unit tests + end-to-end tests
node test/unit.js       # Unit tests only (pure functions / temp dirs, no network)
node test/e2e.js        # End-to-end tests (real HTTP server + built-in mock LM Studio)
```

- Tests use `test/mock-lmstudio.js` on a random port to mock `/api/v0/models`, `/v1/models`, and `/v1/chat/completions`. They **never connect to `127.0.0.1:1234`**, never load a real model, and consume zero VRAM.
- Coverage includes: config normalization, tag parsing, all 5 output formats, scanning & sorting, directory browsing, LM error classification, model listing, connection errors, full tagging (including Unicode filenames, spaces, subdirs, skip existing), structured output, overwrite, retries, fatal-error abort, cancellation, `onlyFiles`, API key, SSE events, image endpoint allowlist, plus Tag Optimization mode (config normalization, 3-step pipeline, prompt placeholders, existing `.txt` parsing/truncation, backups & only-existing mode, raw comparison fallback, structured output fallback, retries, fatal abort, cancel, SSE stage events, per-mode history).

## 📁 Directory Structure

```
tagger/
├─ server.js            # HTTP server + routes + SSE + static UI (entry point)
├─ stop.js              # Graceful stop (reads data/server.pid → cancel job → kill process)
├─ lib/
│  ├─ config.js         # Default config, normalization, and prompt presets
│  ├─ lmstudio.js       # LM Studio API client and error classification
│  ├─ discover.js       # Image discovery / scanning
│  ├─ job.js            # Batch job engine (concurrency / retry / cancel / SSE)
│  ├─ tags.js           # Model output parsing and formatting
│  ├─ optimize.js       # Tag optimization: 3-step prompts, diffing, existing .txt reader
│  ├─ image.js          # Image loading + optional Pillow resizing
│  ├─ dirs.js           # Directory browser backend
│  ├─ util.js           # Utilities (atomic writes, etc.)
│  └─ errors.js         # Error types
├─ public/              # Frontend UI (index.html / style.css / app.js)
├─ test/                # Mock LM Studio + unit & E2E tests
├─ data/config.json     # Runtime config (auto-generated)
├─ data/server.pid      # Runtime PID file (auto-generated, deleted on stop)
├─ 启动打标器.bat       # Double-click launcher (keeps console window with logs)
├─ start.bat            # Silent background launcher (logs to server.log)
├─ 停止打标器.bat       # Double-click stop script
├─ README.md            # English README (default)
└─ README.zh-CN.md      # Simplified Chinese README
```

## 🔒 Security & Boundaries

- Server binds only to `127.0.0.1` (not exposed to LAN).
- `/api/image` only serves files inside **folders you have browsed or scanned**.
- Does not load/unload models, does not call the `lms` CLI, does not access the internet, and collects no telemetry.
- Only creates/overwrites matching `.txt` files next to images (using atomic writes to prevent partial files).
- Tag Optimization mode optionally backs up original `.txt` files to `<image>.txt.bak` before overwriting; images and other files are never modified.
- If a custom prompt yields empty output, the item is recorded as failed instead of writing an empty file.

---

**License:** MIT. For local personal use.
