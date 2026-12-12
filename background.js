// Web 工具箱 - service worker
// 职责: 域名授权消息中转 + 【录制引擎(chrome.debugger 后台捕获, 全程免 DevTools)】。
//
// 录制机制: chrome.debugger.attach 到用户所在 tab, 启用 Network domain,
// 每个请求事件带 request/response/请求体 —— 这是 BlazeMeter 扩展同款机制,
// 用户全程不需要 DevTools。代价: Chrome 顶部显示"正在调试"黄条(安全设计, 不可去除)。
//
// ⚠ MV3 生命周期(v0.2 "一个接口都录不上"的根因): service worker 空闲约 30s 被
// Chrome 杀掉, 被事件唤醒后**模块变量全部归零**。点开始后用户在页面填表单 30s+
// (期间零请求) → worker 被杀 → 提交请求唤醒 worker → domainsCache 已是 [] →
// 域名过滤把所有请求静默丢弃。修复:
//   1. 域名/状态在 worker 每次唤醒时(top-level)从 storage 重载;
//   2. 事件处理器全程同步判断(禁止 await 之后再过滤, 冷启动竞态会丢请求),
//      冷启动瞬间到达的请求先进缓冲, 加载完补处理;
//   3. harvest 写入串行化(并发读-改-写会互相覆盖丢条目);
//   4. 录不上时把原因(没配域名/请求走了别的域)通过 getRecInfo 暴露给 popup。
//
// 状态存储: chrome.storage.local
//   toolbox.recording : "idle" | "recording" | "paused"(状态机, 与 popup/面板共享)
//   toolbox.harvest   : { v: HARVEST_V, entries: [{...}] 录制数据(最新 3000 条, 多次录制累计)
//                       —— v0.3.6 起包一层带版本信封: 损坏显式报错、未来 schema 变更可迁移;
//                       旧版数据(裸数组)读时自动升级, 写出永远是信封格式
//   toolbox.debugTabs  : [tabId, ...] 当前 attach 着的 tab(停止时全部 detach)

const KEY_DOMAINS = "toolbox.domains";
const KEY_REC = "toolbox.recording";
const KEY_HARVEST = "toolbox.harvest";
const KEY_TABS = "toolbox.debugTabs";
const MAX_ENTRIES = 3000;
const KEEPALIVE_ALARM = "toolbox.recKeepalive";
const HARVEST_V = 1;          // 信封 schema 版本; 未来改条目结构时 +1 并写迁移
const HARVEST_BUDGET_RATIO = 0.75; // harvest 占 storage 配额的预算(留 25% 给其他 key)

// ---- 域名授权: chrome.permissions.request 必须由用户手势触发, 且不能在 service worker 里调 ----
// 所以授权动作由 popup/options 发起, worker 只做存储与查询。

chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.get([KEY_DOMAINS], (r) => {
    if (!Array.isArray(r[KEY_DOMAINS])) {
      chrome.storage.local.set({ [KEY_DOMAINS]: [] });
    }
  });
});

// ---- 域名匹配(录制过滤) ----
async function getDomains() {
  return new Promise((resolve) => {
    chrome.storage.local.get([KEY_DOMAINS], (r) => {
      resolve(Array.isArray(r[KEY_DOMAINS]) ? r[KEY_DOMAINS] : []);
    });
  });
}

function matchDomain(host, domains) {
  if (!domains || !domains.length) return false;
  return domains.some((d) => host === d || host.endsWith("." + d));
}

// ---- 录制引擎运行时状态(常驻模块变量, worker 唤醒时重载) ----
let domainsCache = null; // null = 还没从 storage 加载完(冷启动窗口)
let recState = "idle";   // "idle" | "recording" | "paused"
const earlyBuffer = [];  // 冷启动窗口到达的网络事件({src, method, params}), 状态加载完按序补处理
const EARLY_BUFFER_MAX = 5000;  // 上限: 域名清单始终加载不出来(存储异常)时不许无限增长
let earlyBufferDropped = false;
const unmatchedHosts = new Map(); // 被域名过滤掉的主机 → 次数("为什么录不上"的诊断线索)

async function loadRuntimeState() {
  domainsCache = await getDomains();
  const r = await chrome.storage.local.get([KEY_REC]);
  recState = r[KEY_REC] || "idle";
}

// worker 每次启动(含被事件唤醒)都跑一遍 —— 这是"录不上"修复的核心
const stateReady = (async () => {
  try {
    await loadRuntimeState();
    const buf = earlyBuffer.splice(0);
    for (const ev of buf) dispatchNetworkEvent(ev.src, ev.method, ev.params);  // 按原序重放(含 response/finished)
    // worker 被杀过又醒来(或浏览器重启后扩展自动激活): 恢复图标角标,
    // 让"还在录/暂停"在图标上一眼可见(recospec restoreActiveSession 同款)
    if (recState !== "idle") setBadge(recState);
  } catch { /* storage 异常时保持空配置, 诊断通道会暴露 */ }
})();

// 本 worker 存活期间, 域名/状态被其他页面(popup/options)修改时即时跟进
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[KEY_DOMAINS]) {
    const v = changes[KEY_DOMAINS].newValue;
    domainsCache = Array.isArray(v) ? v : [];
  }
  if (changes[KEY_REC]) {
    const v = changes[KEY_REC].newValue;
    recState = (v === "recording" || v === "paused") ? v : "idle";
  }
});

// ---- keepalive + 图标角标(recospec 同款工程实践) ----
// MV3 worker 约 30s 无活动就被杀。chrome.debugger 事件能唤醒 worker, 但唤醒后
// 已是"冷启动"——依赖 stateReady 补救。更稳的做法是录制期间用周期 alarm
// (最小粒度 0.4min)持续重置 idle 计时器, worker 全程不被杀, 事件零丢失。
chrome.alarms.onAlarm.addListener(() => { /* 命中即续命, 无需做事 */ });
function startKeepalive() {
  chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 }).catch(() => {});
}
function stopKeepalive() {
  chrome.alarms.clear(KEEPALIVE_ALARM).catch(() => {});
}

// 扩展图标角标: popup 关掉后, 用户看图标就知道在录/暂停(不用点开确认)
async function setBadge(state) {
  try {
    if (state === "recording") {
      await chrome.action.setBadgeText({ text: "REC" });
      await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
    } else if (state === "paused") {
      await chrome.action.setBadgeText({ text: "‖" });
      await chrome.action.setBadgeBackgroundColor({ color: "#b06000" });
    } else {
      await chrome.action.setBadgeText({ text: "" });
    }
  } catch { /* action API 不可用时静默 */ }
}

// attach 一个 tab 并启用 Network 监听
async function attachTab(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    diag("info", "attach", `attach tab ${tabId} 成功`);
  } catch (e) {
    // 已附加容错必须是大小写不敏感: 真实 Chrome 对已附加的 tab 抛的是
    // "Another debugger is already attached to the target with given id"(小写 already),
    // 老版本是 "Already attached to the target with given id"(大写)—— 此前只认大写,
    // 「暂停→继续」(同 tab 二次 attach, pause 不 detach 是设计: 在途请求要照常落库)
    // 在真实 Chrome 必炸"继续录制失败"(vm stub 永远成功掩盖了此路径, #178 实锤)。
    if (!/already attached/i.test(String(e))) {
      diag("error", "attach", `attach tab ${tabId} 失败: ${String(e).slice(0, 200)}`);
      throw e; // 已附加(自己暂停后继续/其他调试工具)则复用
    }
    diag("info", "attach", `tab ${tabId} 已附加(暂停后继续或被其他工具附加), 复用`);
  }
  await chrome.debugger.sendCommand({ tabId }, "Network.enable");
  // 控制台日志采集(与 Trae 插件的核心能力对齐): Runtime domain 才能拿到
  // console.* 调用与未捕获异常。只读事件流, 不注入脚本、不改变页面行为。
  // 失败不阻断录制 —— 老 Chrome / 受限页面可能拒绝, 录包能力不受影响。
  try {
    await chrome.debugger.sendCommand({ tabId }, "Runtime.enable");
  } catch (e) {
    diag("warn", "console", `Runtime.enable 失败(控制台日志不可用): ${String(e).slice(0, 120)}`);
  }
  const r = await chrome.storage.local.get([KEY_TABS]);
  const tabs = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
  if (!tabs.includes(tabId)) {
    tabs.push(tabId);
    chrome.storage.local.set({ [KEY_TABS]: tabs });
  }
}

async function detachTab(tabId) {
  try { await chrome.debugger.detach({ tabId }); } catch { /* 已断开 */ }
  const r = await chrome.storage.local.get([KEY_TABS]);
  const tabs = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
  const i = tabs.indexOf(tabId);
  if (i >= 0) {
    tabs.splice(i, 1);
    chrome.storage.local.set({ [KEY_TABS]: tabs });
  }
}

async function detachAll() {
  const r = await chrome.storage.local.get([KEY_TABS]);
  for (const t of (Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [])) {
    try { await chrome.debugger.detach({ tabId: t }); } catch { /* 忽略 */ }
  }
  try { await chrome.storage.local.set({ [KEY_TABS]: [] }); } catch { /* stopRecording 的 try/catch 接住 */ }
}

// 用户点了黄条上的"取消" / 其他扩展抢走调试器: attach 记录要同步清掉,
// 否则 popup 显示"录制中"却永远捕不到(静默失败)。
chrome.debugger.onDetach.addListener((src) => {
  if (src && src.tabId !== undefined) {
    // 桥接层(bridge-client.js)控制页面时会临时 attach/detach。那不是录制中断,
    // 不能清 attach 记录和 pending —— 否则 AI 点一下就让录制静默失效。
    const own = globalThis.toolboxBridgeOwnDetach;
    if (own && own.has(src.tabId)) return;
    diag("warn", "attach", `tab ${src.tabId} 调试器已分离(用户点了黄条"取消"? 或被其他工具抢走)`);
    // 分离 = 录制能力真的没了(用户点黄条"取消" / 被别的调试工具抢走): 状态机必须跟着回 idle。
    // 此前只清 attach 记录, recState 仍是 recording、徽章仍是 REC、面板照旧报"录制中",
    // 但后续事件一条都进不来 —— 界面在骗人(v1.3.8 修 R5-a)。
    detachTab(src.tabId).then(async () => {
      const r = await chrome.storage.local.get([KEY_TABS]);
      const left = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
      if (left.length || recState === "idle") return;  // 还有别的 tab 在录: 只清该 tab 的记录
      recState = "idle";
      try { await chrome.storage.local.set({ [KEY_REC]: "idle" }); } catch { /* 诊断通道会暴露 */ }
      stopKeepalive();             // 没有录制任务了, 允许 worker 休眠
      setBadge("idle");
      diag("info", "attach", "全部录制 tab 已分离, 录制状态回 idle");
    });
  }
});

// 扩展快捷键 / 命令面板(manifest.commands 定义)。
// 为什么需要: 没有 commands 时 chrome://extensions/shortcuts 是空的 —— 用户按快捷键没反应
// 也无处发现这个能力。这里复用**已有的** toolboxHandleMessage 与 sidePanel.open, 不另写一套。
if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command) => {
    (async () => {
      try {
        if (command === "open-options") { chrome.runtime.openOptionsPage(); return; }
        if (command === "open-side-panel") {
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (tab) await chrome.sidePanel.open({ tabId: tab.id }).catch(() => {});
          return;
        }
        if (command === "toggle-recording") {
          // 与 popup 按钮同一条消息路径: 录制中/暂停 → stop; 否则 → start(当前 tab)
          const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (!tab) return;
          if (tab.url && !/^https?:/i.test(tab.url)) {
            diag("warn", "attach", "快捷键: 当前页不是 http(s), 不发起录制");
            return;
          }
          const type = (recState === "recording" || recState === "paused") ? "stopRecording" : "startRecording";
          const payload = type === "startRecording" ? { type, tabId: tab.id } : { type };
          toolboxHandleMessage(payload, () => {});
        }
      } catch (e) {
        diag("warn", "attach", "快捷键处理失败: " + (e && e.message ? e.message : e));
      }
    })();
  });
}

// ---- 请求事件 → 条目(全程同步判断, 无 await 竞态) ----
// requestWillBeSent 带 url/method/headers/postData; 响应体等 loadingFinished 后异步补。
const pending = new Map(); // requestId -> item(等响应)

function handleRequestWillBeSent(params) {
  if (recState !== "recording") return;
  const r = params.request;
  let u;
  try { u = new URL(r.url); } catch { return; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return;
  if (!matchDomain(u.hostname, domainsCache)) {
    // 诊断: 记下被过滤的主机, popup 显示"捕到了但全被域名过滤"(典型: API 走了网关域)
    if (u.hostname) {
      unmatchedHosts.set(u.hostname, (unmatchedHosts.get(u.hostname) || 0) + 1);
      // 超上限淘汰【次数最少】的而非最老的: 高频多域名页面(20+ 统计/广告域)里,
      // 请求最多的网关域是"为什么录不上"最有价值的线索, 不能因插入序早被低频域挤掉;
      // 次数并列(全 1)时遍历序=插入序, 自然退化为 FIFO —— 两语义都保住。
      while (unmatchedHosts.size > 8) {
        let minK = null, minC = Infinity;
        for (const [k, c] of unmatchedHosts) if (c < minC) { minK = k; minC = c; }
        unmatchedHosts.delete(minK);
      }
    }
    return;
  }
  // body 归一化为字符串: CDP 的 request.postData 是对象({text, params...}), 直接存对象
  // 会让所有下游(replay fetch / JMX xmlEsc / PY pyStr / AI scrubLong / correlate diff)
  // 拿到 [object Object] 或直接炸(applyDynamics text.replace) —— 必须在录制入口取 .text。
  let body = null;
  if (r.postData) {
    if (typeof r.postData === "string") body = r.postData;
    else if (typeof r.postData.text === "string") body = r.postData.text;
    else if (Array.isArray(r.postData.params)) body = r.postData.params.map((p) => `${p.name}=${p.value ?? ""}`).join("&");
  }
  const item = {
    id: "r" + Date.now() + Math.random().toString(36).slice(2, 6),
    method: r.method,
    url: r.url,
    path: u.pathname,
    query: u.search.replace(/^\?/, ""),
    headers: r.headers || {},
    body,
    status: 0,
    mime: "",
    response: null,
    ts: new Date().toISOString(),
    startTs: params.timestamp || 0, // CDP MonotonicTime, 单位【秒】(小数), 见 loadingFinished 处换算
    durationMs: 0,
  };
  pending.set(params.requestId, item);
}

chrome.debugger.onEvent.addListener((src, method, params) => {
  // 只认 attach 过的 tab(Resume 换 tab 后旧 tab 可能仍 attach 着 → 双 tab 混录)。
  // 单 tab 录制模型: KEY_TABS 里只有当前目标。
  if (!src || typeof src.tabId !== "number") return;
  chrome.storage.local.get([KEY_TABS], (r) => {
    const tabs = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
    if (!tabs.includes(src.tabId)) return;
    dispatchNetworkEvent(src, method, params);
  });
  return; // 异步分流, 不阻塞事件循环
});

// ---------- 控制台日志(环形缓冲) ----------
// 与 harvest 分开: 日志量可达数万条且无业务价值, 进 harvest 会挤爆配额。
// 有界(500 条/256KB), 仅内存不落盘 —— worker 重启即清, 这是可接受的(日志是排障
// 辅助, 不是录制产物)。只在录制期间采集(attach 着才有 Runtime 事件)。
const MAX_CONSOLE = 500;
const MAX_CONSOLE_BYTES = 256 * 1024;
const consoleEntries = [];
let consoleBytes = 0;
let consoleSeq = 0;

// CDP 的 RemoteObject 可能是 {type,value} / {type,unserializableValue} / {type,description}
// 三种形态; 对象类型只给 description(如 "Object"), 这里是刻意不展开 —— 展开要发
// Runtime.getProperties 逐层请求, 一次 console.log 可能触发几十次 IPC, 拖慢页面。
function remoteToString(o) {
  if (!o || typeof o !== "object") return String(o);
  if (o.type === "string") return o.value != null ? String(o.value) : "";
  if (o.type === "undefined") return "undefined";
  if (o.unserializableValue != null) return String(o.unserializableValue);
  if (o.value !== undefined) return typeof o.value === "object" ? JSON.stringify(o.value) : String(o.value);
  return o.description != null ? String(o.description) : `[${o.type || "unknown"}]`;
}

function pushConsole(tabId, kind, params) {
  let level, text, extra = "";
  if (kind === "console") {
    // type: log/info/warning/error/debug/verbose/assert/table/dir/...
    level = params.type === "warning" ? "warn" : (params.type || "log");
    const args = Array.isArray(params.args) ? params.args : [];
    text = args.map(remoteToString).join(" ");
    // 调用栈只取最内层一帧的 url:line —— 完整 stackTrace 对排障价值低且占空间
    const frames = params.stackTrace && Array.isArray(params.stackTrace.callFrames) ? params.stackTrace.callFrames : [];
    if (frames.length) {
      const f = frames[0];
      extra = `${f.url || "(anonymous)"}:${(f.lineNumber ?? 0) + 1}`;
    }
  } else {
    level = "error";
    const d = params.exceptionDetails || {};
    const ex = d.exception || {};
    text = ex.description || remoteToString(ex) || d.text || "Uncaught exception";
    extra = d.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : "";
  }
  const e = {
    id: `c${++consoleSeq}`,
    ts: new Date().toISOString(),
    tabId,
    level: String(level).slice(0, 20),
    text: String(text).slice(0, 4000),
    src: String(extra).slice(0, 300),
  };
  consoleEntries.push(e);
  consoleBytes += e.text.length + e.src.length + 80;
  while (consoleEntries.length && (consoleEntries.length > MAX_CONSOLE || consoleBytes > MAX_CONSOLE_BYTES)) {
    const old = consoleEntries.shift();
    consoleBytes -= (old.text.length + old.src.length + 80);
  }
}

function clearConsole() {
  consoleEntries.length = 0;
  consoleBytes = 0;
}

function dispatchNetworkEvent(src, method, params) {
  // 控制台日志与网络请求分开收集: 日志只是诊断辅助, 不进 harvest(不污染导出集,
  // 不占录制配额), 独立有界缓冲, 停止录制后仍可查看排障。
  // 冷启动窗口(域名清单还没从 storage 加载完): **所有**网络事件按序缓冲, stateReady 后补处理。
  // 只缓冲 requestWillBeSent 是不够的(v1.3.8 修 R5-b): 同窗口到达的 response/finished 当时
  // pending 里还没有对应条目 → 直接 return 丢弃, 补处理只重放请求, 于是留下一条永不完成的
  // 死条目: 该请求既不入库也清不掉。缓冲设上限, 域名清单始终加载不出来时不至于撑爆内存。
  if (domainsCache === null && method.startsWith("Network.")) {
    if (earlyBuffer.length >= EARLY_BUFFER_MAX) {
      if (!earlyBufferDropped) {
        earlyBufferDropped = true;
        diag("error", "harvest", `冷启动窗口缓冲溢出(${EARLY_BUFFER_MAX} 条), 后续事件丢弃; 域名清单可能一直没加载成功`);
      }
      return;
    }
    earlyBuffer.push({ src, method, params });
    return;
  }
  if (method === "Runtime.consoleAPICalled") {
    pushConsole(src.tabId, "console", params);
    return;
  }
  if (method === "Runtime.exceptionThrown") {
    pushConsole(src.tabId, "exception", params);
    return;
  }
  if (method === "Network.requestWillBeSent") {
    handleRequestWillBeSent(params);
    return;
  }
  if (method === "Network.responseReceived") {
    const item = pending.get(params.requestId);
    if (!item) return;
    item.status = params.response.status;
    item.mime = params.response.mimeType || "";
    return;
  }
  if (method === "Network.loadingFinished") {
    const item = pending.get(params.requestId);
    if (!item) return;
    pending.delete(params.requestId);
    // 入列时序快照(v1.0.83 竞态修复): pushEntry 在下方 async IIFE 微任务里调, 可能晚于
    // clearHarvest; 在此同步点记 seq 才能区分"清空前的旧条目"(跳过 set)与"清空后的新条目"(正常写)。
    item.__clearSeq = harvestClearSeq;
    // 耗时: CDP MonotonicTime 差(单调时钟, 不受系统时钟调整影响)。
    // ⚠ 单位是【秒】(小数), 不是毫秒 —— DevTools 前端同源(har 导出也是 *1000)。
    // 字段缺失(旧 Chrome/mock)时保持 0, 列表/详情对 0 不展示。
    if (params && params.timestamp && item.startTs) {
      item.durationMs = Math.max(0, Math.round((params.timestamp - item.startTs) * 1000));
    }
    // 响应体(base64/文本)只能异步取; 取到后入列
    (async () => {
      try {
        const body = await chrome.debugger.sendCommand(src, "Network.getResponseBody", { requestId: params.requestId });
        // 响应体上限按 **UTF-8 字节**(200KB = 204800B)截断。此前用 .slice(0, 200000) 是
        // 按 UTF-16 码元数 —— 中文每字 3 字节, 20 万字符实际可到 ~600KB, 与注释/文档承诺
        // 的"200KB"差 3 倍, 直接吃掉 chrome.storage 的 10MB 配额。
        // 截断点回退到完整字符边界: 半个 UTF-8 序列会让 JSON 出现非法字节, 导出 HAR 后
        // 消费方解码就报错(保真可以少几字节, 但不能给坏数据)。
        item.response = body && body.base64Encoded
          ? "(binary/base64 略)"
          : utf8Slice((body && body.body) || "", 200 * 1024);
        // 占位串与真实文本长得一样, 必须带机器可判标记(v1.3.8 修 R4-b): 导出/HAR/链路重放
        // 才能知道「这条响应体原本是二进制, 已被丢弃」, 而不是真收到了这串字。
        if (body && body.base64Encoded) item.responseBase64 = true;
      } catch {
        item.response = ""; // 无 body(如 204)或已被浏览器丢弃
      }
      pushEntry(item);
    })();
    return;
  }
  if (method === "Network.loadingFailed") {
    pending.delete(params.requestId); // 失败请求(取消/断网)不录, 避免半截数据
  }
}

// ---------- 诊断环形缓冲(deepseek-pp log-buffer 模式) ----------
// 有界内存日志: 记 attach/detach/写入失败/配额裁剪等关键事件, 不落盘、不含
// payload/凭据、worker 重启即清。用户反馈"录不上"时可导出 JSON 快照, 不再靠嘴描述。
const MAX_DIAG_ENTRIES = 1000;
const MAX_DIAG_BYTES = 512 * 1024;
const diagEntries = [];
let diagBytes = 0;

// 单串 UTF-8 字节数(按码点累加): 与 utf8Slice 同一口径。
// 为什么不能直接 .length: 那是 UTF-16 码元数, 中文 1 码元 = 3 字节 —— 用码元计量等于把
// 512KB 上限悄悄放大到 ~1.5MB(实测 265000 码元 vs 666001 字节, 超上限 1.27 倍),
// 而注释/popup 承诺的是 512KB(v1.3.8 修 R3)。
function utf8Len(str) {
  const s = String(str == null ? "" : str);
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const cp = s.codePointAt(i);
    if (cp > 0xffff) { bytes += 4; i++; }        // 代理对: 4 字节, 占两个码元
    else if (cp > 0x7ff) bytes += 3;
    else if (cp > 0x7f) bytes += 2;
    else bytes += 1;
  }
  return bytes;
}

function diag(level, source, message) {
  try {
    const e = { ts: Date.now(), level, source, message: String(message).slice(0, 500) };
    diagEntries.push(e);
    diagBytes += utf8Len(JSON.stringify(e));   // 按 UTF-8 字节计, 与 512KB 的承诺同口径
    while (diagEntries.length && (diagEntries.length > MAX_DIAG_ENTRIES || diagBytes > MAX_DIAG_BYTES)) {
      diagBytes -= utf8Len(JSON.stringify(diagEntries.shift()));
    }
  } catch { /* 诊断自身永不影响主流程 */ }
}

// ---------- 录制数据信封编解码(deepseek-pp storage-codec 模式) ----------

// 解码存储值 → 条目数组。损坏/未知版本返回 null(调用方决定怎么呈现错误)。
function decodeHarvest(raw) {
  if (raw == null) return [];                       // 空 key = 正常空数据
  if (Array.isArray(raw)) return raw;               // v0 裸数组(旧版数据) → 原样读出, 写时升级为信封
  if (typeof raw === "object" && Array.isArray(raw.entries)) {
    if (raw.v === HARVEST_V) return raw.entries;    // 当前版本
    if (typeof raw.v === "number" && raw.v < HARVEST_V) {
      return raw.entries;                            // 旧版本 → 原样读(未来有 v2+ 时在这里做逐版迁移)
    }
    return null;                                    // 未来版本(降级场景): 不静默丢
  }
  return null;                                       // 结构损坏
}

// 条目数组 → 信封(写前先过一遍编码, encode/decode 对称校验)
function encodeHarvest(arr) {
  return { v: HARVEST_V, entries: arr };
}

// ---------- 配额预算裁剪(deepseek-pp trimToFit 模式, issue #297 教训) ----------
// chrome.storage.local 配额 10MB; 单条响应体最多 200KB, 3000 条理论上限 600MB ——
// 只限条数不限字节必然超配额, 超了之后每次 set 都抛 QUOTA_BYTES, 录制全坏。
// 策略: 序列化后超预算就逐条丢最旧的(最新一条永远保留 —— 当前这次操作不丢)。
function harvestBudgetBytes() {
  // chrome.storage.local.QUOTA_BYTES 一般 10MB(10485760); 不可用时回退该常量
  const quota = (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local.QUOTA_BYTES) || 10485760;
  return Math.floor(quota * HARVEST_BUDGET_RATIO);
}

function trimToFit(arr, budgetBytes) {
  if (arr.length <= 1) return arr;
  // 从最新条目反向累计真实 UTF-8 字节，包含 storage key、信封、括号和逗号。
  // 每条至多序列化一次；遇到首条放不下的旧数据就停，避免大包分布偏斜时反复复制并序列化整个数组。
  let bytes = KEY_HARVEST.length + JSON.stringify(encodeHarvest([])).length;
  let first = arr.length;
  for (let i = arr.length - 1; i >= 0; i--) {
    // 录制条目来自 Chrome 的结构化克隆和扩展自身，按数组 JSON 语义处理缺失值。
    const json = JSON.stringify(arr[i]) ?? "null";
    const itemBytes = /^[\x00-\x7f]*$/.test(json) ? json.length : utf8Len(json);
    const next = bytes + itemBytes + (first < arr.length ? 1 : 0);
    if (next > budgetBytes) {
      if (first === arr.length) first = i; // 即使单条超预算也保留最新一条（既有语义）
      break;
    }
    first = i;
    bytes = next;
  }
  return first === 0 ? arr : arr.slice(first);
}

// ---------- 写入合帧(deepseek-pp coalescing-mutation-queue 模式) ----------
// 旧实现每条请求一次完整 get→push→set: 页面一次加载几十请求时, 3000 条大数组
// 被反复全量序列化(且每次都读一遍 storage)。合帧: 同一 tick 内到达的条目攒一批,
// 一次读-改-写; 首个 await 前封批 —— 异步边界之后来的进下一批, 批内 FIFO 保序,
// 批间由串行队列衔接, 不丢不重。
let pendingEntries = null;   // 当前未 flush 的攒批
let harvestQueue = Promise.resolve();
// 清空序号(v1.0.83 竞态修复): clearHarvest 递增, flushEntries 在入列时记录快照、set
// 前比对 —— 不等则本批是清空前的旧条目, 跳过 set 防复活(详见 clearHarvest 注释)。
let harvestClearSeq = 0;

// 读库 + 重试一次。MV3 service worker 被回收/重载后 chrome.storage 会瞬时报
// "Extension context invalidated", 下一次调用通常即恢复 —— 直接放弃等于白丢一批。
// 两次都失败返回 { ok:false } 由调用方丢本批: **不清空历史**(降级成空数组再 set 会把
// 全库覆盖, 一次读失败换来全库丢失, 比原缺陷更糟)。
async function readHarvestWithRetry() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return { ok: true, value: await chrome.storage.local.get([KEY_HARVEST]) };
    } catch (e) {
      if (attempt === 1) return { ok: false, error: e };
    }
  }
}

function flushEntries(items) {
  // 入列时序快照(每个 item 在 loadingFinished 同步点记的 __clearSeq): clearHarvest 递增后,
  // 旧 seq 的批 set 前自废(否则清空后 flush 写回复活, 列表清不掉)。pushEntry 在
  // loadingFinished 的 async IIFE 微任务里调, 可能晚于 clearHarvest —— 在 flushEntries
  // 调用时记会拿到清空后的新 seq(失效), 必须在 loadingFinished 同步点记到 item 上。
  const myClearSeq = items.length && items[0].__clearSeq != null ? items[0].__clearSeq : harvestClearSeq;
  for (const it of items) delete it.__clearSeq; // 内部字段不外泄(导出/normalizeEntry 不应见)
  harvestQueue = harvestQueue.then(async () => {
    // 竞态修复(v1.0.83): clearHarvest 在本批入列(myClearSeq)之后递增了序号 → 本批是清空前
    // 的旧条目。必须在 get/push 之前 return —— arr = decoded 是 mem 内部数组引用, push
    // 会直接污染 mem(即使后面 set 被 skip, mem 已被改, 列表复活)。回调开头检查最稳。
    if (harvestClearSeq !== myClearSeq) return;
    // 读失败曾能让整条链永久死亡(v1.3.7 修): 本 await 一次 reject → harvestQueue 变 rejected,
    // 后续每批的 .then(只带成功回调)拒绝直接穿透、回调永不执行 → 之后所有录制条目静默丢失,
    // 而 diag 零记录、recState 仍是 recording(用户看着"录制中"其实一条都进不去)。
    const read = await readHarvestWithRetry();
    if (!read.ok) {
      diag("error", "harvest", `storage 读取失败(重试后仍失败), 本批 ${items.length} 条丢弃: ` + String(read.error).slice(0, 200));
      return;
    }
    const r = read.value;
    const decoded = decodeHarvest(r[KEY_HARVEST]);
    // 损坏数据: 不静默覆盖 —— 把旧值备份到独立 key 再重建, 用户可救回
    let arr;
    if (decoded === null) {
      diag("error", "harvest", `录制数据损坏(结构非法), 本批 ${items.length} 条先入新库; 原损坏数据已备份到 toolbox.harvest.corrupt`);
      try { await chrome.storage.local.set({ "toolbox.harvest.corrupt": r[KEY_HARVEST] }); } catch { /* 备份失败只能尽力 */ }
      arr = [];
    } else {
      arr = decoded;
    }
    for (const it of items) arr.push(it);
    // 入列序 = 响应完成序(loadingFinished 异步取回 body 后才 push), 慢快接口并发时
    // 与请求时间序错乱 —— 列表时间线、链路重放/JMX 采样器顺序都会乱。
    // 排序键用 (ts, startTs) 复合比较: ts 是 requestWillBeSent 到达时刻(ISO 串, 毫秒精度),
    // 同一毫秒的并发请求 localeCompare 返回 0 —— 只用 ts 时稳定排序会原样保留入列序(响应完成序),
    // 慢接口先完成就排到前面(v1.3.8 修: 同毫秒 tie 的时间线倒挂)。
    // 毫秒相同时用 CDP 单调时钟 startTs(亚毫秒)定序; 缺 startTs 的旧条目按 0 处理(差为 0 → 保持稳定序),
    // 两字段都没有的畸形条目互相比较恒等, 不会把新数据顶乱。
    arr.sort((a, b) => {
      const ta = a.ts || "";
      const tb = b.ts || "";
      if (ta !== tb) return ta.localeCompare(tb);
      return (a.startTs || 0) - (b.startTs || 0);
    });
    if (arr.length > MAX_ENTRIES) {
      const dropped = arr.length - MAX_ENTRIES;
      arr.splice(0, dropped);
      // 静默删除 等于无声丢数据(与下面 trimToFit 丢条目时记 diag 的口径不一致):
      // 溢出必须留痕, 否则用户导出后无从得知早期流量已被裁掉(v1.3.8 修 R4-a)。
      diag("warn", "harvest", `条目数超上限 ${MAX_ENTRIES}, 丢弃最旧 ${dropped} 条`);
    }
    // 旧版异常数据仍可能序列化失败；保护串行写入链，让后续正常批次可以继续。
    // catch 后照常尝试写入，由下面的 storage catch 诊断真实失败。
    let trimmed = arr;
    try {
      trimmed = trimToFit(arr, harvestBudgetBytes());
    } catch (te) {
      diag("error", "harvest", "trimToFit 异常(降级为不裁硬写): " + String(te).slice(0, 200));
    }
    const dropped = arr.length - trimmed.length;
    if (dropped > 0) diag("warn", "harvest", `超存储配额预算, 丢弃最旧 ${dropped} 条(保留最新 ${trimmed.length} 条)`);

    try {
      await chrome.storage.local.set({ [KEY_HARVEST]: encodeHarvest(trimmed) });
    } catch (e) {
      diag("error", "harvest", "storage 写入失败: " + String(e).slice(0, 200));
    }
  });
  // 链尾自愈(v1.3.7): 回调内已对读/裁/写各自兜底, 但任何未预料的抛出仍会让 harvestQueue
  // 变成 rejected, 之后所有批次静默哑掉。挂一层 catch 把链拉回 resolved —— 保证链永不粘死。
  harvestQueue = harvestQueue.catch((e) => {
    diag("error", "harvest", "flush 链异常已自愈: " + String(e).slice(0, 200));
  });
  return harvestQueue;
}

// 按 **UTF-8 字节**截断字符串, 且回退到完整字符边界。
// 为什么不直接用 .slice(): 它是 UTF-16 码元计数, 与"字节"无关(中文差 3 倍);
// 为什么不直接切 Buffer: 切在字符中间会产出半个多字节序列 → JSON 非法字节 → 导出物解析失败。
// 实现: 先按码点累加字节数, 超限即停 —— 天然落在字符边界(不会拆代理对, 也不会拆 UTF-8 序列)。
function utf8Slice(str, maxBytes) {
  const s = String(str == null ? "" : str);
  if (!maxBytes || maxBytes <= 0) return "";
  // 快速路径: ASCII 占比高的响应体(JSON/HTML 多数如此)按长度先粗判, 避免每个字符都 encode
  if (s.length * 3 <= maxBytes) return s;   // 最坏情况(每字符 3B)都没超, 一定不超
  let bytes = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i);
    const n = cp > 0xffff ? 4 : cp > 0x7ff ? 3 : cp > 0x7f ? 2 : 1;
    if (bytes + n > maxBytes) break;
    bytes += n;
    i += cp > 0xffff ? 2 : 1;   // 代理对占两个码元
  }
  return s.slice(0, i);
}

// 停止录制前把在途条目落库(v1.3.8 修 R4-c): 此前 stop 只 detachAll, pending 里的条目
// 既不入库也不清; 停止后 tab 已从 KEY_TABS 移除, 迟到的 loadingFinished 会被 tab 过滤挡掉
// → 该请求永久蒸发, 面板与导出里都看不到它。半截数据仍比没有数据有用:
// 保留 URL/方法/请求头, response 置空并标 incomplete, 导出侧能识别「响应体缺失」。
async function flushPendingEntries() {
  if (!pending.size) return;
  const n = pending.size;
  const items = [...pending.values()];
  pending.clear();
  for (const it of items) {
    if (it.response === null || it.response === undefined) it.response = "";
    it.incomplete = true;
    pushEntry(it);
  }
  await Promise.resolve();   // 跨过 pushEntry 的封批微任务, 让 flushEntries 真正入队
  await harvestQueue;        // 等本批写盘(失败由链内 diag 记录并自愈, 不会粘死)
  diag("info", "harvest", `停止录制: 在途 ${n} 条已落库(标记 incomplete, 响应体缺失)`);
}

function pushEntry(item) {
  if (!pendingEntries) {
    const batch = [item];
    pendingEntries = batch;
    // 微任务边界封批: 本次事件循环内后续到达的条目进同一批
    Promise.resolve().then(() => {
      pendingEntries = null;
      flushEntries(batch);
    });
  } else {
    pendingEntries.push(item);
  }
}

// tab 被关时清理。⚠ 只有被关的是录制目标 tab 才清 pending ——
// 录制 tab=A 时用户顺手关掉无关 tab B, 若无差别 pending.clear() 会把 A 的
// 在途请求(已发未完)作废, 它们的 loadingFinished 从此查不到 → 响应体静默丢失。
chrome.tabs.onRemoved.addListener((tabId) => {
  chrome.storage.local.get([KEY_TABS], (r) => {
    const tabs = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
    if (tabs.includes(tabId)) pending.clear();
    detachTab(tabId);
  });
});
// 录制中用户切到别的 tab? 不自动跟 —— 只录开始时所在的 tab(明确可预期)。

// ---- 状态机控制(popup/面板发消息) ----
// startRecording {tabId}: attach 指定 tab 并进入 recording
//   顺序: 先 attach 成功才置状态 —— attach 失败不留"幽灵录制中"。
// stopRecording: detach 全部 + 状态回 idle(数据保留, 清空走 clearHarvest/丢弃按钮)
// 消息处理器函数化(v1.0.99 桥接改造): MV3 里 service worker 给自己发
// chrome.runtime.sendMessage 不会被自己的 onMessage 收到, 所以 bridge-client 不能
// "转给自己", 只能直接调这个函数。逻辑一字未改, 只是从匿名回调变成了具名函数。
function toolboxHandleMessage(msg, sendResponse) {
  if (msg && msg.type === "getDomains") {
    chrome.storage.local.get([KEY_DOMAINS], (r) => {
      sendResponse({ domains: Array.isArray(r[KEY_DOMAINS]) ? r[KEY_DOMAINS] : [] });
    });
    return true; // async
  }
  if (msg && msg.type === "setDomains" && Array.isArray(msg.domains)) {
    const domains = msg.domains
      .map((d) => String(d).trim().toLowerCase())
      .filter((d) => d.length > 0);
    chrome.storage.local.set({ [KEY_DOMAINS]: domains }, () => sendResponse({ ok: true }));
    return true; // async
  }
  // hostPermissions 查询(判断当前 tab 域是否已授权)
  if (msg && msg.type === "containsPermission" && msg.origin) {
    chrome.permissions.contains({ origins: [msg.origin] }, (has) => sendResponse({ has }));
    return true;
  }

  // ---- 录制控制 ----
  if (msg && msg.type === "startRecording" && typeof msg.tabId === "number") {
    (async () => {
      try {
        await stateReady;             // 等 worker 冷启动状态加载完(通常 0ms)
        await loadRuntimeState();     // 域名清单拿最新(用户可能刚在 options 改过)
        const isResume = (recState === "paused"); // 暂停→继续: 同一次录制的延续, 非新会话
        // 换 tab 开录(含 Resume 到新 tab): 先 detach 旧 tab ——
        // 否则旧 tab 仍在监听, 两边同时录, 数据互相掺杂。
        const r = await chrome.storage.local.get([KEY_TABS]);
        const oldTabs = Array.isArray(r[KEY_TABS]) ? r[KEY_TABS] : [];
        const sameTab = oldTabs.length === 1 && oldTabs[0] === msg.tabId;
        for (const t of oldTabs) {
          if (t !== msg.tabId) await detachTab(t);
        }
        // 在途请求的作废边界(#178 修复): 仅【换目标 tab】才作废 —— 同 tab 的"暂停→继续"
        // 是同一次录制的延续, 暂停语义承诺"点暂停的瞬间之前的流量不丢"(在途照常落库),
        // 继续若作废在途就与该承诺矛盾: 用户暂停几秒点继续, 恰好横跨暂停窗口的慢接口
        // 静默丢失(loadingFinished 从此查不到 pending, 半截数据蒸发)。vm 实测复现过:
        // pause 前发的 inflight 请求, 点继续后 loadingFinished 到达时 pending 已被清。
        // 换 tab 时必须清: 旧 tab 已 detach, 其 loadingFinished 永不再来, 留着是死条目。
        if (!sameTab) pending.clear();
        await attachTab(msg.tabId);   // 先 attach, 失败不进"幽灵录制中"(已附加容错见 attachTab)
        // 诊断线索同样只在真换会话时清: "暂停→继续"的 unmatched 线索属于同一次录制
        // ("刚才漏了什么域"的排查连续性), 用户没换会话就不该丢线索。
        if (!isResume || !sameTab) unmatchedHosts.clear();
        recState = "recording";
        await chrome.storage.local.set({ [KEY_REC]: "recording" });
        startKeepalive();             // 录制期间 worker 不休眠, 事件零丢失
        setBadge("recording");
        sendResponse({ ok: true });
      } catch (e) {
        // attach 失败常见于目标 tab 正被其他调试工具占用。
        // recospec content-injector 的做法是重试一次 —— 这里 attach 已带
        // "already attached" 容错(大小写不敏感), 其余失败(权限/页面类型)重试也无意义, 直接上报。
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
  if (msg && msg.type === "pauseRecording") {
    // 与 startRecording 同语义的 try/catch(v1.0.64, #157 方向④): storage.set 抛错
    // (配额满等)时, 之前是 unhandled rejection + 调用方端口关闭错误 —— 指令已生效
    // (内存态改了)但错误被吞。对称补上: 失败也走 sendResponse({ok:false})。
    (async () => {
      try {
        recState = "paused";
        await chrome.storage.local.set({ [KEY_REC]: "paused" });
        setBadge("paused");
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
  if (msg && msg.type === "stopRecording") {
    (async () => {
      try {
        await flushPendingEntries(); // 在途条目先落库再 detach(v1.3.8 修 R4-c)
        await detachAll();
        recState = "idle";
        await chrome.storage.local.set({ [KEY_REC]: "idle" });
        stopKeepalive();               // 停止后允许 worker 休眠(不再需要保活)
        setBadge("idle");
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }
  if (msg && msg.type === "clearHarvest") {
    // 数据清空时派生结果一并失效(corrResult/aiChain/aiAsserts 都锚定旧条目下标或 id,
    // 招留会被新数据错位应用 —— aiChain 的 from/to 是下标, 清空后必错)。
    // pickIds(v1.0.78 补): #173 起勾选集持久化, 锚定条目 id —— 清单不跟上则 storage
    // 招留死勾选(发起面板的 persistPickIds 写回只兜自己, 其他面板/重开前它一直躺着)。
    // 竞态修复(v1.0.83): 此前 set(空信封) 不在 harvestQueue 链, 已 pushEntry 但未 flush
    // 的攒批(同 tick 完成的一批请求)其 flushEntries 会在清空之后执行: get 拿空信封 → push
    // 旧条目 → set 写回 → 旧条目复活, 用户"丢弃/重录"后列表仍在。修复三件套:
    //   ① harvestClearSeq++ —— flushEntries 入列时记的旧序号与本序不等, set 前自废(核心);
    //   ② pending.clear()/pendingEntries=null —— 作废在途请求与攒批, 死条目不残留;
    //   ③ set(空信封) 排进 harvestQueue 链尾 —— 与在途 flush 串行不互扰, 最终态必为空。
    harvestClearSeq++;
    pending.clear();
    pendingEntries = null;
    harvestQueue = harvestQueue.then(async () => {
      try {
        await chrome.storage.local.set({ [KEY_HARVEST]: encodeHarvest([]) });
        await chrome.storage.local.remove(["toolbox.corrResult", "toolbox.aiChain", "toolbox.aiAsserts", "toolbox.manualPrelude", "toolbox.pickIds"]);
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    });
    return true;
  }
  // popup/面板查询: 引擎侧条数 + "为什么录不上"诊断
  // 字段消费对账(v1.0.58, 增删字段先更新此表):
  //   count         popup(条数+按钮态) + sidepanel(tabRecN/expCount) + e2e_full_user
  //   recState      popup + sidepanel(徽章/空态分支)
  //   harvestCorrupt popup(损坏明示) + sidepanel(损坏空态)
  //   attachedTabs  sidepanel(空态"引擎未附加"分支)
  //   domains       sidepanel(空态"未配置域名/等待域"分支)
  //   unmatched     sidepanel(空态"来自未配置的域"分支) + e2e_full_user(跨域滤除断言)
  //   pending       无 UI 消费方, 是引擎内部 Map 的测试观测出口
  //                 (check_engine_edge 断言"关录制 tab 后死条目不残留") —— 删它=测试失明。
  if (msg && msg.type === "getRecInfo") {
    (async () => {
      await stateReady;
      const r = await chrome.storage.local.get([KEY_HARVEST]);
      const decoded = decodeHarvest(r[KEY_HARVEST]);
      const arr = decoded === null ? [] : decoded;
      const tabs = (await chrome.storage.local.get([KEY_TABS]))[KEY_TABS] || [];
      sendResponse({
        count: arr.length,
        pending: pending.size,
        recState,
        attachedTabs: (Array.isArray(tabs) ? tabs : []).length,
        domains: domainsCache || [],
        unmatched: [...unmatchedHosts.entries()].map(([h, c]) => `${h}×${c}`),
        harvestCorrupt: decoded === null, // 录制数据损坏(信封结构不对)→ 面板明示
      });
    })();
    return true;
  }
  // 导出诊断日志(环形缓冲快照, JSON 下载; 不含请求 payload/凭据)
  if (msg && msg.type === "getDiagLog") {
    sendResponse({ log: [...diagEntries].slice(-500) });
    return true; // async 保持一致(实际同步返回)
  }
  // 控制台日志读取(环形缓冲快照)。level 过滤在调用方做还是这里做?
  // 这里只做截断(limit), 过滤归 UI —— 过滤规则改了不用动引擎, 且侧栏要显示
  // 分级计数(需要全量)。text 含页面自己的 console 输出, 不做打码:
  // 它是本地诊断数据, 只在用户主动点「导出」时才落盘, 永不自动外发。
  if (msg && msg.type === "getConsoleLog") {
    const limit = Math.max(1, Math.min(Number(msg.limit) || 500, MAX_CONSOLE));
    sendResponse({ entries: consoleEntries.slice(-limit), total: consoleEntries.length });
    return true;
  }
  if (msg && msg.type === "clearConsoleLog") {
    clearConsole();
    sendResponse({ ok: true });
    return true;
  }
  // 页面操作(截图/快照/点击/输入/滚动…)——转发给 bridgeDispatch。
  // 与 MCP 走同一实现, 侧栏不依赖 bridge WebSocket 连接是否建立。
  // 白名单在此收口: 只放行 page.* / tab.* 只读或用户主动触发的操作,
  // 不允许侧栏借此调用 export.* 等(那些在桥接侧由 Node 计算, 转发会直接抛错)。
  if (msg && msg.type === "pageDispatch" && typeof msg.method === "string") {
    const m = msg.method;
    if (!/^(page|tab)\.(screenshot|snapshot|click|type|press|hover|select|scroll|wait|eval|navigate|list|activate)$/.test(m)) {
      sendResponse({ ok: false, error: `不支持的方法 ${m}` });
      return true;
    }
    const b = globalThis.toolboxBridge;
    if (!b || typeof b.dispatch !== "function") {
      sendResponse({ ok: false, error: "桥接层未加载(请重新加载扩展)" });
      return true;
    }
    Promise.resolve(b.dispatch(m, msg.params || {}))
      .then((r) => sendResponse({ ok: true, result: r }), (e) => sendResponse({ ok: false, error: String(e && e.message ? e.message : e) }));
    return true;
  }
  if (msg && msg.type === "refreshDomainCache") {
    // 兼容保留; onChanged 监听已实时跟进, 显式刷新也无害
    loadRuntimeState().then(() => sendResponse({ ok: true }));
    return true;
  }
  // ---- AI 桥接: options 页查询连接状态 ----
  // 真正的 WebSocket 在 bridge-client.js 里, 它挂在 globalThis.toolboxBridge。
  // 桥接层未加载(importScripts 失败)时返回明确状态, 不静默挂起。
  if (msg && msg.type === "bridgeStatus") {
    const b = globalThis.toolboxBridge;
    if (!b) {
      sendResponse({ connected: false, lastError: "桥接层未加载" });
      return true;
    }
    Promise.resolve(b.status()).then(sendResponse, (e) => sendResponse({ connected: false, lastError: String(e) }));
    return true;
  }
  return false;   // 未命中的消息交给后续监听器(桥接层等), 语义与原匿名回调一致
}

// ---- 消息入口 ----
// 桥接层(bridge-client.js)直接调用 toolboxHandleMessage; 外部页面走 runtime.onMessage。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => toolboxHandleMessage(msg, sendResponse));

// ---- 暴露给桥接层的能力(避免桥接层重复实现) ----
// 桥接层与 background 同处一个 service worker 全局域, importScripts 后可直接读这些全局。
globalThis.__toolboxConsole = {
  read: () => consoleEntries.slice(),
  clear: clearConsole,
};

// ---- AI 桥接层(可选功能) ----
// 只做传输与命令分发, 不碰录制引擎。加载失败绝不影响录制(录制是扩展的核心价值)。
// 依赖: 本文件已定义的 decodeHarvest / encodeHarvest / filterSkippable 等全局函数。
// replay.js 一并加载: 桥接层新增的 chain.replay 要复用它的 runChain(单源),
// 而 runChain 依赖 chrome.scripting —— 在 service worker 里同样可用。
try {
  importScripts("replay.js", "bridge-protocol.js", "bridge-client.js");
  globalThis.__toolboxReplay = { runChain: globalThis.runChain };
} catch (e) {
  // importScripts 失败(如 Chrome 拒绝加载)时静默降级: 无桥接, 录制照常
  console.warn("[web-toolbox] 桥接层加载失败, AI 桥接不可用:", String(e));
}
