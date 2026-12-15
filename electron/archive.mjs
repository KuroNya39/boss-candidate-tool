// electron/archive.mjs — 历史归档目录的元数据读取与还原（叶模块，供评分/主流程/IPC 共用）。
import { resolve, basename, dirname } from 'node:path';
import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { termLog } from './util.mjs';
import { OUTPUT_DIR } from './state.mjs';
import { ARCHIVE_DIR_NAME, ARCHIVE_NAME_RE, archiveRootFor, archiveOldOutput, hasBatchData, moveDirContents } from '../scripts/progress-store.mjs';

// 历史归档目录名校验：归档都放在 <输出目录>/archive/ 下，名字形如 YYYYMMDD-HHMM，
// 防止误删/误操作任意目录。规则本身在 progress-store（子进程归档也用同一套）。
export function archiveDirNameMatches(name) {
  return ARCHIVE_NAME_RE.test(name);
}

// 归档根目录里合法的批次目录名单（[{ name, path }]）。
// 「占用统计」「历史记录」这类只要名单的地方走这一处；归档命名规则改了也只改这里。
export function listArchiveDirs() {
  const root = archiveRootFor(OUTPUT_DIR);
  let entries = [];
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && archiveDirNameMatches(entry.name))
    .map((entry) => ({ name: entry.name, path: resolve(root, entry.name) }));
}

// 路径校验：dirPath 是否指向「当前输出目录」或一个合法的历史归档目录（<输出目录>/archive/ 下、
// 名字形如 YYYYMMDD-HHMM）。继续提取 / 重新评分 / 批次详情 / 删除批次都走这一条，
// 免得每个 handler 各写一遍目录比对。
// allowCurrent=false 用于「必须拒绝当前目录」的操作（删除历史批次）。
export function isHistoryDir(dirPath, { allowCurrent = true } = {}) {
  const resolved = resolve(dirPath);
  if (resolved === resolve(OUTPUT_DIR)) return allowCurrent;
  return resolve(dirname(resolved)) === archiveRootFor(OUTPUT_DIR)
    && archiveDirNameMatches(basename(resolved));
}

// 读取某目录里记录的运行元数据（来源/岗位/数量），供继续提取还原环境
export function readRunMeta(dir) {
  try {
    const metaPath = resolve(dir, '.run-meta.json');
    if (existsSync(metaPath)) return JSON.parse(readFileSync(metaPath, 'utf-8'));
  } catch {}
  return null;
}

// 写入批次元数据（readRunMeta 的反向操作）：文件名与缩进只在这里定，别各处手写 JSON.stringify
export function writeRunMeta(dir, meta) {
  writeFileSync(resolve(dir, '.run-meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
}

// 新建批次元数据的统一形状（正常一轮 / 评分后自愈补写 / 旧批次补 meta 都走它）：字段只在这一处改
export function buildRunMeta({ source, job, count, extractAll, jobJd }) {
  return {
    source,
    job: job || '',
    count,
    extractAll,
    // 只有消息页勾了「指定目标岗位」才记这个开关；推荐/搜索页本来就按岗位 JD 评分
    ...(jobJd ? { jobJd: true } : {}),
    startedAt: new Date().toISOString(),
  };
}

// 读取某目录批次的「数据自带页面证据」：提取子进程已把 --source 写进扫描缓存/进度/结果文件，
// 这些文件只会由「真正跑过该页面的那次提取」生成。而 .run-meta.json 可能因评分流程/旧版 bug
// 丢失或被覆盖成 chat，评分兜底还可能把错误的 chat 一路写进结果文件——
// 故 'chat' 只是默认值、不算证据（真正的消息页批次靠 meta 里的 chat 记录），
// 只有数据明确写了推荐/搜索等具体页面时才以它为准，优先级同 readScorableCandidates：
// 完整输出 → 进度 → 扫描缓存 → 评分结果。
export function readBatchSource(dir) {
  const pick = (name) => {
    const p = resolve(dir, name);
    if (!existsSync(p)) return null;
    try {
      const raw = JSON.parse(readFileSync(p, 'utf-8'));
      const s = raw?.source;
      return (typeof s === 'string' && s && s !== 'chat') ? s : null;
    } catch { return null; }
  };
  return pick('zhipin-candidates.json')
    || pick('.extract-progress.json')
    || pick('.scan-cache.json')
    || pick('scored-candidates.json')
    || null;
}

// 综合判断某目录批次在界面上应显示/续跑/评分所用的「页面来源」：
// 1) meta 里明确写了具体页面（推荐/搜索，非默认占位 chat）= 用户那批实际选的页面，最可信，直接用；
// 2) meta 只是 chat 或缺失（可能是旧版把别的页面盖成 chat，或 meta 丢失）→ 若数据里写了具体页面则以数据为准；
// 3) 都没线索才退回 chat（消息页是默认来源；真正的消息页批次 meta 本就记 chat）。
// 这样既不会让推荐批次被误标成消息页，也不会让消息页批次因 meta 丢失而显示「未知来源」。
export function resolveBatchSource(dir, meta) {
  const metaSrc = meta?.source;
  if (metaSrc && metaSrc !== 'chat') return metaSrc;
  return readBatchSource(dir) || metaSrc || 'chat';
}

// 把一个历史归档目录还原为当前输出目录：当前批次先归档（放进 archive/），再把目标批次搬回来。
// 归档目录就在输出目录内部，两边都只能逐个文件搬，不能整目录改名。
// 返回 { ok } 或 { error }。
export function restoreHistoryToOutput(dirPath) {
  try {
    // 当前批次先归档：只有真实数据才归档（只剩 meta 的残留不建空批次，口径见 hasBatchData），
    // 被锁文件由 archiveOldOutput 跳过
    if (hasBatchData(OUTPUT_DIR)) archiveOldOutput(OUTPUT_DIR, false);
    mkdirSync(OUTPUT_DIR, { recursive: true });
    moveDirContents(dirPath, OUTPUT_DIR, {
      skip: (name) => name === ARCHIVE_DIR_NAME, // 归档批次里不该再有 archive，防一手
      onSkip: (name) => termLog(`[resume] 输出目录已有同名项，跳过： ${name}`, 'stderr'),
      strict: true, // 搬不干净不能假装成功
    });
    termLog(`[resume] 已还原历史目录为输出目录： ${dirPath} → ${OUTPUT_DIR}`);
    return { ok: true };
  } catch (err) {
    termLog(`[resume] 还原目录失败： ${err.message}`, 'stderr');
    return { error: `还原历史目录失败：${err.message}` };
  }
}
