// archive.js —— 可选的长归档: 扩展推来的条目流式追加到本地 JSONL。
//
// 为什么需要: 扩展侧 chrome.storage.local 只有 10MB, 靠 3000 条上限硬扛。
// 这里多存一份(不挪走扩展里的), 便于事后按天手工翻查。
// 设计: 按天一个文件, 追加写, 单行一条 JSON。不写索引。
// ⚠ **只写不读**(v1.1.79 明确): MCP 侧目前**没有**归档查询工具, 工具面只拿到
//   { append, close, stats }。所以"AI 能回看更长历史"目前不成立 —— 要读请直接看
//   <archive-dir>/harvest-YYYY-MM-DD.jsonl(每行 {batchId, archivedAt, entry})。
//   补查询工具是个产品决策(会改工具计数与文档/闸门), 留待明确要求再做。
//
// 隐私: 只落扩展推上来的内容, 与扩展里的数据同源同口径, 不做额外外发。
// 清理: keepDays > 0 时, init() 会删掉比"今天 - keepDays"更早的 harvest-YYYY-MM-DD.jsonl。
// 默认 0 = 不清理 —— 删数据是不可逆动作, 必须用户显式要。

import fs from "node:fs";
import path from "node:path";

export class Archive {
  constructor(dir, { keepDays = 0, onError = () => {} } = {}) {
    this.dir = dir;
    this.enabled = false;
    this.stream = null;
    this.day = null;
    this.keepDays = keepDays;
    this.onError = onError;
    this.pendingClose = new Set();
    this.lineCache = new Map();
    this.statsInFlight = null;
  }

  async init() {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.enabled = true;
      if (this.keepDays > 0) this.pruned = this.prune(this.keepDays);
      return true;
    } catch {
      this.enabled = false;
      return false;
    }
  }

  /**
   * 删除超过保留期的日归档。只认 harvest-YYYY-MM-DD.jsonl 这个名字, 其它文件一律不动。
   * @param {number} keepDays >0
   * @returns {{removed: string[], kept: number}}
   */
  prune(keepDays = this.keepDays, { dryRun = false } = {}) {
    const removed = [];
    let kept = 0;
    if (!(keepDays > 0)) return { removed, kept };
    const cutoff = new Date(Date.now() - keepDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
    let names = [];
    try { names = fs.readdirSync(this.dir); } catch { return { removed, kept }; }
    for (const name of names) {
      const m = /^harvest-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
      if (!m) continue;
      if (m[1] < cutoff) {
        if (dryRun) { removed.push(name); continue; }
        try { fs.unlinkSync(path.join(this.dir, name)); removed.push(name); }
        catch { kept++; }
      } else kept++;
    }
    return { removed, kept };
  }

  _fileFor(day) {
    return path.join(this.dir, `harvest-${day}.jsonl`);
  }

  append(entries, { batchId } = {}) {
    if (!this.enabled || !Array.isArray(entries) || !entries.length) return 0;
    const day = new Date().toISOString().slice(0, 10);
    if (!this.stream || day !== this.day) {
      this.stream?.end();
      this.day = day;
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | (fs.constants.O_NOFOLLOW || 0);
      const stream = fs.createWriteStream(this._fileFor(day), { flags, mode: 0o600 });
      this.stream = stream;
      stream.on("error", (err) => {
        // open/write 错误异步发生，外层 try/catch 无法捕获。次批可以重建今日的流。
        if (this.stream === stream) this.stream = null;
        this.onError(err);
      });
      const closed = new Promise((resolve) => stream.once("close", resolve));
      this.pendingClose.add(closed);
      closed.then(() => this.pendingClose.delete(closed));
    }
    let n = 0;
    for (const e of entries) {
      try {
        this.stream.write(JSON.stringify({ batchId: batchId || null, archivedAt: new Date().toISOString(), entry: e }) + "\n");
        n++;
      } catch {
        break; // 磁盘满等情况: 停下, 不拖累主流程
      }
    }
    return n;
  }

  /**
   * 归档现状(只读聚合): 有没有在写、写了多少、最后一天是哪天。
   * 为什么需要: 开了 --archive-dir 却无从判断它是否在工作 —— 用户只能去翻目录。
   * 只读文件名与行数, 不解析内容(不做索引是本文件的既定设计)。
   * @returns {Promise<{dir: string, enabled: boolean, files: number, bytes: number, lines: number, days: string[], latest: string|null}>}
   */
  stats() {
    // 并发状态请求共享同一轮扫描；磁盘 I/O 不阻塞桥接事件循环。
    if (!this.statsInFlight) {
      this.statsInFlight = this._collectStats().finally(() => { this.statsInFlight = null; });
    }
    return this.statsInFlight;
  }

  async _collectStats() {
    const out = { dir: this.dir, enabled: this.enabled, files: 0, bytes: 0, lines: 0, days: [], latest: null };
    let dirents;
    try { dirents = await fs.promises.readdir(this.dir, { withFileTypes: true }); }
    catch { this.lineCache.clear(); return out; }
    const nextCache = new Map();
    const buffer = Buffer.allocUnsafe(128 * 1024);
    const fingerprint = ({ dev, ino, size, mtimeMs, ctimeMs }) => [dev, ino, size, mtimeMs, ctimeMs].join(":");
    for (const dirent of dirents) {
      const m = /^harvest-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(dirent.name);
      if (!m || !dirent.isFile()) continue;
      out.files++;
      out.days.push(m[1]);
      const name = dirent.name;
      const p = path.join(this.dir, name);
      let file;
      try {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
        file = await fs.promises.open(p, flags);
        const stat = await file.stat();
        if (!stat.isFile()) continue;
        out.bytes += stat.size;
        const key = fingerprint(stat);
        const cached = this.lineCache.get(name);
        if (cached?.key === key) {
          out.lines += cached.lines;
          nextCache.set(name, cached);
          continue;
        }
        let lines = 0;
        let pos = 0;
        while (pos < stat.size) {
          const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, stat.size - pos), pos);
          if (!bytesRead) break;
          for (let i = 0; i < bytesRead; i++) if (buffer[i] === 10) lines++;
          pos += bytesRead;
        }
        out.lines += lines;
        if (pos === stat.size && fingerprint(await file.stat()) === key) nextCache.set(name, { key, lines });
      } catch { /* 读不了就只统计文件数 */ }
      finally { if (file) await file.close().catch(() => {}); }
    }
    this.lineCache = nextCache;
    out.days.sort();
    out.latest = out.days.length ? out.days[out.days.length - 1] : null;
    return out;
  }

  async close() {
    const stream = this.stream;
    this.stream = null;
    stream?.end();
    await Promise.all(this.pendingClose);
  }
}
