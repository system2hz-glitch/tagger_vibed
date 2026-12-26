/* ============================================================================
 * 图片打标器 — 前端逻辑（原生 JavaScript，零依赖、无外网请求）
 *
 * 结构：
 *   1. 常量 / 默认配置
 *   2. 全局状态
 *   3. DOM 引用
 *   4. 通用工具（格式化 / toast / 复制 / 弹窗）
 *   5. api() 统一封装
 *   6. 配置：应用 / 收集 / 防抖保存
 *   7. 连接与模型
 *   8. 文件夹选择与扫描
 *   9. 目录浏览器弹窗
 *  10. 运行面板：渲染 / 结果表 / 日志 / 详情弹窗
 *  11. SSE 实时进度与兜底轮询
 *  12. 开始 / 停止 / 重试
 *  13. 事件绑定与初始化
 * ========================================================================== */
(function () {
  'use strict';

  /* ========================== 1. 常量 / 默认配置 ========================== */

  var API = {
    health: '/api/health',
    config: '/api/config',
    models: '/api/models',
    testConnection: '/api/test-connection',
    folders: '/api/folders',
    drives: '/api/drives',
    scan: '/api/scan',
    run: '/api/run',
    runCancel: '/api/run/cancel',
    runLatest: '/api/run/latest',
    runActive: '/api/run/active',
    runEvents: '/api/run/events',
    image: '/api/image'
  };

  var MAX_LOG_LINES = 500;      // 日志最多渲染 500 行
  var MAX_TABLE_ROWS = 2000;    // 结果表最多渲染 2000 行
  var MAX_RUN_ITEMS = 5000;     // 与后端一致：单次任务最多保留 5000 条明细
  var SAVE_DEBOUNCE_MS = 500;   // 配置防抖保存
  var TOAST_MS = 3000;          // toast 默认展示时长
  var TERMINAL_STATUS = ['completed', 'failed', 'cancelled'];
  var ACTIVE_STATUS = ['preparing', 'running'];
  var MODE_STORAGE_KEY = 'tagger.mode';
  var MODE_LABELS = { basic: '基础打标', optimize: '标签优化' };
  var OPTIMIZE_STAGES = [
    { n: 1, key: 'generate', label: '生成提示词' },
    { n: 2, key: 'compare', label: '对比已有 txt' },
    { n: 3, key: 'merge', label: '融合生成标签' }
  ];

  var FALLBACK_CONFIG = {
    lmstudio: {
      baseUrl: 'http://127.0.0.1:1234',
      apiKey: ''
    },
    model: '',
    prompt: {
      preset: 'tags',
      systemPrompt: 'You are a precise image tagger for AI art training datasets. Output ONLY the requested format, without explanations or markdown fences.',
      userPrompt: 'Analyze this image. Output 15-30 comma-separated English tags describing: subject/character, hair, eyes, expression, clothing, pose, background/scene, art style, quality. Tags must be lowercase English words; use underscores for multi-word tags (danbooru-style). Output only the comma-separated tags.'
    },
    output: {
      mode: 'tags',
      separator: ', ',
      prefix: '',
      suffix: '',
      customTemplate: '{tags}',
      maxTags: 0,
      dedupe: true,
      lowercase: false
    },
    optimize: {
      onlyExisting: false,
      backupOriginal: true,
      lockTags: false,
      maxExistingChars: 12000,
      promptGen: {
        systemPrompt: 'You are an expert AI image prompt writer and visual analyst. Describe only what is visible in the image. Output ONLY the prompt text, without explanations, markdown fences, or extra commentary.',
        userPrompt: '请仔细观察这张图片，并用英文写一段可直接用于 AI 文生图的详细提示词（prompt）。\n' +
          '要求：\n' +
          '1. 只描写图片中确实可见的内容，不确定或未出现的内容不要写。\n' +
          '2. 使用通俗易懂的常见英文词汇，避免空泛的形容词和主观评价。\n' +
          '3. 尽量覆盖：画面主体与人物数量、角色外貌（发型/发色/瞳色/体型等）、服装与配饰、动作姿势与神态、手持或携带的物件、背景环境与特效/文字、画面风格与构图；若为多人，写清位置关系与互动动作；若包含成人内容，如实描写。\n' +
          '4. 输出一段连贯的英文自然语言提示词，不要标题、列表、编号或解释。\n' +
          'Output only the English prompt.'
      },
      compare: {
        systemPrompt: 'You are a meticulous dataset tag reviewer. Compare a generated image prompt with existing tags. Output ONLY valid JSON matching the required format, without markdown fences or explanations.',
        userPrompt: '下面给出同一张图片的「模型生成的提示词」和「已有 txt 标签」。请逐项对比两者，找出已有标签中应保留、应新增、应删除或修正的内容，供后续融合标签使用。\n\n' +
          '模型生成的提示词：\n{generated_prompt}\n\n' +
          '已有 txt 原始内容：\n{existing_text}\n\n' +
          '已有标签（解析后）：\n{existing_tags}\n\n' +
          '对比要求：\n' +
          '- generatedTags：从提示词中提炼出的、画面中确实存在的英文标签（小写，多词用下划线）。\n' +
          '- keepTags：已有标签中与提示词/图片一致、应当保留的标签。\n' +
          '- missingTags：提示词中有、但已有标签缺失、建议新增的标签。\n' +
          '- conflictTags：已有标签中与提示词矛盾、重复、含义空泛或明显错误的标签，建议删除或修正。\n' +
          '- analysis：用中文简要说明对比结论与融合时需要注意的细节（如多人位置、成人内容、文字/特效、物件）。\n\n' +
          '只输出如下格式的 JSON 对象，不要 markdown 代码块或额外解释：\n' +
          '{"generatedTags":["..."],"keepTags":["..."],"missingTags":["..."],"conflictTags":["..."],"analysis":"..."}'
      },
      merge: {
        systemPrompt: 'You are a meticulous image tagger for AI art training datasets. Merge a generated image prompt and existing tags into a complete, accurate tag list. Output ONLY the requested format, without explanations or markdown fences.',
        userPrompt: '请为这张图片生成最终优化后的标签（tag）。你需要综合以下信息：\n\n' +
          'A. 模型根据图片生成的提示词：\n{generated_prompt}\n\n' +
          'B. 已有 txt 原始内容：\n{existing_text}\n\n' +
          'C. 已有标签（解析后）：\n{existing_tags}\n\n' +
          'D. 对比分析结果：\n{comparison}\n\n' +
          '融合要求：\n' +
          '1. 以图片真实内容为准，保留已有标签中正确、具体、有效的标签；不要因为已有标签存在就盲目保留。\n' +
          '2. 把提示词中有、但已有标签缺失的细节补成标签；删除与图片/提示词矛盾、重复或空泛的标签。\n' +
          '3. 合并同义标签；标签使用简洁的英文小写形式，多词用下划线连接（danbooru 风格），避免长句。\n' +
          '4. 覆盖主体/角色、外貌、服装、动作神态、物件、背景/特效/文字、风格/构图，以及实际出现的成人内容；多人时体现位置关系与互动。\n' +
          '5. 只输出最终标签；使用 JSON 时格式为 {"tags":["..."],"caption":"..."}，否则输出逗号分隔的标签列表。不要解释、不要 markdown 代码块。'
      },
      output: {
        separator: ', ',
        prefix: '',
        suffix: '',
        maxTags: 0,
        dedupe: true,
        lowercase: false
      }
    },
    run: {
      recursive: true,
      extensions: ['jpg', 'jpeg', 'png', 'webp', 'bmp', 'gif'],
      ifExists: 'skip',
      lockTags: false,
      lockTagsBackup: true,
      limit: 0,
      concurrency: 1,
      retries: 2,
      timeoutSec: 180,
      temperature: 0.2,
      maxTokens: 512,
      maxFileMB: 25,
      structured: false,
      resize: { enabled: true, maxSide: 1280, quality: 85 }
    },
    ui: { lastFolder: '', port: 7862, openBrowser: true }
  };

  // 仅当 /api/config 没有返回 presets 时兜底使用（正常由服务端提供）
  var FALLBACK_PRESETS = [
    {
      id: 'tags',
      name: '通用标签（逗号分隔）',
      systemPrompt: FALLBACK_CONFIG.prompt.systemPrompt,
      userPrompt: FALLBACK_CONFIG.prompt.userPrompt
    },
    {
      id: 'general',
      name: '通用标签',
      systemPrompt: 'You are a helpful vision model that tags images for AI training datasets.',
      userPrompt: 'Describe this image with 10-20 comma-separated English tags covering subject, scene, style and quality. Output only the tags.'
    },
    {
      id: 'anime',
      name: '动漫角色',
      systemPrompt: 'You are an expert in anime artwork tagging (danbooru-style). Output only the tags.',
      userPrompt: 'Tag this anime image with 15-30 danbooru-style English tags: character features, hair, eyes, expression, clothing, pose, scene, art style. Use underscores for multi-word tags. Output only the comma-separated tags.'
    },
    {
      id: 'photo',
      name: '摄影场景',
      systemPrompt: 'You are a photography metadata expert. Output only keywords.',
      userPrompt: 'Describe this photograph with comma-separated English keywords: subject, environment, lighting, composition, camera style, mood. Output only the keywords.'
    },
    {
      id: 'caption',
      name: '自然语言描述',
      systemPrompt: 'You are a precise image captioner for AI training datasets. Output only the caption.',
      userPrompt: 'Write one or two natural English sentences that describe the image in detail. Output only the caption text, without quotes or markdown.'
    }
  ];

  /* ============================== 2. 全局状态 ============================== */

  var state = {
    ready: false,          // 配置已应用，允许保存
    applying: false,       // 正在把配置写入表单（期间不保存）
    config: null,
    defaults: null,
    presets: [],
    models: [],
    modelsSource: '',
    health: null,
    saveTimer: null,
    saveSeq: 0,

    running: false,
    starting: false,
    scanning: false,
    cancelRequested: false,
    mode: 'basic',         // 当前模式：basic | optimize

    run: null,             // 最新任务快照
    runId: '',
    items: [],             // 任务条目（按 index 排序）
    filter: 'all',

    logs: [],
    rowById: new Map(),
    renderedIndexes: [],

    es: null,              // EventSource
    pollTimer: null,
    tickTimer: null,
    closeTimer: null,
    sseErrorShown: false,
    logTrimmed: false,

    detailItem: null,
    folderBrowser: {
      path: '',
      parent: null,
      selected: null,
      loading: false,
      error: null,
      drives: []
    }
  };

  /* ============================== 3. DOM 引用 ============================== */

  var el = {};

  var DOM_IDS = [
    'connPill', 'connDot', 'connText', 'btnHelp', 'helpPanel', 'settings',
    'modeSwitch', 'modeTabBasic', 'modeTabOptimize',
    'helpStep4Basic', 'helpStep4Optimize', 'helpModeNote',
    'baseUrl', 'apiKey', 'btnToggleKey', 'btnTestConn', 'btnRefreshModels',
    'connStatus', 'modelSelect', 'modelWarn',
    'folderInput', 'btnBrowseFolder', 'btnScan', 'scanSummary', 'scanResult',
    'recursive', 'limit', 'extChips', 'ifExistsRow', 'lockTagsRow', 'lockTags', 'lockTagsBackup', 'optimizeTxtNote',
    'presetSelect', 'outputMode', 'customTemplateRow', 'customTemplate',
    'systemPrompt', 'userPrompt', 'separator', 'prefix', 'suffix',
    'maxTags', 'temperature', 'maxTokens', 'dedupe', 'lowercase', 'structured',
    'basicPromptCard', 'optimizeCard', 'btnOptResetPrompts', 'btnOptCopyBasicPrompt',
    'optGenSystem', 'optGenUser', 'optCompareSystem', 'optCompareUser',
    'optMergeSystem', 'optMergeUser',
    'optSeparator', 'optPrefix', 'optSuffix', 'optMaxTags', 'optDedupe', 'optLowercase',
    'optOnlyExisting', 'optLockTags', 'optBackupOriginal', 'optMaxExistingChars',
    'concurrency', 'retries', 'maxFileMB', 'timeoutSec',
    'resizeEnabled', 'resizeMaxSide', 'resizeQuality', 'pillowInfo',
    'btnStart', 'btnStop', 'startHint',
    'runStatusPill', 'runEmpty', 'runEmptyIcon', 'runEmptyText', 'runEmptyHint',
    'runPanel', 'runMode', 'runFolder', 'runModel',
    'runStarted', 'runId', 'currentFile', 'currentIndex',
    'stageLine', 'stageText', 'stageDots',
    'progressWrap', 'progressFill', 'progressPct', 'countersText', 'timingText',
    'runError', 'logAutoScroll', 'btnClearLog', 'logBox', 'filters',
    'btnRetryFailed', 'btnRetryAll', 'tableInfo', 'resultBody', 'tableEmpty',
    'folderModal', 'folderModalTitle', 'brUp', 'brPath', 'brGo', 'brCrumbs',
    'brDrives', 'brShortcuts', 'brDirs', 'brDirCount', 'brStatus', 'brSelected',
    'btnBrUse', 'btnBrCancel',
    'detailModal', 'detailTitle', 'detailImg', 'detailImgFallback', 'detailMeta',
    'detailError', 'btnCopyText', 'btnCopyPath', 'detailText', 'detailTextLabel', 'detailWarn',
    'detailOptimize', 'detailLocked', 'footerNote', 'footerSafety', 'toasts'
  ];

  function cacheDom() {
    DOM_IDS.forEach(function (id) {
      el[id] = document.getElementById(id);
      if (!el[id]) console.warn('[图片打标器] 缺少 DOM 元素 #' + id);
    });
    el.ifExistsRadios = Array.prototype.slice.call(document.querySelectorAll('input[name="ifExists"]'));
    el.extInputs = Array.prototype.slice.call(document.querySelectorAll('#extChips input[data-ext]'));
    el.filterButtons = Array.prototype.slice.call(document.querySelectorAll('#filters .filter-btn'));
    el.modeTabs = [el.modeTabBasic, el.modeTabOptimize].filter(Boolean);
    el.modePanels = Array.prototype.slice.call(document.querySelectorAll('[data-mode-panel]'));
  }

  /* ============================== 4. 通用工具 ============================== */

  function make(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function numOr(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    var number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  }

  function numVal(input, fallback) {
    if (!input) return fallback;
    return numOr(input.value, fallback);
  }

  function parseDate(value) {
    if (value === null || value === undefined || value === '') return NaN;
    if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
    var parsed = Date.parse(String(value));
    return Number.isFinite(parsed) ? parsed : NaN;
  }

  function pad2(number) {
    return number < 10 ? '0' + number : String(number);
  }

  function fmtClock(value) {
    var timestamp = parseDate(value);
    if (!Number.isFinite(timestamp)) return '';
    var date = new Date(timestamp);
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }

  function fmtDateTime(value) {
    var timestamp = parseDate(value);
    if (!Number.isFinite(timestamp)) return '';
    var date = new Date(timestamp);
    return pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' + fmtClock(timestamp);
  }

  function fmtMs(ms) {
    if (ms === null || ms === undefined || ms === '') return '—';
    var value = Number(ms);
    if (!Number.isFinite(value)) return '—';
    if (value < 1000) return Math.max(0, Math.round(value)) + ' ms';
    if (value < 60000) return (value / 1000).toFixed(value < 10000 ? 1 : 0) + ' s';
    var seconds = Math.round(value / 1000);
    return Math.floor(seconds / 60) + ' 分 ' + (seconds % 60) + ' 秒';
  }

  function fmtDur(ms) {
    var value = Number(ms);
    if (!Number.isFinite(value) || value < 0) return '—';
    var total = Math.round(value / 1000);
    if (total < 60) return total + ' 秒';
    var minutes = Math.floor(total / 60);
    var seconds = total % 60;
    if (minutes < 60) return minutes + ' 分 ' + seconds + ' 秒';
    var hours = Math.floor(minutes / 60);
    return hours + ' 小时 ' + (minutes % 60) + ' 分';
  }

  function previewText(text, limit) {
    if (text === null || text === undefined) return '';
    var max = limit || 120;
    var single = String(text).replace(/\s+/g, ' ').trim();
    if (single.length > max) return single.slice(0, max) + '…';
    return single;
  }

  function basename(path) {
    if (!path) return '';
    var parts = String(path).split(/[\\/]+/);
    return parts[parts.length - 1] || String(path);
  }

  function isTerminal(status) {
    return TERMINAL_STATUS.indexOf(status) >= 0;
  }

  function isActiveStatus(status) {
    return ACTIVE_STATUS.indexOf(status) >= 0;
  }

  function normalizeMode(mode) {
    return mode === 'optimize' ? 'optimize' : 'basic';
  }

  function normalizeRunMode(mode, fallback) {
    if (mode === 'optimize' || mode === 'basic') return mode;
    return normalizeMode(fallback);
  }

  function modeLabel(mode) {
    return MODE_LABELS[normalizeMode(mode)] || MODE_LABELS.basic;
  }

  function runMatchesMode(run, target) {
    if (!run || typeof run !== 'object') return false;
    var mode = (run.mode === 'optimize' || run.mode === 'basic') ? run.mode : 'basic';
    return mode === normalizeMode(target);
  }

  function readStoredMode() {
    try {
      var value = window.localStorage.getItem(MODE_STORAGE_KEY);
      return value === 'optimize' ? 'optimize' : 'basic';
    } catch (err) {
      return 'basic';
    }
  }

  function writeStoredMode(mode) {
    try {
      window.localStorage.setItem(MODE_STORAGE_KEY, normalizeMode(mode));
    } catch (err) {
      /* localStorage 不可用（隐私模式 / 被禁用）时忽略，仅本次会话生效 */
    }
  }

  function byIndex(a, b) {
    return numOr(a && a.index, 0) - numOr(b && b.index, 0);
  }

  function itemStatusText(status) {
    var map = { ok: '成功', failed: '失败', skipped: '跳过', running: '处理中', pending: '等待' };
    return map[status] || status || '未知';
  }

  function itemBadgeClass(status) {
    var map = { ok: 'badge-ok', failed: 'badge-err', skipped: 'badge-warn', running: 'badge-run', pending: 'badge-idle' };
    return map[status] || 'badge-idle';
  }

  function normalizeLogLevel(level) {
    var value = String(level || 'info').toLowerCase();
    if (value === 'warn' || value === 'error' || value === 'success') return value;
    return 'info';
  }

  function sourceLabel(source) {
    if (source === 'native') return 'LM Studio 原生 API';
    if (source === 'openai') return 'OpenAI 兼容 API';
    return '';
  }

  function toast(message, type, duration) {
    var box = el.toasts;
    if (!box) return;
    var kind = type || 'info';
    var icon = kind === 'ok' ? '✓' : (kind === 'err' ? '✕' : (kind === 'warn' ? '!' : 'i'));
    var node = make('div', 'toast toast-' + kind);
    node.appendChild(make('span', 'toast-icon', icon));
    node.appendChild(make('span', 'toast-msg', message === null || message === undefined ? '' : String(message)));
    box.appendChild(node);
    while (box.childElementCount > 4 && box.firstChild) box.removeChild(box.firstChild);
    window.setTimeout(function () {
      node.classList.add('toast-out');
      window.setTimeout(function () {
        if (node.parentNode) node.parentNode.removeChild(node);
      }, 220);
    }, duration || TOAST_MS);
  }

  function toastError(error) {
    var message = (error && error.message) ? error.message : '操作失败';
    var hint = (error && error.hint) ? '（' + error.hint + '）' : '';
    toast(message + hint, 'err', 4200);
  }

  function setConnState(kind, text, title) {
    var cls = kind === 'ok' ? 'pill pill-ok' : (kind === 'checking' ? 'pill pill-checking' : 'pill pill-idle');
    el.connPill.className = cls;
    el.connText.textContent = text || '未连接';
    el.connPill.title = title || text || 'LM Studio 连接状态';
  }

  function setConnStatus(kind, text) {
    var cls = (kind === 'ok' || kind === 'err' || kind === 'warn') ? 'status-line ' + kind : 'status-line muted';
    el.connStatus.className = cls;
    el.connStatus.textContent = text || '';
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  function mergeConfig(base, patch) {
    var result = {};
    var keys = {};
    Object.keys(base || {}).forEach(function (key) { keys[key] = true; });
    Object.keys(patch || {}).forEach(function (key) { keys[key] = true; });
    Object.keys(keys).forEach(function (key) {
      var left = base ? base[key] : undefined;
      var right = patch ? patch[key] : undefined;
      if (isPlainObject(left) && isPlainObject(right)) result[key] = mergeConfig(left, right);
      else if (right !== undefined) result[key] = right;
      else result[key] = left;
    });
    return result;
  }

  /* ============================ 5. api() 封装 ============================ */

  function ApiError(message, code, hint, status) {
    this.name = 'ApiError';
    this.message = message || '请求失败';
    this.code = code || '';
    this.hint = hint || '';
    this.status = status || 0;
  }
  ApiError.prototype = Object.create(Error.prototype);
  ApiError.prototype.constructor = ApiError;

  async function api(method, path, body) {
    var options = { method: method, headers: { Accept: 'application/json' } };
    if (body !== undefined && body !== null) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    var response;
    try {
      response = await fetch(path, options);
    } catch (err) {
      setConnState('idle', '未连接', '无法连接本地服务，请确认程序仍在运行');
      throw new ApiError('无法连接本地服务', 'NETWORK', '请确认程序仍在运行，或刷新页面重试');
    }
    var contentType = response.headers.get('content-type') || '';
    var data = null;
    if (contentType.indexOf('application/json') >= 0) {
      data = await response.json().catch(function () { return null; });
    } else {
      data = await response.text().catch(function () { return null; });
    }
    if (!response.ok) {
      var detail = {};
      if (data && typeof data === 'object' && data.error) detail = data.error;
      throw new ApiError(
        detail.message || ('请求失败（HTTP ' + response.status + '）'),
        detail.code || '',
        detail.hint || '',
        response.status
      );
    }
    return data;
  }

  /* ========================= 6. 配置：应用 / 保存 ========================= */

  function renderPresets(cfg) {
    var selected = (cfg && cfg.prompt && cfg.prompt.preset) || '';
    var list = (state.presets && state.presets.length) ? state.presets : FALLBACK_PRESETS;
    el.presetSelect.textContent = '';
    var matched = false;
    list.forEach(function (preset, index) {
      if (!preset || typeof preset !== 'object') return;
      var id = preset.id || ('preset-' + index);
      var option = document.createElement('option');
      option.value = id;
      option.textContent = preset.name || id;
      el.presetSelect.appendChild(option);
      if (id === selected) matched = true;
    });
    if (selected && !matched) {
      var extra = document.createElement('option');
      extra.value = selected;
      extra.textContent = selected + '（来自配置）';
      el.presetSelect.appendChild(extra);
    }
    if (selected) el.presetSelect.value = selected;
    else if (el.presetSelect.options.length) el.presetSelect.selectedIndex = 0;
  }

  function setIfExists(value) {
    var target = value === 'overwrite' ? 'overwrite' : 'skip';
    el.ifExistsRadios.forEach(function (radio) { radio.checked = radio.value === target; });
  }

  function updateLockTagsUI() {
    if (!el.lockTagsRow) return;
    var isOverwrite = getIfExists() === 'overwrite';
    el.lockTagsRow.hidden = !isOverwrite;
    if (el.lockTagsBackup) {
      el.lockTagsBackup.disabled = !isOverwrite || !el.lockTags || !el.lockTags.checked;
    }
  }

  function applyConfigToUI(config) {
    state.applying = true;
    var cfg = mergeConfig(FALLBACK_CONFIG, config || {});
    state.config = cfg;
    var lm = cfg.lmstudio || {};
    var prompt = cfg.prompt || {};
    var output = cfg.output || {};
    var run = cfg.run || {};
    var ui = cfg.ui || {};

    el.baseUrl.value = lm.baseUrl || '';
    el.apiKey.value = lm.apiKey || '';
    el.apiKey.type = 'password';
    el.btnToggleKey.textContent = '显示';

    renderPresets(cfg);
    el.systemPrompt.value = prompt.systemPrompt || '';
    el.userPrompt.value = prompt.userPrompt || '';

    el.outputMode.value = output.mode || 'tags';
    el.customTemplate.value = output.customTemplate !== undefined && output.customTemplate !== null ? output.customTemplate : '{tags}';
    el.separator.value = output.separator !== undefined && output.separator !== null ? output.separator : ', ';
    el.prefix.value = output.prefix || '';
    el.suffix.value = output.suffix || '';
    el.maxTags.value = String(numOr(output.maxTags, 0));
    el.dedupe.checked = output.dedupe !== false;
    el.lowercase.checked = !!output.lowercase;

    el.recursive.checked = run.recursive !== false;
    el.limit.value = String(numOr(run.limit, 0));
    var extensions = (Array.isArray(run.extensions) && run.extensions.length) ? run.extensions : FALLBACK_CONFIG.run.extensions;
    el.extInputs.forEach(function (input) {
      var on = extensions.indexOf(input.dataset.ext) >= 0;
      input.checked = on;
      var chip = input.closest('.chip');
      if (chip) chip.classList.toggle('on', on);
    });
    setIfExists(run.ifExists);
    if (el.lockTags) el.lockTags.checked = !!run.lockTags;
    if (el.lockTagsBackup) el.lockTagsBackup.checked = run.lockTagsBackup !== false;

    el.concurrency.value = String(numOr(run.concurrency, 1));
    el.retries.value = String(numOr(run.retries, 2));
    el.timeoutSec.value = String(numOr(run.timeoutSec, 180));
    el.temperature.value = String(numOr(run.temperature, 0.2));
    el.maxTokens.value = String(numOr(run.maxTokens, 512));
    el.maxFileMB.value = String(numOr(run.maxFileMB, 25));
    el.structured.checked = !!run.structured;

    var optimize = cfg.optimize || {};
    var optGen = optimize.promptGen || {};
    var optCompare = optimize.compare || {};
    var optMerge = optimize.merge || {};
    var optOutput = optimize.output || {};
    el.optGenSystem.value = optGen.systemPrompt || '';
    el.optGenUser.value = optGen.userPrompt || '';
    el.optCompareSystem.value = optCompare.systemPrompt || '';
    el.optCompareUser.value = optCompare.userPrompt || '';
    el.optMergeSystem.value = optMerge.systemPrompt || '';
    el.optMergeUser.value = optMerge.userPrompt || '';
    el.optSeparator.value = optOutput.separator !== undefined && optOutput.separator !== null ? optOutput.separator : ', ';
    el.optPrefix.value = optOutput.prefix || '';
    el.optSuffix.value = optOutput.suffix || '';
    el.optMaxTags.value = String(numOr(optOutput.maxTags, 0));
    el.optDedupe.checked = optOutput.dedupe !== false;
    el.optLowercase.checked = !!optOutput.lowercase;
    el.optOnlyExisting.checked = !!optimize.onlyExisting;
    if (el.optLockTags) el.optLockTags.checked = !!optimize.lockTags;
    el.optBackupOriginal.checked = optimize.backupOriginal !== false;
    el.optMaxExistingChars.value = String(numOr(optimize.maxExistingChars, 12000));

    var resize = run.resize || {};
    el.resizeEnabled.checked = resize.enabled !== false;
    el.resizeMaxSide.value = String(numOr(resize.maxSide, 1280));
    el.resizeQuality.value = String(numOr(resize.quality, 85));

    el.folderInput.value = ui.lastFolder || '';

    updateOutputModeUI();
    updateResizeUI();
    updateLockTagsUI();
    updateOptimizeTxtNote();
    renderModelOptions();
    updateButtons();

    state.applying = false;
    state.ready = true;
  }

  function getSelectedExts() {
    return el.extInputs.filter(function (input) { return input.checked; })
      .map(function (input) { return input.dataset.ext; });
  }

  function getIfExists() {
    var checked = el.ifExistsRadios.filter(function (radio) { return radio.checked; })[0];
    return checked ? checked.value : 'skip';
  }

  function collectConfig() {
    var base = mergeConfig(FALLBACK_CONFIG, state.config || {});
    var ui = base.ui || {};
    return {
      lmstudio: {
        baseUrl: (el.baseUrl.value || '').trim(),
        apiKey: el.apiKey.value || ''
      },
      model: el.modelSelect.value || '',
      prompt: {
        preset: el.presetSelect.value || 'tags',
        systemPrompt: el.systemPrompt.value,
        userPrompt: el.userPrompt.value
      },
      output: {
        mode: el.outputMode.value || 'tags',
        separator: el.separator.value,
        prefix: el.prefix.value,
        suffix: el.suffix.value,
        customTemplate: el.customTemplate.value,
        maxTags: numVal(el.maxTags, 0),
        dedupe: el.dedupe.checked,
        lowercase: el.lowercase.checked
      },
      optimize: {
        onlyExisting: el.optOnlyExisting.checked,
        backupOriginal: el.optBackupOriginal.checked,
        lockTags: el.optLockTags ? el.optLockTags.checked : false,
        maxExistingChars: numVal(el.optMaxExistingChars, 12000),
        promptGen: {
          systemPrompt: el.optGenSystem.value,
          userPrompt: el.optGenUser.value
        },
        compare: {
          systemPrompt: el.optCompareSystem.value,
          userPrompt: el.optCompareUser.value
        },
        merge: {
          systemPrompt: el.optMergeSystem.value,
          userPrompt: el.optMergeUser.value
        },
        output: {
          separator: el.optSeparator.value,
          prefix: el.optPrefix.value,
          suffix: el.optSuffix.value,
          maxTags: numVal(el.optMaxTags, 0),
          dedupe: el.optDedupe.checked,
          lowercase: el.optLowercase.checked
        }
      },
      run: {
        recursive: el.recursive.checked,
        extensions: getSelectedExts(),
        ifExists: getIfExists(),
        lockTags: el.lockTags ? el.lockTags.checked : false,
        lockTagsBackup: el.lockTagsBackup ? el.lockTagsBackup.checked : true,
        limit: numVal(el.limit, 0),
        concurrency: numVal(el.concurrency, 1),
        retries: numVal(el.retries, 2),
        timeoutSec: numVal(el.timeoutSec, 180),
        temperature: numVal(el.temperature, 0.2),
        maxTokens: numVal(el.maxTokens, 512),
        maxFileMB: numVal(el.maxFileMB, 25),
        structured: el.structured.checked,
        resize: {
          enabled: el.resizeEnabled.checked,
          maxSide: numVal(el.resizeMaxSide, 1280),
          quality: numVal(el.resizeQuality, 85)
        }
      },
      ui: {
        lastFolder: (el.folderInput.value || '').trim(),
        port: numOr(ui.port, 7862),
        openBrowser: typeof ui.openBrowser === 'boolean' ? ui.openBrowser : true
      }
    };
  }

  function scheduleSave() {
    if (!state.ready || state.applying) return;
    if (state.saveTimer) window.clearTimeout(state.saveTimer);
    state.saveTimer = window.setTimeout(function () {
      state.saveTimer = null;
      saveConfigNow();
    }, SAVE_DEBOUNCE_MS);
  }

  async function saveConfigNow() {
    if (!state.ready) return;
    var payload = collectConfig();
    var seq = state.saveSeq + 1;
    state.saveSeq = seq;
    state.config = mergeConfig(state.config || FALLBACK_CONFIG, payload);
    try {
      var data = await api('PUT', API.config, payload);
      if (data && data.config && seq === state.saveSeq) state.config = data.config;
    } catch (err) {
      toast('配置保存失败：' + err.message + (err.hint ? '（' + err.hint + '）' : ''), 'warn', 4000);
    }
  }

  function loadConfig() {
    return api('GET', API.config).then(function (data) {
      state.presets = (data && Array.isArray(data.presets)) ? data.presets : [];
      state.defaults = (data && data.defaults) ? data.defaults : null;
      var config = (data && data.config) ? data.config : (data || {});
      applyConfigToUI(config);
    }).catch(function (err) {
      toast('加载配置失败，已使用默认配置：' + err.message, 'err', 5000);
      state.presets = [];
      applyConfigToUI(FALLBACK_CONFIG);
    });
  }

  function updateOutputModeUI() {
    el.customTemplateRow.hidden = el.outputMode.value !== 'custom';
  }

  function updateResizeUI() {
    var enabled = el.resizeEnabled.checked;
    el.resizeMaxSide.disabled = !enabled;
    el.resizeQuality.disabled = !enabled;
  }

  function applyPreset() {
    var presetId = el.presetSelect.value;
    var list = (state.presets && state.presets.length) ? state.presets : FALLBACK_PRESETS;
    var preset = list.filter(function (entry) { return entry && entry.id === presetId; })[0];
    if (!preset) { scheduleSave(); return; }
    el.systemPrompt.value = preset.systemPrompt || '';
    el.userPrompt.value = preset.userPrompt || '';
    scheduleSave();
    toast('已应用提示词预设：' + (preset.name || presetId), 'info', 2200);
  }

  /* ====================== 6b. 模式切换与优化提示词 ====================== */

  function copyBasicPromptToOptimize() {
    el.optGenSystem.value = el.systemPrompt.value || '';
    el.optGenUser.value = el.userPrompt.value || '';
    scheduleSave();
    toast('已沿用基础模式提示词到步骤 1（两种模式的提示词仍相互独立）', 'ok', 2800);
  }

  function resetOptimizePrompts() {
    var defaults = mergeConfig(FALLBACK_CONFIG.optimize, (state.defaults && state.defaults.optimize) || {});
    var confirmed = window.confirm('确定要把步骤 1 / 2 / 3 的提示词恢复为默认值吗？\n当前自定义的优化提示词会被覆盖；基础模式提示词与其他设置不受影响。');
    if (!confirmed) return;
    el.optGenSystem.value = (defaults.promptGen && defaults.promptGen.systemPrompt) || '';
    el.optGenUser.value = (defaults.promptGen && defaults.promptGen.userPrompt) || '';
    el.optCompareSystem.value = (defaults.compare && defaults.compare.systemPrompt) || '';
    el.optCompareUser.value = (defaults.compare && defaults.compare.userPrompt) || '';
    el.optMergeSystem.value = (defaults.merge && defaults.merge.systemPrompt) || '';
    el.optMergeUser.value = (defaults.merge && defaults.merge.userPrompt) || '';
    scheduleSave();
    toast('已恢复优化模式的默认提示词', 'ok', 2600);
  }

  function updateOptimizeTxtNote() {
    if (!el.optimizeTxtNote) return;
    var backup = !el.optBackupOriginal || el.optBackupOriginal.checked;
    var onlyExisting = !!(el.optOnlyExisting && el.optOnlyExisting.checked);
    var lockTagsOn = !!(el.optLockTags && el.optLockTags.checked);
    var parts = ['标签优化模式会把同名 .txt 作为参考，并把最终标签写回同名 .txt，不使用上面的「跳过 / 覆盖」策略。'];
    if (backup) parts.push('改写前会把原 .txt 备份为 .txt.bak（若 .bak 已存在则保留最初备份）。');
    else parts.push('当前已关闭「改写前备份」，原 .txt 会被直接覆盖。');
    if (lockTagsOn) parts.push('已开启「锁定原角色名和人数 tag」：融合后将原样保留在输出开头且不被数量上限截断。');
    if (onlyExisting) parts.push('已勾选「仅处理已有 .txt 的图片」：没有非空同名 .txt 的图片会被跳过。');
    el.optimizeTxtNote.textContent = parts.join('');
  }

  function emptyStateCopy(mode) {
    if (normalizeMode(mode) === 'optimize') {
      return {
        icon: '✨',
        text: '还没有优化任务。左侧配置好文件夹与模型后，点击「开始优化」。',
        hint: '优化后的标签会写回同名 .txt；已有 .txt 会作为参考，首次改写前默认备份为 .txt.bak。'
      };
    }
    return {
      icon: '🖼️',
      text: '还没有任务。左侧配置好文件夹与模型后，点击「开始打标」。',
      hint: '完成后会在每张图片旁生成同名 .txt 文件。'
    };
  }

  function updateEmptyState() {
    var copy = emptyStateCopy(state.mode);
    if (el.runEmptyIcon) el.runEmptyIcon.textContent = copy.icon;
    if (el.runEmptyText) el.runEmptyText.textContent = copy.text;
    if (el.runEmptyHint) el.runEmptyHint.textContent = copy.hint;
  }

  function updateModeTabsLock() {
    var locked = state.running || state.starting;
    el.modeTabs.forEach(function (tab) {
      var optimizeTab = tab.dataset.mode === 'optimize';
      tab.classList.toggle('is-locked', locked);
      if (locked) {
        tab.setAttribute('aria-disabled', 'true');
        tab.title = '任务运行中或正在提交任务，暂不能切换模式；请先停止或等待完成';
      } else {
        tab.removeAttribute('aria-disabled');
        tab.title = optimizeTab ? '切换到「标签优化」模式' : '切换到「基础打标」模式';
      }
    });
  }

  function applyModeUI() {
    var mode = normalizeMode(state.mode);
    var optimize = mode === 'optimize';
    state.mode = mode;
    document.body.setAttribute('data-mode', mode);
    el.modePanels.forEach(function (panel) {
      panel.hidden = panel.getAttribute('data-mode-panel') !== mode;
    });
    el.modeTabs.forEach(function (tab) {
      var active = tab.dataset.mode === mode;
      tab.classList.toggle('active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    });
    el.ifExistsRow.hidden = optimize;
    el.optimizeTxtNote.hidden = !optimize;
    updateOptimizeTxtNote();
    updateEmptyState();
    el.footerNote.textContent = optimize
      ? '优化后的标签将写回同名 .txt（UTF-8），改写前默认备份为 .txt.bak'
      : '标签将写入与图片同名的 .txt（UTF-8）';
    el.footerSafety.textContent = optimize
      ? '优化只使用已加载的模型，不会自动加载模型或额外占用显存；每张图片最多调用模型 3 次'
      : '打标只使用已加载的模型，不会自动加载模型或额外占用显存';
    el.helpStep4Basic.hidden = optimize;
    el.helpStep4Optimize.hidden = !optimize;
    el.helpModeNote.textContent = optimize
      ? '当前模式：标签优化 —— 读取已有同名 .txt 作为参考，依次执行「生成提示词 → 对比已有 txt → 融合生成标签」，并把最终标签写回同名 .txt；不适用「已存在跳过 / 覆盖」策略，改写前默认备份为 .txt.bak。'
      : '当前模式：基础打标 —— 每张图片调用一次模型生成标签，按「输出格式」写入同名 .txt；「已存在同名 .txt 时」可选择跳过或覆盖。';
    updateStageLine(state.run);
    updateButtons();
  }

  function switchMode(mode) {
    var target = normalizeMode(mode);
    if (target === state.mode) return false;
    if (state.running || state.starting) {
      toast('任务运行中或正在提交任务，暂不能切换模式；请先停止或等待完成', 'warn', 3200);
      return false;
    }
    state.mode = target;
    writeStoredMode(target);
    // 把防抖中尚未落盘的配置修改立即保存，避免切换模式丢失
    if (state.saveTimer) {
      window.clearTimeout(state.saveTimer);
      state.saveTimer = null;
      saveConfigNow();
    }
    resetRunView();
    applyModeUI();
    loadLatestRunForMode(target, { quiet: false });
    return true;
  }

  function onModeTabClick(event) {
    switchMode(event.currentTarget.dataset.mode);
  }

  function onModeTabKeydown(event) {
    var key = event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
    var current = el.modeTabs.indexOf(event.currentTarget);
    if (current < 0) return;
    event.preventDefault();
    if (state.running || state.starting) {
      toast('任务运行中或正在提交任务，暂不能切换模式；请先停止或等待完成', 'warn', 3200);
      return;
    }
    var next = current;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = el.modeTabs.length - 1;
    else next = (current + (key === 'ArrowRight' ? 1 : -1) + el.modeTabs.length) % el.modeTabs.length;
    var target = el.modeTabs[next];
    if (!target) return;
    target.focus();
    switchMode(target.dataset.mode);
  }

  /* =========================== 7. 连接与模型 =========================== */

  function isVisionModel(model) {
    if (!model) return false;
    return model.vision === true || model.type === 'vlm';
  }

  function isNonVision(model) {
    if (!model) return false;
    if (isVisionModel(model)) return false;
    if (model.vision === false) return true;
    return typeof model.type === 'string' && model.type !== 'unknown';
  }

  function ctxK(length) {
    var value = Number(length);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (value >= 1024) return (value / 1024).toFixed(value >= 10240 ? 0 : 1) + 'K';
    return String(Math.round(value));
  }

  function modelLabel(model) {
    var id = model.id || '未知模型';
    var bits = [];
    if (model.type === 'vlm') bits.push('vlm');
    else if (model.type && model.type !== 'unknown') bits.push(model.type);
    else bits.push('类型未知');
    if (model.quantization) bits.push(model.quantization);
    var context = ctxK(model.contextLength);
    if (context) bits.push(context);
    if (model.state === 'loaded') bits.push('已加载');
    else if (model.state === 'not-loaded') bits.push('未加载');
    else if (model.state === 'loading') bits.push('加载中');
    var label = id + ' ｜ ' + bits.join(' · ');
    if (isNonVision(model)) label += '  ⚠ 非视觉模型';
    return label;
  }

  function modelTitle(model) {
    var bits = [];
    if (model.publisher) bits.push('发布者：' + model.publisher);
    if (model.arch) bits.push('架构：' + model.arch);
    if (model.type) bits.push('类型：' + model.type);
    if (model.quantization) bits.push('量化：' + model.quantization);
    if (model.contextLength) bits.push('上下文：' + model.contextLength);
    if (model.state) bits.push('状态：' + model.state);
    if (model.vision !== undefined) bits.push('视觉：' + (model.vision ? '是' : '否'));
    return bits.join('\n');
  }

  function compareModels(a, b) {
    var aLoaded = a && a.state === 'loaded' ? 0 : 1;
    var bLoaded = b && b.state === 'loaded' ? 0 : 1;
    if (aLoaded !== bLoaded) return aLoaded - bLoaded;
    var aVision = isVisionModel(a) ? 0 : 1;
    var bVision = isVisionModel(b) ? 0 : 1;
    if (aVision !== bVision) return aVision - bVision;
    var aId = String((a && a.id) || '');
    var bId = String((b && b.id) || '');
    return aId.localeCompare(bId, undefined, { numeric: true, sensitivity: 'base' });
  }

  function getSelectedModel() {
    var id = el.modelSelect.value;
    if (!id) return null;
    return state.models.filter(function (model) { return model && model.id === id; })[0] || null;
  }

  function renderModelOptions() {
    var configured = (state.config && state.config.model) || '';
    var previous = el.modelSelect.value || configured;
    el.modelSelect.textContent = '';
    var models = state.models.slice().sort(compareModels);

    var placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = models.length ? '（请选择视觉模型）' : '（暂无可用模型，请检查 LM Studio 是否已启动后刷新）';
    el.modelSelect.appendChild(placeholder);

    var matched = false;
    models.forEach(function (model) {
      if (!model || !model.id) return;
      var option = document.createElement('option');
      option.value = model.id;
      option.textContent = modelLabel(model);
      option.title = modelTitle(model);
      if (model.id === previous) { matched = true; option.selected = true; }
      el.modelSelect.appendChild(option);
    });

    if (previous && !matched) {
      var extra = document.createElement('option');
      extra.value = previous;
      extra.textContent = previous + '（未在当前列表中）';
      extra.selected = true;
      el.modelSelect.appendChild(extra);
    }

    updateModelWarning();
    updateButtons();
  }

  function updateModelWarning() {
    var modelId = el.modelSelect.value || '';
    var model = getSelectedModel();
    var box = el.modelWarn;
    var text = '';
    if (!modelId) {
      text = '尚未选择模型。请先连接 LM Studio 并选择一个「vlm」类型的视觉模型（模型为空时开始按钮会禁用）。';
    } else if (!model) {
      text = '当前模型「' + modelId + '」不在最新模型列表中，请点击「刷新模型」后再开始。';
    } else if (isNonVision(model)) {
      text = '该模型不是视觉模型（vlm），无法读取图片。请选择类型为 vlm 的模型。';
    } else if (model.state === 'not-loaded') {
      text = '该模型尚未加载。请先在 LM Studio 中加载它，或开启「Just-In-Time 模型加载」；本工具不会自动加载模型。';
    } else if (model.type === 'unknown' && model.vision !== true) {
      text = '无法确认该模型是否支持视觉输入，请自行确认后再开始。';
    }
    if (!text) {
      box.hidden = true;
      box.textContent = '';
      box.className = 'warn-box';
    } else {
      box.hidden = false;
      box.textContent = text;
      box.className = isNonVision(model) ? 'error-box' : 'warn-box';
    }
    updateStartHint();
  }

  function updateStartHint() {
    var modelId = el.modelSelect.value || '';
    var model = getSelectedModel();
    var optimize = state.mode === 'optimize';
    var text;
    if (state.running) {
      text = optimize
        ? '优化任务运行中：可随时停止，已写回的 .txt 不会回滚；未处理的图片保持原状。'
        : '任务运行中：可随时停止，已完成图片的 .txt 会保留。';
    }
    else if (state.starting) text = '正在提交任务…';
    else if (!modelId) text = '提示：需要先选择视觉模型才能开始。';
    else if (isNonVision(model)) text = '⚠ 当前选择的不是视觉模型（vlm），开始时会二次确认，且可能全部失败。';
    else if (!el.folderInput.value) text = '提示：还需要选择目标文件夹。';
    else if (optimize) text = '开始后将对每张图片执行三步优化，并把最终标签写回同名 .txt。';
    else text = '开始后将在每张图片旁生成同名 .txt 文件。';
    el.startHint.textContent = text;
  }

  function updateButtons() {
    var modelId = el.modelSelect.value || '';
    var optimize = state.mode === 'optimize';
    el.btnStart.disabled = state.running || state.starting || !modelId;
    el.btnStart.textContent = optimize ? '开始优化' : '开始打标';
    el.btnStop.disabled = !state.running || state.cancelRequested;
    el.btnStop.textContent = state.cancelRequested ? '停止中…' : '停止';
    el.btnRetryFailed.disabled = state.running || state.starting || !state.run;
    el.btnRetryAll.disabled = state.running || state.starting || !state.run;
    if (state.running) el.btnStart.title = '任务运行中';
    else if (state.starting) el.btnStart.title = '正在提交任务…';
    else if (!modelId) el.btnStart.title = '请先选择视觉模型';
    else if (optimize) el.btnStart.title = '开始三步标签优化';
    else el.btnStart.title = '开始批量打标';
    el.btnRetryFailed.title = optimize ? '把失败项按「标签优化」模式重新提交' : '把失败项重新提交打标';
    el.btnRetryAll.title = optimize ? '把当前筛选结果按「标签优化」模式重新提交' : '把当前筛选结果重新提交打标';
    updateModeTabsLock();
    updateStartHint();
  }

  function setRunning(running) {
    state.running = !!running;
    if (state.running) startTick();
    else stopTick();
    updateButtons();
  }

  function loadModels(options) {
    var opts = options || {};
    if (!opts.keepConnectionState) setConnState('checking', '检测中…');
    setConnStatus('muted', '正在连接 LM Studio…');
    el.btnRefreshModels.disabled = true;
    return api('GET', API.models).then(function (data) {
      var models = (data && Array.isArray(data.models)) ? data.models : [];
      var server = (data && data.server) || {};
      var ok = !!(data && data.ok) && server.ok !== false;
      state.models = models;
      state.modelsSource = (data && data.source) || '';
      renderModelOptions();
      if (ok) {
        var latency = server.latencyMs !== null && server.latencyMs !== undefined
          ? Math.round(Number(server.latencyMs)) + 'ms'
          : '';
        setConnState('ok', '已连接', (el.baseUrl.value || 'LM Studio') + (latency ? ' · ' + latency : ''));
        var source = sourceLabel(data.source);
        setConnStatus('ok', '✓ 已连接' + (latency ? ' · ' + latency : '') + ' · 共 ' + models.length + ' 个模型' + (source ? '（' + source + '）' : ''));
        if (!opts.quiet && models.length === 0) toast('连接成功，但没有发现任何模型', 'warn');
      } else {
        var serverError = server.error || (data && data.error) || {};
        var message = serverError.message || '无法连接 LM Studio';
        var hint = serverError.hint ? ' — ' + serverError.hint : '';
        setConnState('idle', '未连接', message);
        setConnStatus('err', '✗ ' + message + hint);
        if (!opts.quiet) toast('连接 LM Studio 失败：' + message, 'err', 4500);
      }
    }).catch(function (err) {
      setConnState('idle', '未连接');
      setConnStatus('err', '✗ ' + err.message + (err.hint ? ' — ' + err.hint : ''));
      if (!opts.quiet) toastError(err);
    }).then(function () {
      el.btnRefreshModels.disabled = false;
    });
  }

  function testConnection() {
    var baseUrl = (el.baseUrl.value || '').trim();
    var apiKey = el.apiKey.value || '';
    setConnState('checking', '检测中…');
    setConnStatus('muted', '正在测试连接…');
    el.btnTestConn.disabled = true;
    return api('POST', API.testConnection, { baseUrl: baseUrl, apiKey: apiKey }).then(function (data) {
      if (data && data.ok) {
        var latency = data.latencyMs !== null && data.latencyMs !== undefined
          ? Math.round(Number(data.latencyMs)) + 'ms'
          : '';
        setConnState('ok', '已连接', (baseUrl || 'LM Studio') + (latency ? ' · ' + latency : ''));
        setConnStatus('ok', '✓ 已连接' + (latency ? ' · ' + latency : ''));
        var models = Array.isArray(data.models) ? data.models : [];
        if (models.length) {
          state.models = models;
          state.modelsSource = data.source || '';
          renderModelOptions();
          var source = sourceLabel(data.source);
          setConnStatus('ok', '✓ 已连接' + (latency ? ' · ' + latency : '') + ' · 共 ' + models.length + ' 个模型' + (source ? '（' + source + '）' : ''));
        } else {
          loadModels({ quiet: true, keepConnectionState: true });
        }
        toast('连接成功', 'ok');
        scheduleSave();
      } else {
        var error = (data && data.error) || {};
        setConnState('idle', '未连接', error.message || '连接失败');
        setConnStatus('err', '✗ 连接失败：' + (error.message || '未知错误') + (error.hint ? ' — ' + error.hint : ''));
        toast('连接失败：' + (error.message || '未知错误'), 'err', 4500);
      }
    }).catch(function (err) {
      setConnState('idle', '未连接');
      setConnStatus('err', '✗ ' + err.message + (err.hint ? ' — ' + err.hint : ''));
      toastError(err);
    }).then(function () {
      el.btnTestConn.disabled = false;
    });
  }

  function loadHealth() {
    return api('GET', API.health).then(function (data) {
      state.health = data || null;
      var pillow = (data && data.pillow) || {};
      if (pillow.available) {
        el.pillowInfo.textContent = '已启用（Pillow ' + (pillow.version || '版本未知') + '）';
        el.pillowInfo.className = '';
      } else {
        el.pillowInfo.textContent = '不可用，将发送原图';
        el.pillowInfo.className = 'warn-text';
      }
    }).catch(function () {
      state.health = null;
      el.pillowInfo.textContent = '未知（健康检查失败）';
      el.pillowInfo.className = 'warn-text';
    }).then(function () {
      updateResizeUI();
    });
  }

  /* ======================== 8. 文件夹选择与扫描 ======================== */

  function formatWarning(warning) {
    if (warning === null || warning === undefined) return '';
    if (typeof warning === 'string') return warning;
    if (typeof warning === 'object') return warning.message || warning.code || JSON.stringify(warning);
    return String(warning);
  }

  function renderScanResult(data, folder) {
    el.scanResult.hidden = false;
    el.scanResult.className = 'scan-result ' + (numOr(data && data.total, 0) > 0 ? 'ok' : 'info');
    el.scanResult.textContent = '';
    var line = document.createElement('div');
    line.appendChild(make('span', 'scan-strong', '共 ' + numOr(data && data.total, 0) + ' 张图片'));
    line.appendChild(document.createTextNode('（文件夹：' + ((data && data.folder) || folder || '') + '）'));
    el.scanResult.appendChild(line);

    var warnings = (data && Array.isArray(data.warnings)) ? data.warnings : [];
    warnings.slice(0, 6).forEach(function (warning) {
      el.scanResult.appendChild(make('div', 'scan-warn', '⚠ ' + formatWarning(warning)));
    });
    if (warnings.length > 6) {
      el.scanResult.appendChild(make('div', 'scan-warn', '⚠ 还有 ' + (warnings.length - 6) + ' 条警告未显示'));
    }

    var images = (data && Array.isArray(data.images)) ? data.images : [];
    if (images.length) {
      var names = images.slice(0, 5).map(function (image) {
        return (image && (image.relPath || image.name)) || '';
      }).filter(Boolean);
      el.scanResult.appendChild(make('div', '', '前 5 个：' + names.join('、')));
      if (numOr(data.total, 0) > images.length) {
        el.scanResult.appendChild(make('div', 'muted', '（仅预览前 ' + images.length + ' 张）'));
      }
    } else if (numOr(data && data.total, 0) === 0) {
      el.scanResult.appendChild(make('div', '', '没有找到匹配的图片，请检查文件夹、递归选项或扩展名。'));
    }
  }

  function renderScanError(error) {
    el.scanResult.hidden = false;
    el.scanResult.className = 'scan-result err';
    el.scanResult.textContent = '扫描失败：' + ((error && error.message) || '未知错误') + (error && error.hint ? '（' + error.hint + '）' : '');
  }

  function scanFolder(options) {
    var opts = options || {};
    var folder = (el.folderInput.value || '').trim();
    if (!folder) {
      if (!opts.quiet) toast('请先选择或粘贴目标文件夹路径', 'warn');
      return Promise.resolve();
    }
    if (state.scanning) return Promise.resolve();
    state.scanning = true;
    el.btnScan.disabled = true;
    el.scanSummary.textContent = '正在扫描…';
    var params = new URLSearchParams();
    params.set('path', folder);
    params.set('recursive', el.recursive.checked ? '1' : '0');
    params.set('extensions', getSelectedExts().join(','));
    params.set('limit', String(numVal(el.limit, 0)));
    return api('GET', API.scan + '?' + params.toString()).then(function (data) {
      var result = data || {};
      state.lastScan = result;
      renderScanResult(result, folder);
      if (state.config) {
        state.config.ui = mergeConfig(state.config.ui || {}, { lastFolder: result.folder || folder });
      }
      if (result.folder) el.folderInput.value = result.folder;
      el.scanSummary.textContent = '共 ' + numOr(result.total, 0) + ' 张图片';
      scheduleSave();
      if (numOr(result.total, 0) === 0 && !opts.quiet) toast('该文件夹内没有匹配的图片', 'warn');
    }).catch(function (err) {
      el.scanSummary.textContent = '';
      renderScanError(err);
      if (!opts.quiet) toastError(err);
    }).then(function () {
      state.scanning = false;
      el.btnScan.disabled = false;
    });
  }

  /* ========================= 9. 目录浏览器弹窗 ========================= */

  function openModal(node) {
    if (!node) return;
    node.hidden = false;
    document.body.classList.add('modal-open');
  }

  function closeModal(node) {
    if (!node) return;
    node.hidden = true;
    var anyOpen = Array.prototype.some.call(document.querySelectorAll('.modal'), function (modal) {
      return !modal.hidden;
    });
    if (!anyOpen) document.body.classList.remove('modal-open');
  }

  function hasOpenModal() {
    return Array.prototype.some.call(document.querySelectorAll('.modal'), function (modal) {
      return !modal.hidden;
    });
  }

  function closeTopModal() {
    var open = Array.prototype.filter.call(document.querySelectorAll('.modal'), function (modal) {
      return !modal.hidden;
    });
    if (open.length) closeModal(open[open.length - 1]);
  }

  function buildCrumbs(path) {
    var raw = String(path || '');
    if (!raw) return [];
    if (raw.indexOf('\\\\') === 0) return [{ label: raw, path: raw }];
    var trimmed = raw.replace(/[\\/]+$/, '');
    var parts = trimmed.split(/[\\/]+/).filter(function (part) { return part.length > 0; });
    if (!parts.length) return [];
    var isDrive = /^[A-Za-z]:$/.test(parts[0]);
    var crumbs = [];
    var acc = '';
    parts.forEach(function (part, index) {
      if (index === 0) {
        acc = isDrive ? part + '\\' : part;
        crumbs.push({ label: part, path: acc });
      } else {
        acc = acc.replace(/[\\/]+$/, '') + '\\' + part;
        crumbs.push({ label: part, path: acc });
      }
    });
    return crumbs;
  }

  function renderCrumbs(path) {
    el.brCrumbs.textContent = '';
    var crumbs = buildCrumbs(path);
    if (!crumbs.length) {
      el.brCrumbs.appendChild(make('span', 'muted', '（未读取到路径）'));
      return;
    }
    crumbs.forEach(function (crumb, index) {
      if (index > 0) el.brCrumbs.appendChild(make('span', 'crumb-sep', '›'));
      var button = make('button', 'crumb' + (index === crumbs.length - 1 ? ' active' : ''), crumb.label);
      button.type = 'button';
      button.title = crumb.path;
      button.addEventListener('click', function () { loadFolderDir(crumb.path); });
      el.brCrumbs.appendChild(button);
    });
  }

  function renderActionChips(container, items, onPick) {
    container.textContent = '';
    var count = 0;
    (items || []).forEach(function (item) {
      if (!item || !item.path) return;
      count += 1;
      var button = make('button', 'fb-chip');
      button.type = 'button';
      button.title = item.path;
      button.appendChild(make('span', 'fb-chip-label', item.name || item.path));
      button.addEventListener('click', function () { onPick(item.path); });
      container.appendChild(button);
    });
    if (!count) container.appendChild(make('span', 'muted', '（无）'));
  }

  function renderDrives(data) {
    var drives = (data && Array.isArray(data.drives) && data.drives.length) ? data.drives : state.folderBrowser.drives;
    state.folderBrowser.drives = drives || [];
    if (drives && drives.length) {
      renderActionChips(el.brDrives, drives.map(function (drive) {
        return { name: drive && (drive.name || drive.path), path: drive && drive.path };
      }), function (path) { loadFolderDir(path); });
      return;
    }
    api('GET', API.drives).then(function (extra) {
      var list = (extra && Array.isArray(extra.drives)) ? extra.drives : [];
      state.folderBrowser.drives = list;
      renderActionChips(el.brDrives, list.map(function (drive) {
        return { name: drive && (drive.name || drive.path), path: drive && drive.path };
      }), function (path) { loadFolderDir(path); });
    }).catch(function () {
      renderActionChips(el.brDrives, [], function () {});
    });
  }

  function createDirRow(dir) {
    var row = make('div', 'dir-row');
    row.tabIndex = 0;
    row.dataset.path = dir.path;
    row.title = dir.path;
    row.appendChild(make('span', 'dir-icon', '📁'));
    row.appendChild(make('span', 'dir-name', dir.name || dir.path));
    var enter = make('button', 'dir-enter', '›');
    enter.type = 'button';
    enter.title = '进入此文件夹';
    enter.setAttribute('aria-label', '进入 ' + (dir.name || ''));
    enter.addEventListener('click', function (event) {
      event.stopPropagation();
      loadFolderDir(dir.path);
    });
    row.appendChild(enter);
    row.addEventListener('click', function () { selectDir(dir.path, row); });
    row.addEventListener('dblclick', function () { loadFolderDir(dir.path); });
    row.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadFolderDir(dir.path);
      } else if (event.key === ' ') {
        event.preventDefault();
        selectDir(dir.path, row);
      }
    });
    return row;
  }

  function selectDir(path, row) {
    state.folderBrowser.selected = path;
    Array.prototype.forEach.call(el.brDirs.children, function (child) {
      child.classList.remove('selected');
    });
    if (row) row.classList.add('selected');
    el.brSelected.textContent = path;
    el.btnBrUse.disabled = false;
  }

  function renderDirs(dirs) {
    el.brDirs.textContent = '';
    var frag = document.createDocumentFragment();
    (dirs || []).forEach(function (dir) {
      if (!dir || !dir.path) return;
      frag.appendChild(createDirRow(dir));
    });
    el.brDirs.appendChild(frag);
  }

  function renderFolderBrowser(data) {
    var info = data || {};
    var fb = state.folderBrowser;
    fb.path = info.path || fb.path || '';
    fb.parent = info.parent || null;
    fb.selected = null;
    fb.error = info.error || null;
    el.brPath.value = fb.path;
    el.brSelected.textContent = '（未选择，将使用当前目录）';
    el.btnBrUse.disabled = !fb.path;
    if (fb.parent) el.brUp.dataset.path = fb.parent;
    else el.brUp.removeAttribute('data-path');
    el.brUp.disabled = !fb.parent;
    renderCrumbs(fb.path);
    renderDrives(info);
    renderActionChips(el.brShortcuts, Array.isArray(info.shortcuts) ? info.shortcuts : [], function (path) {
      loadFolderDir(path);
    });
    if (fb.error) {
      renderDirs([]);
      el.brDirCount.textContent = '';
      el.brStatus.className = 'fb-status err';
      el.brStatus.textContent = '无法读取该目录：' + (fb.error.message || '未知错误') + (fb.error.hint ? '（' + fb.error.hint + '）' : '');
      return;
    }
    var dirs = Array.isArray(info.dirs) ? info.dirs : [];
    renderDirs(dirs);
    el.brDirCount.textContent = dirs.length ? '（' + dirs.length + ' 个）' : '';
    el.brStatus.className = 'fb-status muted';
    el.brStatus.textContent = dirs.length ? '' : '此目录没有子文件夹（可直接点「使用此文件夹」）';
  }

  function loadFolderDir(path) {
    if (state.folderBrowser.loading) return Promise.resolve();
    state.folderBrowser.loading = true;
    el.brStatus.className = 'fb-status muted';
    el.brStatus.textContent = '正在读取…';
    var query = path ? ('?path=' + encodeURIComponent(path)) : '';
    return api('GET', API.folders + query).then(function (data) {
      renderFolderBrowser(data || {});
    }).catch(function (err) {
      el.brStatus.className = 'fb-status err';
      el.brStatus.textContent = '读取失败：' + err.message + (err.hint ? '（' + err.hint + '）' : '');
      if (path) el.brPath.value = path;
    }).then(function () {
      state.folderBrowser.loading = false;
    });
  }

  function openFolderModal() {
    state.folderBrowser.selected = null;
    el.brSelected.textContent = '（未选择，将使用当前目录）';
    openModal(el.folderModal);
    var ui = (state.config && state.config.ui) || {};
    var startPath = (el.folderInput.value || '').trim() || ui.lastFolder || '';
    loadFolderDir(startPath);
  }

  function useSelectedFolder() {
    var chosen = state.folderBrowser.selected || state.folderBrowser.path;
    if (!chosen) {
      toast('请先进入或选择一个文件夹', 'warn');
      return;
    }
    el.folderInput.value = chosen;
    if (state.config) state.config.ui = mergeConfig(state.config.ui || {}, { lastFolder: chosen });
    scheduleSave();
    closeModal(el.folderModal);
    toast('已选择文件夹', 'ok', 2200);
    scanFolder({ quiet: true });
  }

  /* ======================= 10. 运行面板：渲染 / 日志 ======================= */

  function updateStatusPill(status) {
    var map = {
      preparing: ['badge-run', '准备中'],
      running: ['badge-run', '运行中'],
      completed: ['badge-ok', '已完成'],
      failed: ['badge-err', '已失败'],
      cancelled: ['badge-warn', '已取消']
    };
    var pair = map[status] || ['badge-idle', '等待任务'];
    el.runStatusPill.className = 'badge ' + pair[0];
    el.runStatusPill.textContent = pair[1];
  }

  function updateRunHeader(run) {
    updateStatusPill(run.status);
    var runMode = normalizeRunMode(run.mode, 'basic');
    el.runMode.textContent = modeLabel(runMode);
    el.runMode.className = 'badge badge-mode badge-mode-' + runMode;
    var folder = run.folder || '';
    el.runFolder.textContent = folder || '—';
    el.runFolder.title = folder;
    var model = run.model || (run.config && run.config.model) || '';
    el.runModel.textContent = model || '—';
    el.runModel.title = model;
    el.runId.textContent = run.id || '—';
    el.runId.title = run.id || '';
    el.runStarted.textContent = run.startedAt ? fmtDateTime(run.startedAt) : '—';
  }

  function findOptimizeStage(n) {
    for (var i = 0; i < OPTIMIZE_STAGES.length; i += 1) {
      if (OPTIMIZE_STAGES[i].n === n) return OPTIMIZE_STAGES[i];
    }
    return null;
  }

  function stageTextOf(stage) {
    if (!stage || typeof stage !== 'object') return '';
    var n = numOr(stage.n, 0);
    var fallback = findOptimizeStage(n);
    var label = stage.label || (fallback ? fallback.label : '');
    if (n > 0 && label) return n + '/3 ' + label;
    return label || '';
  }

  function renderStageDots(stage, run) {
    var box = el.stageDots;
    if (!box) return;
    box.textContent = '';
    var current = stage ? numOr(stage.n, 0) : 0;
    var active = run ? isActiveStatus(run.status) : false;
    OPTIMIZE_STAGES.forEach(function (item) {
      var dot = make('span', 'stage-dot', String(item.n));
      dot.title = '步骤 ' + item.n + ' · ' + item.label;
      if (current > item.n) dot.classList.add('done');
      else if (current === item.n) dot.classList.add(active ? 'active' : 'done');
      box.appendChild(dot);
    });
  }

  function updateStageLine(run) {
    if (!el.stageLine) return;
    var runMode = run ? normalizeRunMode(run.mode, state.mode) : state.mode;
    var show = state.mode === 'optimize' && runMode === 'optimize';
    el.stageLine.hidden = !show;
    if (!show) {
      if (el.stageText) el.stageText.textContent = '—';
      if (el.stageDots) el.stageDots.textContent = '';
      return;
    }
    var active = !!(run && isActiveStatus(run.status));
    var stage = active && run.current && run.current.stage ? run.current.stage : null;
    var text = '—';
    if (stage) text = stageTextOf(stage) || '—';
    else if (active) text = run.status === 'preparing' ? '准备中…' : '等待下一张图片…';
    el.stageText.textContent = text;
    renderStageDots(stage, run);
  }

  function updateCurrent(run) {
    var current = run.current || null;
    if (current && (current.relPath || current.path)) {
      var name = current.relPath || current.path;
      el.currentFile.textContent = name;
      el.currentFile.title = current.path || name;
      var total = numOr(run.total, 0);
      el.currentIndex.textContent = (current.index !== null && current.index !== undefined && total > 0)
        ? '（' + (numOr(current.index, 0) + 1) + '/' + total + '）'
        : '';
      return;
    }
    el.currentFile.title = '';
    if (isActiveStatus(run.status)) {
      el.currentFile.textContent = run.status === 'preparing' ? '正在扫描文件夹…' : '等待下一张图片…';
      el.currentIndex.textContent = '';
    } else {
      el.currentFile.textContent = '—';
      el.currentIndex.textContent = '';
    }
  }

  function filterTotal() {
    var run = state.run;
    if (!run) return 0;
    if (state.filter === 'all') return numOr(run.total, state.items.length);
    if (state.filter === 'ok') return numOr(run.okCount, 0);
    if (state.filter === 'failed') return numOr(run.failedCount, 0);
    if (state.filter === 'skipped') return numOr(run.skippedCount, 0);
    return 0;
  }

  function updateFilterCounts(run) {
    var target = run || state.run;
    var counts = {
      all: target ? numOr(target.total, state.items.length) : state.items.length,
      ok: target ? numOr(target.okCount, 0) : 0,
      failed: target ? numOr(target.failedCount, 0) : 0,
      skipped: target ? numOr(target.skippedCount, 0) : 0
    };
    el.filterButtons.forEach(function (button) {
      var span = button.querySelector('.cnt');
      if (!span) return;
      var key = button.dataset.filter || 'all';
      span.textContent = String(counts[key] !== undefined ? counts[key] : 0);
    });
  }

  function updateCounters(run) {
    var total = numOr(run.total, 0);
    var processed = numOr(run.processed, 0);
    var okCount = numOr(run.okCount, 0);
    var failedCount = numOr(run.failedCount, 0);
    var skippedCount = numOr(run.skippedCount, 0);
    var pending = (run.pending !== null && run.pending !== undefined) ? numOr(run.pending, 0) : Math.max(0, total - processed);
    el.countersText.textContent = '已处理 ' + processed + '/' + total + ' · 成功 ' + okCount
      + ' · 失败 ' + failedCount + ' · 跳过 ' + skippedCount + ' · 剩余 ' + pending;
    var percent = 0;
    if (total > 0) percent = Math.max(0, Math.min(100, Math.round((processed / total) * 100)));
    else if (isTerminal(run.status)) percent = 100;
    var indeterminate = total === 0 && isActiveStatus(run.status);
    el.progressFill.classList.toggle('indeterminate', indeterminate);
    el.progressFill.style.width = percent + '%';
    el.progressPct.textContent = (total > 0 || isTerminal(run.status)) ? percent + '%' : '—';
    el.progressWrap.setAttribute('aria-valuenow', String(percent));
    updateFilterCounts(run);
  }

  function updateTiming() {
    var run = state.run;
    if (!run) {
      el.timingText.textContent = '—';
      return;
    }
    var terminal = isTerminal(run.status);
    var started = parseDate(run.startedAt);
    var ended = parseDate(run.endedAt);
    var elapsed = NaN;
    if (Number.isFinite(started)) {
      var endPoint = (terminal && Number.isFinite(ended)) ? ended : Date.now();
      elapsed = Math.max(0, endPoint - started);
    }
    if (!Number.isFinite(elapsed) && run.stats && run.stats.elapsedMs !== null && run.stats.elapsedMs !== undefined) {
      elapsed = numOr(run.stats.elapsedMs, NaN);
    }
    var total = numOr(run.total, 0);
    var processed = numOr(run.processed, 0);
    var pending = (run.pending !== null && run.pending !== undefined) ? numOr(run.pending, 0) : Math.max(0, total - processed);
    var stats = run.stats || {};
    var avg = (stats.avgMs !== null && stats.avgMs !== undefined) ? numOr(stats.avgMs, null) : null;
    if (avg === null && !terminal && processed > 0 && Number.isFinite(elapsed)) avg = elapsed / processed;
    var eta = (!terminal && stats.etaMs !== null && stats.etaMs !== undefined) ? numOr(stats.etaMs, null) : null;
    if (eta === null && !terminal && avg !== null && pending > 0) eta = avg * pending;
    var parts = [];
    if (Number.isFinite(elapsed)) parts.push('已用时 ' + fmtDur(elapsed));
    if (!terminal) {
      if (eta !== null && pending > 0) parts.push('预计剩余 ' + fmtDur(eta));
      else if (processed > 0) parts.push('预计剩余 计算中…');
      else parts.push('等待开始…');
    } else {
      parts.push('已结束');
    }
    el.timingText.textContent = parts.join(' · ');
  }

  function startTick() {
    if (state.tickTimer) return;
    state.tickTimer = window.setInterval(updateTiming, 1000);
  }

  function stopTick() {
    if (state.tickTimer) {
      window.clearInterval(state.tickTimer);
      state.tickTimer = null;
    }
  }

  function updateRunError(error) {
    var box = el.runError;
    if (!error || (!error.message && !error.hint)) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.hidden = false;
    box.textContent = '';
    box.appendChild(make('div', 'error-head', error.message || '任务出错'));
    var extra = [];
    if (error.hint) extra.push(error.hint);
    if (error.code) extra.push('错误代码：' + error.code);
    if (extra.length) box.appendChild(make('div', 'error-sub', extra.join(' · ')));
  }

  function scrollLogToBottom() {
    if (!el.logAutoScroll.checked) return;
    el.logBox.scrollTop = el.logBox.scrollHeight;
  }

  function buildLogLine(log) {
    var entry = (log && typeof log === 'object') ? log : { message: String(log) };
    var line = make('div', 'log-line log-' + normalizeLogLevel(entry.level));
    line.appendChild(make('span', 'log-time', '[' + (fmtClock(entry.ts) || '--:--:--') + ']'));
    line.appendChild(make('span', 'log-msg', entry.message !== undefined && entry.message !== null ? entry.message : ''));
    return line;
  }

  function renderLogs(logs) {
    el.logBox.textContent = '';
    state.logs = [];
    state.logTrimmed = false;
    if (!Array.isArray(logs) || !logs.length) {
      el.logBox.appendChild(make('div', 'log-empty', '暂无日志'));
      return;
    }
    var tail = logs.slice(-MAX_LOG_LINES);
    var frag = document.createDocumentFragment();
    tail.forEach(function (log) {
      state.logs.push(log);
      frag.appendChild(buildLogLine(log));
    });
    el.logBox.appendChild(frag);
    if (logs.length > MAX_LOG_LINES) {
      state.logTrimmed = true;
      el.logBox.appendChild(make('div', 'log-line log-warn', '（日志过多，仅显示最近 ' + MAX_LOG_LINES + ' 条）'));
    }
    scrollLogToBottom();
  }

  function appendLog(log) {
    if (!log) return;
    var empty = el.logBox.querySelector('.log-empty');
    if (empty) el.logBox.removeChild(empty);
    var overflow = state.logs.length >= MAX_LOG_LINES;
    state.logs.push(log);
    el.logBox.appendChild(buildLogLine(log));
    while (state.logs.length > MAX_LOG_LINES) state.logs.shift();
    while (el.logBox.childElementCount > MAX_LOG_LINES && el.logBox.firstChild) {
      el.logBox.removeChild(el.logBox.firstChild);
    }
    if (overflow && !state.logTrimmed) {
      state.logTrimmed = true;
      toast('日志已达 ' + MAX_LOG_LINES + ' 行上限，界面仅保留最近日志', 'info', 3200);
    }
    scrollLogToBottom();
  }

  function clearLog() {
    state.logs = [];
    el.logBox.textContent = '';
    el.logBox.appendChild(make('div', 'log-empty', '暂无日志'));
  }

  function renderRun(run, options) {
    if (!run || typeof run !== 'object') return;
    var opts = options || {};
    state.run = run;
    state.runId = run.id || state.runId || '';
    if (Array.isArray(run.items)) {
      state.items = run.items.slice().sort(byIndex);
    } else if (!Array.isArray(state.items)) {
      state.items = [];
    }
    state.cancelRequested = false;
    el.runEmpty.hidden = true;
    el.runPanel.hidden = false;
    updateRunHeader(run);
    updateCounters(run);
    updateCurrent(run);
    updateStageLine(run);
    updateRunError(run.error);
    renderLogs(run.logs);
    rebuildTable();
    var active = isActiveStatus(run.status);
    if (!active) {
      setRunning(false);
      stopTick();
      updateTiming();
      scheduleCloseSSE(2500);
    } else {
      setRunning(true);
      updateTiming();
      if (!opts.noConnect && !state.es && state.runId) connectSSE(state.runId);
    }
    updateButtons();
  }

  /* ------------------------- 结果表（增量更新） ------------------------- */

  function filterMatches(status) {
    if (state.filter === 'all') return true;
    return status === state.filter;
  }

  function sortedFilteredItems() {
    var list = [];
    for (var i = 0; i < state.items.length; i += 1) {
      var item = state.items[i];
      if (!item) continue;
      if (filterMatches(item.status)) list.push(item);
    }
    list.sort(byIndex);
    return list;
  }

  function updateTableInfo() {
    if (!state.run) {
      el.tableInfo.textContent = '';
      return;
    }
    var filteredTotal = filterTotal();
    var shown = state.renderedIndexes.length;
    var parts = ['显示 ' + shown + ' / ' + filteredTotal + ' 条'];
    if (filteredTotal > MAX_TABLE_ROWS) parts.push('仅渲染前 ' + MAX_TABLE_ROWS + ' 条');
    el.tableInfo.textContent = parts.join(' · ');
  }

  function fillRow(tr, item) {
    var cells = tr._cells;
    if (!cells) return;
    var index = numOr(item.index, 0);
    cells.idx.textContent = String(index + 1);
    var relPath = item.relPath || item.name || item.path || '';
    cells.path.textContent = relPath;
    cells.path.title = item.path || relPath;
    var status = item.status || 'pending';
    cells.status.textContent = '';
    cells.status.appendChild(make('span', 'badge ' + itemBadgeClass(status), itemStatusText(status)));
    var text = item.text || item.caption || (Array.isArray(item.tags) && item.tags.length ? item.tags.join(', ') : '');
    if (item.error && !text) {
      cells.preview.textContent = '';
      cells.preview.appendChild(make('span', 'preview-err', item.error.message || '处理失败'));
      cells.preview.title = item.error.message || '';
    } else {
      var preview = previewText(text, 120);
      if (!preview) {
        if (status === 'running') preview = item._stageLabel ? ('阶段 ' + item._stageLabel) : '处理中…';
        else if (status === 'skipped') preview = '（已跳过）';
        else if (status === 'pending') preview = '等待处理';
        else preview = '（无输出）';
      }
      cells.preview.textContent = preview;
      cells.preview.title = text ? previewText(text, 400) : '';
    }
    if (item.ms !== null && item.ms !== undefined) cells.ms.textContent = fmtMs(item.ms);
    else if (status === 'running') cells.ms.textContent = '进行中';
    else cells.ms.textContent = '—';
    tr.classList.toggle('is-running', status === 'running');
    tr.title = (item.path || '') + (item.error ? '\n' + (item.error.message || '') : '');
  }

  function createRow(item) {
    var tr = document.createElement('tr');
    tr.className = 'result-row';
    tr.dataset.index = String(item.index);
    tr.tabIndex = 0;
    var idxCell = make('td', 'c-idx');
    var pathCell = make('td', 'c-path');
    var statusCell = make('td', 'c-status');
    var previewCell = make('td', 'c-preview');
    var msCell = make('td', 'c-ms');
    tr.appendChild(idxCell);
    tr.appendChild(pathCell);
    tr.appendChild(statusCell);
    tr.appendChild(previewCell);
    tr.appendChild(msCell);
    tr._cells = { idx: idxCell, path: pathCell, status: statusCell, preview: previewCell, ms: msCell };
    tr.addEventListener('click', function () { openDetailByIndex(tr.dataset.index); });
    tr.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openDetailByIndex(tr.dataset.index);
      }
    });
    fillRow(tr, item);
    return tr;
  }

  function findPosition(index) {
    var arr = state.renderedIndexes;
    var low = 0;
    var high = arr.length;
    while (low < high) {
      var mid = (low + high) >> 1;
      if (arr[mid] < index) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  function insertRow(item) {
    var tr = createRow(item);
    var position = findPosition(item.index);
    var nextIndex = state.renderedIndexes[position];
    var nextRow = nextIndex === undefined ? null : state.rowById.get(nextIndex);
    state.renderedIndexes.splice(position, 0, item.index);
    state.rowById.set(item.index, tr);
    if (nextRow && nextRow.parentNode === el.resultBody) el.resultBody.insertBefore(tr, nextRow);
    else el.resultBody.appendChild(tr);
    el.tableEmpty.hidden = true;
    updateTableInfo();
  }

  function updateRow(item) {
    if (!item) return;
    var existing = state.rowById.get(item.index);
    if (existing) {
      fillRow(existing, item);
      return;
    }
    if (!filterMatches(item.status)) return;
    if (state.renderedIndexes.length >= MAX_TABLE_ROWS) {
      updateTableInfo();
      return;
    }
    insertRow(item);
  }

  function rebuildTable() {
    el.resultBody.textContent = '';
    state.rowById.clear();
    state.renderedIndexes = [];
    var items = sortedFilteredItems();
    var limit = Math.min(items.length, MAX_TABLE_ROWS);
    var frag = document.createDocumentFragment();
    for (var i = 0; i < limit; i += 1) {
      var item = items[i];
      var tr = createRow(item);
      state.rowById.set(item.index, tr);
      state.renderedIndexes.push(item.index);
      frag.appendChild(tr);
    }
    el.resultBody.appendChild(frag);
    el.tableEmpty.hidden = limit > 0;
    updateTableInfo();
  }

  function setFilter(filter) {
    state.filter = filter || 'all';
    el.filterButtons.forEach(function (button) {
      button.classList.toggle('active', button.dataset.filter === state.filter);
    });
    rebuildTable();
  }

  function getItemByIndex(index) {
    var target = numOr(index, NaN);
    if (!Number.isFinite(target)) return null;
    return state.items.filter(function (item) { return item && item.index === target; })[0] || null;
  }

  function openDetailByIndex(index) {
    var item = getItemByIndex(index);
    if (!item) return;
    openDetail(item);
  }

  /* ---------------------------- 图片详情弹窗 ---------------------------- */

  function isOptimizeItem(item) {
    if (!item || typeof item !== 'object') return false;
    if (state.run && state.run.mode) return normalizeRunMode(state.run.mode, 'basic') === 'optimize';
    return item.steps !== undefined || item.generatedPrompt !== undefined
      || item.existingTxtPath !== undefined || item.existingText !== undefined
      || item.existingTags !== undefined || item.comparison !== undefined
      || item.comparisonText !== undefined || item.diff !== undefined;
  }

  function optStepOf(item, key) {
    var steps = (item && Array.isArray(item.steps)) ? item.steps : [];
    for (var i = 0; i < steps.length; i += 1) {
      if (steps[i] && steps[i].key === key) return steps[i];
    }
    return null;
  }

  function optStepStatus(status) {
    var map = {
      pending: ['badge-idle', '等待'],
      running: ['badge-run', '进行中'],
      ok: ['badge-ok', '完成'],
      failed: ['badge-err', '失败'],
      skipped: ['badge-warn', '跳过']
    };
    return map[status] || ['badge-idle', status || '未知'];
  }

  function optSection(title) {
    var section = make('div', 'opt-detail-section');
    var head = make('div', 'opt-detail-head');
    head.appendChild(make('span', 'sub-title', title));
    section.appendChild(head);
    var body = make('div', 'opt-detail-body');
    section.appendChild(body);
    return { section: section, head: head, body: body };
  }

  function addCopyButton(head, copyKey, label, title) {
    var button = make('button', 'btn btn-sm', label || '复制');
    button.type = 'button';
    button.setAttribute('data-detail-copy', copyKey);
    if (title) button.title = title;
    head.appendChild(button);
    return button;
  }

  function makeTagChips(tags, kind, prefix) {
    var wrap = make('div', 'tag-chips');
    var list = Array.isArray(tags) ? tags : [];
    list.forEach(function (tag) {
      var value = (tag === null || tag === undefined) ? '' : String(tag);
      if (!value) return;
      var chip = make('span', 'tag-chip tag-chip-' + kind);
      if (prefix) chip.appendChild(make('span', 'tag-chip-mark', prefix));
      chip.appendChild(make('span', 'tag-chip-text', value));
      wrap.appendChild(chip);
    });
    if (!wrap.childElementCount) wrap.appendChild(make('span', 'opt-empty', '（无）'));
    return wrap;
  }

  function makeTagGroup(label, tags, kind, prefix) {
    var group = make('div', 'opt-tag-group');
    var head = make('div', 'opt-tag-head');
    head.appendChild(make('span', 'opt-tag-label opt-tag-label-' + kind, label));
    head.appendChild(make('span', 'opt-tag-count', String(Array.isArray(tags) ? tags.length : 0)));
    group.appendChild(head);
    group.appendChild(makeTagChips(tags, kind, prefix));
    return group;
  }

  function makeOptTextBlock(text, placeholder) {
    var value = (text === null || text === undefined) ? '' : String(text);
    if (!value.trim()) return make('div', 'opt-empty', placeholder || '（无内容）');
    return make('pre', 'opt-text mono', value);
  }

  function makeOptPathRow(label, value, copyKey, copyLabel) {
    var row = make('div', 'opt-path-row');
    row.appendChild(make('span', 'opt-path-k', label));
    row.appendChild(make('span', 'opt-path-v mono', value || '—'));
    if (copyKey && value) {
      var button = make('button', 'btn btn-sm', copyLabel || '复制');
      button.type = 'button';
      button.setAttribute('data-detail-copy', copyKey);
      row.appendChild(button);
    }
    return row;
  }

  function renderDetailOptimize(item) {
    var box = el.detailOptimize;
    if (!box) return;
    var optimize = isOptimizeItem(item);
    box.hidden = !optimize;
    box.textContent = '';
    if (!optimize) return;

    var run = state.run || {};
    var optConfig = (run.config && run.config.optimize) || {};
    var status = item.status || 'pending';
    var generatedPrompt = item.generatedPrompt || '';
    var comparison = item.comparison || null;
    var comparisonText = item.comparisonText || '';
    var existingText = item.existingText || '';
    var existingTags = Array.isArray(item.existingTags) ? item.existingTags : [];
    var existingTxtPath = item.existingTxtPath || '';
    var diff = item.diff || null;
    var backupPath = item.backupPath || null;
    var generateStep = optStepOf(item, 'generate');
    var compareStep = optStepOf(item, 'compare');

    /* ---- 执行步骤 ---- */
    var stepsSec = optSection('执行步骤');
    var rawSteps = (Array.isArray(item.steps) && item.steps.length) ? item.steps : null;
    if (rawSteps) {
      var stepList = make('div', 'opt-steps');
      rawSteps.slice().sort(function (a, b) { return numOr(a && a.n, 0) - numOr(b && b.n, 0); }).forEach(function (step) {
        if (!step || typeof step !== 'object') return;
        var pair = optStepStatus(step.status);
        var row = make('div', 'opt-step-row');
        row.appendChild(make('span', 'opt-step-n', step.n ? String(step.n) : '·'));
        row.appendChild(make('span', 'opt-step-label', step.label || ''));
        row.appendChild(make('span', 'badge ' + pair[0], pair[1]));
        row.appendChild(make('span', 'opt-step-ms mono', (step.ms !== null && step.ms !== undefined) ? fmtMs(step.ms) : '—'));
        if (step.error && step.error.message) row.appendChild(make('span', 'opt-step-err', step.error.message));
        row.classList.toggle('is-failed', step.status === 'failed');
        row.classList.toggle('is-skipped', step.status === 'skipped');
        stepList.appendChild(row);
      });
      stepsSec.body.appendChild(stepList);
    } else {
      var stepHint = '该条目没有步骤信息。';
      if (status === 'pending') stepHint = '等待处理…';
      else if (status === 'running') stepHint = '正在处理…';
      else if (status === 'skipped') stepHint = '该图片已跳过。';
      stepsSec.body.appendChild(make('div', 'opt-empty', stepHint));
    }
    box.appendChild(stepsSec.section);

    /* ---- 标签变化 ---- */
    var diffSec = optSection('标签变化');
    if (diff) {
      var added = Array.isArray(diff.added) ? diff.added : [];
      var kept = Array.isArray(diff.kept) ? diff.kept : [];
      var removed = Array.isArray(diff.removed) ? diff.removed : [];
      diffSec.head.appendChild(make('span', 'opt-detail-summary', '新增 ' + added.length + ' · 保留 ' + kept.length + ' · 移除 ' + removed.length));
      diffSec.head.appendChild(make('span', 'spacer'));
      diffSec.body.appendChild(makeTagGroup('新增', added, 'added', '+'));
      diffSec.body.appendChild(makeTagGroup('保留', kept, 'kept', ''));
      diffSec.body.appendChild(makeTagGroup('移除', removed, 'removed', '−'));
    } else {
      var diffHint = '暂无标签变化。';
      if (status === 'pending') diffHint = '等待处理…';
      else if (status === 'running') diffHint = '正在处理，完成后显示标签变化。';
      else if (status === 'skipped') diffHint = '该图片已跳过，未生成标签变化。';
      else if (status === 'failed') diffHint = '该条目处理失败，未生成标签变化（原 .txt 未被改写）。';
      diffSec.head.appendChild(make('span', 'spacer'));
      diffSec.body.appendChild(make('div', 'opt-empty', diffHint));
    }
    box.appendChild(diffSec.section);

    /* ---- 生成提示词 ---- */
    var genSec = optSection('生成提示词');
    genSec.head.appendChild(make('span', 'spacer'));
    if (generatedPrompt) {
      addCopyButton(genSec.head, 'prompt', '复制提示词', '复制步骤 1 生成的提示词');
      genSec.body.appendChild(makeOptTextBlock(generatedPrompt));
    } else {
      var genHint = '尚未生成提示词。';
      if (status === 'pending') genHint = '等待处理…';
      else if (status === 'running') genHint = '正在生成提示词…';
      else if (status === 'skipped') genHint = '该图片已跳过，未生成提示词。';
      else if (generateStep && generateStep.status === 'failed') {
        genHint = '步骤 1 失败：' + ((generateStep.error && generateStep.error.message) || '未生成提示词');
      } else if (status === 'failed') {
        genHint = (item.error && item.error.message) || '未生成提示词。';
      }
      genSec.body.appendChild(make('div', 'opt-empty', genHint));
    }
    box.appendChild(genSec.section);

    /* ---- 对比分析 ---- */
    var cmpSec = optSection('对比分析');
    cmpSec.head.appendChild(make('span', 'spacer'));
    var cmpRaw = comparisonText || (comparison && comparison.analysis) || '';
    if (comparison && comparison.parsed) {
      addCopyButton(cmpSec.head, 'analysis', '复制分析', '复制对比分析说明');
      var cmpGroups = [
        ['生成标签', comparison.generatedTags, 'generated', ''],
        ['保留标签', comparison.keepTags, 'keep', ''],
        ['缺失 / 建议新增', comparison.missingTags, 'missing', '+'],
        ['冲突 / 建议移除', comparison.conflictTags, 'conflict', '−']
      ];
      cmpGroups.forEach(function (entry) {
        cmpSec.body.appendChild(makeTagGroup(entry[0], entry[1], entry[2], entry[3]));
      });
      var analysis = comparison.analysis || '';
      if (analysis) {
        cmpSec.body.appendChild(make('div', 'opt-subhead', '分析'));
        cmpSec.body.appendChild(makeOptTextBlock(analysis));
      }
    } else if (cmpRaw) {
      addCopyButton(cmpSec.head, 'comparison', '复制对比原文', '复制步骤 2 模型原始输出');
      if (comparison && comparison.parsed === false) {
        cmpSec.body.appendChild(make('div', 'warn-box', '模型未返回可解析的 JSON 对比结果，以下为原始输出；步骤 3 会将其作为上下文继续使用。'));
      }
      cmpSec.body.appendChild(makeOptTextBlock(cmpRaw));
    } else {
      var onlyExisting = !!(optConfig && optConfig.onlyExisting);
      var cmpHint = '未执行对比分析。';
      if (status === 'pending') cmpHint = '等待处理…';
      else if (status === 'running') cmpHint = '正在处理…';
      else if (status === 'skipped') {
        cmpHint = onlyExisting
          ? '未找到非空的同名 .txt，已按「仅处理已有 .txt 的图片」设置跳过该图片，未执行对比。'
          : '该图片已跳过，未执行对比。';
        if (item.warning) cmpHint += '（' + item.warning + '）';
      } else if (status === 'failed') {
        if (item.error && item.error.stageLabel) {
          cmpHint = '处理在「' + item.error.stageLabel + '」失败，未生成对比结果。'
            + (item.error.message ? '（' + item.error.message + '）' : '');
        } else {
          cmpHint = '处理失败，未生成对比结果。';
        }
      } else if (compareStep && compareStep.status === 'skipped') {
        cmpHint = '已跳过步骤 2（对比已有 txt）：没有非空同名 .txt 可作为对比参考。';
        if (item.warning) cmpHint += '（' + item.warning + '）';
      } else if (compareStep && compareStep.status === 'failed') {
        cmpHint = '步骤 2 执行失败：' + ((compareStep.error && compareStep.error.message) || '未生成对比结果');
      } else if (compareStep && compareStep.status === 'running') {
        cmpHint = '正在对比已有 .txt…';
      } else if (compareStep && compareStep.status === 'pending') {
        cmpHint = '等待执行对比…';
      }
      cmpSec.body.appendChild(make('div', 'opt-empty', cmpHint));
    }
    box.appendChild(cmpSec.section);

    /* ---- 已有 txt ---- */
    var existingSec = optSection('已有 .txt');
    existingSec.head.appendChild(make('span', 'spacer'));
    if (existingText) addCopyButton(existingSec.head, 'existing', '复制已有 txt', '复制已有 .txt 原文（送入模型的部分）');
    if (existingTxtPath) existingSec.body.appendChild(makeOptPathRow('路径', existingTxtPath, 'existingPath', '复制路径'));
    if (existingText) {
      existingSec.body.appendChild(makeOptTextBlock(existingText));
      existingSec.body.appendChild(make('div', 'opt-note', '以上为送入模型的已有 txt 内容；超过「已有 txt 最大读取字符数」的部分会被截断。'));
      if (existingTags.length) {
        existingSec.body.appendChild(makeTagGroup('解析出的已有标签', existingTags, 'existing', ''));
      } else {
        existingSec.body.appendChild(make('div', 'opt-empty', '未能从已有 .txt 中解析出标签（仍会作为原文参考）。'));
      }
    } else {
      var existingHint = '没有已有 .txt（或内容为空）。';
      if (status === 'pending') existingHint = '等待读取已有 .txt…';
      else if (status === 'running') existingHint = '正在读取已有 .txt…';
      else if (status === 'skipped') existingHint = '没有非空的同名 .txt（若开启了「仅处理已有 .txt 的图片」则会被跳过）。';
      else if (status === 'failed') existingHint = '没有已有 .txt（或内容为空），或尚未读取。';
      existingSec.body.appendChild(make('div', 'opt-empty', existingHint));
      if (!existingTxtPath) existingSec.body.appendChild(make('div', 'opt-empty', '未记录同名 .txt 路径。'));
    }
    box.appendChild(existingSec.section);

    /* ---- 备份路径 ---- */
    var backupSec = optSection('备份路径');
    backupSec.head.appendChild(make('span', 'spacer'));
    if (backupPath) {
      addCopyButton(backupSec.head, 'backup', '复制备份路径', '复制 .txt.bak 路径');
      backupSec.body.appendChild(makeOptPathRow('备份文件', backupPath, null));
      backupSec.body.appendChild(make('div', 'opt-note', '原 .txt 已在该路径保留；若 .bak 之前已存在，则保留的是最初版本。'));
    } else {
      var backupEnabled = !(optConfig && optConfig.backupOriginal === false);
      var backupHint = '未创建备份。';
      if (status === 'pending') backupHint = '等待处理…';
      else if (status === 'running') backupHint = '写回前将创建备份（当前阶段尚未写回）。';
      else if (status === 'skipped') backupHint = '该图片已跳过，未写回，无需备份。';
      else if (status === 'failed') backupHint = '处理失败，未写回同名 .txt（若步骤 3 已生成备份，会保留为 .txt.bak）。';
      else if (!backupEnabled) backupHint = '「改写前备份原 .txt」已关闭，未创建备份。';
      else if (!existingText) backupHint = '原 .txt 不存在或为空，无需备份。';
      else backupHint = '本次未创建备份（可能原 .txt 为空，或尚未写回）。';
      backupSec.body.appendChild(make('div', 'opt-empty', backupHint));
    }
    box.appendChild(backupSec.section);
  }

  function renderDetailMeta(item) {
    el.detailMeta.textContent = '';
    var optimize = isOptimizeItem(item);
    var rows = [
      ['相对路径', item.relPath || ''],
      ['完整路径', item.path || ''],
      ['状态', itemStatusText(item.status)],
      ['耗时', item.ms !== null && item.ms !== undefined ? fmtMs(item.ms) : '—'],
      ['txt 文件', item.txtPath || '（未生成）'],
      ['标签数', Array.isArray(item.tags) ? String(item.tags.length) : '—']
    ];
    if (optimize) {
      rows.push(['已有 txt', item.existingTxtPath || '（无）']);
      rows.push(['已有标签', Array.isArray(item.existingTags) ? String(item.existingTags.length) + ' 个' : '—']);
      if (Array.isArray(item.lockedTags)) {
        rows.push(['锁定 tag', String(item.lockedTags.length) + ' 个']);
      }
      rows.push(['备份文件', item.backupPath || '（无）']);
    } else {
      if (Array.isArray(item.lockedTags)) {
        rows.push(['锁定 tag', String(item.lockedTags.length) + ' 个']);
      }
      if (item.backupPath) {
        rows.push(['备份文件', item.backupPath]);
      }
    }
    rows.forEach(function (row) {
      var line = make('div', 'meta-row');
      line.appendChild(make('span', 'meta-k', row[0]));
      line.appendChild(make('span', 'meta-v', row[1] || '—'));
      el.detailMeta.appendChild(line);
    });
  }

  function renderDetailError(error) {
    var box = el.detailError;
    if (!error || (!error.message && !error.hint)) {
      box.hidden = true;
      box.textContent = '';
      return;
    }
    box.hidden = false;
    box.textContent = '';
    box.appendChild(make('div', 'error-head', error.message || '处理失败'));
    var extra = [];
    if (error.hint) extra.push(error.hint);
    if (error.stageLabel) extra.push('失败步骤：' + error.stageLabel);
    else if (error.stage) extra.push('失败步骤：' + error.stage);
    if (error.code) extra.push('错误代码：' + error.code);
    if (extra.length) box.appendChild(make('div', 'error-sub', extra.join(' · ')));
  }

  function renderDetail(item) {
    if (!item) return;
    state.detailItem = item;
    el.detailTitle.textContent = item.name || basename(item.path) || '图片详情';
    if (el.detailTextLabel) el.detailTextLabel.textContent = isOptimizeItem(item) ? '优化结果' : '输出文本';
    var nextSrc = item.path ? (API.image + '?path=' + encodeURIComponent(item.path)) : '';
    if (nextSrc) {
      if (el.detailImg.getAttribute('src') !== nextSrc) {
        el.detailImg.hidden = false;
        el.detailImgFallback.hidden = true;
        el.detailImg.src = nextSrc;
      }
    } else {
      el.detailImg.removeAttribute('src');
      el.detailImg.hidden = true;
      el.detailImgFallback.hidden = false;
    }
    renderDetailMeta(item);
    var text = item.text || item.caption || (Array.isArray(item.tags) && item.tags.length ? item.tags.join(', ') : '');
    el.detailText.value = text || '';
    renderDetailError(item.error);
    if (el.detailLocked) {
      var lockedList = Array.isArray(item.lockedTags) ? item.lockedTags : [];
      el.detailLocked.hidden = !lockedList.length;
      el.detailLocked.textContent = '';
      if (lockedList.length) {
        el.detailLocked.appendChild(make('div', 'lock-tags-detail-head', '🔒 已锁定原 tag（' + lockedList.length + '）'));
        el.detailLocked.appendChild(makeTagChips(lockedList, 'kept', ''));
      }
    }
    var warning = item.warning ? String(item.warning) : '';
    el.detailWarn.hidden = !warning;
    el.detailWarn.textContent = warning;
    renderDetailOptimize(item);
  }

  function openDetail(item) {
    if (!item) return;
    renderDetail(item);
    openModal(el.detailModal);
    el.detailText.scrollTop = 0;
  }

  function fallbackCopy(value) {
    var area = document.createElement('textarea');
    area.value = value;
    area.setAttribute('readonly', 'readonly');
    area.style.position = 'fixed';
    area.style.top = '-1000px';
    area.style.left = '-1000px';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, area.value.length);
    var ok = false;
    try {
      ok = document.execCommand('copy');
    } finally {
      document.body.removeChild(area);
    }
    if (!ok) throw new Error('copy failed');
  }

  function copyText(text, successMessage) {
    var value = (text === null || text === undefined) ? '' : String(text);
    if (!value) {
      toast('没有可复制的内容', 'warn');
      return;
    }
    var finish = function () { toast(successMessage || '已复制到剪贴板', 'ok', 2000); };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(value).then(finish, function () {
        try { fallbackCopy(value); finish(); } catch (err) { toast('复制失败，请手动选中文本复制', 'err'); }
      });
      return;
    }
    try { fallbackCopy(value); finish(); } catch (err) { toast('复制失败，请手动选中文本复制', 'err'); }
  }

  function copyDetailText() {
    if (!state.detailItem) return;
    var text = el.detailText.value || state.detailItem.text || '';
    copyText(text, '输出已复制');
  }

  function copyDetailPath() {
    if (!state.detailItem) return;
    copyText(state.detailItem.path || '', '图片路径已复制');
  }

  function onDetailOptimizeClick(event) {
    var button = event.target.closest ? event.target.closest('[data-detail-copy]') : null;
    if (!button || !state.detailItem) return;
    var item = state.detailItem;
    var key = button.getAttribute('data-detail-copy');
    var value = '';
    if (key === 'prompt') value = item.generatedPrompt || '';
    else if (key === 'analysis') value = (item.comparison && item.comparison.analysis) || '';
    else if (key === 'comparison') value = item.comparisonText || (item.comparison && item.comparison.analysis) || '';
    else if (key === 'existing') value = item.existingText || '';
    else if (key === 'existingPath') value = item.existingTxtPath || '';
    else if (key === 'backup') value = item.backupPath || '';
    var messages = {
      prompt: '生成提示词已复制',
      analysis: '对比分析已复制',
      comparison: '对比原文已复制',
      existing: '已有 txt 已复制',
      existingPath: '已有 txt 路径已复制',
      backup: '备份路径已复制'
    };
    copyText(value, messages[key] || '已复制到剪贴板');
  }

  /* =========================== 11. SSE 运行控制 =========================== */

  function connectSSE(runId) {
    var id = runId || state.runId;
    if (!id) return;
    closeSSE();
    if (typeof window.EventSource !== 'function') {
      toast('当前浏览器不支持实时进度，将使用轮询刷新', 'warn', 4000);
      startPolling();
      return;
    }
    var source;
    try {
      source = new window.EventSource(API.runEvents + '?runId=' + encodeURIComponent(id));
    } catch (err) {
      toast('无法建立实时连接，将使用备用刷新', 'warn', 4000);
      startPolling();
      return;
    }
    state.es = source;
    source.onmessage = function (event) {
      var payload = null;
      try { payload = JSON.parse(event.data); } catch (err) { payload = null; }
      if (payload) handleRunEvent(payload);
    };
    source.onerror = function () {
      if (state.es !== source) return;
      handleSSEError();
    };
  }

  function closeSSE() {
    if (state.closeTimer) {
      window.clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
    if (state.es) {
      try { state.es.close(); } catch (err) { /* ignore */ }
      state.es = null;
    }
  }

  function scheduleCloseSSE(delay) {
    if (state.closeTimer) window.clearTimeout(state.closeTimer);
    state.closeTimer = window.setTimeout(function () {
      state.closeTimer = null;
      if (!state.running) closeSSE();
    }, delay || 2500);
  }

  function startPolling() {
    if (state.pollTimer) return;
    state.pollTimer = window.setInterval(function () {
      if (!state.runId) { stopPolling(); return; }
      api('GET', API.run + '?runId=' + encodeURIComponent(state.runId)).then(function (data) {
        var run = data && data.run;
        if (!run) {
          stopPolling();
          closeSSE();
          return;
        }
        renderRun(run, { noConnect: true });
        if (isTerminal(run.status)) {
          stopPolling();
          closeSSE();
          setRunning(false);
          updateTiming();
        }
      }).catch(function (err) {
        /* 服务可能重启中，保持轮询；但任务已不存在（404）时停止，避免无效轮询 */
        var code = err && err.code;
        if (err && (err.status === 404 || code === 'NOT_FOUND' || code === 'RUN_NOT_FOUND')) {
          stopPolling();
          closeSSE();
          setRunning(false);
          updateButtons();
        }
      });
    }, 2500);
  }

  function stopPolling() {
    if (state.pollTimer) {
      window.clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function handleSSEError() {
    if (!state.runId) {
      closeSSE();
      return;
    }
    if (!state.sseErrorShown) {
      state.sseErrorShown = true;
      toast('实时连接中断，正在自动重连并启用备用刷新', 'warn', 4000);
    }
    startPolling();
    if (state.run && isTerminal(state.run.status)) closeSSE();
  }

  function handleRunEvent(message) {
    if (!message || typeof message !== 'object') return;
    if (state.pollTimer) stopPolling();
    state.sseErrorShown = false;
    switch (message.kind) {
      case 'snapshot':
        if (message.run) renderRun(message.run, {});
        break;
      case 'state':
        applyRunState(message);
        break;
      case 'item-start':
        applyItemStart(message);
        break;
      case 'item-progress':
        applyItemProgress(message);
        break;
      case 'item-done':
        applyItemDone(message);
        break;
      case 'log':
        appendLog(message.log || message);
        break;
      case 'done':
        finishRun(message.run || null);
        break;
      default:
        break;
    }
  }

  function mergeCounters(counters) {
    if (!state.run || !counters || typeof counters !== 'object') return;
    ['total', 'processed', 'okCount', 'failedCount', 'skippedCount', 'pending'].forEach(function (key) {
      if (counters[key] !== null && counters[key] !== undefined) {
        state.run[key] = numOr(counters[key], state.run[key]);
      }
    });
    updateCounters(state.run);
    updateTiming();
  }

  function applyRunState(message) {
    if (!state.run || !message) return;
    var run = state.run;
    if (message.status) run.status = message.status;
    if (message.startedAt !== undefined) run.startedAt = message.startedAt;
    if (message.endedAt !== undefined) run.endedAt = message.endedAt;
    if (message.error !== undefined) run.error = message.error;
    if (message.current !== undefined) run.current = message.current;
    if (message.counters) mergeCounters(message.counters);
    updateStatusPill(run.status);
    updateCurrent(run);
    updateStageLine(run);
    updateRunError(run.error);
    updateCounters(run);
    updateTiming();
    var active = isActiveStatus(run.status);
    if (!active) {
      state.cancelRequested = false;
      setRunning(false);
      stopTick();
      updateTiming();
      scheduleCloseSSE(2500);
    } else if (!state.running) {
      setRunning(true);
    }
    updateButtons();
  }

  function applyItemStart(message) {
    if (!message || !state.run) return;
    var raw = message.item || null;
    var indexValue = (message.index !== undefined && message.index !== null)
      ? message.index
      : (raw ? raw.index : null);
    var index = numOr(indexValue, NaN);
    if (!Number.isFinite(index)) return;
    var incoming = Object.assign({}, raw || {}, { index: index, status: 'running' });
    var found = false;
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i] && state.items[i].index === index) {
        state.items[i] = Object.assign({}, state.items[i], incoming);
        found = true;
        break;
      }
    }
    if (!found) {
      // 与后端一致：超出明细上限的条目只随 item-done 汇总，避免结果表被超大任务撑爆
      if (!raw || index >= MAX_RUN_ITEMS) return;
      state.items.push(incoming);
      state.items.sort(byIndex);
    }
    var merged = getItemByIndex(index) || incoming;
    updateRow(merged);
    if (!state.run.current) {
      state.run.current = { index: merged.index, relPath: merged.relPath || merged.name || merged.path || '' };
      updateCurrent(state.run);
      updateStageLine(state.run);
    }
  }

  function applyItemProgress(message) {
    if (!message || !state.run) return;
    var current = message.current || null;
    var stage = message.stage || (current && current.stage) || null;
    var indexValue = (message.index !== undefined && message.index !== null)
      ? message.index
      : (current && current.index !== undefined && current.index !== null
        ? current.index
        : (state.run.current ? state.run.current.index : null));
    var index = numOr(indexValue, NaN);
    var item = Number.isFinite(index) ? getItemByIndex(index) : null;
    var relPath = (current && (current.relPath || current.path))
      || (item && (item.relPath || item.name))
      || (state.run.current && state.run.current.relPath)
      || '';
    if (Number.isFinite(index) || stage) {
      var nextCurrent = {};
      if (Number.isFinite(index)) nextCurrent.index = index;
      else if (state.run.current && state.run.current.index !== undefined) nextCurrent.index = state.run.current.index;
      if (relPath) nextCurrent.relPath = relPath;
      if (stage) nextCurrent.stage = stage;
      state.run.current = nextCurrent;
      updateCurrent(state.run);
      updateStageLine(state.run);
    }
    if (Number.isFinite(index) && stage) {
      var stageLabel = stageTextOf(stage);
      for (var i = 0; i < state.items.length; i += 1) {
        var entry = state.items[i];
        if (!entry || entry.index !== index) continue;
        if (entry.status === 'pending' || entry.status === 'running') {
          state.items[i] = Object.assign({}, entry, { status: 'running', _stageLabel: stageLabel });
          updateRow(state.items[i]);
        }
        break;
      }
    }
  }

  function applyItemDone(message) {
    if (!message || !message.item || !state.run) return;
    var indexValue = message.index !== undefined && message.index !== null ? message.index : message.item.index;
    var index = numOr(indexValue, NaN);
    if (!Number.isFinite(index)) return;
    var item = Object.assign({}, message.item, { index: index });
    var found = false;
    for (var i = 0; i < state.items.length; i += 1) {
      if (state.items[i] && state.items[i].index === index) {
        var mergedItem = Object.assign({}, state.items[i], item);
        delete mergedItem._stageLabel;
        state.items[i] = mergedItem;
        found = true;
        break;
      }
    }
    if (!found) {
      delete item._stageLabel;
      state.items.push(item);
      state.items.sort(byIndex);
    }
    var merged = getItemByIndex(index) || item;
    updateRow(merged);
    if (message.counters) mergeCounters(message.counters);
    else updateCounters(state.run);
    if (state.run.current && state.run.current.index === index) {
      if (state.run.current.stage) {
        state.run.current = { index: state.run.current.index, relPath: state.run.current.relPath };
      }
      updateCurrent(state.run);
      updateStageLine(state.run);
    }
    if (state.detailItem && state.detailItem.index === index && el.detailModal && !el.detailModal.hidden) {
      renderDetail(merged);
    }
    updateButtons();
  }

  function finishRun(run) {
    closeSSE();
    stopPolling();
    stopTick();
    state.cancelRequested = false;
    if (run) renderRun(run, { noConnect: true });
    else if (state.run) renderRun(state.run, { noConnect: true });
    setRunning(false);
    updateTiming();
    updateButtons();
    var finalRun = state.run || {};
    var status = finalRun.status || 'completed';
    var okCount = numOr(finalRun.okCount, 0);
    var failedCount = numOr(finalRun.failedCount, 0);
    var skippedCount = numOr(finalRun.skippedCount, 0);
    var optimize = normalizeRunMode(finalRun.mode, state.mode) === 'optimize';
    if (status === 'failed') {
      var reason = (finalRun.error && finalRun.error.message) ? finalRun.error.message : '未知错误';
      toast((optimize ? '优化失败：' : '任务失败：') + reason, 'err', 6000);
    } else if (status === 'cancelled') {
      toast((optimize ? '优化已停止：成功 ' : '任务已停止：成功 ') + okCount + ' · 失败 ' + failedCount + ' · 跳过 ' + skippedCount, 'warn', 5000);
    } else {
      toast((optimize ? '优化完成：成功 ' : '任务完成：成功 ') + okCount + ' · 失败 ' + failedCount + ' · 跳过 ' + skippedCount,
        failedCount > 0 ? 'warn' : 'ok', 5000);
    }
  }

  /* ======================= 12. 开始 / 停止 / 重试 ======================= */

  function startRun(options) {
    var opts = options || {};
    var onlyFiles = (Array.isArray(opts.onlyFiles) && opts.onlyFiles.length) ? opts.onlyFiles : null;
    var mode = normalizeMode(opts.mode || state.mode);
    if (state.running || state.starting) {
      toast('已有任务正在运行，请先停止或等待完成', 'warn');
      return Promise.resolve();
    }
    if (state.scanning) {
      toast('正在扫描文件夹，请稍后再开始', 'warn');
      return Promise.resolve();
    }
    var folder = opts.folder || (el.folderInput.value || '').trim();
    var modelId = el.modelSelect.value || '';
    if (!modelId) {
      toast('请先选择视觉模型', 'warn');
      updateModelWarning();
      return Promise.resolve();
    }
    if (!folder) {
      toast('请先选择目标文件夹', 'warn');
      el.btnBrowseFolder.focus();
      return Promise.resolve();
    }
    if (!onlyFiles && getSelectedExts().length === 0) {
      toast('请至少勾选一个图片扩展名', 'warn');
      return Promise.resolve();
    }
    var model = getSelectedModel();
    if (isNonVision(model)) {
      var confirmed = window.confirm('当前选择的模型「' + modelId + '」不是视觉模型（vlm），无法读取图片。\n仍要开始' + (mode === 'optimize' ? '标签优化' : '打标') + '吗？（很可能全部失败）');
      if (!confirmed) return Promise.resolve();
    }
    var config = collectConfig();
    var body = { folder: folder, config: config, mode: mode };
    if (onlyFiles) body.onlyFiles = onlyFiles;
    state.starting = true;
    state.cancelRequested = false;
    updateButtons();
    return api('POST', API.run, body).then(function (data) {
      var run = (data && data.run) ? data.run : null;
      var runId = (data && data.runId) || (run && run.id) || '';
      var runMode = normalizeRunMode(run && run.mode, mode);
      if (runMode !== state.mode) {
        state.mode = runMode;
        writeStoredMode(runMode);
        resetRunView();
        applyModeUI();
      }
      state.runId = runId || state.runId;
      if (state.config) state.config.ui = mergeConfig(state.config.ui || {}, { lastFolder: folder });
      el.runEmpty.hidden = true;
      el.runPanel.hidden = false;
      if (run) renderRun(run, {});
      if (!run) setRunning(true);
      if (runId && !state.es) connectSSE(runId);
      var label = onlyFiles
        ? ((opts.label || '重试') + '任务已提交（' + onlyFiles.length + ' 个文件）')
        : (runMode === 'optimize' ? '标签优化任务已开始' : '任务已开始');
      toast(label, 'ok');
      if (window.innerWidth < 1100 && el.runPanel.scrollIntoView) {
        el.runPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }).catch(function (err) {
      if (err && err.code === 'BUSY') {
        toast('已有任务正在运行，正在接管该任务…', 'warn');
        return attachActiveRun();
      }
      toastError(err);
    }).then(function () {
      state.starting = false;
      updateButtons();
    });
  }

  function stopRun() {
    if (!state.running) {
      toast('当前没有正在运行的任务', 'info');
      return;
    }
    if (!state.runId) {
      toast('无法获取任务 ID，请刷新页面后重试', 'warn');
      return;
    }
    if (state.cancelRequested) {
      toast('已发送停止请求，请等待任务收尾', 'info');
      return;
    }
    var optimize = normalizeRunMode(state.run && state.run.mode, state.mode) === 'optimize';
    var confirmed = window.confirm(optimize
      ? '确定要停止正在进行的标签优化任务吗？\n已写回 / 生成的 .txt 不会回滚，未处理的图片会保留原状。'
      : '确定要停止正在进行的打标任务吗？\n已生成的 .txt 不会回滚，未处理的图片会保留原状。');
    if (!confirmed) return;
    state.cancelRequested = true;
    updateButtons();
    api('POST', API.runCancel, { runId: state.runId }).then(function () {
      toast('已发送停止请求，正在等待任务收尾…', 'info', 3500);
      window.setTimeout(function () {
        if (state.running) refreshRunSnapshot(state.runId);
      }, 5000);
    }).catch(function (err) {
      state.cancelRequested = false;
      updateButtons();
      toastError(err);
    });
  }

  function refreshRunSnapshot(runId) {
    var id = runId || state.runId;
    if (!id) return Promise.resolve();
    return api('GET', API.run + '?runId=' + encodeURIComponent(id)).then(function (data) {
      if (data && data.run) renderRun(data.run, {});
    }).catch(function () {
      /* 静默 */
    });
  }

  /** 清空运行面板并展示当前模式的空状态（切换模式 / 该模式无最近任务时使用）。 */
  function resetRunView() {
    closeSSE();
    stopPolling();
    stopTick();
    if (state.closeTimer) {
      window.clearTimeout(state.closeTimer);
      state.closeTimer = null;
    }
    state.run = null;
    state.runId = '';
    state.items = [];
    state.cancelRequested = false;
    state.logs = [];
    state.logTrimmed = false;
    state.sseErrorShown = false;
    state.rowById.clear();
    state.renderedIndexes = [];
    state.detailItem = null;
    state.filter = 'all';
    if (el.detailModal && !el.detailModal.hidden) closeModal(el.detailModal);
    setRunning(false);
    el.filterButtons.forEach(function (button) {
      button.classList.toggle('active', (button.dataset.filter || 'all') === 'all');
    });
    updateFilterCounts(null);
    updateStatusPill(null);
    el.runFolder.textContent = '—';
    el.runFolder.title = '';
    el.runModel.textContent = '—';
    el.runModel.title = '';
    el.runStarted.textContent = '—';
    el.runId.textContent = '—';
    el.runId.title = '';
    el.runMode.textContent = '—';
    el.runMode.className = 'badge badge-mode';
    el.currentFile.textContent = '—';
    el.currentFile.title = '';
    el.currentIndex.textContent = '';
    el.progressFill.classList.remove('indeterminate');
    el.progressFill.style.width = '0%';
    el.progressPct.textContent = '0%';
    el.progressWrap.setAttribute('aria-valuenow', '0');
    el.countersText.textContent = '已处理 0/0 · 成功 0 · 失败 0 · 跳过 0 · 剩余 0';
    el.timingText.textContent = '—';
    el.runError.hidden = true;
    el.runError.textContent = '';
    el.logBox.textContent = '';
    el.logBox.appendChild(make('div', 'log-empty', '暂无日志'));
    el.resultBody.textContent = '';
    el.tableEmpty.hidden = true;
    el.tableInfo.textContent = '';
    el.runPanel.hidden = true;
    el.runEmpty.hidden = false;
    updateEmptyState();
    updateStageLine(null);
    updateButtons();
  }

  /** 接管一个任务快照：切到其模式、清空旧面板并渲染 / 连接 SSE。 */
  function adoptRun(run, options) {
    if (!run || typeof run !== 'object') return;
    var opts = options || {};
    var targetMode = normalizeRunMode(run.mode, 'basic');
    state.mode = targetMode;
    writeStoredMode(targetMode);
    resetRunView();
    applyModeUI();
    renderRun(run, {});
    if (opts.announce && isActiveStatus(run.status)) {
      toast('检测到正在运行的' + modeLabel(targetMode) + '任务，已自动接管实时进度', 'info', 4000);
    }
  }

  function applyLatestRunData(data, target) {
    var run = (data && data.run) ? data.run : null;
    if (run && !runMatchesMode(run, target)) run = null;
    if (!run) {
      resetRunView();
      return;
    }
    var targetMode = normalizeRunMode(run.mode, target);
    if (targetMode !== state.mode) {
      state.mode = targetMode;
      writeStoredMode(targetMode);
      applyModeUI();
    }
    renderRun(run, {});
    if (isActiveStatus(run.status)) {
      toast('检测到正在运行的' + modeLabel(targetMode) + '任务，已自动接管实时进度', 'info', 4000);
    }
  }

  function loadLatestRunForMode(mode, options) {
    var target = normalizeMode(mode);
    if (state.mode !== target) return Promise.resolve();
    return api('GET', API.runLatest + '?mode=' + encodeURIComponent(target)).then(function (data) {
      if (state.mode !== target) return;
      applyLatestRunData(data, target);
    }).catch(function () {
      if (state.mode !== target) return;
      // 兼容旧版后端（mode 参数异常 / 接口异常）：退回全局最近任务，仍按模式过滤，避免串历史
      return api('GET', API.runLatest).then(function (data) {
        if (state.mode !== target) return;
        applyLatestRunData(data, target);
      }).catch(function () {
        if (state.mode !== target) return;
        resetRunView();
      });
    });
  }

  function resolveInitialRun() {
    return api('GET', API.runActive).then(function (data) {
      var run = (data && data.run) ? data.run : null;
      if (run && isActiveStatus(run.status)) {
        adoptRun(run, { announce: true });
        return;
      }
      return loadLatestRunForMode(state.mode, { quiet: true });
    }).catch(function () {
      // 旧版后端没有 /api/run/active：退回按模式取最近任务（若其仍在运行也会自动接管 SSE）
      return loadLatestRunForMode(state.mode, { quiet: true });
    });
  }

  function attachActiveRun() {
    return api('GET', API.runActive).then(function (data) {
      var run = (data && data.run) ? data.run : null;
      if (run) {
        adoptRun(run, {});
        toast('已接管正在运行的任务', 'ok');
        return;
      }
      return attachLatestRun();
    }).catch(function () {
      return attachLatestRun();
    });
  }

  function attachLatestRun() {
    return api('GET', API.runLatest).then(function (data) {
      var run = (data && data.run) ? data.run : null;
      if (!run) {
        toast('当前没有可接管的运行中任务', 'info');
        return;
      }
      adoptRun(run, {});
      toast(isActiveStatus(run.status) ? '已接管正在运行的任务' : '最近的任务已结束', isActiveStatus(run.status) ? 'ok' : 'info');
    }).catch(function (err) {
      toastError(err);
    });
  }

  function retryFailed() {
    if (state.running || state.starting) {
      toast('任务运行中，暂不能重试', 'warn');
      return;
    }
    if (!state.run) {
      toast('还没有可重试的任务', 'info');
      return;
    }
    var failed = state.items.filter(function (item) { return item && item.status === 'failed' && item.path; });
    if (!failed.length) {
      toast('当前任务没有失败项', 'info');
      return;
    }
    var folder = state.run.folder || (el.folderInput.value || '').trim();
    var mode = normalizeRunMode(state.run.mode, state.mode);
    startRun({
      onlyFiles: failed.map(function (item) { return item.path; }),
      folder: folder,
      label: '重试失败',
      mode: mode
    });
  }

  function retryAll() {
    if (state.running || state.starting) {
      toast('任务运行中，暂不能重试', 'warn');
      return;
    }
    if (!state.run) {
      toast('还没有可重试的任务', 'info');
      return;
    }
    var files = sortedFilteredItems().filter(function (item) { return item && item.path; });
    if (!files.length) {
      toast('当前筛选下没有可重试的文件', 'info');
      return;
    }
    var filterNames = { all: '全部', ok: '成功', failed: '失败', skipped: '跳过' };
    var filterLabel = filterNames[state.filter] || '全部';
    var mode = normalizeRunMode(state.run.mode, state.mode);
    var optimize = mode === 'optimize';
    var confirmed = window.confirm(optimize
      ? '将把当前筛选（' + filterLabel + '）中的 ' + files.length + ' 个文件按「标签优化」模式重新提交：已有 .txt 会作为参考并写回同名 .txt（按当前备份策略处理）。\n确定继续？'
      : '将把当前筛选（' + filterLabel + '）中的 ' + files.length + ' 个文件重新提交处理（已存在 .txt 时按当前「已存在」策略处理）。\n确定继续？');
    if (!confirmed) return;
    var folder = state.run.folder || (el.folderInput.value || '').trim();
    startRun({
      onlyFiles: files.map(function (item) { return item.path; }),
      folder: folder,
      label: '重试全部',
      mode: mode
    });
  }

  /* ========================= 13. 事件绑定 / 初始化 ========================= */

  function toggleHelp() {
    var opening = el.helpPanel.hidden;
    el.helpPanel.hidden = !opening;
    el.btnHelp.setAttribute('aria-expanded', String(opening));
    el.btnHelp.textContent = opening ? '收起说明 ▴' : '使用说明 ▾';
  }

  function toggleApiKeyVisibility() {
    var showing = el.apiKey.type === 'text';
    el.apiKey.type = showing ? 'password' : 'text';
    el.btnToggleKey.textContent = showing ? '显示' : '隐藏';
    el.btnToggleKey.setAttribute('aria-label', showing ? '显示 API Key' : '隐藏 API Key');
  }

  function onSettingsChanged(event) {
    var target = event.target;
    if (!target || !target.matches) return;
    if (target === el.outputMode) updateOutputModeUI();
    if (target === el.resizeEnabled) updateResizeUI();
    if (target === el.modelSelect) updateModelWarning();
    if (target === el.lockTags || (target.name === 'ifExists')) updateLockTagsUI();
    if (target === el.optBackupOriginal || target === el.optOnlyExisting || target === el.optLockTags) updateOptimizeTxtNote();
    if (!state.ready || state.applying) return;
    scheduleSave();
    updateStartHint();
  }

  function onFilterClick(event) {
    var button = event.target.closest ? event.target.closest('.filter-btn') : null;
    if (!button) return;
    setFilter(button.dataset.filter || 'all');
  }

  function onFolderInputKeydown(event) {
    if (event.key === 'Enter') {
      event.preventDefault();
      scanFolder();
    }
  }

  function bindEvents() {
    // 顶栏
    el.btnHelp.addEventListener('click', toggleHelp);
    el.modeTabs.forEach(function (tab) {
      tab.addEventListener('click', onModeTabClick);
      tab.addEventListener('keydown', onModeTabKeydown);
    });

    // 连接卡片
    el.btnToggleKey.addEventListener('click', toggleApiKeyVisibility);
    el.btnTestConn.addEventListener('click', testConnection);
    el.btnRefreshModels.addEventListener('click', function () { loadModels({ quiet: false }); });
    el.modelSelect.addEventListener('change', function () {
      updateModelWarning();
      updateButtons();
    });

    // 文件夹卡片
    el.btnBrowseFolder.addEventListener('click', openFolderModal);
    el.btnScan.addEventListener('click', function () { scanFolder(); });
    el.folderInput.addEventListener('keydown', onFolderInputKeydown);
    el.extInputs.forEach(function (input) {
      input.addEventListener('change', function () {
        var chip = input.closest('.chip');
        if (chip) chip.classList.toggle('on', input.checked);
        scheduleSave();
      });
    });

    // 提示词 / 输出
    el.presetSelect.addEventListener('change', applyPreset);
    el.outputMode.addEventListener('change', updateOutputModeUI);
    el.resizeEnabled.addEventListener('change', updateResizeUI);
    el.btnOptResetPrompts.addEventListener('click', resetOptimizePrompts);
    el.btnOptCopyBasicPrompt.addEventListener('click', copyBasicPromptToOptimize);

    // 左栏通用设置变更（input + change，防抖保存）
    el.settings.addEventListener('input', onSettingsChanged);
    el.settings.addEventListener('change', onSettingsChanged);

    // 运行控制
    el.btnStart.addEventListener('click', function () { startRun({}); });
    el.btnStop.addEventListener('click', stopRun);
    el.btnClearLog.addEventListener('click', clearLog);
    el.logAutoScroll.addEventListener('change', function () {
      if (el.logAutoScroll.checked) scrollLogToBottom();
    });
    el.filters.addEventListener('click', onFilterClick);
    el.btnRetryFailed.addEventListener('click', retryFailed);
    el.btnRetryAll.addEventListener('click', retryAll);

    // 目录浏览器
    el.brUp.addEventListener('click', function () {
      var parent = el.brUp.dataset.path || state.folderBrowser.parent;
      if (parent) loadFolderDir(parent);
    });
    el.brGo.addEventListener('click', function () { loadFolderDir((el.brPath.value || '').trim()); });
    el.brPath.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadFolderDir((el.brPath.value || '').trim());
      }
    });
    el.btnBrUse.addEventListener('click', useSelectedFolder);

    // 详情弹窗
    el.btnCopyText.addEventListener('click', copyDetailText);
    el.btnCopyPath.addEventListener('click', copyDetailPath);
    el.detailOptimize.addEventListener('click', onDetailOptimizeClick);
    el.detailImg.addEventListener('error', function () {
      el.detailImg.hidden = true;
      el.detailImgFallback.hidden = false;
    });

    // 弹窗关闭（遮罩 / 关闭按钮 / 取消按钮，统一 data-close 代理）
    document.addEventListener('click', function (event) {
      var closer = event.target.closest ? event.target.closest('[data-close]') : null;
      if (!closer) return;
      var id = closer.getAttribute('data-close');
      if (id) closeModal(document.getElementById(id));
    });
    document.addEventListener('keydown', function (event) {
      if (event.key === 'Escape' && hasOpenModal()) closeTopModal();
    });

    window.addEventListener('beforeunload', closeSSE);
  }

  function initCollapsibles() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-collapsible]'), function (card) {
      var toggle = card.querySelector('.card-toggle');
      var body = card.querySelector('.card-body');
      if (!toggle || !body) return;
      toggle.addEventListener('click', function () {
        var collapse = !body.hidden;
        body.hidden = collapse;
        toggle.textContent = collapse ? '＋' : '−';
        toggle.setAttribute('aria-expanded', String(!collapse));
        card.classList.toggle('collapsed', collapse);
      });
    });
  }

  function init() {
    state.mode = readStoredMode();
    bindEvents();
    initCollapsibles();
    applyModeUI();
    setConnState('checking', '检测中…');
    setConnStatus('muted', '正在连接本地服务…');
    setRunning(false);
    return loadConfig().then(function () {
      applyModeUI();
      return Promise.all([
        loadModels({ quiet: true }),
        loadHealth(),
        resolveInitialRun()
      ]);
    }).then(function () {
      updateButtons();
      updateOutputModeUI();
      updateResizeUI();
      updateOptimizeTxtNote();
      applyModeUI();
      if (!state.run) {
        resetRunView();
      }
      if (state.config && state.config.ui && state.config.ui.lastFolder) {
        if (!el.folderInput.value) el.folderInput.value = state.config.ui.lastFolder;
        scanFolder({ quiet: true });
      }
    });
  }

  function boot() {
    cacheDom();
    init().catch(function (err) {
      console.error('[图片打标器] 初始化失败', err);
      toast('初始化失败：' + ((err && err.message) || '未知错误'), 'err', 6000);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
