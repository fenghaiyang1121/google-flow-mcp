// Google Flow Bridge - MV3 Service Worker v1.1.0
// 核心架构：Service Worker 驱动无冻结轮询 + webRequest 实时监测 Flow 429/403/503 秒级熔断 + 全局激活互斥锁
importScripts("flow_tools.js");

const DEFAULT_PORT = 18924;
const EXT_VERSION = "1.1.22";
const KEEPALIVE_ALARM = "google_flow_bridge_keepalive";
const FLOW_HOME_URL = "https://flow.google.com/";
const MAX_OPEN_MANAGED_TABS = 12;
const IDLE_TAB_TTL_MS = 10 * 60 * 1000;
const SPLIT_SUBMIT_MIN_INTERVAL_MS = 4000;

let ws = null;
let reconnectTimer = null;
let pingTimer = null;
let reconnectDelayMs = 2000;
let currentPort = DEFAULT_PORT;
let activeTaskCount = 0;
let lastLogs = [];
let lastTabCreateAt = 0;
let lastSplitSubmitAt = 0;
let pruneRunning = false;
let imageExtractToolUrl = null;
let workerId = null;
let workerSlotNum = null;
let workerLabel = "";
let hasCustomExtract = false;

const busyTabIds = new Set();
const tabOwnerByTabId = new Map(); // tabId -> reqId，确保只有持锁者能释放 busyTabIds，严防并发误删锁
const reservedTabIds = new Set();

function lockTabForReq(tabId, reqId) {
  if (typeof tabId !== "number") return;
  busyTabIds.add(tabId);
  if (reqId) tabOwnerByTabId.set(tabId, reqId);
}

function unlockTabForReq(tabId, reqId) {
  if (typeof tabId !== "number") return;
  const owner = tabOwnerByTabId.get(tabId);
  if (!owner || !reqId || owner === reqId) {
    tabOwnerByTabId.delete(tabId);
    busyTabIds.delete(tabId);
    reservedTabIds.delete(tabId);
  }
}
const recentCreatedTabAt = new Map(); // tabId -> timestamp，新建页 45 秒内绝不被自动回收误杀
const sessionMap = new Map(); // sessionId -> { tabId, projectUrl, lastUsedAt }
const apiTrackerByTab = new Map(); // tabId -> { startedCount, completedCount, inFlightIds, lastStatusCode, lastUrl, lastError, lastEventTs, recentEvents }

const swSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isFlowUrl(url) {
  return (
    typeof url === "string" &&
    (/^https:\/\/flow\.google\.com\//i.test(url) || /^https:\/\/labs\.google\/fx\/.*flow/i.test(url))
  );
}

function isFlowProjectUrl(url) {
  return (
    typeof url === "string" &&
    (/^https:\/\/flow\.google\.com\/(project|projects|studio|editor|workflow|create)\/[a-zA-Z0-9_-]{6,}/i.test(url) ||
      /^https:\/\/labs\.google\/fx\/.*flow\/project\/[a-zA-Z0-9_-]{6,}/i.test(url))
  );
}

function normalizeFlowProjectUrl(url) {
  if (!isFlowProjectUrl(url)) return null;
  const m = String(url).match(/^(https:\/\/flow\.google\.com\/project\/[a-zA-Z0-9_-]{6,})/i);
  if (m) return m[1];
  return String(url).split("?")[0].split("#")[0];
}

function isFlowToolUrl(url) {
  return typeof url === "string" && /^https:\/\/flow\.google\.com\/project\/[a-zA-Z0-9_-]{6,}\/tool\/[a-zA-Z0-9_-]{6,}/i.test(url);
}

function normalizeFlowToolUrl(url) {
  if (!isFlowToolUrl(url)) return null;
  return String(url).split("?")[0].split("#")[0];
}

function pushLog(msg) {
  const ts = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  const line = `[${ts}] ${msg}`;
  console.log("[GoogleFlowBridge]", line);
  lastLogs.unshift(line);
  if (lastLogs.length > 60) lastLogs.length = 60;
}

function refreshBadge() {
  try {
    if (activeTaskCount > 0) {
      chrome.action.setBadgeText({ text: String(activeTaskCount) });
      chrome.action.setBadgeBackgroundColor({ color: "#2563EB" });
    } else if (ws && ws.readyState === WebSocket.OPEN) {
      const tag = workerSlotNum ? `#${workerSlotNum}` : "ON";
      chrome.action.setBadgeText({ text: tag });
      chrome.action.setBadgeBackgroundColor({ color: "#16A34A" });
    } else {
      chrome.action.setBadgeText({ text: "OFF" });
      chrome.action.setBadgeBackgroundColor({ color: "#64748B" });
    }
  } catch (_) {}
}

function getTabApiTracker(tabId) {
  let rec = apiTrackerByTab.get(tabId);
  if (!rec) {
    rec = {
      startedCount: 0,
      completedCount: 0,
      inFlightIds: new Set(),
      lastStatusCode: null,
      lastUrl: "",
      lastError: null,
      lastEventTs: 0,
      lastRateLimitAt: 0,
      lastRateLimitCode: null,
      recentEvents: [],
    };
    apiTrackerByTab.set(tabId, rec);
  }
  return rec;
}

if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  const flowApiFilter = {
    urls: [
      "https://flow.google.com/*",
      "https://aisandbox-pa.googleapis.com/*",
      "https://labs.google/fx/api/*",
      "https://*.googleapis.com/*generate*",
      "https://*.googleapis.com/*imagen*",
      "https://*.googleapis.com/*upload*",
      "https://push.clients6.google.com/*",
    ],
  };

  const isInterestingApi = (url) =>
    /aisandbox-pa\.googleapis\.com|push\.clients6\.google\.com|\/api\/|\/_\/|batchexecute|generate|imagen|upload|batch|media|project|rpc/i.test(
      url || ""
    ) &&
    !/rpcids=(nzlxg|WuwhI)\b/i.test(url || "") &&
    !/\.(js|css|woff2?|png|jpe?g|webp|svg|ico)(\?|$)/i.test(url || "");

  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0 && isInterestingApi(details.url)) {
      const rec = getTabApiTracker(details.tabId);
      rec.startedCount += 1;
      rec.inFlightIds.add(details.requestId);
      rec.lastUrl = String(details.url || "").slice(0, 140);
      rec.lastEventTs = Date.now();
    }
  }, flowApiFilter);

  chrome.webRequest.onCompleted.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0 && isInterestingApi(details.url)) {
      const rec = getTabApiTracker(details.tabId);
      rec.inFlightIds.delete(details.requestId);
      rec.completedCount += 1;
      rec.lastStatusCode = details.statusCode;
      rec.lastError = null;
      rec.lastUrl = String(details.url || "").slice(0, 140);
      rec.lastEventTs = Date.now();
      rec.recentEvents.push({
        status: details.statusCode,
        method: details.method || "",
        url: rec.lastUrl,
        ts: rec.lastEventTs,
      });
      if (rec.recentEvents.length > 12) rec.recentEvents.shift();

      if (details.statusCode === 429 || details.statusCode === 403 || details.statusCode === 503) {
        rec.lastRateLimitAt = Date.now();
        rec.lastRateLimitCode = details.statusCode;
        pushLog(`捕获 Flow 接口异常 HTTP ${details.statusCode}: ${rec.lastUrl.slice(0, 90)}`);
      }
    }
  }, flowApiFilter);

  chrome.webRequest.onErrorOccurred.addListener((details) => {
    if (typeof details.tabId === "number" && details.tabId >= 0 && isInterestingApi(details.url)) {
      const rec = getTabApiTracker(details.tabId);
      rec.inFlightIds.delete(details.requestId);
      rec.lastStatusCode = 0;
      rec.lastError = details.error || "network_error";
      rec.lastUrl = String(details.url || "").slice(0, 140);
      rec.lastEventTs = Date.now();
      rec.recentEvents.push({
        status: 0,
        error: rec.lastError,
        url: rec.lastUrl,
        ts: rec.lastEventTs,
      });
      if (rec.recentEvents.length > 12) rec.recentEvents.shift();
    }
  }, flowApiFilter);
}

async function ensureWorkerId() {
  if (workerId) return workerId;
  try {
    const data = await chrome.storage.local.get(["flowBridgeWorkerId", "flowHasCustomExtract"]);
    if (typeof data.flowBridgeWorkerId === "string" && data.flowBridgeWorkerId.trim()) {
      workerId = data.flowBridgeWorkerId.trim();
    } else {
      const rand = Math.random().toString(36).slice(2, 10);
      workerId = `flow_w_${rand}`;
      await chrome.storage.local.set({ flowBridgeWorkerId: workerId });
    }
    if (typeof data.flowHasCustomExtract === "boolean") {
      hasCustomExtract = data.flowHasCustomExtract;
    }
  } catch (_) {
    if (!workerId) {
      workerId = `flow_w_${Math.random().toString(36).slice(2, 10)}`;
    }
  }
  return workerId;
}

async function persistSessionTabs() {
  try {
    const obj = {};
    for (const [sid, rec] of sessionMap.entries()) {
      obj[sid] = {
        tabId: typeof rec.tabId === "number" ? rec.tabId : null,
        projectUrl: normalizeFlowProjectUrl(rec.projectUrl) || null,
        lastUsedAt: Number(rec.lastUsedAt) || 0,
      };
    }
    await chrome.storage.local.set({
      flowSessionMapObj: obj,
      flowImageExtractToolUrl: imageExtractToolUrl || null,
      flowHasCustomExtract: Boolean(hasCustomExtract),
    });
  } catch (_) {}
}

async function restoreSessionTabs() {
  try {
    await ensureWorkerId();
    const data = await chrome.storage.local.get(["flowSessionMapObj", "flowImageExtractToolUrl", "flowHasCustomExtract"]);
    const obj = data.flowSessionMapObj || {};
    for (const [sid, rec] of Object.entries(obj)) {
      if (rec && typeof rec === "object") {
        sessionMap.set(sid, {
          tabId: typeof rec.tabId === "number" ? rec.tabId : null,
          projectUrl: normalizeFlowProjectUrl(rec.projectUrl) || null,
          lastUsedAt: Number(rec.lastUsedAt) || 0,
        });
      }
    }
    if (isFlowToolUrl(data.flowImageExtractToolUrl)) {
      imageExtractToolUrl = normalizeFlowToolUrl(data.flowImageExtractToolUrl);
    }
    if (typeof data.flowHasCustomExtract === "boolean") {
      hasCustomExtract = data.flowHasCustomExtract;
    }
    if (typeof restoreToolUrlMap === "function") {
      await restoreToolUrlMap();
    }
  } catch (_) {}
}

async function loadPort() {
  try {
    const data = await chrome.storage.local.get(["flowBridgePort"]);
    const parsed = Number(data.flowBridgePort);
    currentPort = Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? parsed : DEFAULT_PORT;
  } catch (_) {
    currentPort = DEFAULT_PORT;
  }
  return currentPort;
}

async function listFlowTabs() {
  const tabs = await chrome.tabs.query({ url: ["https://flow.google.com/*", "https://labs.google/*"] });
  return tabs
    .filter((t) => isFlowUrl(t.url || ""))
    .map((t) => ({
      id: t.id,
      url: t.url || "",
      title: t.title || "",
      active: Boolean(t.active),
    }));
}

function getManagedSessionsList() {
  return Array.from(sessionMap.entries()).map(([sessionId, rec]) => ({
    sessionId,
    tabId: rec.tabId,
    projectUrl: rec.projectUrl || null,
  }));
}

function safeSend(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

async function deliverResult(obj) {
  // 带图片/图层的大体积结果优先走本地 HTTP POST /api/result，彻底规避 Chrome WebSocket 单帧大小上限导致断开！
  const hasImages = Array.isArray(obj && obj.images) && obj.images.length > 0;
  const hasVideos = Array.isArray(obj && obj.videos) && obj.videos.length > 0;
  const hasLayers = Array.isArray(obj && obj.layers) && obj.layers.length > 0;
  if (hasImages || hasVideos || hasLayers) {
    try {
      const resp = await fetch(`http://127.0.0.1:${currentPort}/api/result`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(obj),
      });
      if (resp.ok) {
        const j = await resp.json().catch(() => null);
        if (j && j.delivered) return true;
      }
    } catch (err) {
      pushLog(`HTTP 回传大结果失败，回退 WebSocket: ${err.message}`);
    }
  }
  return safeSend(obj);
}

function emitProgress(requestId, message) {
  pushLog(message);
  safeSend({ type: "progress", requestId, message });
}

function stopPing() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
}

function startPing() {
  stopPing();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      safeSend({ type: "ping", ts: Date.now() });
    }
  }, 20000);
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs + 2000, 10000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWebSocket();
  }, delay);
}

async function connectWebSocket(force = false) {
  await loadPort();
  const wid = await ensureWorkerId();
  if (!force && ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    const oldWs = ws;
    ws = null;
    oldWs.onopen = null;
    oldWs.onmessage = null;
    oldWs.onerror = null;
    oldWs.onclose = null;
    try {
      oldWs.close();
    } catch (_) {}
  }
  stopPing();

  const url = `ws://127.0.0.1:${currentPort}/ws?workerId=${encodeURIComponent(wid)}`;
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (err) {
    pushLog(`创建 Flow WebSocket 失败: ${err.message}`);
    refreshBadge();
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = async () => {
    if (ws !== socket) return;
    reconnectDelayMs = 2000;
    refreshBadge();
    pushLog(`已连接本地 Flow Bridge (${url})`);
    startPing();
    const flowTabs = await listFlowTabs();
    if (ws !== socket) return;
    safeSend({
      type: "hello",
      workerId: wid,
      version: EXT_VERSION,
      flowTabs,
      managedSessions: getManagedSessionsList(),
      imageExtractToolUrl: imageExtractToolUrl || null,
      hasCustomExtract: Boolean(hasCustomExtract),
    });
  };

  socket.onmessage = (event) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch (_) {
      return;
    }
    if (msg.type === "pong" || msg.type === "hello_ack") {
      const prevLabel = workerLabel;
      if (typeof msg.slotNum === "number" && msg.slotNum >= 1) {
        workerSlotNum = msg.slotNum;
      }
      if (typeof msg.label === "string" && msg.label) {
        workerLabel = msg.label;
      }
      if (workerLabel && workerLabel !== prevLabel) {
        pushLog(`已分配多账号池身份: ${workerLabel} (${workerId})`);
        refreshBadge();
      }
      return;
    }
    if (msg.type === "probe_dom") {
      void handleProbeDom(msg);
    } else if (msg.type === "interact_probe") {
      void handleInteractProbe(msg);
    } else if (msg.type === "cdp_inspect_frames") {
      void handleCdpInspectFrames(msg);
    } else if (msg.type === "cdp_frame_action") {
      void handleCdpFrameAction(msg);
    } else if (msg.type === "split_layers") {
      void handleSplitLayers(msg);
    } else if (msg.type === "grid_architect") {
      void handleGridArchitect(msg);
    } else if (msg.type === "sticker_maker") {
      void handleStickerMaker(msg);
    } else if (msg.type === "parallax_poster") {
      void handleParallaxPoster(msg);
    } else if (msg.type === "mask_magic") {
      void handleMaskMagic(msg);
    } else if (msg.type === "generate_image") {
      void handleGenerateImage(msg);
    } else if (msg.type === "generate_video") {
      void handleGenerateVideo(msg);
    }
  };

  socket.onerror = () => {};

  socket.onclose = (ev) => {
    if (ws !== socket) return;
    stopPing();
    ws = null;
    refreshBadge();
    if (ev && ev.reason === "replaced") {
      reconnectDelayMs = 15000;
    }
    scheduleReconnect();
  };
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }, timeoutMs);

    function listener(updatedTabId, changeInfo) {
      if (updatedTabId === tabId && changeInfo.status === "complete") {
        if (!done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(resolve, 1000);
        }
      }
    }

    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((tab) => {
        if (tab && tab.status === "complete" && !done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          setTimeout(resolve, 600);
        }
      })
      .catch((err) => {
        if (!done) {
          done = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(listener);
          reject(err);
        }
      });
  });
}

async function createFreshFlowTab(targetUrl = FLOW_HOME_URL, ownerReqId = null) {
  const now = Date.now();
  const waitMs = Math.max(0, 400 - (now - lastTabCreateAt));
  lastTabCreateAt = now + waitMs;
  if (waitMs > 0) await swSleep(waitMs);
  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  // 必须在 await waitForTabComplete 之前立刻原子加锁！防止并发任务在页面加载的 10 秒窗口里抢占同一个新建标签页！
  recentCreatedTabAt.set(tab.id, Date.now());
  if (ownerReqId) {
    lockTabForReq(tab.id, ownerReqId);
  } else {
    busyTabIds.add(tab.id);
  }
  await waitForTabComplete(tab.id);
  return await chrome.tabs.get(tab.id);
}

// 全局异步互斥锁瞬时激活队列（杜绝多页互抢焦点）
let activationQueueTail = Promise.resolve();
let activationPendingCount = 0;
const savedOrigActiveTabByWindow = new Map();
const minimizedWindowRestoreDepth = new Map(); // windowId -> nested depth
const win32WakeDepthByWindow = new Map(); // windowId -> nested Win32 offscreen wake depth

async function callWin32WindowApi(action, extra = {}) {
  try {
    const resp = await fetch(`http://127.0.0.1:${currentPort}/api/win32_window`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    if (!resp.ok) return null;
    return await resp.json();
  } catch (_) {
    return null;
  }
}

async function withUnminimizedWindow(tabId, fn, maxHoldSeconds = 18) {
  let windowId = null;
  let restoredHere = false;
  let win32Token = null;
  let trackedWin32Depth = false;
  try {
    const tab = await chrome.tabs.get(tabId);
    windowId = tab.windowId;
    const prevWin32Depth = win32WakeDepthByWindow.get(windowId) || 0;
    if (prevWin32Depth > 0) {
      // 外层已通过 Win32 屏幕外隐身唤醒，内层直接复用不重复唤醒/不提前还原
      win32WakeDepthByWindow.set(windowId, prevWin32Depth + 1);
      trackedWin32Depth = true;
    } else {
      const win = await chrome.windows.get(windowId);
      if (win && win.state === "minimized") {
        // 优先走本机 Win32 屏幕外隐身唤醒（0 闪屏、绝不把浏览器弹到桌面上！）
        const w32 = await callWin32WindowApi("wake_offscreen", {
          titleHint: tab.title || "Chrome",
          maxHoldSeconds: Math.max(8, Math.min(Number(maxHoldSeconds) || 18, 45)),
        });
        if (w32 && w32.ok && w32.woken && w32.token) {
          win32Token = w32.token;
          win32WakeDepthByWindow.set(windowId, 1);
          trackedWin32Depth = true;
          await swSleep(350);
        } else if (!w32 || !w32.supported) {
          // 仅在非 Windows 或老版本服务端不支持 Win32 隐身接口时，回退常规 chrome.windows.update
          const prevDepth = minimizedWindowRestoreDepth.get(windowId) || 0;
          minimizedWindowRestoreDepth.set(windowId, prevDepth + 1);
          restoredHere = true;
          if (prevDepth === 0) {
            await chrome.windows.update(windowId, { state: "normal", focused: false });
            await swSleep(350);
          }
        }
      } else if (minimizedWindowRestoreDepth.has(windowId)) {
        minimizedWindowRestoreDepth.set(windowId, (minimizedWindowRestoreDepth.get(windowId) || 0) + 1);
        restoredHere = true;
      }
    }
  } catch (_) {}

  try {
    return await fn();
  } finally {
    if (trackedWin32Depth && typeof windowId === "number") {
      const nextW32 = Math.max(0, (win32WakeDepthByWindow.get(windowId) || 1) - 1);
      if (nextW32 === 0) {
        win32WakeDepthByWindow.delete(windowId);
      } else {
        win32WakeDepthByWindow.set(windowId, nextW32);
      }
    }
    if (win32Token) {
      await callWin32WindowApi("restore", { token: win32Token }).catch(() => {});
    }
    if (restoredHere && typeof windowId === "number") {
      const nextDepth = Math.max(0, (minimizedWindowRestoreDepth.get(windowId) || 1) - 1);
      if (nextDepth === 0) {
        minimizedWindowRestoreDepth.delete(windowId);
        try {
          await chrome.windows.update(windowId, { state: "minimized" });
        } catch (_) {}
      } else {
        minimizedWindowRestoreDepth.set(windowId, nextDepth);
      }
    }
  }
}

async function isTabWindowMinimized(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const win = await chrome.windows.get(tab.windowId);
    return Boolean(win && win.state === "minimized");
  } catch (_) {
    return false;
  }
}

async function withBriefTabActivation(tabId, fn) {
  activationPendingCount += 1;
  const runTask = async () => {
    try {
      const tab = await chrome.tabs.get(tabId);
      const windowId = tab.windowId;
      if (!savedOrigActiveTabByWindow.has(windowId)) {
        const actives = await chrome.tabs.query({ windowId, active: true });
        if (actives && actives[0]) {
          savedOrigActiveTabByWindow.set(windowId, actives[0].id);
        }
      }
      if (!tab.active) {
        await chrome.tabs.update(tabId, { active: true });
        await swSleep(380);
      }
      return await fn();
    } finally {
      activationPendingCount = Math.max(0, activationPendingCount - 1);
      if (activationPendingCount === 0 && savedOrigActiveTabByWindow.size > 0) {
        for (const [, origTabId] of savedOrigActiveTabByWindow.entries()) {
          if (typeof origTabId === "number") {
            try {
              await chrome.tabs.update(origTabId, { active: true });
            } catch (_) {}
          }
        }
        savedOrigActiveTabByWindow.clear();
      }
    }
  };
  const resultPromise = activationQueueTail.then(runTask, runTask);
  activationQueueTail = resultPromise.then(
    () => {},
    () => {}
  );
  return await resultPromise;
}

async function sendToContentWithInject(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err);
    if (
      errMsg.includes("Receiving end does not exist") ||
      errMsg.includes("Could not establish connection")
    ) {
      pushLog(`向 Flow 标签页 #${tabId} 动态注入 content.js (v${EXT_VERSION})...`);
      await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
      await swSleep(350);
      return await chrome.tabs.sendMessage(tabId, message);
    }
    throw err;
  }
}

/**
 * 通过 Chrome 官方 Debugger (CDP) 发送 100% 内核级真实鼠标/键盘事件 (event.isTrusted === true)
 * 彻底解决 Google Flow / reCAPTCHA 忽略合成 JS .click() 导致必须人工手点提交的问题！
 * 每次操作完立即 detach，绝不长期占用调试器。
 */
async function withTempDebugger(tabId, fn) {
  const target = { tabId };
  let attached = false;
  try {
    await chrome.debugger.attach(target, "1.3");
    attached = true;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (!msg.includes("Already attached")) {
      throw err;
    }
  }
  try {
    return await fn((method, params = {}) => chrome.debugger.sendCommand(target, method, params));
  } finally {
    if (attached) {
      try {
        await chrome.debugger.detach(target);
      } catch (_) {}
    }
  }
}

async function cdpTrustedClick(tabId, x, y) {
  return await withUnminimizedWindow(tabId, async () => {
    return await withTempDebugger(tabId, async (cdp) => {
      await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
      await swSleep(60);
      await cdp("Input.dispatchMouseEvent", {
        type: "mousePressed",
        x,
        y,
        button: "left",
        buttons: 1,
        clickCount: 1,
      });
      await swSleep(60);
      await cdp("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        x,
        y,
        button: "left",
        buttons: 0,
        clickCount: 1,
      });
    });
  });
}

/**
 * 零窗口依赖的内核级用户手势提交（Runtime.evaluate + userGesture: true）
 * 即使 Chrome 窗口处于最小化状态也能瞬间触发提交，无需取消最小化、不卡 5s 合成器超时。
 */
async function cdpUserGestureSubmit(tabId) {
  return await withTempDebugger(tabId, async (cdp) => {
    await cdp("Runtime.enable").catch(() => {});
    const expr = `(() => {
      const isVis = (el) => {
        if (!el) return false;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const isEnabled = (btn) => !btn.disabled && btn.getAttribute("aria-disabled") !== "true" && getComputedStyle(btn).pointerEvents !== "none";
      const sels = [
        'button[type="submit"]',
        'button[aria-label="开始生成"]',
        'button[aria-label="生成"]',
        'button[aria-label="Generate"]',
        'button[aria-label="Create"]',
        'button[aria-label="Send"]',
        'button[aria-label="发送"]',
      ];
      let btn = null;
      for (const s of sels) {
        for (const el of document.querySelectorAll(s)) {
          if (isVis(el) && isEnabled(el)) { btn = el; break; }
        }
        if (btn) break;
      }
      if (!btn) return { ok: false, reason: "no_submit_btn" };
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      btn.focus();
      const evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
      btn.dispatchEvent(new PointerEvent("pointerdown", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      btn.dispatchEvent(new MouseEvent("mousedown", evInit));
      btn.dispatchEvent(new PointerEvent("pointerup", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
      btn.dispatchEvent(new MouseEvent("mouseup", evInit));
      btn.click();
      const form = btn.closest("form");
      if (form && typeof form.requestSubmit === "function") {
        try { form.requestSubmit(btn); } catch (_) {}
      }
      return { ok: true, cx: Math.round(cx), cy: Math.round(cy), aria: btn.getAttribute("aria-label") || "" };
    })()`;
    const res = await cdp("Runtime.evaluate", {
      expression: expr,
      userGesture: true,
      returnByValue: true,
      awaitPromise: false,
    });
    return (res && res.result && res.result.value) || { ok: false, reason: "eval_empty" };
  });
}

async function cdpTrustedClickAndUploadFile(tabId, x, y, filePath) {
  return await withUnminimizedWindow(tabId, async () => {
    return await withTempDebugger(tabId, async (cdp) => {
      await cdp("Page.enable");
      await cdp("DOM.enable");
      await cdp("Page.setInterceptFileChooserDialog", { enabled: true });

      let chooserResolved = false;
      let backendNodeId = null;

      const onEvent = (source, method, params) => {
        if (source.tabId === tabId && method === "Page.fileChooserOpened") {
          chooserResolved = true;
          backendNodeId = params && params.backendNodeId ? params.backendNodeId : null;
        }
      };
      chrome.debugger.onEvent.addListener(onEvent);
      try {
        await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
        await swSleep(60);
        await cdp("Input.dispatchMouseEvent", {
          type: "mousePressed",
          x,
          y,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        await swSleep(60);
        await cdp("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x,
          y,
          button: "left",
          buttons: 0,
          clickCount: 1,
        });

        const waitEnd = Date.now() + 4000;
        while (!chooserResolved && Date.now() < waitEnd) {
          await swSleep(150);
        }

        if (chooserResolved && backendNodeId) {
          await cdp("DOM.setFileInputFiles", {
            backendNodeId,
            files: [filePath],
          });
          return { ok: true, method: "cdp_file_chooser" };
        }
        return { ok: false, error: "file_chooser_not_opened" };
      } finally {
        chrome.debugger.onEvent.removeListener(onEvent);
        try {
          await cdp("Page.setInterceptFileChooserDialog", { enabled: false });
        } catch (_) {}
      }
    });
  });
}

async function pruneIdleManagedTabs(maxKeep = MAX_OPEN_MANAGED_TABS, applyIdleTtl = false) {
  if (pruneRunning) return;
  pruneRunning = true;
  try {
    const openEntries = [];
    for (const [sid, rec] of sessionMap.entries()) {
      if (typeof rec.tabId !== "number") continue;
      try {
        const t = await chrome.tabs.get(rec.tabId);
        if (!t || !isFlowUrl(t.url || "")) {
          rec.tabId = null;
          sessionMap.set(sid, rec);
          continue;
        }
        if (isFlowProjectUrl(t.url) && rec.projectUrl !== t.url) {
          rec.projectUrl = t.url;
          sessionMap.set(sid, rec);
        }
        openEntries.push({
          sid,
          rec,
          tabId: t.id,
          active: Boolean(t.active),
          busy: busyTabIds.has(t.id),
          lastUsedAt: Number(rec.lastUsedAt) || 0,
        });
      } catch (_) {
        rec.tabId = null;
        sessionMap.set(sid, rec);
      }
    }

    openEntries.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
    let remainingOpen = openEntries.length;
    const now = Date.now();
    let changed = false;

    for (const item of openEntries) {
      if (item.busy || item.active) continue;
      const overCap = remainingOpen > maxKeep;
      const overIdleTtl =
        applyIdleTtl && remainingOpen > 1 && item.lastUsedAt > 0 && now - item.lastUsedAt > IDLE_TAB_TTL_MS;
      if (!overCap && !overIdleTtl) continue;
      try {
        await chrome.tabs.remove(item.tabId);
        item.rec.tabId = null;
        sessionMap.set(item.sid, item.rec);
        remainingOpen -= 1;
        changed = true;
      } catch (_) {}
    }
    if (changed) await persistSessionTabs();

    // 统一回收多余的空闲 Flow 工具页与闲置首页/导航页，防止浏览器页签堆积！
    const allFlowTabs = await chrome.tabs.query({ url: ["https://flow.google.com/*", "https://labs.google/*"] });
    const managedTabIdSet = new Set();
    for (const [, rec] of sessionMap.entries()) {
      if (typeof rec.tabId === "number") managedTabIdSet.add(rec.tabId);
    }

    // 1) 同一类 /tool/<uuid> 工具页：空闲时 Image Extract 最多常驻保留 2 张，其余工具最多保留 1 张
    const toolGroups = new Map();
    for (const t of allFlowTabs) {
      const u = t.url || "";
      if (!isFlowToolUrl(u)) continue;
      const norm = normalizeFlowToolUrl(u);
      if (!toolGroups.has(norm)) toolGroups.set(norm, []);
      toolGroups.get(norm).push(t);
    }
    for (const [normUrl, groupTabs] of toolGroups.entries()) {
      const isExtract = Boolean(imageExtractToolUrl && normUrl === imageExtractToolUrl);
      const keepCap = isExtract ? 2 : 1;
      if (groupTabs.length <= keepCap) continue;
      // 优先保留 active / busy / reserved，其次保留最新的 tabId
      groupTabs.sort((a, b) => b.id - a.id);
      let kept = 0;
      for (const t of groupTabs) {
        const isJustCreated = (Date.now() - (recentCreatedTabAt.get(t.id) || 0)) < 45000;
        const isEditMode = /[?&]mode=EDIT\b/i.test(t.url || "");
        const protectedTab = t.active || isEditMode || busyTabIds.has(t.id) || reservedTabIds.has(t.id) || isJustCreated;
        if (protectedTab || kept < keepCap) {
          kept += 1;
          continue;
        }
        try {
          await chrome.tabs.remove(t.id);
          pushLog(`自动回收多余空闲 Flow 工具页 #${t.id} (${normUrl.slice(-14)})`);
        } catch (_) {}
      }
    }

    // 2) 空闲且非活跃的空首页 /tools /create-tool 废页（未被任何 busy/session 占用且创建时间超 45 秒）自动关闭
    for (const t of allFlowTabs) {
      const u = t.url || "";
      const isJustCreated = (Date.now() - (recentCreatedTabAt.get(t.id) || 0)) < 45000;
      if (t.active || busyTabIds.has(t.id) || reservedTabIds.has(t.id) || managedTabIdSet.has(t.id) || isJustCreated) continue;
      const isDisposableNav =
        /^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(u) ||
        /\/(tools|create-tool)(\?.*)?$/i.test(u);
      if (!isDisposableNav) continue;
      try {
        await chrome.tabs.remove(t.id);
        pushLog(`自动回收闲置 Flow 导航/空首页 #${t.id}`);
      } catch (_) {}
    }
  } finally {
    pruneRunning = false;
  }
}

async function acquireFlowTaskTab(sessionId, newProject) {
  const now = Date.now();
  const rec = sessionMap.get(sessionId) || { tabId: null, projectUrl: null, lastUsedAt: now };
  rec.lastUsedAt = now;

  if (typeof rec.tabId === "number") {
    try {
      let t = await chrome.tabs.get(rec.tabId);
      if (t && isFlowUrl(t.url || "")) {
        if (newProject) {
          await chrome.tabs.update(rec.tabId, { url: FLOW_HOME_URL });
          await waitForTabComplete(rec.tabId);
          t = await chrome.tabs.get(rec.tabId);
          rec.projectUrl = null;
        }
        sessionMap.set(sessionId, rec);
        await persistSessionTabs();
        return t;
      }
    } catch (_) {
      rec.tabId = null;
    }
  }

  await pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS - 1, false);

  // 若已有其他打开着的 Flow 项目页且未被其他会话占用，或者之前持久化了 projectUrl，优先复用
  if (!newProject && isFlowProjectUrl(rec.projectUrl)) {
    const allTabs = await chrome.tabs.query({ url: ["https://flow.google.com/*", "https://labs.google/*"] });
    const matched = allTabs.find((t) => t.url === rec.projectUrl);
    if (matched) {
      rec.tabId = matched.id;
      sessionMap.set(sessionId, rec);
      await persistSessionTabs();
      return matched;
    }
    const restored = await createFreshFlowTab(rec.projectUrl);
    rec.tabId = restored.id;
    sessionMap.set(sessionId, rec);
    await persistSessionTabs();
    return restored;
  }

  // 若用户已经手动打开了一个空闲 Flow 页面，可先在探测时直接用，生图则分配独立页
  const fresh = await createFreshFlowTab(FLOW_HOME_URL);
  sessionMap.set(sessionId, { tabId: fresh.id, projectUrl: null, lastUsedAt: now });
  await persistSessionTabs();
  return fresh;
}

async function findProbeFlowTab(sessionId) {
  if (sessionId && sessionMap.has(sessionId)) {
    const rec = sessionMap.get(sessionId);
    if (rec && typeof rec.tabId === "number") {
      try {
        return await chrome.tabs.get(rec.tabId);
      } catch (_) {}
    }
  }
  const tabs = await chrome.tabs.query({ url: ["https://flow.google.com/*", "https://labs.google/*"] });
  const flowTabs = tabs.filter((t) => isFlowUrl(t.url || ""));
  const target = flowTabs.find((t) => t.active) || flowTabs[0];
  if (target) return target;
  return await createFreshFlowTab(FLOW_HOME_URL);
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, sub);
  }
  return btoa(binary);
}

function buildFlowFullResUrl(rawUrl) {
  if (!rawUrl || (!rawUrl.includes("flow.google.com/asb/") && !rawUrl.includes("googleusercontent.com"))) {
    return null;
  }
  const sizeParamRegex = /=([sw]\d+[^/?#&]*)$/i;
  if (sizeParamRegex.test(rawUrl)) {
    const upgraded = rawUrl.replace(sizeParamRegex, "=s0");
    return upgraded !== rawUrl ? upgraded : null;
  }
  return null;
}

async function downloadFlowImage(item) {
  if (item.inlineBase64) {
    return {
      base64: item.inlineBase64,
      width: item.width,
      height: item.height,
      sourceUrl: item.url,
    };
  }
  const fullUrl = buildFlowFullResUrl(item.url);
  if (fullUrl) {
    try {
      const resp = await fetch(fullUrl, { credentials: "include", cache: "no-store" });
      if (resp.ok) {
        const buf = await resp.arrayBuffer();
        if (buf.byteLength >= 4096) {
          return {
            base64: arrayBufferToBase64(buf),
            width: item.width,
            height: item.height,
            sourceUrl: fullUrl,
          };
        }
      }
    } catch (_) {}
  }
  const resp = await fetch(item.url, { credentials: "include", cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength < 2048) throw new Error(`图片体积过小 (${buf.byteLength} bytes)`);
  return {
    base64: arrayBufferToBase64(buf),
    width: item.width,
    height: item.height,
    sourceUrl: item.url,
  };
}

async function downloadFlowVideo(item) {
  if (item.inlineBase64) {
    return {
      base64: item.inlineBase64,
      width: item.width || 0,
      height: item.height || 0,
      duration: item.duration || 0,
      sourceUrl: item.url,
    };
  }
  const resp = await fetch(item.url, { credentials: "include", cache: "no-store" });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const buf = await resp.arrayBuffer();
  if (buf.byteLength < 8192) throw new Error(`视频体积过小 (${buf.byteLength} bytes)`);
  return {
    base64: arrayBufferToBase64(buf),
    width: item.width || 0,
    height: item.height || 0,
    duration: item.duration || 0,
    sourceUrl: item.url,
  };
}

async function handleProbeDom(msg) {
  const reqId = msg.requestId;
  try {
    const tab = await findProbeFlowTab(msg.sessionId || null);
    const probe = await sendToContentWithInject(tab.id, { type: "probe_dom" });
    const tracker = getTabApiTracker(tab.id);
    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      tab: { id: tab.id, url: tab.url, title: tab.title },
      managedSessions: getManagedSessionsList(),
      apiTracker: {
        startedCount: tracker.startedCount,
        completedCount: tracker.completedCount,
        inFlight: tracker.inFlightIds.size,
        lastStatusCode: tracker.lastStatusCode,
        lastUrl: tracker.lastUrl,
        recentEvents: tracker.recentEvents,
      },
      probe,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `Flow DOM 诊断失败: ${err.message}`,
    });
  }
}

async function handleInteractProbe(msg) {
  const reqId = msg.requestId;
  try {
    let tab = null;
    if (typeof msg.tabId === "number") {
      tab = await chrome.tabs.get(msg.tabId);
    } else if (msg.openUrl) {
      tab = await createFreshFlowTab(msg.openUrl);
    } else {
      tab = await findProbeFlowTab(msg.sessionId || null);
    }
    let clickResult = null;
    if (msg.textRegex || msg.selector) {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(400);
        const target = await sendToContentWithInject(tab.id, {
          type: "step_find_element_rect",
          textRegex: msg.textRegex || null,
          selector: msg.selector || null,
          index: msg.index || 0,
        });
        if (target && target.found && target.rect) {
          await cdpTrustedClick(tab.id, target.rect.cx, target.rect.cy);
          clickResult = { clicked: true, matchedText: target.matchedText, rect: target.rect };
          await swSleep(Number(msg.waitMs) || 2500);
        } else {
          clickResult = { clicked: false, reason: "element_not_found" };
        }
      });
    }
    const freshTab = await chrome.tabs.get(tab.id);
    const probe = await sendToContentWithInject(tab.id, { type: "probe_dom" });
    const tracker = getTabApiTracker(tab.id);
    safeSend({
      type: "result",
      requestId: reqId,
      ok: true,
      clickResult,
      tab: { id: freshTab.id, url: freshTab.url, title: freshTab.title },
      apiTracker: {
        startedCount: tracker.startedCount,
        lastStatusCode: tracker.lastStatusCode,
        recentEvents: tracker.recentEvents.slice(-8),
      },
      probe,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `Flow 交互探测失败: ${err.message}`,
    });
  }
}

const FRAME_INSPECT_JS = `(() => {
  const isVis = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0.02;
  };
  const buttons = [];
  for (const el of document.querySelectorAll('button, [role="button"], a, label, [role="tab"], [role="menuitem"]')) {
    if (!isVis(el)) continue;
    const r = el.getBoundingClientRect();
    const txt = (el.innerText || el.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 80);
    const aria = (el.getAttribute("aria-label") || el.getAttribute("title") || "").trim();
    if (!txt && !aria) continue;
    buttons.push({
      tag: el.tagName.toLowerCase(),
      text: txt,
      aria,
      disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) },
    });
    if (buttons.length >= 60) break;
  }
  const fileInputs = [];
  for (const el of document.querySelectorAll('input[type="file"]')) {
    fileInputs.push({
      id: el.id || "",
      name: el.name || "",
      accept: el.accept || "",
      multiple: Boolean(el.multiple),
    });
  }
  const inputs = [];
  for (const el of document.querySelectorAll('input:not([type="file"]):not([type="hidden"]), textarea, [contenteditable="true"], select')) {
    if (!isVis(el)) continue;
    const r = el.getBoundingClientRect();
    inputs.push({
      tag: el.tagName.toLowerCase(),
      type: el.type || "",
      placeholder: el.placeholder || "",
      aria: el.getAttribute("aria-label") || "",
      value: (el.value || el.innerText || "").slice(0, 60),
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    });
    if (inputs.length >= 20) break;
  }
  const imgs = [];
  for (const el of document.querySelectorAll("img")) {
    const r = el.getBoundingClientRect();
    imgs.push({
      src: (el.currentSrc || el.src || "").slice(0, 120),
      alt: (el.alt || "").slice(0, 60),
      nw: el.naturalWidth || 0,
      nh: el.naturalHeight || 0,
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
    if (imgs.length >= 30) break;
  }
  const canvases = [];
  for (const el of document.querySelectorAll("canvas")) {
    const r = el.getBoundingClientRect();
    canvases.push({
      id: el.id || "",
      cls: String(el.className || "").slice(0, 60),
      cw: el.width,
      ch: el.height,
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
    if (canvases.length >= 20) break;
  }
  const iframes = [];
  for (const el of document.querySelectorAll("iframe")) {
    const r = el.getBoundingClientRect();
    iframes.push({
      id: el.id || "",
      name: el.name || "",
      src: (el.src || "").slice(0, 140),
      hasSrcdoc: Boolean(el.getAttribute("srcdoc")),
      sandbox: el.getAttribute("sandbox") || "",
      rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
    });
  }
  return {
    href: location.href,
    title: document.title,
    bodyText: (document.body ? document.body.innerText : "").trim().replace(/\\s+/g, " ").slice(0, 1500),
    buttons,
    fileInputs,
    inputs,
    imgs,
    canvases,
    svgCount: document.querySelectorAll("svg").length,
    iframes,
  };
})()`;

function flattenFrameTree(node, out = []) {
  if (!node || !node.frame) return out;
  out.push(node.frame);
  for (const child of node.childFrames || []) {
    flattenFrameTree(child, out);
  }
  return out;
}

async function evalInFrame(tabId, cdp, frameId, expression, oopifSessionId = null) {
  const send = (method, params = {}) =>
    oopifSessionId
      ? chrome.debugger.sendCommand({ tabId, sessionId: oopifSessionId }, method, params)
      : cdp(method, params);

  if (oopifSessionId) {
    await send("Runtime.enable").catch(() => {});
    const res = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res && res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
    }
    return res && res.result ? res.result.value : null;
  }

  const world = await cdp("Page.createIsolatedWorld", {
    frameId,
    worldName: "flow_bridge_inspect",
    grantUniveralAccess: true,
  });
  const res = await cdp("Runtime.evaluate", {
    contextId: world.executionContextId,
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res && res.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || "Runtime.evaluate exception");
  }
  return res && res.result ? res.result.value : null;
}

async function handleCdpInspectFrames(msg) {
  const reqId = msg.requestId;
  try {
    let tab = null;
    if (typeof msg.tabId === "number") {
      tab = await chrome.tabs.get(msg.tabId);
    } else if (msg.openUrl) {
      tab = await createFreshFlowTab(msg.openUrl);
      await swSleep(Number(msg.waitMs) || 2500);
    } else {
      tab = await findProbeFlowTab(msg.sessionId || null);
    }

    const result = await withTempDebugger(tab.id, async (cdp) => {
      await cdp("Page.enable");
      await cdp("Runtime.enable");
      const tree = await cdp("Page.getFrameTree");
      const frames = flattenFrameTree(tree.frameTree, []);
      const inspected = [];

      for (const f of frames) {
        try {
          const data = await evalInFrame(tab.id, cdp, f.id, FRAME_INSPECT_JS, null);
          inspected.push({
            frameId: f.id,
            parentId: f.parentId || null,
            url: f.url || "",
            name: f.name || "",
            via: "frameTree",
            data,
          });
        } catch (err) {
          inspected.push({
            frameId: f.id,
            parentId: f.parentId || null,
            url: f.url || "",
            name: f.name || "",
            via: "frameTree",
            error: String(err && err.message ? err.message : err),
          });
        }
      }

      // 同时检测跨域 OOPIF（通过 Target.setAutoAttach flatten=true）
      const attachedSessions = [];
      const onEvent = (source, method, params) => {
        if (source.tabId === tab.id && method === "Target.attachedToTarget" && params && params.sessionId) {
          attachedSessions.push({
            sessionId: params.sessionId,
            targetInfo: params.targetInfo || {},
          });
        }
      };
      chrome.debugger.onEvent.addListener(onEvent);
      try {
        await cdp("Target.setAutoAttach", {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        });
        await swSleep(350);
      } catch (_) {
      } finally {
        chrome.debugger.onEvent.removeListener(onEvent);
      }

      for (const s of attachedSessions) {
        try {
          const data = await evalInFrame(tab.id, cdp, null, FRAME_INSPECT_JS, s.sessionId);
          inspected.push({
            oopifSessionId: s.sessionId,
            targetType: s.targetInfo.type || "",
            url: s.targetInfo.url || "",
            title: s.targetInfo.title || "",
            via: "oopif",
            data,
          });
        } catch (err) {
          inspected.push({
            oopifSessionId: s.sessionId,
            targetType: s.targetInfo.type || "",
            url: s.targetInfo.url || "",
            via: "oopif",
            error: String(err && err.message ? err.message : err),
          });
        }
      }

      let screenshotBase64 = null;
      if (msg.captureScreenshot) {
        try {
          const cap = await cdp("Page.captureScreenshot", { format: "png" });
          screenshotBase64 = cap && cap.data ? cap.data : null;
        } catch (_) {}
      }

      return { frames: inspected, screenshotBase64 };
    });

    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tab: { id: tab.id, url: tab.url, title: tab.title },
      frames: result.frames,
      screenshotBase64: result.screenshotBase64,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `CDP 帧探测失败: ${err.message}`,
    });
  }
}

async function handleCdpFrameAction(msg) {
  const reqId = msg.requestId;
  try {
    let tab = null;
    if (typeof msg.tabId === "number") {
      tab = await chrome.tabs.get(msg.tabId);
    } else {
      tab = await findProbeFlowTab(msg.sessionId || null);
    }

    const actionRes = await withBriefTabActivation(tab.id, async () => {
      await swSleep(300);
      return await withTempDebugger(tab.id, async (cdp) => {
        await cdp("Page.enable");
        await cdp("DOM.enable");
        await cdp("Runtime.enable");

        const action = msg.action || "click";

        // 1. 直接按绝对页面坐标点击（可选附带文件选择器拦截上传）
        if (action === "click_xy") {
          const x = Number(msg.x);
          const y = Number(msg.y);
          if (msg.uploadFilePath) {
            await cdp("Page.setInterceptFileChooserDialog", { enabled: true });
            let chooserNodeId = null;
            const onEvt = (source, method, params) => {
              if (source.tabId === tab.id && method === "Page.fileChooserOpened") {
                chooserNodeId = params && params.backendNodeId ? params.backendNodeId : null;
              }
            };
            chrome.debugger.onEvent.addListener(onEvt);
            try {
              await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
              await swSleep(60);
              await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
              await swSleep(60);
              await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
              const end = Date.now() + 4500;
              while (!chooserNodeId && Date.now() < end) await swSleep(120);
              if (!chooserNodeId) return { ok: false, error: "file_chooser_not_opened" };
              await cdp("DOM.setFileInputFiles", { backendNodeId: chooserNodeId, files: [msg.uploadFilePath] });
              await swSleep(Number(msg.waitMs) || 2000);
              return { ok: true, method: "cdp_file_chooser", x, y };
            } finally {
              chrome.debugger.onEvent.removeListener(onEvt);
              await cdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
            }
          }
          await cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none" });
          await swSleep(60);
          await cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
          await swSleep(60);
          await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
          await swSleep(Number(msg.waitMs) || 2000);
          return { ok: true, clicked: { x, y } };
        }

        // 2. 穿透 DOM（含 shadow & iframe）直接向匹配 input[type="file"] 注入本地文件
        if (action === "set_file_input") {
          const files = Array.isArray(msg.files) ? msg.files : msg.filePath ? [msg.filePath] : [];
          if (!files.length) return { ok: false, error: "missing files" };
          // 同时支持主文档 & OOPIF
          const attached = [];
          const onEvt = (source, method, params) => {
            if (source.tabId === tab.id && method === "Target.attachedToTarget" && params && params.sessionId) {
              attached.push(params.sessionId);
            }
          };
          chrome.debugger.onEvent.addListener(onEvt);
          try {
            await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
            await swSleep(300);
          } catch (_) {
          } finally {
            chrome.debugger.onEvent.removeListener(onEvt);
          }

          const tryTarget = async (sid) => {
            const send = (m, p = {}) =>
              sid ? chrome.debugger.sendCommand({ tabId: tab.id, sessionId: sid }, m, p) : cdp(m, p);
            await send("DOM.enable").catch(() => {});
            const doc = await send("DOM.getDocument", { depth: -1, pierce: true });
            const findFileInputs = (node, list = []) => {
              if (!node) return list;
              if (node.nodeName === "INPUT" && Array.isArray(node.attributes)) {
                const attrs = node.attributes;
                for (let i = 0; i < attrs.length; i += 2) {
                  if (attrs[i] === "type" && attrs[i + 1] === "file") {
                    list.push(node);
                    break;
                  }
                }
              }
              if (node.contentDocument) findFileInputs(node.contentDocument, list);
              for (const sr of node.shadowRoots || []) findFileInputs(sr, list);
              for (const ch of node.children || []) findFileInputs(ch, list);
              return list;
            };
            const nodes = findFileInputs(doc.root, []);
            const idx = Number(msg.index) || 0;
            if (nodes[idx] && nodes[idx].backendNodeId) {
              await send("DOM.setFileInputFiles", { backendNodeId: nodes[idx].backendNodeId, files });
              return { ok: true, target: sid || "main", foundCount: nodes.length };
            }
            return null;
          };

          // 优先在子 iframe (OOPIF) 里找，找不到再查主文档（pierce: true 会包含同域 iframe）
          for (const sid of attached) {
            const r = await tryTarget(sid).catch(() => null);
            if (r && r.ok) {
              await swSleep(Number(msg.waitMs) || 2000);
              return r;
            }
          }
          const mainR = await tryTarget(null).catch(() => null);
          if (mainR && mainR.ok) {
            await swSleep(Number(msg.waitMs) || 2000);
            return mainR;
          }
          return { ok: false, error: "no_file_input_found_in_any_frame" };
        }

        // 3. 在指定 iframe / OOPIF 中执行自定义只读提取或交互表达式
        if (action === "eval_oopif") {
          const attached = [];
          const onEvt = (source, method, params) => {
            if (source.tabId === tab.id && method === "Target.attachedToTarget" && params && params.sessionId) {
              attached.push({ sessionId: params.sessionId, targetInfo: params.targetInfo || {} });
            }
          };
          chrome.debugger.onEvent.addListener(onEvt);
          try {
            await cdp("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
            await swSleep(350);
          } catch (_) {
          } finally {
            chrome.debugger.onEvent.removeListener(onEvt);
          }
          const urlRegex = msg.urlRegex ? new RegExp(msg.urlRegex, "i") : null;
          const out = [];
          // 先尝试 OOPIF
          for (const s of attached) {
            if (urlRegex && !urlRegex.test(s.targetInfo.url || "")) continue;
            try {
              const val = await evalInFrame(tab.id, cdp, null, msg.expression, s.sessionId);
              out.push({ via: "oopif", url: s.targetInfo.url || "", value: val });
            } catch (err) {
              out.push({ via: "oopif", url: s.targetInfo.url || "", error: err.message });
            }
          }
          // 若无 OOPIF 命中，则尝试同域子 frame
          if (!out.length) {
            const tree = await cdp("Page.getFrameTree");
            const frames = flattenFrameTree(tree.frameTree, []).filter((f) => Boolean(f.parentId));
            for (const f of frames) {
              if (urlRegex && !urlRegex.test(f.url || "")) continue;
              try {
                const val = await evalInFrame(tab.id, cdp, f.id, msg.expression, null);
                out.push({ via: "frameTree", url: f.url || "", value: val });
              } catch (err) {
                out.push({ via: "frameTree", url: f.url || "", error: err.message });
              }
            }
          }
          return { ok: true, results: out };
        }

        return { ok: false, error: `unsupported action: ${action}` };
      });
    });

    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: Boolean(actionRes && actionRes.ok !== false),
      ...actionRes,
    });
  } catch (err) {
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      error: `CDP 帧操作失败: ${err.message}`,
    });
  }
}

async function orchestrateFlowGeneration(tabId, reqId, msg) {
  const refImages = msg.referenceImages || [];
  const timeoutSeconds = Number(msg.timeoutSeconds) || 160;
  const tracker = getTabApiTracker(tabId);
  const runStartAt = Date.now();

  // 1. 等待页面就绪：若在 Flow 首页且尚未展开「Create Image」生图表单，必须严格等待卡片渲染并点击展开（绝不提前 break 往首页聊天框乱填！）
  let ready = null;
  let clickedEntryCount = 0;
  for (let i = 0; i < 45; i++) {
    ready = await sendToContentWithInject(tabId, { type: "step_check_ready" });
    if (ready && ready.needsLogin) {
      return {
        ok: false,
        error: "Flow 页面尚未登录 Google 账号，请先在当前 Chrome 窗口登录 https://flow.google.com/。",
      };
    }
    const isHomeUrl = /^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test((ready && ready.url) || "");
    if (ready && ready.isInCreateImageForm) break;
    if (isHomeUrl) {
      if (ready && ready.hasCreateImageCard && clickedEntryCount === 0) {
        emitProgress(reqId, `Flow 标签页 #${tabId} 位于首页，自动点击「制作图片 / Create Image」展开生图表单...`);
        await sendToContentWithInject(tabId, { type: "step_enter_image_mode" });
        clickedEntryCount = 1;
        await swSleep(1600);
        continue;
      }
      if (ready && ready.hasCreateImageCard && clickedEntryCount === 1 && i >= 3) {
        emitProgress(reqId, `Flow 标签页 #${tabId} 常规点击未展开，改用 CDP 真实点击「制作图片 / Create Image」卡片...`);
        await withBriefTabActivation(tabId, async () => {
          const cardRect = await sendToContentWithInject(tabId, {
            type: "step_find_element_rect",
            textRegex: "Create Image|Make an image|制作图片|创建图片|生成图片",
          }).catch(() => null);
          if (cardRect && cardRect.found && cardRect.rect) {
            await cdpTrustedClick(tabId, cardRect.rect.cx, cardRect.rect.cy).catch(() => {});
          }
        });
        clickedEntryCount = 2;
        await swSleep(2000);
        continue;
      }
      // 首页绝不因为顶部聊天框已渲染就提前 break，持续等待 Create Image 卡片出现并展开！
      await swSleep(600);
      continue;
    }
    if (ready && ready.ready) break;
    if (ready && ready.hasNewProjectButton && clickedEntryCount === 0) {
      emitProgress(reqId, `Flow 标签页 #${tabId} 位于项目列表，自动点击「新建项目」进入创作画布...`);
      await sendToContentWithInject(tabId, { type: "step_enter_project" });
      clickedEntryCount = 1;
      await swSleep(1800);
      continue;
    }
    await swSleep(600);
  }

  if (!ready || !ready.ready) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return {
      ok: false,
      error: "未检测到 Flow 创作输入框，请确认已在当前 Chrome 正常打开并登录 https://labs.google/fx/tools/flow（可先调用 flow_probe_dom 检查页面 DOM）。",
      debug,
    };
  }

  // 2. 尝试切到「图片 / Image」生成模式（如页面有模式切换）并抓取基线图片集合
  await sendToContentWithInject(tabId, { type: "step_prepare_image_mode", aspectRatio: msg.aspectRatio || null }).catch(
    () => null
  );
  await swSleep(400);

  const baseline = await sendToContentWithInject(tabId, { type: "step_baseline" });
  const existingSrcSet = new Set((baseline && baseline.existingSrcs) || []);
  let baselineQuotaHits = Number(baseline && baseline.baselineQuotaHits) || 0;
  let baselinePolicyHits = Number(baseline && baseline.baselinePolicyHits) || 0;

  // 3. 如有参考图则逐张上传（优先 CDP 原生拦截文件选择器零弹窗注入，回退 paste）
  let uploadMethod = "none";
  if (refImages.length > 0) {
    const methods = [];
    for (let i = 0; i < refImages.length; i++) {
      const ref = refImages[i];
      const beforeUploadStarts = tracker.startedCount;
      emitProgress(reqId, `Flow 标签页 #${tabId} 上传参考图 (${i + 1}/${refImages.length})...`);

      let mountedMethod = null;
      const winMinimizedForUpload = await isTabWindowMinimized(tabId);
      // 窗口最小化时优先走零弹窗的 content.js (file_input / paste) 上传，避免频繁把 Chrome 弹回桌面！
      if (winMinimizedForUpload) {
        const upSilent = await sendToContentWithInject(tabId, {
          type: "step_upload_refs",
          referenceImages: [ref],
        }).catch(() => null);
        if (upSilent && upSilent.ok) {
          mountedMethod = upSilent.channel || "paste";
          await swSleep(1600);
        }
      }

      // 策略 1（窗口非最小化，或静默上传未命中时）：若页面有「添加参考图片 / 上传」按钮且有本地绝对路径，用 CDP 拦截文件选择器原生注入
      if (!mountedMethod) {
        const upBtnInfo = await sendToContentWithInject(tabId, { type: "step_get_upload_button_rect" }).catch(() => null);
        if (upBtnInfo && upBtnInfo.found && ref.localPath) {
          await withBriefTabActivation(tabId, async () => {
            await withUnminimizedWindow(tabId, async () => {
              const freshRect = await sendToContentWithInject(tabId, { type: "step_get_upload_button_rect" }).catch(
                () => upBtnInfo
              );
              const r = (freshRect && freshRect.rect) || upBtnInfo.rect;
              if (r) {
                try {
                  const cdpRes = await cdpTrustedClickAndUploadFile(tabId, r.cx, r.cy, ref.localPath);
                  if (cdpRes && cdpRes.ok) {
                    mountedMethod = "cdp_file_chooser";
                    await swSleep(1800);
                  }
                } catch (err) {
                  emitProgress(reqId, `CDP 拦截文件上传回退: ${err.message}`);
                }
              }
            });
          });
        }
      }

      // 策略 2：回退到 content.js 的 file_input / paste
      if (!mountedMethod) {
        const up = await sendToContentWithInject(tabId, {
          type: "step_upload_refs",
          referenceImages: [ref],
        });
        if (up && up.ok) {
          mountedMethod = up.channel || "paste";
          await swSleep(1600);
        }
      }

      if (!mountedMethod && tracker.startedCount <= beforeUploadStarts) {
        const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
        return {
          ok: false,
          error: `Flow 第 ${i + 1}/${refImages.length} 张参考图未能挂载到上传区，已中止。`,
          debug,
        };
      }
      methods.push(mountedMethod || "network_detected");
    }
    uploadMethod = methods.join("+");
    const upEnd = Date.now() + 30000;
    while (Date.now() < upEnd && tracker.inFlightIds.size > 0) {
      await swSleep(500);
    }
    await swSleep(1000);
    // 关键：把参考图上传后页面新增的预览图（含 blob: 与参考图缩略图）全部并入基线，绝不误判为生成新图！
    const postUpBase = await sendToContentWithInject(tabId, { type: "step_baseline" }).catch(() => null);
    for (const s of (postUpBase && postUpBase.existingSrcs) || []) {
      existingSrcSet.add(s);
    }
    if (postUpBase) {
      baselineQuotaHits = Math.max(baselineQuotaHits, Number(postUpBase.baselineQuotaHits) || 0);
      baselinePolicyHits = Math.max(baselinePolicyHits, Number(postUpBase.baselinePolicyHits) || 0);
    }
  }

  // 4. 填写提示词（使用 React 原生 setter 兼容受控 textarea & Slate contenteditable）
  const setRes = await sendToContentWithInject(tabId, {
    type: "step_set_prompt",
    prompt: msg.prompt,
  });
  if (!setRes || !setRes.ok || !setRes.textLen) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return { ok: false, error: "写入提示词到 Flow 输入框失败", debug };
  }
  await swSleep(500);

  // 5. 自动提交（直接使用 Chrome 内核级 isTrusted: true 真实鼠标点击，彻底免手动提交！）
  const urlBeforeSubmit = (await chrome.tabs.get(tabId)).url || "";
  const apiStartsBeforeSubmit = tracker.startedCount;

  const checkSubmitted = async (waitMs) => {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      await swSleep(500);
      if (tracker.lastRateLimitAt >= runStartAt) {
        return { submitted: false, rateLimited: true, httpStatus: tracker.lastRateLimitCode };
      }
      let curUrl = urlBeforeSubmit;
      try {
        const t = await chrome.tabs.get(tabId);
        curUrl = (t && t.url) || curUrl;
      } catch (_) {}
      const urlChanged = Boolean(curUrl && curUrl !== urlBeforeSubmit && !/^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(curUrl));
      const st = await sendToContentWithInject(tabId, {
        type: "step_poll_generation",
        existingSrcs: Array.from(existingSrcSet),
        baselineQuotaHits,
        baselinePolicyHits,
      }).catch(() => null);
      if (st && st.rateLimitText) {
        if (String(msg.fallbackModel || "").trim()) {
          return { submitted: true, reason: "quota_reply_needs_fallback" };
        }
        return { submitted: false, rateLimited: true, rateLimitText: st.rateLimitText };
      }
      if (urlChanged || (st && (st.inputCleared || st.generating || st.imageCount > 0))) {
        return {
          submitted: true,
          reason: urlChanged
            ? "url_changed"
            : st && st.inputCleared
            ? "input_cleared"
            : st && st.generating
            ? "generating"
            : "image_appeared",
        };
      }
    }
    return { submitted: false };
  };

  let subState = { submitted: false };
  const winMinimizedBeforeSubmit = await isTabWindowMinimized(tabId);
  if (winMinimizedBeforeSubmit) {
    // 窗口最小化时先走零打扰内核用户手势提交，尽量不恢复窗口直接成功
    emitProgress(reqId, `Flow 标签页 #${tabId} 检测到 Chrome 窗口最小化，优先尝试零打扰内核手势提交...`);
    const ugRes = await cdpUserGestureSubmit(tabId).catch(() => null);
    if (ugRes && ugRes.ok) {
      subState = await checkSubmitted(3500);
    }
  }

  if (!subState.submitted && !subState.rateLimited) {
    emitProgress(reqId, `Flow 标签页 #${tabId} 排队执行内核级真实点击提交 (isTrusted=true)...`);
    await withBriefTabActivation(tabId, async () => {
      await withUnminimizedWindow(tabId, async () => {
        await swSleep(450);
        const btnRectRes = await sendToContentWithInject(tabId, { type: "step_get_submit_button_rect" }).catch(() => null);
        if (btnRectRes && btnRectRes.found && btnRectRes.rect) {
          try {
            await cdpTrustedClick(tabId, btnRectRes.rect.cx, btnRectRes.rect.cy);
            emitProgress(
              reqId,
              `Flow 标签页 #${tabId} 已发送真实鼠标点击 (${btnRectRes.rect.cx}, ${btnRectRes.rect.cy})，等待响应...`
            );
          } catch (err) {
            emitProgress(reqId, `CDP 真实点击异常，回退内核手势提交: ${err.message}`);
            await cdpUserGestureSubmit(tabId).catch(() => null);
          }
        } else {
          await cdpUserGestureSubmit(tabId).catch(() => null);
          await sendToContentWithInject(tabId, { type: "step_try_submit", strategy: "nudge_click" }).catch(() => null);
        }
        subState = await checkSubmitted(3500);
      });
    });
  }

  if (!subState.submitted && !subState.rateLimited) {
    subState = await checkSubmitted(4000);
  }
  const isOnFlowHomeNow = /^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(urlBeforeSubmit);
  if (!subState.submitted && !subState.rateLimited) {
    // 补点一次：在确保窗口未最小化状态下重算坐标 + 真实鼠标点击 + 内核手势提交 + Enter 键兜底
    await withBriefTabActivation(tabId, async () => {
      await withUnminimizedWindow(tabId, async () => {
        await swSleep(400);
        const retryRect = await sendToContentWithInject(tabId, { type: "step_get_submit_button_rect" }).catch(() => null);
        if (retryRect && retryRect.found && retryRect.rect) {
          await cdpTrustedClick(tabId, retryRect.rect.cx, retryRect.rect.cy).catch(() => {});
        }
        subState = await checkSubmitted(2500);
        if (!subState.submitted && !subState.rateLimited) {
          await cdpUserGestureSubmit(tabId).catch(() => null);
          await sendToContentWithInject(tabId, { type: "step_try_submit", strategy: "enter" }).catch(() => null);
          subState = await checkSubmitted(2500);
        }
      });
    });
  }
  // 注意：在首页绝不能仅凭 api_started 误判已提交（首页存在遥测心跳），仅在项目页内允许兜底
  if (!subState.submitted && !subState.rateLimited && !isOnFlowHomeNow && tracker.startedCount > apiStartsBeforeSubmit) {
    subState = { submitted: true, reason: "api_started" };
  }

  if (subState.rateLimited) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return {
      ok: false,
      rateLimited: true,
      httpStatus: subState.httpStatus || null,
      cooldownSeconds: 300,
      error: `Flow 触发限流/配额限制（${subState.rateLimitText || `HTTP ${subState.httpStatus}`}），已秒级熔断防止卡死！`,
      debug,
    };
  }

  if (!subState.submitted) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    // 若提交失败且仍停在空首页，自动关闭该废页防止页签堆积
    try {
      const curT = await chrome.tabs.get(tabId);
      if (curT && /^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(curT.url || "") && !curT.active) {
        await chrome.tabs.remove(tabId);
      }
    } catch (_) {}
    return {
      ok: false,
      error: "提示词已填入 Flow，但两次真实点击提交均未离开首页或触发生成（已自动关闭空首页防堆积）。",
      debug,
    };
  }

  emitProgress(reqId, `Flow 标签页 #${tabId} 已确认提交成功，等待生成图片（全程实时监测限流）...`);

  // 6. Service Worker 驱动 1 秒级轮询：实时监测 HTTP 429/403/503 与页面限流/政策报错 Toast，秒级熔断！
  const genDeadline = Date.now() + timeoutSeconds * 1000;
  let firstSeenAt = 0;
  let lastCount = 0;
  let lastFlushAt = Date.now();
  let flushCount = 0;
  let fallbackSwitched = false;
  const fallbackModel = String(msg.fallbackModel || "").trim();
  const genStartedAt = Date.now();

  while (Date.now() < genDeadline) {
    // 实时检查网络层是否抓到 429 / 403 / 503 限流
    if (tracker.lastRateLimitAt >= runStartAt) {
      const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
      return {
        ok: false,
        rateLimited: true,
        httpStatus: tracker.lastRateLimitCode,
        cooldownSeconds: 300,
        error: `Flow 生成期间底层 API 返回 HTTP ${tracker.lastRateLimitCode}（限流/排队过载），已立刻熔断退出！`,
        debug,
      };
    }

    const poll = await sendToContentWithInject(tabId, {
      type: "step_poll_generation",
      existingSrcs: Array.from(existingSrcSet),
      baselineQuotaHits,
      baselinePolicyHits,
    });

    if (poll && poll.rateLimitText) {
      // 若调用方显式指定了 fallbackModel（如背景/UI 效果图传 "Nano Banana Pro"），自动点击切换按钮续跑！
      if (fallbackModel && !fallbackSwitched) {
        const swRes = await sendToContentWithInject(tabId, {
          type: "step_click_model_switch",
          modelName: fallbackModel,
        }).catch(() => null);
        if (swRes && swRes.ok && swRes.clicked) {
          fallbackSwitched = true;
          baselineQuotaHits = Math.max(baselineQuotaHits + 1, Number(swRes.quotaHits) || baselineQuotaHits + 1);
          emitProgress(
            reqId,
            `Flow 标签页 #${tabId} Nano Banana 3 每日限额耗尽，已自动切换至备选模型「${swRes.label || fallbackModel}」继续生成...`
          );
          // 兼容部分情况下需真点击才能触发 prompt_suggestion
          await swSleep(1800);
          const afterSw = await sendToContentWithInject(tabId, {
            type: "step_poll_generation",
            existingSrcs: Array.from(existingSrcSet),
            baselineQuotaHits,
            baselinePolicyHits,
          }).catch(() => null);
          if (afterSw && !afterSw.generating && afterSw.imageCount === 0 && swRes.rect) {
            await withBriefTabActivation(tabId, async () => {
              await cdpTrustedClick(tabId, swRes.rect.cx, swRes.rect.cy).catch(() => {});
            });
          }
          await swSleep(1200);
          continue;
        }
      }
      const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
      return {
        ok: false,
        rateLimited: true,
        cooldownSeconds: 300,
        error: `Flow 页面提示限流/额度不足：${poll.rateLimitText}（已立刻熔断退出）`,
        debug,
      };
    }

    if (poll && poll.policyErrorText) {
      const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
      return {
        ok: false,
        rateLimited: false,
        error: `Flow 生成被内容政策或服务端拒绝：${poll.policyErrorText}`,
        debug,
      };
    }

    const imgCount = (poll && poll.imageCount) || 0;
    const generating = Boolean(poll && poll.generating);

    if (imgCount > 0 && !generating) {
      if (imgCount !== lastCount) {
        lastCount = imgCount;
        firstSeenAt = Date.now();
      }
      const stableMs = Date.now() - firstSeenAt;
      if (stableMs >= 1800) {
        const extracted = await sendToContentWithInject(tabId, {
          type: "step_extract_images",
          existingSrcs: Array.from(existingSrcSet),
        });
        if (extracted && extracted.ok && extracted.images && extracted.images.length > 0) {
          return {
            ok: true,
            images: extracted.images,
            uploadMethod,
          };
        }
      }
    } else if (generating) {
      firstSeenAt = 0;
      lastCount = 0;
    }

    // 后台渲染防冻结：超过 25s 未见图每 25s 瞬时激活 1.5s 刷新一次
    if (
      imgCount === 0 &&
      Date.now() - genStartedAt > 25000 &&
      Date.now() - lastFlushAt > 25000 &&
      flushCount < 5
    ) {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t && !t.active) {
          flushCount += 1;
          emitProgress(reqId, `Flow 标签页 #${tabId} 后台暂未见图，瞬时激活刷新 (第 ${flushCount} 次)...`);
          await withBriefTabActivation(tabId, async () => {
            await swSleep(1500);
          });
        }
      } catch (_) {}
      lastFlushAt = Date.now();
    }

    await swSleep(1000);
  }

  const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
  return {
    ok: false,
    error: `等待 Flow 生图超时（${timeoutSeconds}s），未捕获到新生成的高清图片。`,
    debug,
  };
}

async function handleGenerateImage(msg) {
  const reqId = msg.requestId;
  const sessionId = msg.sessionId || `flow_${Date.now()}`;
  const startedAt = Date.now();

  activeTaskCount += 1;
  refreshBadge();
  pushLog(`收到 Flow 生图任务 [${sessionId}]: "${String(msg.prompt || "").slice(0, 42)}..."`);

  let tab = null;
  try {
    tab = await acquireFlowTaskTab(sessionId, Boolean(msg.newProject));
    busyTabIds.add(tab.id);
    emitProgress(reqId, `已分配 Flow 标签页 #${tab.id} (会话:${sessionId})`);

    const domResp = await orchestrateFlowGeneration(tab.id, reqId, msg);
    if (!domResp || !domResp.ok) {
      const errMsg = (domResp && domResp.error) || "Flow 页面脚本未返回有效结果";
      pushLog(`Flow 标签页 #${tab.id} 失败: ${errMsg}`);
      safeSend({
        type: "result",
        requestId: reqId,
        ok: false,
        error: errMsg,
        tabId: tab.id,
        rateLimited: Boolean(domResp && domResp.rateLimited),
        httpStatus: domResp ? domResp.httpStatus || null : null,
        cooldownSeconds: domResp ? domResp.cooldownSeconds || 0 : 0,
        debug: domResp ? domResp.debug : null,
      });
      return;
    }

    const rawImages = domResp.images || [];
    emitProgress(reqId, `Flow 标签页 #${tab.id} 已捕获 ${rawImages.length} 张图，正在拉取原图...`);

    const downloaded = [];
    for (const imgItem of rawImages) {
      try {
        downloaded.push(await downloadFlowImage(imgItem));
      } catch (err) {
        pushLog(`下载 Flow 图片失败 (${imgItem.url}): ${err.message}`);
      }
    }
    if (downloaded.length === 0) {
      throw new Error("Flow 原图拉取全部失败");
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Flow 完成！下载 ${downloaded.length} 张图（耗时 ${elapsedSeconds}s，标签页 #${tab.id}）`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      uploadMethod: domResp.uploadMethod || "none",
      images: downloaded,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Flow 任务异常: ${err.message}`);
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      tabId: tab ? tab.id : null,
      error: err.message || String(err),
    });
  } finally {
    if (tab && typeof tab.id === "number") {
      busyTabIds.delete(tab.id);
      if (sessionMap.has(sessionId)) {
        const rec = sessionMap.get(sessionId);
        rec.lastUsedAt = Date.now();
        sessionMap.set(sessionId, rec);
      }
    }
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

async function orchestrateFlowVideoGeneration(tabId, reqId, msg) {
  const refImages = msg.referenceImages || [];
  const timeoutSeconds = Number(msg.timeoutSeconds) || 240;
  const preferAnimate = Boolean(msg.preferAnimate !== false && refImages.length > 0);
  const tracker = getTabApiTracker(tabId);
  const runStartAt = Date.now();

  let ready = null;
  let clickedEntry = false;
  for (let i = 0; i < 45; i++) {
    ready = await sendToContentWithInject(tabId, { type: "step_check_ready", preferAnimate });
    if (ready && ready.needsLogin) {
      return { ok: false, error: "Flow 页面尚未登录 Google 账号，请先在当前 Chrome 窗口登录 https://flow.google.com/。" };
    }
    if (ready && ready.isInCreateVideoForm) break;
    if (ready && ready.hasCreateVideoCard && !clickedEntry) {
      emitProgress(reqId, `Flow 标签页 #${tabId} 位于首页，自动点击视频入口卡片...`);
      await withBriefTabActivation(tabId, async () => {
        await swSleep(300);
        await sendToContentWithInject(tabId, { type: "step_enter_video_mode", preferAnimate });
      });
      clickedEntry = true;
      await swSleep(2200);
      continue;
    }
    if (ready && ready.ready && !ready.hasCreateVideoCard) break;
    await swSleep(600);
  }

  if (!ready || !ready.ready) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return { ok: false, error: "未检测到 Flow 视频创作输入框", debug };
  }

  await sendToContentWithInject(tabId, { type: "step_prepare_video_mode", aspectRatio: msg.aspectRatio || "16:9" }).catch(() => null);
  await swSleep(400);

  const baseline = await sendToContentWithInject(tabId, { type: "step_baseline_videos" });
  const existingVideoSet = new Set((baseline && baseline.existingVideoSrcs) || []);

  let uploadMethod = "none";
  if (refImages.length > 0) {
    const methods = [];
    for (let i = 0; i < refImages.length; i++) {
      const ref = refImages[i];
      emitProgress(reqId, `Flow 视频任务 #${tabId} 上传参考图 (${i + 1}/${refImages.length})...`);
      let mountedMethod = null;
      const upBtnInfo = await sendToContentWithInject(tabId, { type: "step_get_upload_button_rect" }).catch(() => null);
      if (upBtnInfo && upBtnInfo.found && ref.localPath) {
        await withBriefTabActivation(tabId, async () => {
          const freshRect = await sendToContentWithInject(tabId, { type: "step_get_upload_button_rect" }).catch(() => upBtnInfo);
          const r = (freshRect && freshRect.rect) || upBtnInfo.rect;
          if (r) {
            try {
              const cdpRes = await cdpTrustedClickAndUploadFile(tabId, r.cx, r.cy, ref.localPath);
              if (cdpRes && cdpRes.ok) {
                mountedMethod = "cdp_file_chooser";
                await swSleep(2000);
              }
            } catch (_) {}
          }
        });
      }
      if (!mountedMethod) {
        const up = await sendToContentWithInject(tabId, { type: "step_upload_refs", referenceImages: [ref] });
        if (up && up.ok) {
          mountedMethod = up.channel || "paste";
          await swSleep(1800);
        }
      }
      if (!mountedMethod) {
        const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
        return { ok: false, error: `Flow 视频参考图 ${i + 1} 上传失败`, debug };
      }
      methods.push(mountedMethod);
    }
    uploadMethod = methods.join("+");
    const upEnd = Date.now() + 25000;
    while (Date.now() < upEnd && tracker.inFlightIds.size > 0) await swSleep(500);
    await swSleep(1000);
  }

  const setRes = await sendToContentWithInject(tabId, { type: "step_set_prompt", prompt: msg.prompt });
  if (!setRes || !setRes.ok || !setRes.textLen) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return { ok: false, error: "写入视频提示词失败", debug };
  }
  await swSleep(500);

  const urlBeforeSubmit = (await chrome.tabs.get(tabId)).url || "";
  const apiStartsBeforeSubmit = tracker.startedCount;

  const checkSubmitted = async (waitMs) => {
    const end = Date.now() + waitMs;
    while (Date.now() < end) {
      await swSleep(600);
      if (tracker.lastRateLimitAt >= runStartAt) {
        return { submitted: false, rateLimited: true, httpStatus: tracker.lastRateLimitCode };
      }
      let curUrl = urlBeforeSubmit;
      try {
        const t = await chrome.tabs.get(tabId);
        curUrl = (t && t.url) || curUrl;
      } catch (_) {}
      const urlChanged = Boolean(curUrl && curUrl !== urlBeforeSubmit && !/^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(curUrl));
      const st = await sendToContentWithInject(tabId, {
        type: "step_poll_video",
        existingVideoSrcs: Array.from(existingVideoSet),
      }).catch(() => null);
      if (st && st.rateLimitText) return { submitted: false, rateLimited: true, rateLimitText: st.rateLimitText };
      if (urlChanged || (st && (st.inputCleared || st.generating || st.videoCount > 0))) {
        return { submitted: true, reason: urlChanged ? "url_changed" : "active" };
      }
    }
    return { submitted: false };
  };

  let subState = { submitted: false };
  if (await isTabWindowMinimized(tabId)) {
    const ugRes = await cdpUserGestureSubmit(tabId).catch(() => null);
    if (ugRes && ugRes.ok) {
      subState = await checkSubmitted(3500);
    }
  }
  if (!subState.submitted && !subState.rateLimited) {
    await withBriefTabActivation(tabId, async () => {
      await withUnminimizedWindow(tabId, async () => {
        await swSleep(450);
        const btnRectRes = await sendToContentWithInject(tabId, { type: "step_get_submit_button_rect" }).catch(() => null);
        if (btnRectRes && btnRectRes.found && btnRectRes.rect) {
          await cdpTrustedClick(tabId, btnRectRes.rect.cx, btnRectRes.rect.cy).catch(() => {});
        } else {
          await cdpUserGestureSubmit(tabId).catch(() => null);
          await sendToContentWithInject(tabId, { type: "step_try_submit", strategy: "nudge_click" }).catch(() => null);
        }
        subState = await checkSubmitted(4000);
      });
    });
  }
  if (!subState.submitted && !subState.rateLimited) subState = await checkSubmitted(5000);
  if (!subState.submitted && !subState.rateLimited && tracker.startedCount > apiStartsBeforeSubmit && !/^https:\/\/flow\.google\.com\/?(\?.*)?$/i.test(urlBeforeSubmit)) {
    subState = { submitted: true, reason: "api_started" };
  }
  if (subState.rateLimited) {
    return { ok: false, rateLimited: true, cooldownSeconds: 300, error: `Flow 视频触发限流: ${subState.rateLimitText || subState.httpStatus}` };
  }
  if (!subState.submitted) {
    const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
    return { ok: false, error: "Flow 视频提交未响应", debug };
  }

  emitProgress(reqId, `Flow 视频任务 #${tabId} 已提交，等待 Veo 生成视频...`);
  const genDeadline = Date.now() + timeoutSeconds * 1000;
  let firstSeenAt = 0;
  let lastCount = 0;
  let lastFlushAt = Date.now();
  const genStartedAt = Date.now();

  while (Date.now() < genDeadline) {
    if (tracker.lastRateLimitAt >= runStartAt) {
      return { ok: false, rateLimited: true, cooldownSeconds: 300, error: `Flow 视频生成遇 HTTP ${tracker.lastRateLimitCode}` };
    }
    const poll = await sendToContentWithInject(tabId, {
      type: "step_poll_video",
      existingVideoSrcs: Array.from(existingVideoSet),
    }).catch(() => null);
    if (poll && poll.rateLimitText) {
      return { ok: false, rateLimited: true, cooldownSeconds: 300, error: `Flow 视频限流: ${poll.rateLimitText}` };
    }
    if (poll && poll.policyErrorText) {
      return { ok: false, rateLimited: false, error: `Flow 视频被策略拒绝: ${poll.policyErrorText}` };
    }
    const vidCount = (poll && poll.videoCount) || 0;
    const generating = Boolean(poll && poll.generating);
    if (vidCount > 0 && !generating) {
      if (vidCount !== lastCount) {
        lastCount = vidCount;
        firstSeenAt = Date.now();
      }
      if (Date.now() - firstSeenAt >= 2000) {
        const extracted = await sendToContentWithInject(tabId, {
          type: "step_extract_videos",
          existingVideoSrcs: Array.from(existingVideoSet),
        });
        if (extracted && extracted.ok && extracted.videos && extracted.videos.length > 0) {
          return { ok: true, videos: extracted.videos, uploadMethod };
        }
      }
    } else if (generating) {
      firstSeenAt = 0;
      lastCount = 0;
    }
    if (vidCount === 0 && Date.now() - genStartedAt > 30000 && Date.now() - lastFlushAt > 30000) {
      await withBriefTabActivation(tabId, async () => { await swSleep(1500); }).catch(() => {});
      lastFlushAt = Date.now();
    }
    await swSleep(1500);
  }
  const debug = await sendToContentWithInject(tabId, { type: "probe_dom" }).catch(() => null);
  return { ok: false, error: `等待 Flow Veo 视频超时（${timeoutSeconds}s）`, debug };
}

async function handleGenerateVideo(msg) {
  const reqId = msg.requestId;
  const sessionId = msg.sessionId || `flow_vid_${Date.now()}`;
  const startedAt = Date.now();
  activeTaskCount += 1;
  refreshBadge();
  pushLog(`收到 Flow 视频任务 [${sessionId}]: "${String(msg.prompt || "").slice(0, 42)}..."`);

  let tab = null;
  try {
    tab = await acquireFlowTaskTab(sessionId, Boolean(msg.newProject));
    busyTabIds.add(tab.id);
    const domResp = await orchestrateFlowVideoGeneration(tab.id, reqId, msg);
    if (!domResp || !domResp.ok) {
      safeSend({
        type: "result",
        requestId: reqId,
        ok: false,
        error: (domResp && domResp.error) || "Flow 视频生成失败",
        tabId: tab.id,
        rateLimited: Boolean(domResp && domResp.rateLimited),
        cooldownSeconds: domResp ? domResp.cooldownSeconds || 0 : 0,
        debug: domResp ? domResp.debug : null,
      });
      return;
    }
    const rawVideos = domResp.videos || [];
    const downloaded = [];
    for (const vItem of rawVideos) {
      try {
        downloaded.push(await downloadFlowVideo(vItem));
      } catch (err) {
        pushLog(`下载 Flow 视频失败 (${vItem.url}): ${err.message}`);
      }
    }
    if (downloaded.length === 0) throw new Error("Flow 视频拉取全部失败");
    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Flow 视频完成！下载 ${downloaded.length} 段视频（耗时 ${elapsedSeconds}s，标签页 #${tab.id}）`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      uploadMethod: domResp.uploadMethod || "none",
      videos: downloaded,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Flow 视频异常: ${err.message}`);
    safeSend({ type: "result", requestId: reqId, ok: false, tabId: tab ? tab.id : null, error: err.message || String(err) });
  } finally {
    if (tab && typeof tab.id === "number") busyTabIds.delete(tab.id);
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

const IMAGE_EXTRACT_STATE_JS = `(() => {
  const bodyText = (document.body ? document.body.innerText : "").trim().replace(/\\s+/g, " ");
  const hasFileInput = Boolean(document.querySelector('input#fileInput[type="file"]'));
  const isExtractApp = hasFileInput || /Image Extract|Separating depth planes|Upscale layer/i.test(bodyText);
  if (!isExtractApp) return null;
  if (!window.__flowRafPatched) {
    window.__flowRafPatched = true;
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancel = window.cancelAnimationFrame.bind(window);
    const timers = new Map();
    window.requestAnimationFrame = (cb) => {
      let done = false;
      let rafId = 0;
      const run = (ts) => {
        if (done) return;
        done = true;
        const tid = timers.get(rafId);
        if (tid !== undefined) { clearTimeout(tid); timers.delete(rafId); }
        try { cb(ts); } catch (_) {}
      };
      rafId = origRaf(run);
      const tid = setTimeout(() => run(performance.now()), 120);
      timers.set(rafId, tid);
      return rafId;
    };
    window.cancelAnimationFrame = (id) => {
      const tid = timers.get(id);
      if (tid !== undefined) { clearTimeout(tid); timers.delete(id); }
      return origCancel(id);
    };
  }
  const hasCancelBtn = Array.from(document.querySelectorAll("button")).some((b) => {
    if (!/^\\s*(Cancel|取消)\\s*$/i.test(b.innerText || b.textContent || "")) return false;
    const r = b.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const s = getComputedStyle(b);
    return s.display !== "none" && s.visibility !== "hidden" && parseFloat(s.opacity || "1") > 0.05;
  });
  const parsePx = (str, key) => {
    const m = String(str || "").match(new RegExp(key + "\\\\s*:\\\\s*(-?\\\\d+(?:\\\\.\\\\d+)?)px", "i"));
    return m ? Math.round(parseFloat(m[1])) : 0;
  };
  const parseZ = (str) => {
    const m = String(str || "").match(/translateZ\\(\\s*(-?\\d+(?:\\.\\d+)?)px\\s*\\)/i);
    return m ? parseFloat(m[1]) : 0;
  };
  const planes = [];
  for (const plane of document.querySelectorAll(".fl-plane-content")) {
    const img = plane.querySelector("img");
    if (!img) continue;
    const src = img.currentSrc || img.src || "";
    if (!src.startsWith("data:image/")) continue;
    const pStyle = plane.getAttribute("style") || "";
    const gpStyle = plane.parentElement ? (plane.parentElement.getAttribute("style") || "") : "";
    planes.push({
      name: (img.alt || "").trim() || ("Layer " + planes.length),
      left: parsePx(pStyle, "left"),
      top: parsePx(pStyle, "top"),
      width: parsePx(pStyle, "width") || img.naturalWidth || 0,
      height: parsePx(pStyle, "height") || img.naturalHeight || 0,
      naturalWidth: img.naturalWidth || 0,
      naturalHeight: img.naturalHeight || 0,
      zTransform: parseZ(gpStyle),
      hasDataUrl: true,
    });
  }
  const headText = bodyText.slice(0, 220);
  const workingText = /Preparing image|Analyzing image|Uploading image|Sending source|Extracting layers|Separating depth|Loading layers|Preparing layer/i.test(headText);
  const allPlanesLoaded = planes.length > 0 && planes.every((p) => p.naturalWidth > 0 && p.naturalHeight > 0);
  if (!window.__flowToastHookInstalled) {
    window.__flowToastHookInstalled = true;
    window.__flowLastSliceError = "";
    try {
      const scanErr = () => {
        const t = (document.body ? document.body.innerText : "").replace(/\\s+/g, " ");
        const m = t.match(/Could not slice image:[^\\n]{0,180}|您已达到用量限额[^\\n]{0,80}|我们发现了一些异常活动[^\\n]{0,120}/i);
        if (m) window.__flowLastSliceError = m[0].trim();
      };
      const obs = new MutationObserver(scanErr);
      if (document.body) obs.observe(document.body, { childList: true, subtree: true, characterData: true });
    } catch (_) {}
  }
  const capturedErr = String(window.__flowLastSliceError || "").trim();
  const hasCustomPromptInput = Boolean(
    document.querySelector('#splitPromptInput') ||
    document.querySelector('textarea[placeholder*="拆分"]') ||
    document.querySelector('textarea[placeholder*="split" i]') ||
    document.querySelector('textarea')
  );
  return {
    hasFileInput,
    hasCancelBtn,
    hasCustomPromptInput,
    isWorking: !allPlanesLoaded && (hasCancelBtn || workingText),
    isDone: allPlanesLoaded && !workingText,
    isError: Boolean(capturedErr) || /could not slice|failed to|error extracting|something went wrong|rate limit|too many requests|quota exceeded|out of credits|usage limit|unusual activity|限流|限额|额度|异常活动/i.test(bodyText),
    lastSliceError: capturedErr,
    bodyTextSnippet: (capturedErr ? (capturedErr + " | ") : "") + bodyText.slice(0, 320),
    planeCount: planes.length,
    planes,
  };
})()`;

const IMAGE_EXTRACT_DUMP_LAYERS_JS = `(() => {
  const parsePx = (str, key) => {
    const m = String(str || "").match(new RegExp(key + "\\\\s*:\\\\s*(-?\\\\d+(?:\\\\.\\\\d+)?)px", "i"));
    return m ? Math.round(parseFloat(m[1])) : 0;
  };
  const parseZ = (str) => {
    const m = String(str || "").match(/translateZ\\(\\s*(-?\\d+(?:\\.\\d+)?)px\\s*\\)/i);
    return m ? parseFloat(m[1]) : 0;
  };
  const layers = [];
  const planeEls = Array.from(document.querySelectorAll(".fl-plane-content"));
  if (planeEls.length > 0) {
    for (const plane of planeEls) {
      const img = plane.querySelector("img");
      if (!img) continue;
      const src = img.currentSrc || img.src || "";
      if (!src.startsWith("data:image/")) continue;
      const pStyle = plane.getAttribute("style") || "";
      const gpStyle = plane.parentElement ? (plane.parentElement.getAttribute("style") || "") : "";
      layers.push({
        name: (img.alt || "").trim() || ("Layer " + layers.length),
        left: parsePx(pStyle, "left"),
        top: parsePx(pStyle, "top"),
        width: parsePx(pStyle, "width") || img.naturalWidth || 0,
        height: parsePx(pStyle, "height") || img.naturalHeight || 0,
        naturalWidth: img.naturalWidth || 0,
        naturalHeight: img.naturalHeight || 0,
        zTransform: parseZ(gpStyle),
        base64: src.includes(",") ? src.split(",", 2)[1] : src,
      });
    }
    layers.sort((a, b) => (a.zTransform || 0) - (b.zTransform || 0));
  } else {
    const seen = new Set();
    for (const img of document.querySelectorAll("img")) {
      const src = img.currentSrc || img.src || "";
      if (!src.startsWith("data:image/")) continue;
      const name = (img.alt || "").trim() || ("Layer " + layers.length);
      if (seen.has(name)) continue;
      seen.add(name);
      layers.push({
        name,
        left: 0,
        top: 0,
        width: img.naturalWidth || 0,
        height: img.naturalHeight || 0,
        naturalWidth: img.naturalWidth || 0,
        naturalHeight: img.naturalHeight || 0,
        zTransform: layers.length,
        base64: src.includes(",") ? src.split(",", 2)[1] : src,
      });
    }
  }
  let canvasW = 0;
  let canvasH = 0;
  for (const l of layers) {
    if (l.width > canvasW) canvasW = l.width;
    if (l.height > canvasH) canvasH = l.height;
  }
  return {
    canvasSize: { width: canvasW, height: canvasH },
    layers,
  };
})()`;

async function inspectImageExtractOopif(tabId, evalJs) {
  return await withTempDebugger(tabId, async (cdp) => {
    await cdp("Page.enable");
    await cdp("Runtime.enable");
    const attached = [];
    const onEvt = (source, method, params) => {
      if (source.tabId === tabId && method === "Target.attachedToTarget" && params && params.sessionId) {
        attached.push({ sessionId: params.sessionId, targetInfo: params.targetInfo || {} });
      }
    };
    chrome.debugger.onEvent.addListener(onEvt);
    try {
      await cdp("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      await swSleep(300);
    } finally {
      chrome.debugger.onEvent.removeListener(onEvt);
    }

    for (const s of attached) {
      const u = s.targetInfo.url || "";
      if (!/scf\.usercontent\.goog/i.test(u)) continue;
      try {
        const probe = await evalInFrame(tabId, cdp, null, evalJs, s.sessionId);
        if (probe && (probe.hasFileInput || probe.planeCount > 0 || (probe.layers && probe.layers.length > 0))) {
          return { found: true, oopifSessionId: s.sessionId, url: u, data: probe };
        }
      } catch (_) {}
    }
    return { found: false, oopifCount: attached.length };
  });
}

async function injectFileIntoImageExtractOopif(tabId, imagePath) {
  return await withTempDebugger(tabId, async (cdp) => {
    await cdp("Page.enable");
    await cdp("DOM.enable");
    await cdp("Runtime.enable");
    const attached = [];
    const onEvt = (source, method, params) => {
      if (source.tabId === tabId && method === "Target.attachedToTarget" && params && params.sessionId) {
        attached.push({ sessionId: params.sessionId, targetInfo: params.targetInfo || {} });
      }
    };
    chrome.debugger.onEvent.addListener(onEvt);
    try {
      await cdp("Target.setAutoAttach", {
        autoAttach: true,
        waitForDebuggerOnStart: false,
        flatten: true,
      });
      await swSleep(350);
    } finally {
      chrome.debugger.onEvent.removeListener(onEvt);
    }

    const findFileInputNodes = (node, list = []) => {
      if (!node) return list;
      if (node.nodeName === "INPUT" && Array.isArray(node.attributes)) {
        const attrs = node.attributes;
        let isFile = false;
        let idVal = "";
        for (let i = 0; i < attrs.length; i += 2) {
          if (attrs[i] === "type" && attrs[i + 1] === "file") isFile = true;
          if (attrs[i] === "id") idVal = attrs[i + 1] || "";
        }
        if (isFile) list.push({ backendNodeId: node.backendNodeId, id: idVal });
      }
      if (node.contentDocument) findFileInputNodes(node.contentDocument, list);
      for (const sr of node.shadowRoots || []) findFileInputNodes(sr, list);
      for (const ch of node.children || []) findFileInputNodes(ch, list);
      return list;
    };

    for (const s of attached) {
      const u = s.targetInfo.url || "";
      if (!/scf\.usercontent\.goog/i.test(u)) continue;
      const send = (m, p = {}) => chrome.debugger.sendCommand({ tabId, sessionId: s.sessionId }, m, p);
      try {
        await send("DOM.enable").catch(() => {});
        const doc = await send("DOM.getDocument", { depth: -1, pierce: true });
        const nodes = findFileInputNodes(doc.root, []);
        if (!nodes.length) continue;
        const targetNode = nodes.find((n) => n.id === "fileInput") || nodes[0];
        await send("DOM.setFileInputFiles", {
          backendNodeId: targetNode.backendNodeId,
          files: [imagePath],
        });
        return { ok: true, inputId: targetNode.id || "file_0", foundCount: nodes.length };
      } catch (_) {}
    }
    return { ok: false, error: "未在 Image Extract 沙箱 iframe 中找到 #fileInput 文件输入节点" };
  });
}

async function setSplitPromptInImageExtractOopif(tabId, splitPrompt) {
  const val = String(splitPrompt || "").trim();
  const js = `(() => {
    const hasFile = Boolean(document.querySelector('input#fileInput[type="file"]'));
    if (!hasFile) return null;
    window.__flowLastSliceError = "";
    const ta =
      document.querySelector('#splitPromptInput') ||
      document.querySelector('textarea[placeholder*="拆分"]') ||
      document.querySelector('textarea[placeholder*="split" i]') ||
      document.querySelector('textarea');
    if (!ta) return { hasFileInput: true, found: false };
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    if (setter) setter.call(ta, ${JSON.stringify(val)});
    else ta.value = ${JSON.stringify(val)};
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    return { hasFileInput: true, found: true, appliedLen: (ta.value || '').length };
  })()`;
  return await inspectImageExtractOopif(tabId, js);
}

async function ensureImageExtractTab(reqId, preferredToolUrl = null, requireCustomPrompt = false) {
  const normPref = isFlowToolUrl(preferredToolUrl) ? normalizeFlowToolUrl(preferredToolUrl) : null;
  if (normPref && normPref !== imageExtractToolUrl) {
    imageExtractToolUrl = normPref;
    await persistSessionTabs();
  }

  // 1. 优先复用已打开且空闲的 /tool/ 页面（跳过 ?mode=EDIT 编辑页；通过同步 reservedTabIds 防止 5 路并发撞车！）
  const allTabs = await chrome.tabs.query({ url: ["https://flow.google.com/*"] });
  const isEditTab = (u) => /[?&]mode=EDIT\b/i.test(u || "");

  for (const t of allTabs) {
    if (!isFlowToolUrl(t.url || "") || isEditTab(t.url) || busyTabIds.has(t.id) || reservedTabIds.has(t.id)) continue;
    // 若已知 imageExtractToolUrl，优先只校验同工具 URL，避免误检查 Grid/Mask/Parallax 等其他工具页
    if (imageExtractToolUrl && normalizeFlowToolUrl(t.url) !== imageExtractToolUrl) continue;
    reservedTabIds.add(t.id);
    try {
      const chk = await inspectImageExtractOopif(t.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
      if (chk && chk.found) {
        if (requireCustomPrompt && !(chk.data && chk.data.hasCustomPromptInput) && !normPref) {
          continue;
        }
        imageExtractToolUrl = normalizeFlowToolUrl(t.url);
        await persistSessionTabs();
        lockTabForReq(t.id, reqId);
        reservedTabIds.delete(t.id);
        return t;
      }
    } finally {
      reservedTabIds.delete(t.id);
    }
  }

  // 兜底：若尚未缓存 imageExtractToolUrl，或需要自定义拆分指令而原缓存页无输入框，扫描其他空闲 /tool/ 页（优先匹配带自定义输入框的定制版）
  if (!imageExtractToolUrl || requireCustomPrompt) {
    let fallbackTab = null;
    for (const t of allTabs) {
      if (!isFlowToolUrl(t.url || "") || isEditTab(t.url) || busyTabIds.has(t.id) || reservedTabIds.has(t.id)) continue;
      reservedTabIds.add(t.id);
      try {
        const chk = await inspectImageExtractOopif(t.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
        if (chk && chk.found) {
          const hasCustom = Boolean(chk.data && chk.data.hasCustomPromptInput);
          if (hasCustom || !requireCustomPrompt) {
            imageExtractToolUrl = normalizeFlowToolUrl(t.url);
            await persistSessionTabs();
            lockTabForReq(t.id, reqId);
            reservedTabIds.delete(t.id);
            return t;
          }
          if (!fallbackTab) fallbackTab = t;
        }
      } finally {
        reservedTabIds.delete(t.id);
      }
    }
    if (fallbackTab && !isFlowToolUrl(imageExtractToolUrl)) {
      imageExtractToolUrl = normalizeFlowToolUrl(fallbackTab.url);
      await persistSessionTabs();
      lockTabForReq(fallbackTab.id, reqId);
      return fallbackTab;
    }
  }

  // 2. 若所有已打开的 Image Extract 页都在忙（多路并发拆图），立即用缓存直达 URL 新开一张独立页并从创建瞬间独占加锁！
  if (isFlowToolUrl(imageExtractToolUrl)) {
    emitProgress(reqId, "已有 Image Extract 标签页正忙，正在新开独立并行拆图标签页...");
    const tab = await createFreshFlowTab(`${imageExtractToolUrl}?mode=APP`, reqId);
    lockTabForReq(tab.id, reqId);
    let nudgedSandbox = false;
    for (let i = 0; i < 24; i++) {
      await swSleep(1000);
      const chk = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
      if (chk && chk.found) return tab;
      // 最小化/后台标签页容易被 Chrome 节流沙箱 OOPIF 加载：第 4 秒隐身短唤醒 1 次以激活渲染
      if (i === 4 && !nudgedSandbox) {
        nudgedSandbox = true;
        await withUnminimizedWindow(tab.id, async () => {
          await withBriefTabActivation(tab.id, async () => {
            await swSleep(1200);
          });
        }, 10).catch(() => {});
      }
    }
    // 校验失败：若 URL 已跳转离 /tool/ 或确认不属于 Image Extract，再清理缓存并关闭错页，回退自动重新发现
    const curCheckTab = await chrome.tabs.get(tab.id).catch(() => null);
    if (!curCheckTab || !isFlowToolUrl(curCheckTab.url || "")) {
      imageExtractToolUrl = null;
      await persistSessionTabs();
    }
    unlockTabForReq(tab.id, reqId);
    try {
      await chrome.tabs.remove(tab.id);
    } catch (_) {}
  }

  // 3. 首次自动发现：优先直达任意项目的 /tools 工具市场（兼容中/英文界面与最小化窗口），无项目时再从首页兜底进项目
  emitProgress(reqId, "首次自动定位 Flow Image Extract 分图层入口...");
  let projBase = typeof findAnyFlowProjectBaseUrl === "function" ? await findAnyFlowProjectBaseUrl() : null;
  let tab = null;
  let diagNote = "";

  if (projBase) {
    tab = await createFreshFlowTab(`${projBase}/tools`, reqId);
    lockTabForReq(tab.id, reqId);
    await swSleep(2500);
  } else {
    tab = await createFreshFlowTab(FLOW_HOME_URL, reqId);
    lockTabForReq(tab.id, reqId);
    await swSleep(2500);
    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(500);
        // 优先进入已有项目，或点击新项目 / 制作图片 / Flow Tools 入口
        const entrySelectors = [
          { selector: 'a[href*="/project/"]', textRegex: null },
          { selector: null, textRegex: "新项目|新建项目|New project|制作图片|Create image|Layers and SVGs|Layers & SVGs|Flow Tools|工具" },
        ];
        for (const spec of entrySelectors) {
          const el = await sendToContentWithInject(tab.id, {
            type: "step_find_element_rect",
            selector: spec.selector || undefined,
            textRegex: spec.textRegex || undefined,
          }).catch(() => null);
          if (el && el.found && el.rect) {
            await cdpTrustedClick(tab.id, el.rect.cx, el.rect.cy);
            await swSleep(3500);
            const ft = await chrome.tabs.get(tab.id).catch(() => null);
            const foundProj = normalizeFlowProjectUrl((ft && ft.url) || "");
            if (foundProj) {
              projBase = foundProj;
              break;
            }
          }
        }
      });
    }, 22);

    const ft = await chrome.tabs.get(tab.id).catch(() => null);
    if (!projBase) projBase = normalizeFlowProjectUrl((ft && ft.url) || "");
    if (projBase && !isFlowToolUrl((ft && ft.url) || "")) {
      await chrome.tabs.update(tab.id, { url: `${projBase}/tools` });
      await waitForTabComplete(tab.id);
      await swSleep(2500);
    }
  }

  // 在 /tools 页面（或项目页）通过屏幕外隐身唤醒精确查找并点击 Image Extract（兼容首次点卡片挂载左侧栏、二次点击进 /tool/）
  for (let round = 0; round < 4; round++) {
    const cur = await chrome.tabs.get(tab.id).catch(() => null);
    if (!cur) break;
    if (isFlowToolUrl(cur.url || "")) break;

    let clickedThisRound = false;
    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(450);
        // 先找左侧栏直接链接，再找主区工具卡片（img[alt="Image Extract"] 或可点击元素）
        const targets = [
          { selector: 'a[href*="/tool/"], nav a, aside a', textRegex: "Image Extract|图片提取" },
          { selector: 'img[alt*="Image Extract" i], button, a, [role="button"], img', textRegex: "Image Extract|图片提取" },
        ];
        for (const tSpec of targets) {
          const item = await sendToContentWithInject(tab.id, {
            type: "step_find_element_rect",
            selector: tSpec.selector,
            textRegex: tSpec.textRegex,
          }).catch(() => null);
          if (item && item.found && item.rect) {
            diagNote = `round${round + 1}:click(${item.matchedText || "Image Extract"})`;
            await cdpTrustedClick(tab.id, item.rect.cx, item.rect.cy);
            clickedThisRound = true;
            await swSleep(2200);
            break;
          }
        }
        if (!clickedThisRound) {
          // 若当前未在 /tools 或工具列表折叠，尝试点击左侧「工具」入口或展开按钮
          const expand = await sendToContentWithInject(tab.id, {
            type: "step_find_element_rect",
            selector: 'a[href*="/tools"], button[aria-label*="工具列表"], button[aria-label*="Tools"]',
            textRegex: null,
          }).catch(() => null);
          if (expand && expand.found && expand.rect) {
            diagNote = `round${round + 1}:expand_tools`;
            await cdpTrustedClick(tab.id, expand.rect.cx, expand.rect.cy);
            await swSleep(2000);
          }
        }
      });
    }, 18);

    // 点击后最多等待 4 秒观察 URL 是否跳转到 /tool/<uuid>
    for (let w = 0; w < 4; w++) {
      const fresh = await chrome.tabs.get(tab.id).catch(() => null);
      if (fresh && isFlowToolUrl(fresh.url || "")) break;
      await swSleep(1000);
    }
  }

  let nudgedDiscoverSandbox = false;
  for (let i = 0; i < 20; i++) {
    const fresh = await chrome.tabs.get(tab.id).catch(() => null);
    if (fresh && isFlowToolUrl(fresh.url || "")) {
      const chk = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
      if (chk && chk.found) {
        imageExtractToolUrl = normalizeFlowToolUrl(fresh.url);
        await persistSessionTabs();
        return fresh;
      }
      if (i === 4 && !nudgedDiscoverSandbox) {
        nudgedDiscoverSandbox = true;
        await withUnminimizedWindow(tab.id, async () => {
          await withBriefTabActivation(tab.id, async () => {
            await swSleep(1200);
          });
        }, 10).catch(() => {});
      }
    }
    await swSleep(1000);
  }
  const failTab = await chrome.tabs.get(tab.id).catch(() => null);
  const failUrl = (failTab && failTab.url) || "unknown";
  busyTabIds.delete(tab.id);
  try {
    await chrome.tabs.remove(tab.id);
  } catch (_) {}
  throw new Error(
    `未能自动进入 Flow Image Extract 分图层工具页（当前页: ${failUrl}${diagNote ? `, 轨迹: ${diagNote}` : ""}），请确认当前账号已登录且已开启 Flow Tools 权限。`
  );
}

async function handleSplitLayers(msg) {
  const reqId = msg.requestId;
  const startedAt = Date.now();
  const imagePath = String(msg.imagePath || "").trim();
  const splitPrompt = String(msg.splitPrompt || "").trim();
  const preferredToolUrl = String(msg.toolUrl || "").trim() || null;
  const timeoutSeconds = Math.max(45, Math.min(Number(msg.timeoutSeconds) || 180, 480));

  if (!imagePath) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "imagePath 不能为空" });
    return;
  }

  activeTaskCount += 1;
  refreshBadge();
  let tab = null;

  try {
    const overallDeadline = Date.now() + timeoutSeconds * 1000;
    const maxAttempts = 2;
    let splitReady = false;
    let lastProgressText = "";
    let customPromptApplied = false;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      tab = await ensureImageExtractTab(reqId, preferredToolUrl, Boolean(splitPrompt));
      lockTabForReq(tab.id, reqId);
      const tracker = getTabApiTracker(tab.id);
      const runStartAt = Date.now();

      // 1. 若工具页里已有上一次拆分残留的图层（或有未清空的旧媒体），先自动点击「重置工具并清除媒体」清空
      const initChk = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS);
      if (!initChk || !initChk.found) {
        throw new Error("Image Extract 沙箱 iframe 未就绪");
      }
      const needReset =
        (initChk.data && initChk.data.planeCount > 0) ||
        (initChk.data && initChk.data.isWorking);

      const patchOuterRaf = async () => {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          world: "MAIN",
          func: () => {
            if (window.__flowOuterRafPatched) return;
            window.__flowOuterRafPatched = true;
            const origRaf = window.requestAnimationFrame.bind(window);
            const origCancel = window.cancelAnimationFrame.bind(window);
            const timers = new Map();
            window.requestAnimationFrame = (cb) => {
              let done = false;
              let rafId = 0;
              const run = (ts) => {
                if (done) return;
                done = true;
                const tid = timers.get(rafId);
                if (tid !== undefined) { clearTimeout(tid); timers.delete(rafId); }
                try { cb(ts); } catch (_) {}
              };
              rafId = origRaf(run);
              const tid = setTimeout(() => run(performance.now()), 120);
              timers.set(rafId, tid);
              return rafId;
            };
            window.cancelAnimationFrame = (id) => {
              const tid = timers.get(id);
              if (tid !== undefined) { clearTimeout(tid); timers.delete(id); }
              return origCancel(id);
            };
          },
        }).catch(() => {});
      };

      const performToolReset = async () => {
        await patchOuterRaf();
        let diag = { resetFound: false, confirmFound: false, confirmText: "" };
        await withUnminimizedWindow(tab.id, async () => {
          await withBriefTabActivation(tab.id, async () => {
            const resetBtn = await sendToContentWithInject(tab.id, {
              type: "step_find_element_rect",
              selector: 'button[aria-label*="重置工具"], button[aria-label*="Reset tool"]',
            }).catch(() => null);
            if (resetBtn && resetBtn.found && resetBtn.rect) {
              diag.resetFound = true;
              await cdpTrustedClick(tab.id, resetBtn.rect.cx, resetBtn.rect.cy);
              // 等待弹窗渲染（最多等 3.5 秒），优先在对话框/弹层容器里精准定位确认按钮
              let confirmBtn = null;
              for (let w = 0; w < 7; w++) {
                await swSleep(500);
                confirmBtn = await sendToContentWithInject(tab.id, {
                  type: "step_find_element_rect",
                  selector: '[role="dialog"] button, [role="alertdialog"] button, .cdk-overlay-container button, mat-dialog-container button, button',
                  textRegex: "^\\s*(重置|重置工具|确认重置|清空|清除|确定|确认|Reset|Reset tool|Clear|Confirm)\\s*$",
                }).catch(() => null);
                if (confirmBtn && confirmBtn.found && confirmBtn.rect) {
                  // 确保不是误点到外层顶栏同一个 resetBtn 坐标
                  const sameSpot =
                    Math.abs(confirmBtn.rect.cx - resetBtn.rect.cx) < 12 &&
                    Math.abs(confirmBtn.rect.cy - resetBtn.rect.cy) < 12;
                  if (!sameSpot) break;
                  confirmBtn = null;
                }
              }
              if (confirmBtn && confirmBtn.found && confirmBtn.rect) {
                diag.confirmFound = true;
                diag.confirmText = confirmBtn.matchedText || "";
                await cdpTrustedClick(tab.id, confirmBtn.rect.cx, confirmBtn.rect.cy);
                await swSleep(1800);
              }
            }
          });
        }, 16);
        return diag;
      };

      if (needReset) {
        emitProgress(
          reqId,
          `Flow Image Extract (#${tab.id}) 检测到旧图层/媒体(planes=${initChk.data.planeCount})，自动重置清空...`
        );
        const rDiag = await performToolReset();
        // 等待清空完成
        let cleared = false;
        for (let i = 0; i < 10; i++) {
          const c = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
          if (c && c.found && c.data && c.data.planeCount === 0 && !c.data.isWorking) {
            cleared = true;
            break;
          }
          await swSleep(800);
        }
        if (!cleared) {
          emitProgress(
            reqId,
            `首次重置未清空(reset=${rDiag.resetFound}, confirm=${rDiag.confirmFound}/${rDiag.confirmText})，尝试刷新后二次重置 (#${tab.id})...`
          );
          await chrome.tabs.reload(tab.id);
          await waitForTabComplete(tab.id);
          for (let i = 0; i < 15; i++) {
            await swSleep(1000);
            const c = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
            if (c && c.found && c.data && c.data.hasFileInput) break;
          }
          const postReloadChk = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
          if (postReloadChk && postReloadChk.found && postReloadChk.data && postReloadChk.data.planeCount > 0) {
            await performToolReset();
            for (let i = 0; i < 8; i++) {
              const c = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
              if (c && c.found && c.data && c.data.planeCount === 0 && !c.data.isWorking) break;
              await swSleep(800);
            }
          }
        }
      }

      // 1.5 若页面支持自定义拆分方式输入框，总是同步写入本次 splitPrompt（留空则清空，防止上次输入残留串指令）
      const promptRes = await setSplitPromptInImageExtractOopif(tab.id, splitPrompt).catch(() => null);
      if (promptRes && promptRes.found && promptRes.data && promptRes.data.found) {
        if (!hasCustomExtract) {
          hasCustomExtract = true;
          void persistSessionTabs();
          safeSend({
            type: "tabs_update",
            workerId,
            flowTabs: await listFlowTabs(),
            managedSessions: getManagedSessionsList(),
            imageExtractToolUrl: imageExtractToolUrl || null,
            hasCustomExtract: true,
          });
        }
        if (splitPrompt) {
          customPromptApplied = true;
          emitProgress(
            reqId,
            `Flow Image Extract (#${tab.id}) 已填入自定义拆分指令 (${splitPrompt.length}字): ${splitPrompt.slice(0, 60)}`
          );
        }
        await swSleep(250);
      } else if (splitPrompt) {
        emitProgress(
          reqId,
          `提示：当前 Image Extract 工具页 (#${tab.id}) 未检测到自定义拆分输入框，将按默认自动拆分执行`
        );
      }

      // 1.8 多对话并发防风控错峰节流：任意两路拆图提交之间自动错开 >= 4s，避免同毫秒齐射触发 reCAPTCHA 异常活动
      {
        const nowTs = Date.now();
        const staggerWait = Math.max(0, SPLIT_SUBMIT_MIN_INTERVAL_MS - (nowTs - lastSplitSubmitAt));
        lastSplitSubmitAt = nowTs + staggerWait;
        if (staggerWait > 0) {
          emitProgress(reqId, `多路并发防风控错峰等待 ${(staggerWait / 1000).toFixed(1)}s 后提交 (#${tab.id})...`);
          await swSleep(staggerWait);
        }
      }

      // 2. 通过 CDP 穿透 OOPIF 静默注入本地图片到 #fileInput
      // 最小化窗口时经 Win32 屏幕外隐身唤醒并持续保持到完成 Preparing/Uploading 进入云端 Extracting（最多 16s），
      // 彻底防止 3s 过早重新最小化导致浏览器端 Canvas/Image 解码卡死在 Preparing image！
      emitProgress(
        reqId,
        `Flow Image Extract (#${tab.id}${attempt > 1 ? `, 第 ${attempt}/${maxAttempts} 次新页重试` : ""}) 注入待拆分图片并启动 Nano Banana 3 分图层...`
      );
      let injectRes = null;
      let sawWorking = false;
      let enteredCloudExtract = false;
      await withUnminimizedWindow(tab.id, async () => {
        await withBriefTabActivation(tab.id, async () => {
          injectRes = await injectFileIntoImageExtractOopif(tab.id, imagePath);
          if (injectRes && injectRes.ok) {
            const wakeDeadline = Date.now() + 8000;
            await swSleep(1800);
            while (Date.now() < wakeDeadline) {
              const wchk = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
              if (wchk && wchk.found && wchk.data) {
                const wd = wchk.data;
                if (wd.isError) break;
                if (wd.isWorking) {
                  sawWorking = true;
                  const sn = (wd.bodyTextSnippet || "").slice(0, 80);
                  if (/Extracting layers|Separating depth|Loading layers|Preparing layer/i.test(sn)) {
                    enteredCloudExtract = true;
                    break;
                  }
                }
              }
              await swSleep(1200);
            }
          }
        });
      }, 16);
      if (!injectRes || !injectRes.ok) {
        throw new Error((injectRes && injectRes.error) || "注入图片到 Image Extract 失败");
      }

      // 3. 轮询等待全部分层完成（实时监测 429/403 限流并秒级熔断；上传/预处理 40s 真硬快判 + 自动换新页重试）
      const uploadStartedAt = Date.now();
      let stalledOnUpload = false;
      let returnedToEmptyCount = 0;
      let lastWakeAt = Date.now();
      lastProgressText = "";

      while (Date.now() < overallDeadline) {
        if (tracker.lastRateLimitAt >= runStartAt) {
          await deliverResult({
            type: "result",
            requestId: reqId,
            ok: false,
            rateLimited: true,
            httpStatus: tracker.lastRateLimitCode,
            cooldownSeconds: 300,
            tabId: tab.id,
            error: `Flow 分图层触发限流/配额限制 (HTTP ${tracker.lastRateLimitCode})，已秒级熔断！`,
          });
          return;
        }

        const st = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_STATE_JS).catch(() => null);
        if (st && st.found && st.data) {
          const d = st.data;
          if (d.isError && (sawWorking || Date.now() - uploadStartedAt >= 2000)) {
            const snippet = d.lastSliceError || d.bodyTextSnippet || "";
            const isUnusual = /异常活动|unusual activity/i.test(snippet);
            const isRl = /rate limit|too many requests|quota|credits|usage limit|unusual activity|限流|限额|额度|异常活动/i.test(snippet);
            if (isUnusual) {
              // 该页签 reCAPTCHA 会话已被标脏，立即销毁防止后续任务继续复用连环撞风控！
              const dirtyTabId = tab.id;
              unlockTabForReq(dirtyTabId, reqId);
              tab = null;
              try {
                await chrome.tabs.remove(dirtyTabId);
                pushLog(`检测到异常活动风控，已自动销毁脏拆图页 #${dirtyTabId}`);
              } catch (_) {}
            }
            await deliverResult({
              type: "result",
              requestId: reqId,
              ok: false,
              rateLimited: isRl,
              cooldownSeconds: isRl ? 300 : 0,
              tabId: tab ? tab.id : null,
              error: `Flow Image Extract 报错: ${snippet || "未知错误"}`,
            });
            return;
          }
          if (d.isDone) {
            // 硬门禁：必须真实经历过本次提交的 sawWorking 工作态，严禁把刷新后延迟加载出的上轮旧缓存图误判为本次已完成！
            if (sawWorking) {
              enteredCloudExtract = true;
              splitReady = true;
              break;
            }
            // 从未见过 sawWorking 却已经呈现了完整旧图层（说明重置未清干净或刷新回放了旧媒体），立即换干净新页重试！
            if (Date.now() - uploadStartedAt >= 6000) {
              pushLog(`Flow Image Extract (#${tab.id}) 检测到未进入工作态即出现疑似旧缓存图层，强制抛弃并换新页重试！`);
              stalledOnUpload = true;
              break;
            }
          } else if (d.isWorking) {
            sawWorking = true;
            returnedToEmptyCount = 0;
            const shortMsg = (d.bodyTextSnippet || "").slice(0, 80);
            if (shortMsg && shortMsg !== lastProgressText) {
              lastProgressText = shortMsg;
              emitProgress(reqId, `Flow 分图层进度: ${shortMsg}`);
            }
            if (/Extracting layers|Separating depth|Loading layers|Preparing layer/i.test(shortMsg)) {
              enteredCloudExtract = true;
            } else if (/Preparing image|Analyzing image|Uploading image/i.test(shortMsg)) {
              if (Date.now() - lastWakeAt >= 8000) {
                lastWakeAt = Date.now();
                await withUnminimizedWindow(tab.id, async () => {
                  await withBriefTabActivation(tab.id, async () => {
                    await swSleep(4000);
                  });
                }, 14);
              }
            }
          } else if (sawWorking && d.planeCount === 0) {
            // 已经进入拆分流程却突然退回初始空白页（说明后端报错且 4.5s Toast 已自动消失），连续 2 次立即快断不再干等！
            returnedToEmptyCount += 1;
            if (returnedToEmptyCount >= 2) {
              const errHint = d.lastSliceError || "服务端拆分中断并退回初始页（通常为配额限额或风控拦截）";
              const isUnusual = /异常活动|unusual activity/i.test(errHint);
              const isRl = /rate limit|too many requests|quota|credits|usage limit|unusual activity|限流|限额|额度|异常活动/i.test(errHint);
              if (isUnusual && tab) {
                const dirtyTabId = tab.id;
                unlockTabForReq(dirtyTabId, reqId);
                tab = null;
                try {
                  await chrome.tabs.remove(dirtyTabId);
                } catch (_) {}
              }
              await deliverResult({
                type: "result",
                requestId: reqId,
                ok: false,
                rateLimited: isRl,
                cooldownSeconds: isRl ? 300 : 0,
                tabId: tab ? tab.id : null,
                error: `Flow Image Extract 拆分中断: ${errHint}`,
              });
              return;
            }
          }
        }

        // 真·40 秒硬快判：从注入起 40s 仍未进入云端 Extracting layers（不受中间 DOM 文案闪烁影响），判定当前标签页上传挂死
        if (!enteredCloudExtract && Date.now() - uploadStartedAt >= 40000) {
          stalledOnUpload = true;
          break;
        }

        await swSleep(2500);
      }

      if (splitReady) {
        break;
      }

      if (stalledOnUpload) {
        const staleTabId = tab.id;
        unlockTabForReq(staleTabId, reqId);
        tab = null;
        try {
          await chrome.tabs.remove(staleTabId);
        } catch (_) {}

        if (attempt < maxAttempts && Date.now() + 25000 < overallDeadline) {
          emitProgress(
            reqId,
            `Flow 分图层在标签页 #${staleTabId} 上传/预处理异常或超过 40s 无进展（${lastProgressText || "疑似旧图残留/预处理卡死"}），已自动关闭旧页并换干净新标签页重试 (${attempt + 1}/${maxAttempts})...`
          );
          await swSleep(800);
          continue;
        }
        throw new Error(
          `Flow 分图层上传/预处理连续 ${attempt} 次卡住超过 40s（最后状态: ${lastProgressText || "无进度"}），已自动快断并清理卡死标签页，请重试。`
        );
      }

      break;
    }

    if (!splitReady || !tab) {
      throw new Error(`等待 Flow Image Extract 分图层超时（>${timeoutSeconds}s），最后状态: ${lastProgressText}`);
    }

    // 4. 一次性原样无损提取全部透明 PNG 图层与精确像素坐标
    emitProgress(reqId, `Flow Image Extract (#${tab.id}) 分层完成，正在提取全部独立透明 PNG 与坐标...`);
    const dumpRes = await inspectImageExtractOopif(tab.id, IMAGE_EXTRACT_DUMP_LAYERS_JS);
    const dumped = dumpRes && dumpRes.found ? dumpRes.data : null;
    if (!dumped || !Array.isArray(dumped.layers) || dumped.layers.length === 0) {
      throw new Error("分图层已完成但未能提取到有效 PNG 图层数据");
    }

    const freshTab = await chrome.tabs.get(tab.id);
    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Flow 分图层完成！共提取 ${dumped.layers.length} 层（耗时 ${elapsedSeconds}s，标签页 #${tab.id}）`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      toolUrl: normalizeFlowToolUrl(freshTab.url || "") || imageExtractToolUrl,
      canvasSize: dumped.canvasSize,
      layers: dumped.layers,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Flow 分图层异常: ${err.message}`);
    safeSend({
      type: "result",
      requestId: reqId,
      ok: false,
      tabId: tab ? tab.id : null,
      error: err.message || String(err),
    });
  } finally {
    if (tab && typeof tab.id === "number") {
      unlockTabForReq(tab.id, reqId);
    }
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

chrome.tabs.onRemoved.addListener(async (closedTabId) => {
  apiTrackerByTab.delete(closedTabId);
  tabOwnerByTabId.delete(closedTabId);
  busyTabIds.delete(closedTabId);
  reservedTabIds.delete(closedTabId);
  recentCreatedTabAt.delete(closedTabId);
  let changed = false;
  for (const [sid, rec] of sessionMap.entries()) {
    if (rec.tabId === closedTabId) {
      rec.tabId = null;
      sessionMap.set(sid, rec);
      changed = true;
    }
  }
  if (changed) await persistSessionTabs();
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const curUrl = changeInfo.url || (tab && tab.url) || "";
  if (isFlowProjectUrl(curUrl) && !isFlowToolUrl(curUrl)) {
    const normProj = normalizeFlowProjectUrl(curUrl);
    for (const [sid, rec] of sessionMap.entries()) {
      if (rec.tabId === tabId && normProj && rec.projectUrl !== normProj) {
        rec.projectUrl = normProj;
        sessionMap.set(sid, rec);
        await persistSessionTabs();
      }
    }
  }
  if (changeInfo.status === "complete" && isFlowUrl(tab.url || "")) {
    const flowTabs = await listFlowTabs();
    safeSend({
      type: "tabs_update",
      workerId,
      flowTabs,
      managedSessions: getManagedSessionsList(),
      imageExtractToolUrl: imageExtractToolUrl || null,
      hasCustomExtract: Boolean(hasCustomExtract),
    });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !message.type) return;
  if (message.type === "keepalive") {
    if (!ws || ws.readyState !== WebSocket.OPEN) connectWebSocket();
    sendResponse({ ok: true });
    return;
  }
  if (message.type === "popup_get_state") {
    listFlowTabs().then((tabs) => {
      sendResponse({
        version: EXT_VERSION,
        connected: Boolean(ws && ws.readyState === WebSocket.OPEN),
        workerId: workerId || "",
        workerSlotNum,
        workerLabel: workerLabel || "",
        hasCustomExtract: Boolean(hasCustomExtract),
        activeTaskCount,
        port: currentPort,
        flowTabs: tabs,
        managedSessions: getManagedSessionsList(),
        logs: lastLogs,
      });
    });
    return true;
  }
  if (message.type === "popup_reconnect") {
    const newPort = Number(message.port);
    const savePromise =
      Number.isInteger(newPort) && newPort > 0 && newPort < 65536
        ? chrome.storage.local.set({ flowBridgePort: newPort })
        : Promise.resolve();
    savePromise.then(async () => {
      reconnectDelayMs = 2000;
      await connectWebSocket(true);
      sendResponse({ ok: true, port: currentPort });
    });
    return true;
  }
  if (message.type === "popup_probe") {
    findProbeFlowTab(null)
      .then((tab) => sendToContentWithInject(tab.id, { type: "probe_dom" }))
      .then((probe) => sendResponse({ ok: true, probe }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }
});

chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.4 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      connectWebSocket();
    } else {
      safeSend({ type: "ping", ts: Date.now() });
    }
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, true);
  }
});

chrome.runtime.onInstalled.addListener(() => {
  pushLog(`Flow 扩展 v${EXT_VERSION} 已安装/更新，启动连接...`);
  restoreSessionTabs().then(() => connectWebSocket(false));
});

chrome.runtime.onStartup.addListener(() => {
  restoreSessionTabs().then(() => connectWebSocket(false));
});

restoreSessionTabs().then(() => {
  connectWebSocket();
  setTimeout(() => void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false), 4000);
});
