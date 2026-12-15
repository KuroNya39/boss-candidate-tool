// renderer-dom.js —— 由原 renderer.js 第 1–88 行按顺序拆分；加载顺序即文件排列顺序，请勿调整
//
// 岗位列表从 config/jd-descriptions/ 目录动态加载

// ===== DOM 引用 =====
const stateInitial = document.getElementById('state-initial');
const stateRunning = document.getElementById('state-running');
const stateDone = document.getElementById('state-done');
const stateError = document.getElementById('state-error');
const btnStart = document.getElementById('btn-start');
const btnCancel = document.getElementById('btn-cancel');
const btnSkipExtract = document.getElementById('btn-skip-extract');
const btnPauseExtract = document.getElementById('btn-pause-extract');
// 图标 SVG 的统一工厂：sprite 的 path 数据只在 index.html 维护一份，各处按「id + 尺寸」生成引用。
// 放在 renderer-dom.js 而不是 renderer-widgets.js —— 它必须最先定义：index.html 的 <script> 里
// renderer-dom.js 排第一，本文件与后面的 renderer-widgets.js 都在**脚本求值时**就要调它建常量，
// 定义晚一个文件就会拿不到（函数声明有提升，同文件内前后无所谓）。
// 图标尺寸取 §7 的六档（12/14/16/18/20/28），由调用方按角色给。
// 20 那一档只给「墨迹占比偏小的图标」做等高微调（见 §7 墨迹微调），别按「这块地方大一点」去用。
function iconSvg(id, size) {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true"><use href="#${id}"/></svg>`;
}
// 暂停/继续 统一引用 sprite 里的 Material 图标（跳过的图标是静态 HTML，无需 JS 重建）
const SVG_PAUSE = iconSvg('icon-pause', 14);
const SVG_PLAY = iconSvg('icon-play', 14);
const SVG_CHEVRON_RIGHT = iconSvg('icon-chevron-right', 12);
const btnRestart = document.getElementById('btn-restart');
const btnRetry = document.getElementById('btn-retry');
const btnErrorBack = document.getElementById('btn-error-back');
const btnRetryChrome = document.getElementById('btn-retry-chrome'); // 顶栏 Chrome 重连按钮
const btnOpenDir = document.getElementById('btn-open-dir');
const btnSelectDir = document.getElementById('btn-select-dir');
// 左上角菜单：设置 / 历史记录 / 候选人查询的唯一入口（开关逻辑在 renderer-dialogs.js）。
// btnHistory 原先挂在设置折叠卡里，现在它是菜单的第二项，id 与 renderer-history.js 的绑定都没变
const btnMenu = document.getElementById('btn-menu');
const menuPanel = document.getElementById('menu-panel');
const btnOpenSettings = document.getElementById('btn-open-settings');
const settingsOverlay = document.getElementById('settings-overlay');
const btnSettingsClose = document.getElementById('btn-settings-close');
const btnHistory = document.getElementById('btn-history');
const historyOverlay = document.getElementById('history-overlay');
const historyDrawer = document.getElementById('history-drawer');
const historyList = document.getElementById('history-list');
const historyEmpty = document.getElementById('history-empty');
const btnHistoryClearAll = document.getElementById('btn-history-clear-all');
// 「清空……」按钮左边的占用提示（文本由 renderer-widgets.js 的 refreshDataUsage 填）
const historyUsage = document.getElementById('history-usage');
// v1.20.0 候选人查询（跨批次评价索引）与历史批次详情（从历史记录某一行打开，
// 与历史弹窗互切）。函数在 renderer-candidate-query.js
const btnCandidateQuery = document.getElementById('btn-candidate-query');
const candidateQueryOverlay = document.getElementById('candidate-query-overlay');
const candidateQueryInput = document.getElementById('candidate-query-input');
const candidateQueryClearInput = document.getElementById('candidate-query-clear-input');
const candidateQueryResults = document.getElementById('candidate-query-results');
const candidateQueryList = document.getElementById('candidate-query-list');
const candidateQueryHint = document.getElementById('candidate-query-hint');
const btnCandidateQueryClear = document.getElementById('btn-candidate-query-clear');
const candidateUsage = document.getElementById('candidate-usage');
const batchDetailOverlay = document.getElementById('batch-detail-overlay');
const batchDetailBox = document.getElementById('batch-detail-box');
const batchDetailSub = document.getElementById('batch-detail-sub');
const batchDetailBody = document.getElementById('batch-detail-body');
const batchDetailList = document.getElementById('batch-detail-list');
const batchDetailEmpty = document.getElementById('batch-detail-empty');
const batchDetailTierBars = document.getElementById('batch-detail-tier-bars');
const batchDetailStatExtracted = document.getElementById('batch-detail-stat-extracted');
const batchDetailStatPassed = document.getElementById('batch-detail-stat-passed');
const batchDetailStatAvg = document.getElementById('batch-detail-stat-avg');
const batchDetailStatRate = document.getElementById('batch-detail-stat-rate');
const countInput = document.getElementById('count-input');
const countInc = document.getElementById('count-inc'); // 提取数量自绘步进箭头（原生 spin 已隐藏）
const countDec = document.getElementById('count-dec');
const jobJdCheck = document.getElementById('job-jd-check');
const jobJdSection = document.getElementById('job-jd-section');
const enableCopyCheck = document.getElementById('enable-copy');
const outputDirSpan = document.getElementById('output-dir');
const runGridMain = document.getElementById('run-grid-main');
const jobSelectSection = document.getElementById('job-select-section');
const jobDisplay = document.getElementById('job-display');
const jobPickerOverlay = document.getElementById('job-picker-overlay');
const jobPickerList = document.getElementById('job-picker-list');
const jobPickerEmpty = document.getElementById('job-picker-empty');
const jobSearchInput = document.getElementById('job-search-input');
const jobSearchClear = document.getElementById('job-search-clear');
const jobDialogOverlay = document.getElementById('job-dialog-overlay');
const dialogJobName = document.getElementById('dialog-job-name');
const dialogJobDesc = document.getElementById('dialog-job-desc');
const btnDialogSave = document.getElementById('btn-dialog-save');
const btnDialogCancel = document.getElementById('btn-dialog-cancel');
const doneSummary = document.getElementById('done-summary');
const errorMessage = document.getElementById('error-message');

// 岗位选择状态
let selectedJob = '';
let jobList = [];
let jobSearchText = []; // 与 jobList 同序的「可搜索文本」（岗位名原文 + 拼音首字母），随列表一起刷新
let jobSearchQuery = ''; // 目标岗位搜索词（实时过滤岗位列表）
let selectedSource = 'chat'; // 当前选中的提取来源
// 本次运行要不要按「软件内的岗位描述」评分，以及要不要带岗位：
// 推荐/搜索页本就必选；消息页看「指定目标岗位」是否勾选。
// 岗位选择框显隐、开始 / 重试时传的岗位都从这一处取，别各自再拼一遍条件。
// needsJob 与主进程 scoring.mjs 的 usesFileJd 同一句式（非消息页一律要用岗位），
// 两个进程各读各的来源，形状一致才不会一边藏了选择框、另一边还在要岗位。
function runJobPlan(src = selectedSource) {
  const useJobJd = src === 'chat' && jobJdCheck.checked;
  const needsJob = src !== 'chat' || useJobJd;
  return { useJobJd, needsJob, job: needsJob ? selectedJob : '' };
}
// 打招呼只在推荐牛人页的名单上点按钮；recommend 系来源统一归 recommend
// （搜索/消息页不显示打招呼面板，不会走到这）。放最先加载的 dom，供 greet/ipc 共用
function greetSource() {
  return selectedSource === 'search' ? 'search' : 'recommend';
}

// 编辑岗位模式（非空时表示正在编辑已有岗位）
let editJobName = '';

// API 配置 DOM
const apiUrlInput = document.getElementById('api-url');
const apiKeyInput = document.getElementById('api-key');
const apiModelInput = document.getElementById('api-model');
const btnSaveConfig = document.getElementById('btn-save-config');

// 邮件配置 DOM
const emailPrefixInput = document.getElementById('email-prefix');
const smtpPassInput = document.getElementById('smtp-pass');
// 密码框的眼睛按钮：邮箱地址为空时要跟着一起禁用（见 renderer-ipc.js 的 updateSmtpPassState）
const smtpPassToggle = document.querySelector('.input-toggle[data-target="smtp-pass"]');

// 批量打招呼 DOM
const greetSection = document.getElementById('greet-section');
const greetLevel = document.getElementById('greet-level');
const greetCount = document.getElementById('greet-count');
const btnStartGreet = document.getElementById('btn-start-greet');
const btnCancelGreet = document.getElementById('btn-cancel-greet');
const greetProgress = document.getElementById('greet-progress');
const greetProgressBar = document.getElementById('greet-progress-bar');
const greetProgressText = document.getElementById('greet-progress-text');
const greetResult = document.getElementById('greet-result');

// 自动打招呼 DOM
const autoGreetSection = document.getElementById('auto-greet-section');
const autoGreetCheck = document.getElementById('auto-greet-check');
const autoGreetControls = document.getElementById('auto-greet-controls');
const autoGreetLevel = document.getElementById('auto-greet-level');
let autoGreetEnabled = false; // 本次分析是否自动打招呼

// 打招呼「重试」共享状态（renderer-greet.js / renderer-ipc.js 读写）。
// 上一轮有可重试失败（点过没成，多为太频繁/风控）时非空 = {level}，
// 主按钮随之变「重试」；全成功/换等级/回首页都置回 null（按钮回「开始打招呼」）。
// 只记 level 不记 source：重试时来源恒由 greetSource() 实时算（打招呼只在推荐牛人页，
// search/chat 到不了这），先存下来也没人读，属冗余状态
let greetRetry = null;
// 最近一次打招呼用的 {level}：跑完有失败时按它回填 greetRetry（重试沿用同档口径）
let lastGreetRun = null;
// 当前等级可打招呼人数：决定「开始打招呼」是否禁用（重试态固定可用）
let greetTargetCount = 0;

