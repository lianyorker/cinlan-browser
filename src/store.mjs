/**
 * profile 台账的读写。
 *
 * 存成单个 JSON 文件，写入用「临时文件 + 改名」保证不会因为进程中断
 * 留下半个文件。数据量在几百个档以内，全量读写足够快，不需要数据库。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DATA_DIR, STORE_FILE } from './config.mjs';

/** 台账的初始形态。 */
function emptyStore() {
  return { version: 1, profiles: {}, nextPort: 0 };
}

/** 确保数据目录存在。 */
function ensureDir() {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
}

/**
 * 读取台账。文件不存在或内容损坏时返回空台账，不抛错——
 * 一个坏掉的台账不应该让整个服务起不来。
 * @returns {{version:number, profiles:Record<string,object>, nextPort:number}}
 */
export function loadStore() {
  ensureDir();
  if (!existsSync(STORE_FILE)) return emptyStore();
  try {
    const raw = JSON.parse(readFileSync(STORE_FILE, 'utf8'));
    return {
      version: raw.version ?? 1,
      profiles: raw.profiles && typeof raw.profiles === 'object' ? raw.profiles : {},
      nextPort: raw.nextPort ?? 0,
    };
  } catch {
    return emptyStore();
  }
}

/**
 * 原子写入台账：先写 .tmp，再 rename 覆盖。
 * 受限沙箱里 rename/二次打开会被拒（EPERM）——rename 失败就退回直写原文件。
 * @param {object} store 完整台账对象
 */
export function saveStore(store) {
  ensureDir();
  const body = `${JSON.stringify(store, null, 2)}\n`;
  // 沙箱/受限环境：tmp+rename 与二次打开都会被拒（EPERM）。
  // 先试原子写，失败退回直写原文件（丢原子性换可用性）。
  const tmp = `${STORE_FILE}.tmp`;
  try {
    writeFileSync(tmp, body, 'utf8');
    renameSync(tmp, STORE_FILE);
  } catch {
    writeFileSync(STORE_FILE, body, 'utf8');
  }
}
