// electron/ipc.mjs — 全部 IPC handler：启动/取消提取、打招呼、评分结果、历史归档、输出目录、CDP 状态、岗位增删改查。
import { app, BrowserWindow, ipcMain, shell, dialog } from 'electron';
import { resolve, basename } from 'node:path';
import { mkdirSync, existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { TIER_THRESHOLDS } from '../scripts/score-tiers.mjs';
import { summarizeScoredCandidate } from '../scripts/scored-candidate.mjs';
import { commentToHtml, formatComment } from '../scripts/format-comment.mjs';
import { termLog, sleep, outputDirUnder } from './util.mjs';
import { pinyinSearchText } from './pinyin.mjs';
import {
  hasRunningTask, isRunActive, sendStdinSignal, scheduleForceKill,
  cancelled, setCancelled,
  currentProcess,
  skipToScoring, setSkipToScoring,
  tailFlushRequested, setTailFlushRequested,
  aiAbortController, setAiAbortController,
  OUTPUT_DIR, setOutputDir,
  apiConfig, setApiConfig,
  cdpStatus, setCdpStatus,
} from './state.mjs';
import { CONFIG_DIR, saveApiConfig, listRecommendJobs, addRecommendJob, getRecommendJobDesc, inspectJobDescription, updateRecommendJob, renameRecommendJob, deleteRecommendJob } from './config.mjs';
import { isHistoryDir, listArchiveDirs, readRunMeta, buildRunMeta, resolveBatchSource, restoreHistoryToOutput, writeRunMeta } from './archive.mjs';
import { archiveRootFor, archiveOldOutput, hasBatchData, parseArchiveStamp } from '../scripts/progress-store.mjs';
import { searchCandidateIndex, clearCandidateIndex } from './candidate-index.mjs';
import { historyUsageBytes, candidateUsageBytes } from './data-usage.mjs';
import { hasScorableCandidates, nonEmptyCandidates, restoreScorableCandidates } from './scoring.mjs';
import { launchChrome, startCdpProxy } from './chrome.mjs';
import { runPipeline } from './pipeline.mjs';
import { runGreeting } from './greet.mjs';

// ISO 时间 → 「YYYY-MM-DD HH:mm」本地时间显示（历史记录用）
function isoToDisplayTime(iso) {
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return null;
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return null; }
}

// 输入框右键菜单允许的动作（edit-action 通道的白名单，见 registerIPC）。
// 动作名与 webContents 上的编辑命令同名，故只存名字、不建映射表 —— 少一处要跟着改的重复。
// 用 Set 而不是对象：既是「成员判断」的本来写法，也不会被 toString 这类原型键蒙混过关
const EDIT_ACTIONS = new Set(['cut', 'copy', 'paste', 'delete', 'selectAll']);

// 展示行：评语换成加粗版 HTML（renderer 用 innerHTML 渲染）。
// 纯文本 comment 不再随行过 IPC —— 评语很长，候选人查询一次可能回上千行，两份内容白传一遍。
// 加粗规则只有 scripts/format-comment.mjs 一份，别在渲染进程另写；入库的仍是纯文本。
// 展示时现排一遍：formatComment 幂等，历史存档里的旧格式（候选人查询的 jsonl 写入时就存了排版后的文本）
// 在这里一并修好，不用回头改存档
function toDisplayRow({ comment, ...row }) {
  return { ...row, commentHtml: commentToHtml(formatComment(comment)) };
}

// 读某个目录（当前输出目录 / 历史批次目录）下的 scored-candidates.json，
// 算好统计与排序后的明细。完成页与「历史批次详情」弹窗共用这一份，
// 保证两处显示的一览、分档、候选人顺序完全一致（只有数据来源目录不同）。
function buildScoringResults(dir) {
  const scoredPath = resolve(dir, 'scored-candidates.json');
  if (!existsSync(scoredPath)) return { available: false };
  try {
    const raw = JSON.parse(readFileSync(scoredPath, 'utf-8'));
    const candidates = nonEmptyCandidates(raw);
    if (!candidates) return { available: false };

    // 统计与明细都取同一次映射的结果（summarizeScoredCandidate 见 scripts/），
    // 免得「通过人数」和行上的「通过」标记各算各的
    const tiers = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };
    let passed = 0;
    let sum = 0;
    const list = candidates.map((c) => {
      const row = summarizeScoredCandidate(c);
      tiers[row.tier]++;
      if (row.passed) passed++;
      sum += row.score;
      return toDisplayRow(row);
    });
    // 分数从高到低排序，方便直接看到最值得打招呼的人
    list.sort((a, b) => b.score - a.score);
    return {
      available: true,
      total: candidates.length,
      passed,
      avgScore: Math.round((sum / candidates.length) * 10) / 10,
      passRate: Math.round((passed / candidates.length) * 1000) / 10,
      tiers,
      candidates: list,
    };
  } catch {
    return { available: false };
  }
}

// 打开一个目录给用户看：目录不存在 / 资源管理器打不开都如实返回，界面据此提示。
// 「打开输出目录」与「打开历史批次目录」共用这一份，别各写一遍错误映射
async function openDirectory(dirPath) {
  if (!dirPath || !existsSync(dirPath)) return { error: '目录不存在' };
  const openErr = await shell.openPath(dirPath);
  return openErr ? { error: openErr } : { ok: true };
}

// 路径是不是「当前输出目录」：继续提取 / 重新评分两个 handler 共用，别各写一遍 resolve 比对
const isOutputDir = (dirPath) => resolve(dirPath) === resolve(OUTPUT_DIR);

// ===== IPC 注册 =====
function registerIPC() {
  ipcMain.handle('start-extraction', (_event, opts) => {
    if (hasRunningTask()) return { error: '已有任务运行中' };
    const count = opts?.count ?? 20;
    const skipExtract = opts?.skipExtract || false;
    const source = opts?.source || 'chat';
    const job = opts?.job || '';
    const enableCopy = opts?.enableCopy !== false; // v1.4.4 模拟复制开关，默认开启
    // 消息页勾了「指定目标岗位」：评分改用该岗位在软件内的 JD（模板也跟着换）
    const jobJd = opts?.useJobJd === true;
    // 出错页的「重试」：pipeline 按本轮记下的失败步数接着跑
    // （步骤 2 失败只重评分、步骤 3 失败只重新导出），不再从步骤 1 重新提取
    const retry = opts?.retry === true;
    // extractAll 恒 false：界面已按「提取数量」提取（续跑/重评老批次才从 meta 还原 --all）
    runPipeline({ count, skipExtract, source, job, enableCopy, retry, jobJd });
    return { ok: true };
  });

  ipcMain.handle('cancel-extraction', () => {
    setCancelled(true);
    if (currentProcess) {
      // 写入 stdin 通知子进程自行清理（Windows 下 SIGTERM 不可靠）
      sendStdinSignal('CANCEL');
      // 给子进程 doCleanup 留出落盘进度的时间，超时强制杀（宽限值见 state.mjs）
      scheduleForceKill();
    }
    if (aiAbortController) { aiAbortController.abort(); setAiAbortController(null); }
    return { ok: true };
  });

  ipcMain.handle('skip-extraction', () => {
    setSkipToScoring(true);
    if (currentProcess) {
      sendStdinSignal('CANCEL');
      scheduleForceKill();
    }
    return { ok: true };
  });

  // 暂停/继续 步骤1 提取（仅对提取脚本生效；导出/打招呼进程的 currentProcess 被 _taskType 守卫排除）
  ipcMain.handle('pause-extraction', () => {
    if (currentProcess?._taskType !== 'extract') return { ok: false, reason: 'no-extract-process' };
    sendStdinSignal('PAUSE');
    setTailFlushRequested(true); // v1.8.3：让增量评分器把手头不满一批的零头立刻评完（进度跟上暂停点）
    return { ok: true };
  });

  ipcMain.handle('resume-current-extraction', () => {
    if (currentProcess?._taskType !== 'extract') return { ok: false, reason: 'no-extract-process' };
    sendStdinSignal('RESUME');
    return { ok: true };
  });

  // 批量打招呼。opts.retry 为真 = 只补上次失败名单里的人
  ipcMain.handle('start-greeting', (_event, opts) => {
    if (hasRunningTask()) return { error: '已有任务运行中' };
    const level = opts?.level ?? 4;
    const source = opts?.source || 'recommend';
    runGreeting(level, source, { retry: !!opts?.retry });
    return { ok: true };
  });

  ipcMain.handle('cancel-greeting', () => {
    setCancelled(true);
    if (currentProcess) {
      sendStdinSignal('CANCEL');
      scheduleForceKill();
    }
    return { ok: true };
  });

  // 获取评分候选人各等级人数（供打招呼 UI 展示）
  ipcMain.handle('get-greet-candidate-counts', () => {
    const scoredPath = resolve(OUTPUT_DIR, 'scored-candidates.json');
    if (!existsSync(scoredPath)) return { available: false, total: 0, counts: {} };
    try {
      const raw = JSON.parse(readFileSync(scoredPath, 'utf-8'));
      const candidates = raw.candidates || raw;
      if (!Array.isArray(candidates)) return { available: false, total: 0, counts: {} };
      const counts = { 5: 0, 4: 0, 3: 0, 2: 0, 0: 0 };
      for (const c of candidates) {
        const score = c.totalScore ?? c.jobRelevanceScore ?? 0;
        if (score >= TIER_THRESHOLDS[5]) counts[5]++;
        if (score >= TIER_THRESHOLDS[4]) counts[4]++;
        if (score >= TIER_THRESHOLDS[3]) counts[3]++;
        if (score >= TIER_THRESHOLDS[2]) counts[2]++;
        counts[0] = candidates.length;
      }
      return { available: true, total: candidates.length, counts };
    } catch {
      return { available: false, total: 0, counts: {} };
    }
  });

  // 完成页结果可视化：读取最近一次评分结果，返回统计与候选人明细
  ipcMain.handle('get-scoring-results', () => buildScoringResults(OUTPUT_DIR));

  // 目录可能被用户手动删掉 / 移走：别静默返回 ok，界面要据此提示
  ipcMain.handle('open-output', () => openDirectory(OUTPUT_DIR));

  ipcMain.handle('get-output-dir', () => OUTPUT_DIR);

  ipcMain.handle('select-output-dir', async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return { error: 'no window' };

    const result = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      defaultPath: OUTPUT_DIR,
    });

    if (result.canceled || !result.filePaths.length) return { canceled: true };

    const parentDir = result.filePaths[0];
    // 中间多一层软件名文件夹（<所选>/boss-candidate-tool/output）：选的是桌面/文档，数据也只进
    // 那个软件自己的文件夹，不在根目录摊一个 output。层级与 config.mjs 加载时保持一致
    const newDir = outputDirUnder(parentDir);
    mkdirSync(newDir, { recursive: true });
    setOutputDir(newDir);
    apiConfig.outputDir = parentDir;
    saveApiConfig(apiConfig);
    termLog(`[config] 输出目录已更改： ${newDir}`);
    return { path: newDir };
  });

  // 清空历史归档数据（<输出目录>/archive 下的全部批次目录）。
  // 扫哪些目录交给 listArchiveDirs()：归档目录的命名规则只在 progress-store 定义一次，
  // 这里不再自己 readdir + 校验名字。
  ipcMain.handle('clear-history', async () => {
    const archiveRoot = archiveRootFor(OUTPUT_DIR);
    let deletedCount = 0;
    let errorCount = 0;

    for (const { name, path } of listArchiveDirs()) {
      try {
        // Windows 文件锁问题：重试最多 3 次，每次等待 500ms
        let retries = 3;
        while (retries > 0) {
          try {
            rmSync(path, { recursive: true, force: true });
            break;
          } catch (e) {
            retries--;
            if (retries === 0) throw e;
            termLog(`[clear-history] ${name} 删除失败，${retries} 次重试…`, 'stderr');
            await sleep(500);
          }
        }
        termLog(`[clear-history] 已删除： ${name}`);
        deletedCount++;
      } catch (err) {
        termLog(`[clear-history] 删除失败 ${name}： ${err.message}`, 'stderr');
        errorCount++;
      }
    }

    return { ok: true, deleted: deletedCount, errors: errorCount, archiveRoot };
  });

  // v1.5.0: 历史记录 —— 列出所有历史归档批次（含当前输出目录里的未完成批次）；v1.12.0 起展示为居中弹窗
  ipcMain.handle('list-history', () => {
    const list = [];
    try {
      // 当前批次在输出目录根部，历史批次在 <输出目录>/archive/ 下
      const dirsToScan = [
        { dir: OUTPUT_DIR, name: basename(OUTPUT_DIR), isCurrent: true },
        ...listArchiveDirs().map((a) => ({ dir: a.path, name: a.name, isCurrent: false })),
      ];
      for (const { dir, name, isCurrent } of dirsToScan) {
        const candidatesPath = resolve(dir, 'zhipin-candidates.json');
        const scoredPath = resolve(dir, 'scored-candidates.json');
        const progressPath = resolve(dir, '.extract-progress.json');
        const hasCandidates = existsSync(candidatesPath);
        const hasScored = existsSync(scoredPath);
        const hasProgress = existsSync(progressPath);
        const hasExcel = existsSync(resolve(dir, 'candidates.xlsx'));
        // 当前输出目录/空归档批次（运行没产出任何数据）不展示，避免历史记录里混入空壳批次
        if (!(hasCandidates || hasScored || hasProgress || hasExcel)) continue;
        const info = {
          name,
          path: dir,
          isCurrent,
          hasCandidates,
          hasScored,
          hasProgress,
          hasExcel,
          hasScorable: hasCandidates || hasScored || hasProgress, // 有简历数据就能评分（完整/进度/已评分均可），用已算好的存在性判断，避免再解析候选人大文件
          // 这一批此刻是否真的在跑（只有当前批次可能）。历史记录里「进行中」蓝胶囊只认这个标记，
          // 不靠文件状态猜：提取中进度文件在、提取收尾时进度文件已被删而评分还没落盘，
          // 两种阶段的文件状态完全不同，靠文件猜「在不在跑」必然猜错（详见 renderer-history.js 那段注释）。
          // 用 isRunActive() 而非 hasRunningTask()：评分是在主进程内跑的，不占子进程（见 state.mjs）
          isRunning: isCurrent && isRunActive(),
        };
        const meta = readRunMeta(dir);
        // 重评工作副本不是独立批次：原批次跑完会被原地覆盖，这份副本（无论还留在输出目录，
        // 还是下一次运行被顺手归档成新批次）都不该在历史里再占一条，否则出现两份看起来一样、
        // 分数却不同的记录。跑的时候仍显示（蓝「进行中」），结果落盘后才收起。
        // 放在人数统计之前：那一步会 JSON.parse 几 MB 的评分结果，白白解析一份要丢弃的行。
        if (meta?.rescoredFrom) {
          if (!info.isCurrent) continue;
          if (!info.isRunning && (info.hasScored || info.hasExcel)) continue;
        }
        // 来源标签：meta 明确写的页面优先，其次数据文件写明的页面（meta 丢失/被盖成 chat 也能还原），
        // 都只是 chat/缺失才默认消息页——避免推荐批次误标成消息页，也避免消息批次显示「未知来源」。
        info.meta = { ...(meta || {}), source: resolveBatchSource(dir, meta) };
        // 显示时间：归档名带 YYYYMMDD-HHMM；当前目录用元数据的 startedAt
        // （没有元数据时退回批次里最新数据文件的修改时间，避免显示「时间未知」）
        // 重评工作副本改用原批次归档名里的时间：meta.startedAt 是这一批最初开跑的时间，
        // 与归档名（归档那一刻）常常不同，同一批在列表里会前后显示两个时间。
        // rescoredFrom 存的是目录名；老数据可能存了绝对路径，统一过一层 basename
        const stamp = parseArchiveStamp(name) || parseArchiveStamp(basename(meta?.rescoredFrom ?? ''));
        if (stamp) {
          const { ymd, hm } = stamp;
          info.time = `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)} ${hm.slice(0, 2)}:${hm.slice(2, 4)}`;
        } else if (meta?.startedAt) {
          info.time = isoToDisplayTime(meta.startedAt);
        }
        if (!info.time) {
          try {
            let t = 0;
            for (const f of ['candidates.xlsx', 'scored-candidates.json', 'zhipin-candidates.json', '.extract-progress.json']) {
              const p = resolve(dir, f);
              if (existsSync(p)) t = Math.max(t, statSync(p).mtimeMs);
            }
            if (t > 0) info.time = isoToDisplayTime(new Date(t).toISOString());
          } catch {}
        }
        // 人数：优先候选人文件，其次进度文件，再次评分结果（完成后 zhipin 会被清理，从 scored 读）
        if (info.hasCandidates) {
          try {
            const raw = JSON.parse(readFileSync(candidatesPath, 'utf-8'));
            const arr = nonEmptyCandidates(raw);
            info.candidateCount = arr ? arr.length : 0;
          } catch { info.candidateCount = 0; }
        } else if (info.hasProgress) {
          try {
            const p = JSON.parse(readFileSync(progressPath, 'utf-8'));
            info.candidateCount = p.processedCount ?? (Array.isArray(p.candidates) ? p.candidates.length : 0);
          } catch { info.candidateCount = 0; }
        } else if (info.hasScored) {
          try {
            const raw = JSON.parse(readFileSync(scoredPath, 'utf-8'));
            const arr = nonEmptyCandidates(raw);
            info.candidateCount = arr ? arr.length : 0;
          } catch { info.candidateCount = 0; }
        } else {
          info.candidateCount = 0;
        }
        list.push(info);
      }
      list.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1; // 当前未完成批次置顶
        return b.name.localeCompare(a.name);
      });
      return { ok: true, list };
    } catch (err) {
      return { error: `读取历史记录失败：${err.message}` };
    }
  });

  // v1.5.0: 删除单个历史归档批次
  ipcMain.handle('delete-history', async (_event, dirPath) => {
    // 删除唯一不接受当前输出目录的操作（见 archive.mjs 的 isHistoryDir）
    if (!dirPath || !isHistoryDir(dirPath, { allowCurrent: false })) {
      return { error: '目标不是历史归档目录，拒绝删除' };
    }
    try {
      // Windows 文件锁问题：重试最多 3 次，每次等待 500ms（与 clear-history 一致）
      let retries = 3;
      let lastErr = null;
      while (retries > 0) {
        try {
          rmSync(dirPath, { recursive: true, force: true });
          lastErr = null;
          break;
        } catch (e) {
          lastErr = e;
          retries--;
          if (retries > 0) { termLog(`[delete-history] 删除失败，${retries} 次重试…`, 'stderr'); await sleep(500); }
        }
      }
      if (lastErr) throw lastErr;
      termLog(`[delete-history] 已删除： ${dirPath}`);
      return { ok: true };
    } catch (err) {
      // 只回原因：渲染进程的 Toast 已经是「删除失败：」开头（renderer-history.js），
      // 这里再带一次前缀会显示成「删除失败：删除失败：EPERM…」
      return { error: err.message };
    }
  });

  // v1.5.0: 打开历史归档目录
  ipcMain.handle('open-history', (_event, dirPath) => openDirectory(dirPath));

  // v1.20.0: 历史批次详情 —— 点历史记录某批次，看该批次的评分一览与候选人（与完成页同源同排版）。
  // 只读，不切换当前输出目录、不动任何文件。
  ipcMain.handle('get-batch-results', (_event, dirPath) => {
    if (!dirPath) return { error: '缺少参数' };
    if (!isHistoryDir(dirPath)) return { error: '目标不是历史归档目录' };
    return buildScoringResults(dirPath);
  });

  // v1.20.0: 候选人查询 —— 跨批次按姓名（中文/拼音）检索历史 AI 评价
  ipcMain.handle('search-candidate-index', async (_event, query) => {
    const res = await searchCandidateIndex(CONFIG_DIR, query);
    if (Array.isArray(res?.candidates)) res.candidates = res.candidates.map(toDisplayRow);
    return res;
  });
  ipcMain.handle('clear-candidate-index', () => clearCandidateIndex(CONFIG_DIR));

  // 「清空……」按钮左边的占用提示（历史记录 / 候选人查询两个弹窗共用）：
  // 打开弹窗、删除 / 清空之后各算一次，数字与两个清空动作删掉的东西同口径（见 data-usage.mjs）。
  // kind 决定算哪一边：历史记录要递归扫全部归档，候选人数据只 stat 一个文件，别互相带累
  ipcMain.handle('get-data-usage', (_event, kind) => (
    kind === 'candidate' ? candidateUsageBytes() : historyUsageBytes()
  ));

  // v1.5.0: 继续提取 —— 还原历史批次为输出目录，用 --resume 续跑，跳过已提取项
  ipcMain.handle('resume-extraction', (_event, opts) => {
    if (hasRunningTask()) return { error: '已有任务运行中' };
    const dirPath = opts?.archiveDir;
    if (!dirPath) return { error: '缺少参数' };
    if (!isHistoryDir(dirPath)) return { error: '目标不是历史归档目录，无法继续提取' };
    const isCurrent = isOutputDir(dirPath);
    if (!existsSync(resolve(dirPath, '.extract-progress.json')) && !existsSync(resolve(dirPath, 'zhipin-candidates.json'))) {
      return { error: '该批次没有可继续的提取进度' };
    }

    if (!isCurrent) {
      const restored = restoreHistoryToOutput(dirPath);
      if (!restored.ok) return { error: restored.error };
    }

    // 用归档时记录的来源/岗位/数量继续跑；读不到元数据时退化为全量提取。
    // 来源取「meta 明确写的页面，否则数据文件写明的页面」，都不会因 meta 丢失/被盖成 chat 跑错页。
    const meta = readRunMeta(OUTPUT_DIR);
    const source = resolveBatchSource(OUTPUT_DIR, meta);
    const job = meta?.job || '';
    const extractAll = meta ? meta.extractAll !== false : true;
    const count = meta?.count || 0;
    const jobJd = meta?.jobJd === true;
    runPipeline({ count, extractAll, source, job, resume: true, jobJd });
    return { ok: true };
  });

  // v1.5.0: 用某个历史批次（或当前批次）的提取数据重新评分（跳过提取，换模型后重评）
  ipcMain.handle('rescore-from-history', (_event, opts) => {
    if (hasRunningTask()) return { error: '已有任务运行中' };
    const dirPath = opts?.archiveDir;
    if (!dirPath) return { error: '缺少参数' };
    if (!isHistoryDir(dirPath)) return { error: '目标不是历史归档目录，无法重新评分' };
    // 该批次只要有简历数据（完整提取 / 提了一半的进度 / 已评分结果）就能重新评分。
    // 先确认有数据再归档当前批次——否则归档完才发现没得评分，当前批次就白挪走了
    const noScorableError = '该批次没有可评分的数据（既无提取数据，也无评分结果）';
    if (!hasScorableCandidates(dirPath)) return { error: noScorableError };
    const isCurrent = isOutputDir(dirPath);
    // 输出目录里还躺着当前批次的结果 / 进度 / 扫描缓存。只把目标批次的数据塞进去会让两批文件混在
    // 一起：流水线按残留文件判断来源，消息页批次会被误当成推荐/搜索批次去做 JD 核对（消息页数据
    // 里的岗位名是候选人投的岗位，不一定是软件里的岗位文件名），于是弹「请重新选择目标岗位」，
    // 还会换错提示词模板。先照常归档当前批次，输出目录里就只剩下面还原的这一批。
    if (!isCurrent) {
      try {
        // 只有真实数据才归档（口径见 progress-store 的 hasBatchData）：只剩 meta 的空目录不值得单独建一批
        if (hasBatchData(OUTPUT_DIR)) archiveOldOutput(OUTPUT_DIR, false);
      } catch (err) {
        termLog(`[rescore] 归档当前批次失败：${err.message}`, 'stderr');
      }
    }
    try {
      const targetPath = resolve(OUTPUT_DIR, 'zhipin-candidates.json');
      const restored = restoreScorableCandidates(dirPath, targetPath);
      if (!restored) return { error: noScorableError };
      termLog(`[rescore] 已从历史批次恢复可评分数据： ${dirPath}`);
    } catch (err) {
      return { error: `恢复数据失败：${err.message}` };
    }
    const meta = readRunMeta(dirPath);
    // 来源取「该批次 meta 明确写的页面，否则数据文件写明的页面」
    const source = resolveBatchSource(dirPath, meta);
    const job = meta?.job || '';
    const extractAll = meta ? meta.extractAll !== false : true;
    const count = meta?.count || 0;
    // 批次元数据也一起还原：流水线按输出目录的 .run-meta.json 判断来源、岗位与评分口径，缺了它又会退回
    // 当前批次的口径。旧批次没有 meta 时按解析出的来源/岗位补一份。
    if (!isCurrent) {
      try {
        // 老批次没有 meta：用同一套形状补一份（存下来没有 jobJd，补出来的也不该有）
        const base = meta || buildRunMeta({ source, job, count, extractAll, jobJd: false });
        // rescoredFrom 标记「当前目录里这份是某个历史批次的重评工作副本」：跑完原批次会被原地覆盖，
        // 这份副本不该在历史记录里再占一条（否则出现两份看起来一样、分数却不同的记录）。
        // 存目录名而不是绝对路径：只用到「这是哪一批」和名字里的时间，换输出目录后路径会失效。
        // 只写在输出目录的 meta 里，写回原批次时会被 pipeline 摘掉。
        writeRunMeta(OUTPUT_DIR, { ...base, rescoredFrom: basename(dirPath) });
      } catch (err) {
        termLog(`[rescore] 还原批次元数据失败：${err.message}`, 'stderr');
      }
    }
    // skipExtract=true：pipeline 会读还原后的 meta 自己还原「指定目标岗位」（jobJd），不必再传。
    // rescoreDir 让这轮结束后把结果写回原批次目录（覆盖旧评分）
    runPipeline({ count, skipExtract: true, extractAll, source, job, rescoreDir: isCurrent ? '' : dirPath });
    return { ok: true };
  });

  // API 配置 + SMTP 配置（持久化到磁盘）
  ipcMain.handle('set-api-config', (_event, config) => {
    setApiConfig(config); // merge 语义：与内存默认值/已保存值合并，保留未提交字段
    saveApiConfig(apiConfig);
    return { ok: true };
  });

  ipcMain.handle('get-api-config', () => ({ ...apiConfig }));

  ipcMain.handle('get-api-config-status', () => {
    return { configured: !!(apiConfig.url && apiConfig.key && apiConfig.model) };
  });

  // 评分配置（维度 + 任职资格筛选项）
  ipcMain.handle('set-scoring-config', (_event, config) => {
    if (config.dimensions !== undefined) apiConfig.dimensions = config.dimensions;
    if (config.screeningCriteria !== undefined) apiConfig.screeningCriteria = config.screeningCriteria;
    saveApiConfig(apiConfig);
    termLog(`[config] 评分配置已保存`);
    return { ok: true };
  });

  ipcMain.handle('get-scoring-config', () => ({
    dimensions: apiConfig.dimensions || '',
    screeningCriteria: apiConfig.screeningCriteria || '',
  }));

  // CDP/Chrome 状态
  ipcMain.handle('get-cdp-status', () => ({ ...cdpStatus }));

  ipcMain.handle('retry-cdp-connection', async () => {
    if (cdpStatus.state === 'connected') return { ...cdpStatus };
    setCdpStatus({ state: 'connecting', message: '正在重试…', chromePort: null });
    startCdpProxy().catch(() => {});
    return { ...cdpStatus };
  });

  // 供「开始提取分析」按钮预检：Chrome 已就绪与否；未运行则自动拉起（渲染端若未连上会提示）
  ipcMain.handle('ensure-chrome-open', () => launchChrome({}));

  // GUI 版本号
  ipcMain.handle('get-app-version', () => app.getVersion());

  // —— 岗位增删改查（推荐牛人页岗位列表，存 jd-descriptions/*.txt，实现统一在 config.mjs） ——
  // 岗位列表，外加每条的「可搜索文本」（岗位名原文 + 拼音首字母串 + 全拼串，已转小写）：
  // 渲染进程搜索时只需一句 includes，原文匹配与拼音匹配合成一条路
  // （输入 xsqd 能搜到「显示驱动工程师」、输入 neihe/neih 能搜到「内核」）。
  // 拼音算不了 Node 模块，故在主进程算（见 pinyin.mjs）；随列表同一次返回，渲染进程不必再取一趟
  ipcMain.handle('get-recommend-jobs', () => {
    const jobs = listRecommendJobs();
    return { jobs, searchText: jobs.map(job => pinyinSearchText(job)) };
  });

  ipcMain.handle('add-recommend-job', (_event, jobName, jobDesc) => addRecommendJob(jobName, jobDesc));

  ipcMain.handle('get-recommend-job-desc', (_event, jobName) => getRecommendJobDesc(jobName));

  // 岗位描述够不够用（开始提取前预检）：返回 { state: 'ok' | 'missing' | 'short' }
  ipcMain.handle('check-job-description', (_event, jobName) => inspectJobDescription(jobName));

  ipcMain.handle('update-recommend-job', (_event, jobName, jobDesc) => updateRecommendJob(jobName, jobDesc));

  ipcMain.handle('rename-recommend-job', (_event, oldName, newName) => renameRecommendJob(oldName, newName));

  ipcMain.handle('delete-recommend-job', (_event, jobName) => deleteRecommendJob(jobName));

  // 输入框右键菜单的编辑动作（renderer-widgets.js 的自定义菜单调这里）。
  // 走 webContents 自带的编辑命令，而不是页面里的 document.execCommand：后者对 paste 是禁用的
  // （网页内容拿不到剪贴板读权限），cut/copy 又依赖用户手势，同一排菜单项行为会不一致；
  // webContents 这一套五个动作走同一条路，也不受权限与安全上下文影响。
  // 动作名过白名单，不接受渲染进程传任意方法名
  ipcMain.handle('edit-action', (event, action) => {
    if (!EDIT_ACTIONS.has(action)) return false;
    const wc = event.sender;
    if (!wc || wc.isDestroyed()) return false;
    wc[action](); // 作用在「该 webContents 里当前聚焦的元素」上，菜单自己不吃焦点就是为了这一步
    return true;
  });
}

export { registerIPC };
