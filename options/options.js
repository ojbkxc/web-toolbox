// 配置页: 域名白名单(授权/撤销) + LLM 端点配置(url/model/key 可空)。

const $input = document.getElementById("input");
const $list = document.getElementById("list");
const $add = document.getElementById("add");
const $llmUrl = document.getElementById("llmUrl");
const $llmModel = document.getElementById("llmModel");
const $llmKey = document.getElementById("llmKey");
const $llmMsg = document.getElementById("llmMsg");
const $llmTestMsg = document.getElementById("llmTestMsg");
const $testLlm = document.getElementById("testLlm");
const $llmDraftStatus = document.getElementById("llmDraftStatus");
const $restoreLlm = document.getElementById("restoreLlm");
const $saveLlm = document.getElementById("saveLlm");
const llmFields = { url: $llmUrl, model: $llmModel, api_key: $llmKey };
let savedLlm = null;
let llmSavePending = false;
let llmTestPending = false;
let llmDraftRevision = 0;

let domains = [];

// 域名清单的读-改-写必须串行(v1.1.5): 权限回调与 chrome.storage 回调都是异步的,
// 两次改动并发时后来者会用陈旧清单覆盖前者 —— 实测 options 页快速添加
// sub.example.com + example.com 只剩后者(第一次写入被吞), 删除/编辑同理。
// 锁内一律以存储为准重建清单, 不信闭包里的 domains; 一次失败不让后续操作卡死。
let domainQueue = Promise.resolve();
function withDomainLock(fn) {
  const run = domainQueue.then(fn, fn);
  domainQueue = run.then(() => {}, () => {});
  return run;
}

// ---------- 域名 ----------
async function refresh() {
  domains = await getDomains();
  render();
}

function readLlmDraft() {
  return Object.fromEntries(Object.entries(llmFields).map(([key, field]) => [key, field.value]));
}

function updateLlmDraftState() {
  const dirty = savedLlm !== null &&
    Object.entries(llmFields).some(([key, field]) => field.value !== savedLlm[key]);
  $restoreLlm.disabled = llmSavePending || !dirty;
  $saveLlm.disabled = llmSavePending;
  $llmDraftStatus.textContent = dirty ? "有未保存的改动" : "";
}

async function loadLlmForm() {
  // Domain-list updates must not replace separate, unsaved API form edits.
  const before = readLlmDraft();
  const cfg = await getLlmConfig();
  savedLlm = cfg;
  for (const [key, field] of Object.entries(llmFields)) {
    if (field.value === before[key]) field.value = cfg[key];
  }
  updateLlmDraftState();
}

function onLlmDraftChanged() {
  llmDraftRevision += 1;
  updateLlmDraftState();
  if ($llmTestMsg.textContent) {
    setLlmTestMsg(llmTestPending ? "配置已修改，等待上次测试结束…" : "配置已修改，请重新测试", "");
  }
}

function restoreLlmDraft() {
  if (!savedLlm || llmSavePending) return;
  for (const [key, field] of Object.entries(llmFields)) field.value = savedLlm[key];
  onLlmDraftChanged();
  setMsg("已恢复上次保存的配置", "ok");
  $llmUrl.focus();
}

function render() {
  $list.innerHTML = "";
  if (!domains.length) {
    const li = document.createElement("li");
    li.innerHTML = '<div class="empty">还没有配置域名,先添加一个</div>';
    $list.appendChild(li);
    return;
  }
  for (const d of domains) {
    const li = document.createElement("li");
    const origins = domainToOrigins(d);
    // 覆盖提示: 引擎 matchDomain 是 host===d || host.endsWith('.'+d) —— 任何配置都
    // 覆盖其全部子域配置(与段数无关: a.b.com 配了 x.a.b.com 也全冗余)。此前限"<=2 段"
    // 会让多级父域的冗余子域漏标(呈现层弱于引擎语义)。endswith 判定即引擎同款, 零误标。
    const covered = domains.filter((x) => x !== d && x.endsWith("." + d));
    li.innerHTML = `
      <span class="host">${escapeHtml(d)}${covered.length ? ` <span class="covers" title="这些子域配置是冗余的, 删除不影响工作">覆盖 ${covered.map(escapeHtml).join(", ")}</span>` : ""}</span>
      <span class="state" data-state aria-label="授权状态"></span>
      <button data-edit aria-label="编辑域名 ${escapeHtml(d)}">编辑</button>
      <button data-del aria-label="删除域名 ${escapeHtml(d)}, 同时撤销授权">删除</button>`;
    li.querySelector("[data-del]").onclick = () => removeDomain(d);
    li.querySelector("[data-edit]").onclick = () => editDomain(d);
    containsOrigin(origins[0]).then((has) => {
      const el = li.querySelector("[data-state]");
      el.textContent = has ? "已授权" : "未授权";
      el.className = "state " + (has ? "ok" : "");
    });
    $list.appendChild(li);
  }
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// 添加: 同样必须手势内同步发起权限申请(前面不能有 await), 否则弹窗不弹且 granted=false
function addDomain() {
  const raw = $input.value.trim();
  if (!raw) return;
  // 尾点剥除: "example.com." 是合法的 FQDN 写法(RFC 1034 根区点), 与 "example.com" 等价;
  // 但留着尾点会生成 `https://*.example.com./*` —— 这个 pattern **永远匹配不上真实页面**,
  // 用户看到"已添加"却一条都录不到(静默失败, v1.2.1 实测)。
  const host = raw.replace(/^https?:\/\//, "").replace(/\/.*$/, "").replace(/\.+$/, "").toLowerCase();
  // 无点单段主机(localhost 等)是合法目标(domainToOrigins 已支持精确授权), 不能一刀切拦;
  // 只拦明显不是主机的输入(空/带空格/纯符号)。
  if (!host || /\s/.test(host) || !/^[a-z0-9._:-]+$/i.test(host)) {
    $input.value = "";
    $input.placeholder = "看起来不是域名,请输入如 example.com";
    return;
  }
  if (!host.includes(".") && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(host)) {
    $input.value = "";
    $input.placeholder = "单段主机只支持 localhost/127.0.0.1";
    return;
  }
  if (domains.includes(host)) {
    $input.value = "";
    return;
  }
  chrome.permissions.request({ origins: domainToOrigins(host) }, (granted) => {
    if (!granted) return;
    withDomainLock(async () => {
      const cur = await getDomains(); // 存储为准: 回调期间可能有另一次添加/删除
      domains = await setDomains([...new Set([...cur, host])]);
      $input.value = "";
      refresh();
    }).catch((e) => {
      $input.placeholder = "添加失败: " + ((e && e.message) || e);
    });
  });
}

async function removeDomain(d) {
  return withDomainLock(async () => {
    await removeOrigins(domainToOrigins(d));
    const cur = await getDomains(); // 存储为准: 不覆盖并发添加
    domains = await setDomains(cur.filter((x) => x !== d));
    refresh();
  });
}

// 行内编辑: 旧配置替换成新域名。
// 顺序必须是 先申请新授权(手势内同步发起), 成功才 换清单+撤旧授权 ——
// 如果先撤旧后申请新, 用户在权限弹窗点"拒绝"会两头落空(旧授权没了新授权也没拿到)。
function editDomain(d) {
  const li = [...$list.children].find((el) =>
    el.querySelector(".host")?.textContent.split(" ")[0] === d);
  if (!li) return;
  const hostSpan = li.querySelector(".host");
  const covers = li.querySelector(".covers");
  const stateEl = li.querySelector("[data-state]");
  const editBtn = li.querySelector("[data-edit]");
  const delBtn = li.querySelector("[data-del]");

  // 变成编辑态: 显示输入框 + 保存/取消
  const input = document.createElement("input");
  input.type = "text";
  input.value = d;
  input.style.cssText = "flex:1; padding:4px 8px; border:1px solid #ccc; border-radius:4px; font-size:13px";
  hostSpan.textContent = "";
  hostSpan.appendChild(input);
  hostSpan.appendChild(covers || document.createComment("")); // 保留覆盖提示
  stateEl.textContent = "";
  editBtn.textContent = "保存";
  delBtn.textContent = "取消";
  input.focus();
  input.setSelectionRange(d.length, d.length);

  const restore = () => refresh(); // 取消/失败都直接重绘回原样
  const onSave = () => {
    const raw = input.value.trim().toLowerCase();
    if (!raw || raw === d) return restore(); // 没改 = 取消
    let host = "";
    try { host = new URL(raw.includes("://") ? raw : "http://" + raw).hostname; } catch { /* 下面统一拦 */ }
    host = host || raw.replace(/^https?:\/\//, "").replace(/\/.*$/, "").toLowerCase();
    if (!host.includes(".") && !/^(localhost|127\.0\.0\.1)$/.test(host)) {
      setMsg("✗ 看起来不是域名, 如 example.com", "err");
      return;
    }
    if (domains.includes(host)) return restore(); // 已存在, 当作无变化
    if (host.split(".").length <= 2 && domains.some((x) => x !== d && (host.endsWith("." + x) || x.endsWith("." + host)))) {
      return restore(); // 新旧有覆盖关系, 视为无变化
    }

    // 手势内同步发起权限申请(onclick 直接调, 不经 await 链 ——
    // chrome.permissions.request 对"用户手势"判定极严, 前面垫任何 await 都会失效,
    // 静默 granted=false → 表现为"保存后提示未授权"这个反人类体验)。
    chrome.permissions.request({ origins: domainToOrigins(host) }, (granted) => {
      if (!granted) { setMsg("未授权新域名, 保持原配置", "err"); return restore(); }
      // 走到这里授权已生效
      withDomainLock(async () => {
        const cur = await getDomains(); // 存储为准: 并发添加不被这次替换吞掉
        domains = await setDomains(cur.map((x) => (x === d ? host : x)));
        await removeOrigins(domainToOrigins(d)); // 再撤旧授权(清单已更新, 撤失败不影响功能)
        setMsg(`已改为 ${host}`, "ok");
        refresh();
      }).catch((e) => {
        setMsg("保存失败: " + ((e && e.message) || e), "err");
      });
    });
  };
  const onCancel = () => restore();

  editBtn.onclick = onSave;
  delBtn.onclick = onCancel;
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") onSave();
    if (e.key === "Escape") onCancel();
  });
}

// ---------- LLM 配置 ----------
// 保存: 先做纯本地校验, 再在"保存"点击手势内同步发起权限申请 ——
// 与 addDomain/editDomain 同规则: request 前垫 await 会让手势判定失效,
// 静默 granted=false(权限框根本不弹)。已授权主机 Chrome 直接回调 granted=true
// 不弹窗, 所以无需先 containsOrigin 查一遍(那正是垫 await 的根源)。
function saveLlm() {
  if (llmSavePending) return;
  const draft = readLlmDraft();
  const config = {
    url: draft.url.trim(),
    model: draft.model.trim() || "qwen3.7-plus",
    api_key: draft.api_key.trim(),
  };
  const { url } = config;
  if (url) {
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("协议");
    } catch {
      setMsg("✗ API 地址不是合法的 http(s) URL", "err");
      return;
    }
  }
  let host = "";
  try { host = new URL(url).hostname; } catch { /* 留空则不授权 */ }
  llmSavePending = true;
  updateLlmDraftState();
  if (!host) return doSaveLlm(config, draft);

  try {
    chrome.permissions.request({ origins: [`http://${host}/*`, `https://${host}/*`] }, (granted) => {
      const failed = chrome.runtime.lastError;
      if (failed || !granted) {
        llmSavePending = false;
        updateLlmDraftState();
        setMsg("未授权该主机,AI 功能将无法调用", "err");
        return;
      }
      // Save only the same snapshot the user approved, even if the form has since changed.
      void doSaveLlm(config, draft);
    });
  } catch {
    llmSavePending = false;
    updateLlmDraftState();
    setMsg("无法请求主机授权；未保存的改动已保留", "err");
  }
}

async function doSaveLlm(config, draft) {
  try {
    await setLlmConfig(config);
    savedLlm = config;
    for (const [key, field] of Object.entries(llmFields)) {
      if (field.value === draft[key]) field.value = config[key];
    }
    setMsg("已保存", "ok");
  } catch {
    setMsg("保存失败；未保存的改动已保留", "err");
  } finally {
    llmSavePending = false;
    updateLlmDraftState();
  }
}

function setLlmTestMsg(text, cls) {
  $llmTestMsg.textContent = text;
  $llmTestMsg.className = "msg " + cls;
}

async function testLlm() {
  if (llmTestPending) return;
  const draft = readLlmDraft();
  const revision = llmDraftRevision;
  const url = draft.url.trim();
  const model = draft.model.trim() || "qwen3.7-plus";
  const api_key = draft.api_key.trim();
  if (!url) { setLlmTestMsg("✗ 请先填写 API 地址", "err"); return; }
  let host = "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("协议");
    host = parsed.hostname;
  } catch {
    setLlmTestMsg("✗ API 地址不是合法的 http(s) URL", "err");
    return;
  }

  // 单次探测只对发起时的配置有效。仅更新测试区，不覆盖保存反馈。
  const current = () => revision === llmDraftRevision &&
    $llmUrl.value.trim() === url &&
    ($llmModel.value.trim() || "qwen3.7-plus") === model &&
    $llmKey.value.trim() === api_key;
  llmTestPending = true;
  $testLlm.disabled = true;
  setLlmTestMsg("测试中…", "");
  try {
    const granted = await containsOrigin(`http://${host}/*`).catch(() => false)
      .then(async (hasHttp) => hasHttp || await containsOrigin(`https://${host}/*`));
    if (!current()) return;
    if (!granted) {
      setLlmTestMsg(`✗ 未授权主机 ${host} —— 先点「保存」完成授权(保存即申请该主机的访问权限)`, "err");
      return;
    }
    const r = await callLlm([
      { role: "user", content: "回复两个字:收到" },
    ], { max_tokens: 50, model, apiKey: api_key, urlOverride: url });
    if (!current()) return;
    if (r.ok) {
      setLlmTestMsg(`✓ 连通正常,模型回复: ${r.content.trim().slice(0, 20)}`, "ok");
    } else {
      setLlmTestMsg("✗ " + r.error, "err");
    }
  } catch {
    if (current()) setLlmTestMsg("✗ 测试未完成，请检查配置后重试", "err");
  } finally {
    llmTestPending = false;
    $testLlm.disabled = false;
    if (!current()) setLlmTestMsg("配置已修改，请重新测试", "");
  }
}

function setMsg(t, cls) {
  $llmMsg.textContent = t;
  $llmMsg.className = "msg " + cls;
}

// ---------- AI 桥接 ----------
// 配置存在 chrome.storage.local 的 toolbox.bridge 里, 由 bridge-client.js 读取。
// 注意: WebSocket 必须由 service worker 发起 —— options 页面里建连接没有意义
// (页面关了就断), 所以这里只写配置, 再通过消息让 worker 立刻重连。
const KEY_BRIDGE = "toolbox.bridge";
const $bridgeUrl = document.getElementById("bridgeUrl");
const $bridgeToken = document.getElementById("bridgeToken");
const $bridgeEnabled = document.getElementById("bridgeEnabled");
const $bridgeMsg = document.getElementById("bridgeMsg");

function setBridgeMsg(t, cls) {
  $bridgeMsg.textContent = t;
  $bridgeMsg.className = "msg " + (cls || "");
}

async function loadBridgeConfig() {
  const r = await chrome.storage.local.get([KEY_BRIDGE]);
  const c = r[KEY_BRIDGE] || {};
  $bridgeUrl.value = c.url || "ws://127.0.0.1:9280/ext";
  $bridgeToken.value = c.token || "";
  $bridgeEnabled.checked = c.enabled !== false;
}

async function saveBridgeConfig() {
  const url = $bridgeUrl.value.trim() || "ws://127.0.0.1:9280/ext";
  if (!/^wss?:\/\//i.test(url)) {
    setBridgeMsg("✗ 地址必须以 ws:// 或 wss:// 开头", "err");
    return false;
  }
  const token = $bridgeToken.value.trim();
  await chrome.storage.local.set({
    [KEY_BRIDGE]: { url, token, enabled: $bridgeEnabled.checked },
  });
  // 配置变更会触发 bridge-client 的 storage.onChanged 监听自动重连, 这里无需再发消息
  setBridgeMsg(token ? "✓ 已保存" : "✓ 已保存(未填令牌, 不会连接)", "ok");
  return true;
}

async function testBridge() {
  const okSaved = await saveBridgeConfig();
  if (!okSaved) return;
  setBridgeMsg("连接中…", "");
  // 状态查询走 service worker: 它才是持有 WebSocket 的一方
  try {
    const st = await chrome.runtime.sendMessage({ type: "bridgeStatus" });
    if (st && st.connected) {
      setBridgeMsg("✓ 已连接", "ok");
    } else {
      setBridgeMsg("✗ " + ((st && st.lastError) || "未连接(bridge 启动了吗?)"), "err");
    }
  } catch (e) {
    setBridgeMsg("✗ " + String(e && e.message || e), "err");
  }
}

// ---------- 事件 ----------
$add.onclick = addDomain;
$input.addEventListener("keydown", (e) => { if (e.key === "Enter") addDomain(); });
$saveLlm.onclick = saveLlm;
$restoreLlm.onclick = restoreLlmDraft;
for (const field of Object.values(llmFields)) field.addEventListener("input", onLlmDraftChanged);
$testLlm.onclick = testLlm;
document.getElementById("saveBridge").onclick = saveBridgeConfig;
document.getElementById("connectBridge").onclick = testBridge;

refresh();
loadLlmForm().catch(() => setMsg("无法读取已保存的 API 配置", "err"));
loadBridgeConfig();
