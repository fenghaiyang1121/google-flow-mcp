// Google Flow Bridge - Nano Banana 3 & Flow Tools Automation Module (v1.1.0)
// 统一封装：Grid Architect / Sticker Maker / Parallax Poster / Mask Magic

const TOOL_URL_MAP_STORAGE_KEY = "flowToolUrlMap";
const toolUrlMap = {}; // toolKey -> normalized /project/<id>/tool/<id>

async function restoreToolUrlMap() {
  try {
    const data = await chrome.storage.local.get([TOOL_URL_MAP_STORAGE_KEY]);
    const saved = data[TOOL_URL_MAP_STORAGE_KEY];
    if (saved && typeof saved === "object") {
      for (const [k, v] of Object.entries(saved)) {
        if (isFlowToolUrl(v)) toolUrlMap[k] = normalizeFlowToolUrl(v);
      }
    }
  } catch (_) {}
}

async function persistToolUrlMap() {
  try {
    await chrome.storage.local.set({ [TOOL_URL_MAP_STORAGE_KEY]: toolUrlMap });
  } catch (_) {}
}

/**
 * 在真正运行的 Flow Tool 小程序 OOPIF 中执行表达式（自动跳过 esbuild 编译器与错误帧）
 */
async function evalFlowToolApp(tabId, expression) {
  const wrapped = `(() => {
    const bt = (document.body ? document.body.innerText : "") || "";
    if (bt.includes("esbuild") && document.querySelectorAll("button").length === 0) return { __skip: true };
    if (bt.includes("ERR_CONNECTION_CLOSED") || bt.includes("无法访问此网站")) return { __skip: true, __netErr: true };
    return (${expression});
  })()`;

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
      await swSleep(280);
    } finally {
      chrome.debugger.onEvent.removeListener(onEvt);
    }

    let netErr = false;
    for (const s of attached) {
      const u = s.targetInfo.url || "";
      if (!/scf\.usercontent\.goog/i.test(u)) continue;
      try {
        const val = await evalInFrame(tabId, cdp, null, wrapped, s.sessionId);
        if (val && typeof val === "object" && val.__skip) {
          if (val.__netErr) netErr = true;
          continue;
        }
        return { found: true, url: u, value: val };
      } catch (_) {}
    }
    return { found: false, netErr, oopifCount: attached.length };
  });
}

async function getToolIframeOffset(tabId) {
  return await withTempDebugger(tabId, async (cdp) => {
    await cdp("Page.enable");
    await cdp("Runtime.enable");
    const tree = await cdp("Page.getFrameTree");
    const mainFrameId = tree && tree.frameTree && tree.frameTree.frame ? tree.frameTree.frame.id : null;
    if (!mainFrameId) return { x: 248, y: 76, w: 1648, h: 800 };
    const rect = await evalInFrame(
      tabId,
      cdp,
      mainFrameId,
      `(() => {
        for (const ifr of document.querySelectorAll("iframe")) {
          const r = ifr.getBoundingClientRect();
          if (r.width > 400 && r.height > 300) {
            return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
          }
        }
        return { x: 248, y: 76, w: 1648, h: 800 };
      })()`,
      null
    );
    return rect || { x: 248, y: 76, w: 1648, h: 800 };
  });
}

async function findAnyFlowProjectBaseUrl() {
  for (const [, rec] of sessionMap.entries()) {
    const norm = normalizeFlowProjectUrl(rec && rec.projectUrl);
    if (norm) return norm;
  }
  const tabs = await chrome.tabs.query({ url: ["https://flow.google.com/*"] });
  for (const t of tabs) {
    const norm = normalizeFlowProjectUrl(t.url || "");
    if (norm) return norm;
  }
  if (isFlowToolUrl(imageExtractToolUrl)) {
    return normalizeFlowProjectUrl(imageExtractToolUrl);
  }
  return null;
}

/**
 * 自动定位或打开指定 Flow Tool（Grid Architect / Sticker Maker / Parallax Poster / Mask Magic）
 * 1. 先复用已打开且匹配的 /tool/ 标签页
 * 2. 否则直接打开本地持久化缓存的 /tool/<uuid> 直达链接
 * 3. 首次自动进入 /project/<uuid>/tools 并滚屏点击工具卡片发现并缓存
 */
async function ensureFlowToolTab(reqId, toolKey, displayName, detectRegexStr) {
  const detectJs = `(() => {
    const bt = (document.body ? document.body.innerText : "").trim().replace(/\\s+/g, " ");
    return {
      ready: new RegExp(${JSON.stringify(detectRegexStr)}, "i").test(bt),
      len: bt.length,
      btnCount: document.querySelectorAll("button").length,
      head: bt.slice(0, 180),
    };
  })()`;

  const waitToolReady = async (tabId, maxTries = 18) => {
    let retriedReload = false;
    for (let i = 0; i < maxTries; i++) {
      const r = await evalFlowToolApp(tabId, detectJs).catch(() => null);
      if (r && r.found && r.value && r.value.ready) return true;
      if (r && r.netErr && !retriedReload) {
        retriedReload = true;
        emitProgress(reqId, `${displayName} 沙箱加载遇网络抖动，自动刷新重试...`);
        await chrome.tabs.reload(tabId);
        await waitForTabComplete(tabId);
      }
      await swSleep(1500);
    }
    return false;
  };

  // 1. 优先复用已打开的对应工具标签页（同步 reservedTabIds 防多路并发撞车）
  const allTabs = await chrome.tabs.query({ url: ["https://flow.google.com/*"] });
  const cachedUrl = toolUrlMap[toolKey] || null;
  for (const t of allTabs) {
    if (!isFlowToolUrl(t.url || "") || busyTabIds.has(t.id) || reservedTabIds.has(t.id)) continue;
    const norm = normalizeFlowToolUrl(t.url);
    if (cachedUrl && norm === cachedUrl) {
      reservedTabIds.add(t.id);
      try {
        if (await waitToolReady(t.id, 6)) {
          busyTabIds.add(t.id);
          return t;
        }
      } finally {
        reservedTabIds.delete(t.id);
      }
    }
  }
  for (const t of allTabs) {
    if (!isFlowToolUrl(t.url || "") || busyTabIds.has(t.id) || reservedTabIds.has(t.id)) continue;
    reservedTabIds.add(t.id);
    try {
      const r = await evalFlowToolApp(t.id, detectJs).catch(() => null);
      if (r && r.found && r.value && r.value.ready) {
        toolUrlMap[toolKey] = normalizeFlowToolUrl(t.url);
        await persistToolUrlMap();
        busyTabIds.add(t.id);
        return t;
      }
    } finally {
      reservedTabIds.delete(t.id);
    }
  }

  // 2. 使用本地持久化直达 URL 新开独立并行页
  if (isFlowToolUrl(cachedUrl)) {
    emitProgress(reqId, `正在打开已绑定的 Flow 工具「${displayName}」...`);
    const tab = await createFreshFlowTab(`${cachedUrl}?mode=APP`);
    busyTabIds.add(tab.id);
    if (await waitToolReady(tab.id, 6)) return tab;
    // 最小化/后台标签页防沙箱加载节流：短唤醒 1 次再继续等
    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(1200);
      });
    }, 10).catch(() => {});
    if (await waitToolReady(tab.id, 14)) return tab;
    busyTabIds.delete(tab.id);
    try {
      await chrome.tabs.remove(tab.id);
    } catch (_) {}
  }

  // 3. 首次自动发现：打开任意项目的 /tools 工具市场并滚屏点击卡片（全程支持 Chrome 最小化屏幕外唤醒）
  emitProgress(reqId, `首次在 Flow 工具库定位「${displayName}」...`);
  let projBase = await findAnyFlowProjectBaseUrl();
  let tab = null;
  if (projBase) {
    tab = await createFreshFlowTab(`${projBase}/tools`);
    busyTabIds.add(tab.id);
    await swSleep(3000);
  } else {
    // 若从未建过项目，从首页优先进入已有项目或新建项目后再进 /tools
    tab = await createFreshFlowTab(FLOW_HOME_URL);
    busyTabIds.add(tab.id);
    await swSleep(2500);
    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(500);
        const entrySpecs = [
          { selector: 'a[href*="/project/"]', textRegex: null },
          { selector: null, textRegex: "新项目|新建项目|New project|制作图片|Create image|Layers and SVGs|Flow Tools|工具" },
        ];
        for (const spec of entrySpecs) {
          const b = await sendToContentWithInject(tab.id, {
            type: "step_find_element_rect",
            selector: spec.selector || undefined,
            textRegex: spec.textRegex || undefined,
          }).catch(() => null);
          if (b && b.found && b.rect) {
            await cdpTrustedClick(tab.id, b.rect.cx, b.rect.cy);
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
    if (!projBase) {
      busyTabIds.delete(tab.id);
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
      throw new Error(`未能定位 Flow 项目以打开「${displayName}」，请先在 Flow 中打开任意项目。`);
    }
    await chrome.tabs.update(tab.id, { url: `${projBase}/tools` });
    await waitForTabComplete(tab.id);
    await swSleep(2500);
  }

  for (let round = 0; round < 3; round++) {
    const cur = await chrome.tabs.get(tab.id).catch(() => null);
    if (cur && isFlowToolUrl(cur.url || "")) break;
    let foundCard = false;
    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        await swSleep(450);
        const card = await sendToContentWithInject(tab.id, {
          type: "step_find_element_rect",
          textRegex: displayName,
        }).catch(() => null);
        if (card && card.found && card.rect) {
          foundCard = true;
          await cdpTrustedClick(tab.id, card.rect.cx, card.rect.cy);
          await swSleep(2500);
        }
      });
    }, 18);
    if (!foundCard && round === 2) {
      busyTabIds.delete(tab.id);
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
      throw new Error(`在 Flow /tools 页面未找到工具卡片「${displayName}」`);
    }
    for (let w = 0; w < 3; w++) {
      const fresh = await chrome.tabs.get(tab.id).catch(() => null);
      if (fresh && isFlowToolUrl(fresh.url || "")) break;
      await swSleep(1000);
    }
  }

  if (await waitToolReady(tab.id, 8)) {
    const fresh = await chrome.tabs.get(tab.id);
    if (isFlowToolUrl(fresh.url || "")) {
      toolUrlMap[toolKey] = normalizeFlowToolUrl(fresh.url);
      await persistToolUrlMap();
    }
    return fresh;
  }
  await withUnminimizedWindow(tab.id, async () => {
    await withBriefTabActivation(tab.id, async () => {
      await swSleep(1200);
    });
  }, 10).catch(() => {});
  if (await waitToolReady(tab.id, 14)) {
    const fresh = await chrome.tabs.get(tab.id);
    if (isFlowToolUrl(fresh.url || "")) {
      toolUrlMap[toolKey] = normalizeFlowToolUrl(fresh.url);
      await persistToolUrlMap();
    }
    return fresh;
  }

  busyTabIds.delete(tab.id);
  try { await chrome.tabs.remove(tab.id); } catch (_) {}
  throw new Error(`打开 Flow 工具「${displayName}」超时，请检查该标签页是否正常加载。`);
}

/**
 * 统一通过 Flow 外层「选择媒体 -> 上传媒体 -> 添加媒体」原生弹窗，把本地图片送入任意 Flow Tool 小程序！
 */
async function uploadLocalImageViaFlowMediaModal(tabId, reqId, openModalInAppFn, localImagePath) {
  // 1. 触发小程序打开 Flow 原生「选择媒体」弹窗
  await openModalInAppFn();

  // 2. 等待外层出现「上传媒体 / Upload media」按钮
  let uploadBtn = null;
  for (let i = 0; i < 16; i++) {
    await swSleep(400);
    const found = await sendToContentWithInject(tabId, {
      type: "step_find_element_rect",
      textRegex: "上传媒体|Upload media|Upload",
      selector: 'button, [role="button"]',
    }).catch(() => null);
    if (found && found.found && found.rect) {
      uploadBtn = found;
      break;
    }
  }
  if (!uploadBtn) {
    throw new Error("未检测到 Flow 外层「选择媒体 / 上传媒体」弹窗");
  }

  // 3. CDP 真实点击「上传媒体」并拦截系统文件选择器注入本地图片（包裹屏幕外唤醒，防止最小化下坐标偏移）
  emitProgress(reqId, `通过 Flow 媒体库上传本地图片...`);
  let uploadOk = false;
  await withUnminimizedWindow(tabId, async () => {
    await withBriefTabActivation(tabId, async () => {
      await swSleep(300);
      const freshBtn = await sendToContentWithInject(tabId, {
        type: "step_find_element_rect",
        textRegex: "上传媒体|Upload media|Upload",
        selector: 'button, [role="button"]',
      }).catch(() => uploadBtn);
      const r = (freshBtn && freshBtn.rect) || uploadBtn.rect;
      const cdpRes = await cdpTrustedClickAndUploadFile(tabId, r.cx, r.cy, localImagePath);
      if (cdpRes && cdpRes.ok) {
        uploadOk = true;
      }
      await swSleep(3500);

      // 4. 等待「添加媒体 / Add media」变为可点击并点击确认；若第 2 轮弹窗仍未关（新图未自动勾选），自动点选首项媒体再确认！
      const baseName = String(localImagePath || "").split(/[\\/]/).pop() || "";
      const escBase = baseName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      let clickedMediaItem = false;
      for (let retry = 0; retry < 16; retry++) {
        if (retry >= 2 && !clickedMediaItem) {
          const pick = await sendToContentWithInject(tabId, {
            type: "step_find_element_rect",
            textRegex: escBase ? `${escBase}|^\\s*未命名\\s*$` : "^\\s*未命名\\s*$",
            selector: 'button, [role="button"], [role="option"]',
          }).catch(() => null);
          if (pick && pick.found && pick.rect) {
            await cdpTrustedClick(tabId, pick.rect.cx, pick.rect.cy).catch(() => {});
            clickedMediaItem = true;
            await swSleep(800);
          }
        }
        const addBtn = await sendToContentWithInject(tabId, {
          type: "step_find_element_rect",
          textRegex: "^\\s*(添加媒体|Add media|Add)\\s*$",
          selector: "button",
        }).catch(() => null);
        if (addBtn && addBtn.found && addBtn.rect) {
          await cdpTrustedClick(tabId, addBtn.rect.cx, addBtn.rect.cy);
          await swSleep(1200);
          // 检查弹窗是否已关闭
          const stillOpen = await sendToContentWithInject(tabId, {
            type: "step_find_element_rect",
            textRegex: "^\\s*(添加媒体|Add media)\\s*$",
            selector: "button",
          }).catch(() => null);
          if (!stillOpen || !stillOpen.found) break;
        }
        await swSleep(800);
      }
    });
  }, 30);

  if (!uploadOk) {
    throw new Error("Flow 媒体库文件选择器拦截上传失败");
  }
}

/**
 * 工具 1：Grid Architect（多格图集批产 + 自动裁分独立单图 + 可选一键 ENHANCE ALL TO 1K）
 */
async function handleGridArchitect(msg) {
  const reqId = msg.requestId;
  const startedAt = Date.now();
  const prompt = String(msg.prompt || "").trim();
  const aspectRatio = String(msg.aspectRatio || "16:9").trim();
  const mode = String(msg.mode || "unified").trim().toLowerCase();
  const enhanceTo1k = Boolean(msg.enhanceTo1k);
  const timeoutSeconds = Math.max(45, Math.min(Number(msg.timeoutSeconds) || 180, 480));

  if (!prompt) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "Grid Architect 的 prompt 不能为空" });
    return;
  }

  activeTaskCount += 1;
  refreshBadge();
  let tab = null;

  try {
    tab = await ensureFlowToolTab(reqId, "grid_architect", "Grid Architect", "Grid Architect|START ARCHITECTING|NEW GRID|SHOT 1");
    busyTabIds.add(tab.id);
    const tracker = getTabApiTracker(tab.id);
    const runStartAt = Date.now();

    // 1. 如有欢迎页 START ARCHITECTING 则点掉；如有旧图则点 NEW GRID 重置
    await evalFlowToolApp(
      tab.id,
      `(() => {
        const startBtn = Array.from(document.querySelectorAll("button")).find((b) => /START ARCHITECTING/i.test(b.innerText || ""));
        if (startBtn && startBtn.getBoundingClientRect().width > 10) startBtn.click();
        return true;
      })()`
    );
    await swSleep(800);

    // 2. 若已存在旧的生成图，记录旧图唯一签名集合（必须用长度+尾部，避开 JPEG 相同的文件头前 120 字节！）
    const oldSrcInfo = await evalFlowToolApp(
      tab.id,
      `(() => {
        const srcs = Array.from(document.querySelectorAll("img"))
          .filter((im) => (im.naturalWidth || 0) >= 200)
          .map((im) => {
            const s = im.currentSrc || im.src || "";
            return s.length + "_" + s.slice(-80);
          });
        return { count: srcs.length, srcs };
      })()`
    );
    const baselineSrcSet = new Set((oldSrcInfo && oldSrcInfo.value && oldSrcInfo.value.srcs) || []);

    // 3. 选择模式（UNIFIED THEME / SEQUENCE / PROMPT WIZARD）& 填写提示词 & 点 GENERATE
    emitProgress(reqId, `Grid Architect (#${tab.id}) 配置参数并提交图集生成...`);
    const submitRes = await evalFlowToolApp(
      tab.id,
      `(() => {
        const modeMap = {
          unified: /UNIFIED THEME/i,
          sequence: /SEQUENCE/i,
          wizard: /PROMPT WIZARD/i,
        };
        const modeRe = modeMap[${JSON.stringify(mode)}] || /UNIFIED THEME/i;
        const mBtn = Array.from(document.querySelectorAll("button")).find((b) => modeRe.test(b.innerText || ""));
        if (mBtn) mBtn.click();

        const ta = document.querySelector("textarea");
        if (!ta) return { ok: false, error: "未找到 Grid Architect 提示词输入框" };
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
        setter.call(ta, ${JSON.stringify(prompt)});
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.dispatchEvent(new Event("change", { bubbles: true }));

        const genBtn = Array.from(document.querySelectorAll("button")).find((b) => /^\\s*GENERATE\\s*$/i.test((b.innerText || "").trim()));
        if (!genBtn) return { ok: false, error: "未找到 GENERATE 按钮" };
        if (genBtn.disabled) return { ok: false, error: "GENERATE 按钮当前不可用" };
        genBtn.click();
        return { ok: true, ratioWanted: ${JSON.stringify(aspectRatio)} };
      })()`
    );
    if (!submitRes || !submitRes.found || !submitRes.value || !submitRes.value.ok) {
      throw new Error((submitRes && submitRes.value && submitRes.value.error) || "提交 Grid Architect 失败");
    }

    // 4. 轮询等待多格图集拆出完成
    const deadline = Date.now() + timeoutSeconds * 1000;
    let readyImgs = null;

    while (Date.now() < deadline) {
      if (tracker.lastRateLimitAt >= runStartAt) {
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: true,
          httpStatus: tracker.lastRateLimitCode,
          cooldownSeconds: 300,
          tabId: tab.id,
          error: `Grid Architect 触发 Flow 限流 (HTTP ${tracker.lastRateLimitCode})，已秒级熔断！`,
        });
        return;
      }
      await swSleep(3000);
      const poll = await evalFlowToolApp(
        tab.id,
        `(() => {
          const seen = new Set();
          const items = [];
          for (const im of document.querySelectorAll("img")) {
            const src = im.currentSrc || im.src || "";
            if (!src.startsWith("data:image/") || (im.naturalWidth || 0) < 200) continue;
            const sig = src.length + "_" + src.slice(-80);
            if (seen.has(sig)) continue;
            seen.add(sig);
            items.push({ key: sig, nw: im.naturalWidth, nh: im.naturalHeight, len: src.length });
          }
          const hasDownload = Array.from(document.querySelectorAll("button")).some((b) => /DOWNLOAD FULL GRID/i.test(b.innerText || ""));
          const hasEnhance = Array.from(document.querySelectorAll("button")).some((b) => /ENHANCE ALL TO 1K/i.test(b.innerText || "") && !b.disabled);
          const bt = (document.body.innerText || "").trim().replace(/\\s+/g, " ");
          const isErr = /rate limit|too many requests|quota|out of credits|failed to generate|限流|额度/i.test(bt);
          return { items, hasDownload, hasEnhance, isErr, bt: bt.slice(0, 260) };
        })()`
      ).catch(() => null);

      const pv = poll && poll.found ? poll.value : null;
      if (!pv) continue;
      if (pv.isErr) {
        const isRl = /rate limit|too many requests|quota|credits|限流|额度/i.test(pv.bt || "");
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: isRl,
          cooldownSeconds: isRl ? 300 : 0,
          tabId: tab.id,
          error: `Grid Architect 生成异常: ${pv.bt}`,
        });
        return;
      }

      const freshItems = (pv.items || []).filter((x) => !baselineSrcSet.has(x.key));
      if (freshItems.length >= 2 && pv.hasDownload) {
        readyImgs = freshItems;
        // 5. 若要求 enhanceTo1k，则自动点击 ENHANCE ALL TO 1K 并等待画质提升到 >= 900px
        if (enhanceTo1k && pv.hasEnhance) {
          emitProgress(reqId, `Grid Architect 已生成 ${freshItems.length} 格，正在一键 ENHANCE ALL TO 1K 超分增强...`);
          await evalFlowToolApp(
            tab.id,
            `(() => {
              const btn = Array.from(document.querySelectorAll("button")).find((b) => /ENHANCE ALL TO 1K/i.test(b.innerText || "") && !b.disabled);
              if (btn) btn.click();
              return Boolean(btn);
            })()`
          );
          const enhEnd = Math.min(deadline, Date.now() + 90000);
          while (Date.now() < enhEnd) {
            await swSleep(3500);
            const ep = await evalFlowToolApp(
              tab.id,
              `(() => {
                const ws = Array.from(document.querySelectorAll("img"))
                  .filter((im) => (im.currentSrc || im.src || "").startsWith("data:image/") && im.naturalWidth >= 200)
                  .map((im) => Math.max(im.naturalWidth, im.naturalHeight));
                const maxDim = ws.length ? Math.max(...ws) : 0;
                const minDim = ws.length ? Math.min(...ws) : 0;
                return { count: ws.length, minDim, maxDim };
              })()`
            ).catch(() => null);
            if (ep && ep.found && ep.value && ep.value.minDim >= 900) break;
          }
        }
        break;
      }
    }

    if (!readyImgs) {
      throw new Error(`等待 Grid Architect 出图超时（>${timeoutSeconds}s）`);
    }

    // 6. 一次性提取全部去重独立单格图
    const dumped = await evalFlowToolApp(
      tab.id,
      `(() => {
        const seen = new Set();
        const shots = [];
        for (const im of document.querySelectorAll("img")) {
          const src = im.currentSrc || im.src || "";
          if (!src.startsWith("data:image/") || (im.naturalWidth || 0) < 200) continue;
          const sig = src.length + "_" + src.slice(-80);
          if (seen.has(sig)) continue;
          seen.add(sig);
          shots.push({
            index: shots.length + 1,
            name: "shot_" + (shots.length + 1),
            sig,
            width: im.naturalWidth,
            height: im.naturalHeight,
            base64: src.includes(",") ? src.split(",", 2)[1] : src,
          });
        }
        return shots;
      })()`
    );
    const allShots = (dumped && dumped.found && Array.isArray(dumped.value)) ? dumped.value : [];
    const freshShots = allShots.filter((s) => !baselineSrcSet.has(s.sig));
    const finalShots = freshShots.length > 0 ? freshShots : allShots;
    if (!finalShots.length) {
      throw new Error("Grid Architect 未提取到有效单格图");
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Grid Architect 完成！共提取 ${finalShots.length} 格单图（耗时 ${elapsedSeconds}s）`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      toolUrl: toolUrlMap.grid_architect || null,
      shots: finalShots,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Grid Architect 异常: ${err.message}`);
    safeSend({ type: "result", requestId: reqId, ok: false, tabId: tab ? tab.id : null, error: err.message || String(err) });
  } finally {
    if (tab && typeof tab.id === "number") busyTabIds.delete(tab.id);
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

/**
 * 工具 2：Sticker Maker（原生透明底贴纸/徽章/道具图标生成器，支持文生 & 图转）
 */
async function handleStickerMaker(msg) {
  const reqId = msg.requestId;
  const startedAt = Date.now();
  const prompt = String(msg.prompt || "").trim();
  const imagePath = String(msg.imagePath || "").trim();
  const style = String(msg.style || "no_style").trim().toLowerCase();
  const material = String(msg.material || "flat").trim().toLowerCase();
  const border = msg.border !== false;
  const timeoutSeconds = Math.max(45, Math.min(Number(msg.timeoutSeconds) || 160, 480));

  if (!prompt && !imagePath) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "Sticker Maker 至少需要传入 prompt 或 image_path 之一" });
    return;
  }

  activeTaskCount += 1;
  refreshBadge();
  let tab = null;

  try {
    tab = await ensureFlowToolTab(reqId, "sticker_maker", "Sticker Maker", "Sticker Maker|Die-cut vinyl|Print material|Import Images");
    busyTabIds.add(tab.id);
    const tracker = getTabApiTracker(tab.id);
    const runStartAt = Date.now();

    // 若复用的 Sticker Maker 页面已有旧贴纸或弹窗残留，直接刷新回到 100% 干净空白页，绝不误抓旧贴纸！
    const oldCheck = await evalFlowToolApp(
      tab.id,
      `(() => ({ canvasCount: document.querySelectorAll("canvas").length, hasManage: /layers\\s*Manage/i.test(document.body.innerText || "") }))()`
    );
    if (oldCheck && oldCheck.found && oldCheck.value && (oldCheck.value.canvasCount > 0 || oldCheck.value.hasManage)) {
      emitProgress(reqId, `Sticker Maker (#${tab.id}) 检测到旧贴纸残留，刷新清空...`);
      await chrome.tabs.reload(tab.id);
      await waitForTabComplete(tab.id);
      for (let i = 0; i < 16; i++) {
        await swSleep(1200);
        const st = await evalFlowToolApp(tab.id, `(() => /Sticker Maker|Import Images/i.test(document.body.innerText || ""))()`).catch(() => null);
        if (st && st.found && st.value) break;
      }
    }

    const beforeSig = "";

    const styleLabels = {
      no_style: "No style",
      die_cut_vinyl: "Die-cut vinyl",
      risograph: "Risograph",
      woven_patch: "Woven patch",
      polymer_clay: "Polymer clay",
      emblem: "Emblem",
    };
    const matLabels = {
      flat: "Flat",
      glossy: "Glossy",
      matte: "Matte",
      puffy_3d: "Puffy 3D",
      holographic: "Holographic",
      gold_foil: "Gold foil",
      chrome_foil: "Chrome foil",
      glitter: "Glitter",
    };
    const targetStyleText = styleLabels[style] || "No style";
    const targetMatText = matLabels[material] || "Flat";

    if (imagePath) {
      // 图转贴纸模式（Photo）
      await evalFlowToolApp(
        tab.id,
        `(() => {
          const b = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*Photo\\s*$/i.test((x.innerText || "").trim()));
          if (b) b.click();
          return true;
        })()`
      );
      await swSleep(500);
      await uploadLocalImageViaFlowMediaModal(
        tab.id,
        reqId,
        async () => {
          await evalFlowToolApp(
            tab.id,
            `(() => {
              const b = Array.from(document.querySelectorAll("button")).find((x) => /Import Images/i.test(x.innerText || ""));
              if (b) b.click();
              return Boolean(b);
            })()`
          );
        },
        imagePath
      );
      await swSleep(2500);
      // 选风格/可选修改提示词/点 Apply
      await evalFlowToolApp(
        tab.id,
        `(() => {
          const sBtn = Array.from(document.querySelectorAll("button")).find((x) => (x.innerText || "").includes(${JSON.stringify(targetStyleText)}));
          if (sBtn) sBtn.click();
          if (${JSON.stringify(Boolean(prompt))}) {
            const ta = document.querySelector("textarea");
            if (ta) {
              const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
              setter.call(ta, ${JSON.stringify(prompt)});
              ta.dispatchEvent(new Event("input", { bubbles: true }));
              ta.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
          if (${JSON.stringify(style !== "no_style" || Boolean(prompt))}) {
            const applyBtn = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*Apply\\s*$/i.test((x.innerText || "").trim()) && !x.disabled);
            if (applyBtn) applyBtn.click();
          }
          return true;
        })()`
      );
    } else {
      // 文生贴纸模式（Prompt）
      emitProgress(reqId, `Sticker Maker (#${tab.id}) 提交透明底贴纸生成（风格=${targetStyleText}, 材质=${targetMatText}）...`);
      await evalFlowToolApp(
        tab.id,
        `(() => {
          const b = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*Prompt\\s*$/i.test((x.innerText || "").trim()));
          if (b) b.click();
          return true;
        })()`
      );
      await swSleep(600);
      const sub = await evalFlowToolApp(
        tab.id,
        `(() => {
          const sBtn = Array.from(document.querySelectorAll("button")).find((x) => (x.innerText || "").includes(${JSON.stringify(targetStyleText)}));
          if (sBtn) sBtn.click();
          const ta = document.querySelector("textarea");
          if (!ta) return { ok: false, error: "未找到 Sticker Maker Prompt 输入框" };
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(ta, ${JSON.stringify(prompt)});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.dispatchEvent(new Event("change", { bubbles: true }));
          const genBtn = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*(Generate|Create)\\s*$/i.test((x.innerText || "").trim()) && !x.disabled);
          if (!genBtn) return { ok: false, error: "未找到 Sticker Maker Generate 按钮" };
          genBtn.click();
          return { ok: true };
        })()`
      );
      if (!sub || !sub.found || !sub.value || !sub.value.ok) {
        throw new Error((sub && sub.value && sub.value.error) || "提交 Sticker Maker 失败");
      }
    }

    // 轮询等待新贴纸渲染到主 <canvas>
    const deadline = Date.now() + timeoutSeconds * 1000;
    let ready = false;
    while (Date.now() < deadline) {
      if (tracker.lastRateLimitAt >= runStartAt) {
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: true,
          httpStatus: tracker.lastRateLimitCode,
          cooldownSeconds: 300,
          tabId: tab.id,
          error: `Sticker Maker 触发 Flow 限流 (HTTP ${tracker.lastRateLimitCode})，已秒级熔断！`,
        });
        return;
      }
      await swSleep(2500);
      const st = await evalFlowToolApp(
        tab.id,
        `(() => {
          const cs = Array.from(document.querySelectorAll("canvas")).sort((a, b) => b.width * b.height - a.width * a.height);
          let sig = "", w = 0, h = 0;
          if (cs.length && cs[0].width >= 150 && cs[0].height >= 150) {
            w = cs[0].width; h = cs[0].height;
            try {
              const u = cs[0].toDataURL("image/png");
              sig = u.length + "_" + u.slice(0, 80) + "_" + u.slice(-40);
            } catch (_) {}
          }
          const bt = (document.body.innerText || "").trim().replace(/\\s+/g, " ");
          const working = /Preparing preview|Generating|Creating|Applying|Removing background|Uploading/i.test(bt);
          const isErr = /rate limit|too many requests|quota|out of credits|failed to|异常活动|unusual activity|限流|额度/i.test(bt);
          return { sig, w, h, working, isErr, bt: bt.slice(0, 220) };
        })()`
      ).catch(() => null);
      const sv = st && st.found ? st.value : null;
      if (!sv) continue;
      if (sv.isErr) {
        const isRl = /rate limit|too many requests|quota|credits|限流|额度/i.test(sv.bt || "");
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: isRl,
          cooldownSeconds: isRl ? 300 : 0,
          tabId: tab.id,
          error: `Sticker Maker 异常: ${sv.bt}`,
        });
        return;
      }
      if (sv.sig && sv.sig !== beforeSig && !sv.working) {
        ready = true;
        break;
      }
    }

    if (!ready) {
      throw new Error(`等待 Sticker Maker 生成超时（>${timeoutSeconds}s）`);
    }

    // 应用 Border 开关与 Print Material 质感设置后等 1.2s 重绘再导出透明 PNG！
    await evalFlowToolApp(
      tab.id,
      `(() => {
        const borderText = ${JSON.stringify(border ? "On" : "Off")};
        const bBtn = Array.from(document.querySelectorAll("button")).find((x) => (x.innerText || "").trim() === borderText);
        if (bBtn) bBtn.click();
        const mBtn = Array.from(document.querySelectorAll("button")).find(
          (x) => (x.getAttribute("aria-label") || "") === ("Material: " + ${JSON.stringify(targetMatText)}) || (x.innerText || "").trim() === ${JSON.stringify(targetMatText)}
        );
        if (mBtn) mBtn.click();
        return true;
      })()`
    );
    await swSleep(1200);

    const dump = await evalFlowToolApp(
      tab.id,
      `(() => {
        const cs = Array.from(document.querySelectorAll("canvas")).sort((a, b) => b.width * b.height - a.width * a.height);
        if (!cs.length) return null;
        const c = cs[0];
        const url = c.toDataURL("image/png");
        return {
          width: c.width,
          height: c.height,
          base64: url.includes(",") ? url.split(",", 2)[1] : url,
        };
      })()`
    );
    if (!dump || !dump.found || !dump.value || !dump.value.base64) {
      throw new Error("未能从 Sticker Maker 画布提取透明 PNG");
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Sticker Maker 完成！(${dump.value.width}x${dump.value.height}, 耗时 ${elapsedSeconds}s)`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      toolUrl: toolUrlMap.sticker_maker || null,
      image: dump.value,
      style: targetStyleText,
      material: targetMatText,
      border,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Sticker Maker 异常: ${err.message}`);
    safeSend({ type: "result", requestId: reqId, ok: false, tabId: tab ? tab.id : null, error: err.message || String(err) });
  } finally {
    if (tab && typeof tab.id === "number") busyTabIds.delete(tab.id);
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

/**
 * 工具 3：Parallax Poster（2D 场景/海报拆 2.5D 视差景深多层，支持传图拆层 & 文字直出分层）
 */
async function handleParallaxPoster(msg) {
  const reqId = msg.requestId;
  const startedAt = Date.now();
  const imagePath = String(msg.imagePath || "").trim();
  const prompt = String(msg.prompt || "").trim();
  const aspectRatio = String(msg.aspectRatio || "3:4").trim();
  const timeoutSeconds = Math.max(60, Math.min(Number(msg.timeoutSeconds) || 200, 480));

  if (!imagePath && !prompt) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "Parallax Poster 至少需要传入 image_path 或 prompt 之一" });
    return;
  }

  activeTaskCount += 1;
  refreshBadge();
  let tab = null;

  try {
    tab = await ensureFlowToolTab(reqId, "parallax_poster", "Parallax Poster", "Start a poster|Parallax Poster|2\\.5D depth|Layers ·");
    busyTabIds.add(tab.id);
    const tracker = getTabApiTracker(tab.id);
    const runStartAt = Date.now();

    // 若当前已在工作区（已加载旧海报）则 reload 回到干净的 Start a poster 界面
    const curState = await evalFlowToolApp(
      tab.id,
      `(() => ({ inWorkspace: /Layers ·/i.test(document.body.innerText || "") }))()`
    );
    if (curState && curState.found && curState.value && curState.value.inWorkspace) {
      emitProgress(reqId, `Parallax Poster (#${tab.id}) 已有旧项目，刷新回到初始页...`);
      await chrome.tabs.reload(tab.id);
      await waitForTabComplete(tab.id);
      for (let i = 0; i < 16; i++) {
        await swSleep(1200);
        const st = await evalFlowToolApp(tab.id, `(() => /Start a poster/i.test(document.body.innerText || ""))()`).catch(() => null);
        if (st && st.found && st.value) break;
      }
    }

    if (imagePath) {
      // 传图拆 2.5D 视差层
      emitProgress(reqId, `Parallax Poster (#${tab.id}) 上传本地图片并拆 2.5D 景深层...`);
      await uploadLocalImageViaFlowMediaModal(
        tab.id,
        reqId,
        async () => {
          await evalFlowToolApp(
            tab.id,
            `(() => {
              const b = Array.from(document.querySelectorAll("button")).find((x) => /Import Image/i.test(x.innerText || ""));
              if (b) b.click();
              return Boolean(b);
            })()`
          );
        },
        imagePath
      );
    } else {
      // 文字直出 2.5D 分层海报
      emitProgress(reqId, `Parallax Poster (#${tab.id}) 文字生成并自动拆 2.5D 视差层 (${aspectRatio})...`);
      await evalFlowToolApp(
        tab.id,
        `(() => {
          const b = Array.from(document.querySelectorAll("button")).find((x) => /Generate/i.test(x.innerText || ""));
          if (b) b.click();
          return Boolean(b);
        })()`
      );
      await swSleep(800);
      const sub = await evalFlowToolApp(
        tab.id,
        `(() => {
          const rBtn = Array.from(document.querySelectorAll("button")).find((x) => (x.innerText || "").trim() === ${JSON.stringify(aspectRatio)});
          if (rBtn) rBtn.click();
          const ta = document.querySelector("textarea");
          if (!ta) return { ok: false, error: "未找到 Parallax Poster 描述框" };
          const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
          setter.call(ta, ${JSON.stringify(prompt)});
          ta.dispatchEvent(new Event("input", { bubbles: true }));
          ta.dispatchEvent(new Event("change", { bubbles: true }));
          const gBtn = Array.from(document.querySelectorAll("button")).find((x) => /auto_awesome\\s*Generate|^\\s*Generate\\s*$/i.test((x.innerText || "").trim()) && !x.disabled);
          if (!gBtn) return { ok: false, error: "未找到 Parallax Poster Generate 提交按钮" };
          gBtn.click();
          return { ok: true };
        })()`
      );
      if (!sub || !sub.found || !sub.value || !sub.value.ok) {
        throw new Error((sub && sub.value && sub.value.error) || "提交 Parallax Poster 失败");
      }
    }

    // 轮询等待进入工作区并拆完所有 Layers · N（文生模式生成预览后自动点击 "Use poster" 进入拆层！）
    const deadline = Date.now() + timeoutSeconds * 1000;
    let ready = false;
    let clickedUsePoster = false;
    while (Date.now() < deadline) {
      if (tracker.lastRateLimitAt >= runStartAt) {
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: true,
          httpStatus: tracker.lastRateLimitCode,
          cooldownSeconds: 300,
          tabId: tab.id,
          error: `Parallax Poster 触发 Flow 限流 (HTTP ${tracker.lastRateLimitCode})，已秒级熔断！`,
        });
        return;
      }
      await swSleep(3000);
      const st = await evalFlowToolApp(
        tab.id,
        `(() => {
          const bt = (document.body.innerText || "").trim().replace(/\\s+/g, " ");
          const useBtn = Array.from(document.querySelectorAll("button")).find(
            (b) => /^\\s*Use poster\\s*$/i.test((b.innerText || "").trim()) && !b.disabled
          );
          if (useBtn && !${JSON.stringify(clickedUsePoster)}) {
            useBtn.click();
            return { clickedUsePosterNow: true, expected: 0, uniqueImgs: 0, working: true, isErr: false, bt: bt.slice(0, 220) };
          }
          const m = bt.match(/Layers\\s*·\\s*(\\d+)/i);
          const expected = m ? parseInt(m[1], 10) : 0;
          const seen = new Set();
          let uniqueImgs = 0;
          for (const im of document.querySelectorAll("img")) {
            const s = im.currentSrc || im.src || "";
            if (!s.startsWith("data:image/") || (im.naturalWidth || 0) < 60) continue;
            const k = s.length + "_" + s.slice(-60);
            if (!seen.has(k)) { seen.add(k); uniqueImgs++; }
          }
          const working = /Generating|Splitting|Extracting|Analyzing|Uploading|Preparing/i.test(bt.slice(0, 260));
          const isErr = /rate limit|too many requests|quota|out of credits|something went wrong|异常活动|unusual activity|限流|额度/i.test(bt);
          return { clickedUsePosterNow: false, expected, uniqueImgs, working, isErr, bt: bt.slice(0, 260) };
        })()`
      ).catch(() => null);

      const sv = st && st.found ? st.value : null;
      if (!sv) continue;
      if (sv.clickedUsePosterNow) {
        clickedUsePoster = true;
        emitProgress(reqId, `Parallax Poster (#${tab.id}) 海报预览已生成，自动点击「Use poster」开始拆 2.5D 视差层...`);
        continue;
      }
      if (sv.isErr) {
        const isRl = /rate limit|too many requests|quota|credits|限流|额度/i.test(sv.bt || "");
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: isRl,
          cooldownSeconds: isRl ? 300 : 0,
          tabId: tab.id,
          error: `Parallax Poster 异常: ${sv.bt}`,
        });
        return;
      }
      if (sv.expected >= 2 && sv.uniqueImgs >= sv.expected && !sv.working) {
        ready = true;
        break;
      }
    }

    if (!ready) {
      throw new Error(`等待 Parallax Poster 拆层超时（>${timeoutSeconds}s）`);
    }

    // 一次性提取全部超清视差层 + 语义名称 + 精确 Z 深度值
    const dump = await evalFlowToolApp(
      tab.id,
      `(() => {
        // 读取 Z 深度滑块 aria-label："Background: Z 864. Drag or use the arrow keys."
        const zList = [];
        for (const b of document.querySelectorAll("button[aria-label]")) {
          const aria = b.getAttribute("aria-label") || "";
          const m = aria.match(/^(.+?):\\s*Z\\s*(-?\\d+(?:\\.\\d+)?)/i);
          if (m) {
            const idxNum = parseInt((b.innerText || "").trim(), 10);
            zList.push({ orderNum: isNaN(idxNum) ? zList.length + 1 : idxNum, name: m[1].trim(), zDepth: parseFloat(m[2]) });
          }
        }
        zList.sort((a, b) => a.orderNum - b.orderNum);

        const seen = new Set();
        const rawImgs = [];
        for (const im of document.querySelectorAll("img")) {
          const s = im.currentSrc || im.src || "";
          if (!s.startsWith("data:image/") || (im.naturalWidth || 0) < 40) continue;
          const k = s.slice(0, 100) + "_" + s.length;
          if (seen.has(k)) continue;
          seen.add(k);
          rawImgs.push({
            width: im.naturalWidth,
            height: im.naturalHeight,
            base64: s.includes(",") ? s.split(",", 2)[1] : s,
          });
        }

        const layers = rawImgs.map((im, i) => {
          const meta = zList[i] || { name: "Layer_" + (i + 1), zDepth: i * 100 };
          return {
            index: i,
            name: meta.name,
            zDepth: meta.zDepth,
            width: im.width,
            height: im.height,
            base64: im.base64,
          };
        });
        // 按 Z 深度从远到近（大 Z = 背景在底，Z=0 = 最前景）排序方便引擎叠放
        layers.sort((a, b) => (b.zDepth || 0) - (a.zDepth || 0));
        return layers;
      })()`
    );

    const layers = (dump && dump.found && Array.isArray(dump.value)) ? dump.value : [];
    if (!layers.length) {
      throw new Error("Parallax Poster 未能提取到有效 2.5D 图层");
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Parallax Poster 完成！提取 ${layers.length} 个 2.5D 视差层（耗时 ${elapsedSeconds}s）`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      toolUrl: toolUrlMap.parallax_poster || null,
      layers,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Parallax Poster 异常: ${err.message}`);
    safeSend({ type: "result", requestId: reqId, ok: false, tabId: tab ? tab.id : null, error: err.message || String(err) });
  } finally {
    if (tab && typeof tab.id === "number") busyTabIds.delete(tab.id);
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}

/**
 * 工具 4：Mask Magic（语义分割 SMART 点选 / 局部精准重绘，Nano Banana Pro 自动升级 Nano Banana 3）
 */
async function handleMaskMagic(msg) {
  const reqId = msg.requestId;
  const startedAt = Date.now();
  const imagePath = String(msg.imagePath || "").trim();
  const prompt = String(msg.prompt || "").trim();
  const selectPoints = Array.isArray(msg.selectPoints) && msg.selectPoints.length ? msg.selectPoints : [[0.5, 0.5]];
  const timeoutSeconds = Math.max(45, Math.min(Number(msg.timeoutSeconds) || 160, 480));

  if (!imagePath || !prompt) {
    safeSend({ type: "result", requestId: reqId, ok: false, error: "Mask Magic 必须同时传入 image_path 和 prompt" });
    return;
  }

  activeTaskCount += 1;
  refreshBadge();
  let tab = null;

  try {
    tab = await ensureFlowToolTab(reqId, "mask_magic", "Mask Magic", "MASK|OPEN GALLERY|SMART|CLR MASK|AI ENGINE");
    busyTabIds.add(tab.id);
    const tracker = getTabApiTracker(tab.id);
    const runStartAt = Date.now();

    // 1. 若已有旧图则点 NEW IMAGE 回到初始页
    const hasCanvas = await evalFlowToolApp(
      tab.id,
      `(() => document.querySelectorAll("canvas").length > 0)()`
    );
    if (hasCanvas && hasCanvas.found && hasCanvas.value) {
      await evalFlowToolApp(
        tab.id,
        `(() => {
          const b = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*NEW IMAGE\\s*$/i.test((x.innerText || "").trim()));
          if (b) b.click();
          return Boolean(b);
        })()`
      );
      await swSleep(1000);
    }

    // 2. 通过 Flow 媒体弹窗上传本地图片
    await uploadLocalImageViaFlowMediaModal(
      tab.id,
      reqId,
      async () => {
        await evalFlowToolApp(
          tab.id,
          `(() => {
            const b = Array.from(document.querySelectorAll("button")).find((x) => /OPEN GALLERY|NEW IMAGE/i.test(x.innerText || ""));
            if (b) b.click();
            return Boolean(b);
          })()`
        );
      },
      imagePath
    );

    // 3. 等待图片加载进画布
    let canvasInfo = null;
    for (let i = 0; i < 20; i++) {
      await swSleep(800);
      const c = await evalFlowToolApp(
        tab.id,
        `(() => {
          const cs = Array.from(document.querySelectorAll("canvas"));
          if (!cs.length) return null;
          const r = cs[0].getBoundingClientRect();
          if (r.width < 50 || r.height < 50) return null;
          return {
            cw: cs[0].width,
            ch: cs[0].height,
            rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
          };
        })()`
      ).catch(() => null);
      if (c && c.found && c.value) {
        canvasInfo = c.value;
        break;
      }
    }
    if (!canvasInfo) {
      throw new Error("图片上传后未能在 Mask Magic 画布中加载显示");
    }

    // 记录修改前画布签名
    const beforeCanvasRes = await evalFlowToolApp(
      tab.id,
      `(() => {
        const c = document.querySelector("canvas");
        if (!c) return "";
        const u = c.toDataURL("image/png");
        return u.length + "_" + u.slice(0, 80) + "_" + u.slice(-40);
      })()`
    );
    const beforeSig = (beforeCanvasRes && beforeCanvasRes.found && beforeCanvasRes.value) || "";

    // 4. 确保处于 SMART 模式，并按归一化坐标 selectPoints 点击画布选中目标物体
    await evalFlowToolApp(
      tab.id,
      `(() => {
        const b = Array.from(document.querySelectorAll("button")).find((x) => /^\\s*SMART\\s*$/i.test((x.innerText || "").trim()));
        if (b) b.click();
        return true;
      })()`
    );
    await swSleep(400);

    const ifrOffset = await getToolIframeOffset(tab.id);
    emitProgress(reqId, `Mask Magic (#${tab.id}) SMART 语义点选目标区域...`);

    // 若给定坐标恰好落在透明像素上，自动吸附到画布上最近的实心不透明物体像素，大幅提升 SMART 选区命中率！
    const snappedRes = await evalFlowToolApp(
      tab.id,
      `(() => {
        const c = document.querySelector("canvas");
        const pts = ${JSON.stringify(selectPoints)};
        if (!c || !c.width || !c.height) return pts;
        const ctx = c.getContext("2d");
        if (!ctx) return pts;
        const w = c.width, h = c.height;
        const imgData = ctx.getImageData(0, 0, w, h).data;
        const isOpaque = (px, py) => {
          const x = Math.max(0, Math.min(w - 1, Math.round(px)));
          const y = Math.max(0, Math.min(h - 1, Math.round(py)));
          return imgData[(y * w + x) * 4 + 3] > 25;
        };
        return pts.map((pt) => {
          const nx = Math.max(0.02, Math.min(0.98, Number(pt[0]) || 0.5));
          const ny = Math.max(0.02, Math.min(0.98, Number(pt[1]) || 0.5));
          const cx = nx * w, cy = ny * h;
          if (isOpaque(cx, cy)) return [nx, ny];
          let bestDist = Infinity, bx = nx, by = ny;
          const stepX = Math.max(4, Math.floor(w / 120));
          const stepY = Math.max(4, Math.floor(h / 120));
          for (let y = 0; y < h; y += stepY) {
            for (let x = 0; x < w; x += stepX) {
              if (imgData[(y * w + x) * 4 + 3] > 80) {
                const d = (x - cx) * (x - cx) + (y - cy) * (y - cy);
                if (d < bestDist) { bestDist = d; bx = x / w; by = y / h; }
              }
            }
          }
          return [Number(bx.toFixed(4)), Number(by.toFixed(4))];
        });
      })()`
    ).catch(() => null);
    const effectivePoints = (snappedRes && snappedRes.found && Array.isArray(snappedRes.value)) ? snappedRes.value : selectPoints;

    await withUnminimizedWindow(tab.id, async () => {
      await withBriefTabActivation(tab.id, async () => {
        for (const pt of effectivePoints) {
          const nx = Math.max(0.02, Math.min(0.98, Number(pt[0]) || 0.5));
          const ny = Math.max(0.02, Math.min(0.98, Number(pt[1]) || 0.5));
          const absX = Math.round(ifrOffset.x + canvasInfo.rect.x + canvasInfo.rect.w * nx);
          const absY = Math.round(ifrOffset.y + canvasInfo.rect.y + canvasInfo.rect.h * ny);
          await cdpTrustedClick(tab.id, absX, absY);
          await swSleep(2200);
        }
      });
    }, 25);

    // 5. 等待 ENTER COMMAND... 输入框出现，填写局部重绘指令并点 GO
    let submitted = false;
    for (let i = 0; i < 10; i++) {
      const sub = await evalFlowToolApp(
        tab.id,
        `(() => {
          const inp = document.querySelector('input[placeholder*="ENTER COMMAND"], input[type="text"], textarea');
          if (!inp || inp.getBoundingClientRect().width < 20) return { ok: false };
          const proto = inp.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
          setter.call(inp, ${JSON.stringify(prompt)});
          inp.dispatchEvent(new Event("input", { bubbles: true }));
          inp.dispatchEvent(new Event("change", { bubbles: true }));
          const goBtn = Array.from(document.querySelectorAll("button")).find((b) => /^\\s*GO\\s*$/i.test((b.innerText || "").trim()) && !b.disabled);
          if (!goBtn) return { ok: false, reason: "no_go_btn" };
          goBtn.click();
          return { ok: true };
        })()`
      ).catch(() => null);
      if (sub && sub.found && sub.value && sub.value.ok) {
        submitted = true;
        break;
      }
      await swSleep(800);
    }
    if (!submitted) {
      throw new Error("Mask Magic SMART 点选后未出现指令输入框或 GO 按钮（请调整 select_points 坐标到目标物体上）");
    }

    // 6. 轮询等待局部重绘完成（UNDO 变为可用 且 画布签名变化）
    emitProgress(reqId, `Mask Magic (#${tab.id}) 正在执行局部精准重绘...`);
    const deadline = Date.now() + timeoutSeconds * 1000;
    let done = false;
    while (Date.now() < deadline) {
      if (tracker.lastRateLimitAt >= runStartAt) {
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: true,
          httpStatus: tracker.lastRateLimitCode,
          cooldownSeconds: 300,
          tabId: tab.id,
          error: `Mask Magic 触发 Flow 限流 (HTTP ${tracker.lastRateLimitCode})，已秒级熔断！`,
        });
        return;
      }
      await swSleep(2500);
      const st = await evalFlowToolApp(
        tab.id,
        `(() => {
          const c = document.querySelector("canvas");
          let sig = "";
          if (c) {
            try { const u = c.toDataURL("image/png"); sig = u.length + "_" + u.slice(0, 80) + "_" + u.slice(-40); } catch (_) {}
          }
          const undoBtn = Array.from(document.querySelectorAll("button")).find((b) => /^\\s*UNDO\\s*$/i.test((b.innerText || "").trim()));
          const undoEnabled = Boolean(undoBtn && !undoBtn.disabled);
          const bt = (document.body.innerText || "").trim().replace(/\\s+/g, " ");
          const isReady = /READY TO EDIT/i.test(bt);
          const isErr = /rate limit|too many requests|quota|out of credits|failed|error/i.test(bt);
          return { sig, undoEnabled, isReady, isErr, bt: bt.slice(0, 220) };
        })()`
      ).catch(() => null);
      const sv = st && st.found ? st.value : null;
      if (!sv) continue;
      if (sv.isErr && !sv.isReady) {
        const isRl = /rate limit|too many requests|quota|credits/i.test(sv.bt || "");
        await deliverResult({
          type: "result",
          requestId: reqId,
          ok: false,
          rateLimited: isRl,
          cooldownSeconds: isRl ? 300 : 0,
          tabId: tab.id,
          error: `Mask Magic 执行异常: ${sv.bt}`,
        });
        return;
      }
      if (sv.undoEnabled && sv.isReady && sv.sig && sv.sig !== beforeSig) {
        done = true;
        break;
      }
    }

    if (!done) {
      throw new Error(`等待 Mask Magic 局部重绘超时（>${timeoutSeconds}s）`);
    }

    const dump = await evalFlowToolApp(
      tab.id,
      `(() => {
        const c = document.querySelector("canvas");
        if (!c) return null;
        const url = c.toDataURL("image/png");
        return {
          width: c.width,
          height: c.height,
          base64: url.includes(",") ? url.split(",", 2)[1] : url,
        };
      })()`
    );
    if (!dump || !dump.found || !dump.value || !dump.value.base64) {
      throw new Error("未能从 Mask Magic 主画布提取重绘后图像");
    }

    const elapsedSeconds = Number(((Date.now() - startedAt) / 1000).toFixed(1));
    pushLog(`Mask Magic 完成！(${dump.value.width}x${dump.value.height}, 耗时 ${elapsedSeconds}s)`);
    await deliverResult({
      type: "result",
      requestId: reqId,
      ok: true,
      tabId: tab.id,
      toolUrl: toolUrlMap.mask_magic || null,
      image: dump.value,
      selectPoints,
      elapsedSeconds,
    });
  } catch (err) {
    pushLog(`Mask Magic 异常: ${err.message}`);
    safeSend({ type: "result", requestId: reqId, ok: false, tabId: tab ? tab.id : null, error: err.message || String(err) });
  } finally {
    if (tab && typeof tab.id === "number") busyTabIds.delete(tab.id);
    activeTaskCount = Math.max(0, activeTaskCount - 1);
    refreshBadge();
    void pruneIdleManagedTabs(MAX_OPEN_MANAGED_TABS, false);
  }
}
