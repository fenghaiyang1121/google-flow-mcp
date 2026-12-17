// Google Flow Bridge - Content Script v1.0.6 (https://flow.google.com/* & https://labs.google/*)
// 纯原子 DOM 指令（零长轮询），兼容 Flow 首页 Create Image 表单与项目画布续写/垫图/图层探索

(() => {
  const CONTENT_VER = "1.0.9";
  if (window.__GOOGLE_FLOW_CONTENT_VER__ === CONTENT_VER) {
    return;
  }
  if (window.__GOOGLE_FLOW_MSG_LISTENER__) {
    try {
      chrome.runtime.onMessage.removeListener(window.__GOOGLE_FLOW_MSG_LISTENER__);
    } catch (_) {}
  }
  if (window.__GOOGLE_FLOW_KEEPALIVE_TIMER__) {
    clearInterval(window.__GOOGLE_FLOW_KEEPALIVE_TIMER__);
  }
  window.__GOOGLE_FLOW_CONTENT_VER__ = CONTENT_VER;

  window.__GOOGLE_FLOW_KEEPALIVE_TIMER__ = setInterval(() => {
    try {
      chrome.runtime.sendMessage({ type: "keepalive" }, () => {
        void chrome.runtime.lastError;
      });
    } catch (_) {}
  }, 22000);

  function isVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function clickButtonProperly(btn) {
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const evInit = { bubbles: true, cancelable: true, view: window, clientX: cx, clientY: cy, button: 0 };
    btn.dispatchEvent(new PointerEvent("pointerdown", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    btn.dispatchEvent(new MouseEvent("mousedown", evInit));
    btn.dispatchEvent(new PointerEvent("pointerup", { ...evInit, pointerId: 1, pointerType: "mouse", isPrimary: true }));
    btn.dispatchEvent(new MouseEvent("mouseup", evInit));
    btn.click();
  }

  function findPromptInput() {
    const selectors = [
      'div[role="textbox"][aria-label="描述您想要的视频"]',
      'div[role="textbox"][aria-label="描述您想要的图片"]',
      'div[role="textbox"][aria-label*="视频"]',
      'div[role="textbox"][aria-label*="video" i]',
      'div[role="textbox"][aria-label="接下来做什么？"]',
      'div[role="textbox"][aria-label*="描述您的目标"]',
      'div[role="textbox"][contenteditable="true"]',
      'textarea[placeholder]',
      'textarea',
      '[data-slate-editor="true"][contenteditable="true"]',
      '[contenteditable="true"]',
    ];
    for (const sel of selectors) {
      const nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible);
      // 兼容项目画布底部输入框 (height=20px)，仅排除顶部项目标题小 input
      const valid = nodes.filter((el) => {
        if (el.tagName === "INPUT" && /可编辑文本|title|project name/i.test(el.getAttribute("aria-label") || "")) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width >= 120 && r.height >= 14;
      });
      if (valid.length > 0) {
        valid.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width);
        return valid[0];
      }
    }
    return null;
  }

  function getPromptInputText(inputEl) {
    if (!inputEl) return "";
    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      return (inputEl.value || "").trim();
    }
    return (inputEl.innerText || inputEl.textContent || "").replace(/\u200B/g, "").trim();
  }

  function dismissWelcomeBannersSync() {
    const btns = Array.from(document.querySelectorAll("button")).filter(isVisible);
    for (const b of btns) {
      const t = (b.innerText || "").trim();
      if (/^(ok,?\s*got it|got it|知道了|好的)$/i.test(t)) {
        try {
          b.click();
        } catch (_) {}
      }
    }
  }

  function findUploadRefButton() {
    const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
    // 优先匹配 Create Image 表单内的“添加参考图片”按钮，其次匹配通用“上传”(+)按钮
    for (const b of btns) {
      const lbl = `${b.innerText || ""} ${b.getAttribute("aria-label") || ""}`.trim();
      if (/(添加参考图片|添加起始帧|添加首帧|add reference|reference image|optional image|start frame|first frame|upload image|选择图片)/i.test(lbl)) {
        return b;
      }
    }
    for (const b of btns) {
      const aria = (b.getAttribute("aria-label") || "").trim();
      if (/^(上传|upload|添加图片|add image|在提示框中添加素材|add media|添加媒体)$/i.test(aria)) {
        return b;
      }
    }
    return null;
  }

  function getElementCenterRect(el) {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return {
      x: Math.round(r.left),
      y: Math.round(r.top),
      w: Math.round(r.width),
      h: Math.round(r.height),
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
    };
  }

  function findCreateImageCard() {
    const candidates = Array.from(document.querySelectorAll('button, a[role="button"]')).filter(isVisible);
    for (const el of candidates) {
      const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (/^(create image|make an image|生成图片|制作图片|创建图片)(?:\s|$)/i.test(txt) && txt.length < 140) {
        return el;
      }
    }
    return null;
  }

  function findCreateVideoCard(preferAnimate = false) {
    const candidates = Array.from(document.querySelectorAll('button, a[role="button"]')).filter(isVisible);
    const animatePattern = /^(让图片动起来|animate image|bring a still image)/i;
    const videoPattern = /^(create video|生成视频|制作视频|turn your idea or image into a video)/i;
    if (preferAnimate) {
      for (const el of candidates) {
        const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
        if (animatePattern.test(txt) && txt.length < 140) return el;
      }
    }
    for (const el of candidates) {
      const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (videoPattern.test(txt) && txt.length < 140) return el;
    }
    for (const el of candidates) {
      const txt = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (animatePattern.test(txt) && txt.length < 140) return el;
    }
    return null;
  }

  function collectAllVideoSources() {
    const results = [];
    const seen = new Set();
    const scanRoot = (root) => {
      if (!root || !root.querySelectorAll) return;
      for (const v of root.querySelectorAll("video")) {
        const sources = [];
        if (v.currentSrc) sources.push(v.currentSrc);
        if (v.src) sources.push(v.src);
        for (const s of v.querySelectorAll("source")) {
          if (s.src) sources.push(s.src);
        }
        const bestSrc = sources.find((u) => u && !u.startsWith("data:")) || "";
        if (!bestSrc || seen.has(bestSrc)) continue;
        seen.add(bestSrc);
        const r = v.getBoundingClientRect();
        results.push({
          src: bestSrc,
          width: v.videoWidth || Math.round(r.width) || 0,
          height: v.videoHeight || Math.round(r.height) || 0,
          duration: Number.isFinite(v.duration) ? Number(v.duration.toFixed(2)) : 0,
          readyState: v.readyState || 0,
          rectW: Math.round(r.width),
          rectH: Math.round(r.height),
        });
      }
      for (const el of root.querySelectorAll("*")) {
        if (el.shadowRoot) scanRoot(el.shadowRoot);
      }
    };
    scanRoot(document);
    return results;
  }

  function collectCandidateVideos(existingSrcSet) {
    return collectAllVideoSources().filter((v) => {
      if (existingSrcSet && existingSrcSet.has(v.src)) return false;
      if (/gstatic\.com\/aitestkitchen\/website\/flow\/(banners|icons)/i.test(v.src)) return false;
      const looksGenerated =
        /flow\.google\.com\/asb\/|storage\.googleapis\.com|googleusercontent\.com|blob:https:\/\/flow\.google\.com/i.test(v.src) ||
        v.width >= 320 ||
        v.rectW >= 240;
      return looksGenerated;
    });
  }

  async function readInlineVideoBase64(url) {
    if (!url || !url.startsWith("blob:")) return null;
    try {
      const resp = await fetch(url);
      if (!resp.ok) return null;
      const buf = await resp.arrayBuffer();
      if (!buf || buf.byteLength < 8192) return null;
      const bytes = new Uint8Array(buf);
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    } catch (_) {
      return null;
    }
  }

  function findNewProjectButton() {
    const candidates = Array.from(document.querySelectorAll('button, a[role="button"], a')).filter(isVisible);
    for (const el of candidates) {
      const label = `${el.innerText || ""} ${el.getAttribute("aria-label") || ""}`.trim();
      if (/^(new project|create project|\+?\s*new project|新建项目|创建项目|开始创作|get started)$/i.test(label)) {
        return el;
      }
      if (label.length <= 28 && /(new project|新建项目|create new)/i.test(label)) {
        return el;
      }
    }
    return null;
  }

  function findSubmitButton() {
    const inputEl = findPromptInput();
    const inputRect = inputEl ? inputEl.getBoundingClientRect() : null;
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);

    const isEnabledBtn = (btn) => {
      if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
      const st = window.getComputedStyle(btn);
      if (st.pointerEvents === "none") return false;
      return true;
    };

    // 1. 最优先精准命中 Flow 真实提交按钮：button[type="submit"] 或 aria-label="开始生成" / "Generate" / "Create"
    const directSelectors = [
      'button[type="submit"]',
      'button[aria-label="开始生成"]',
      'button[aria-label="生成"]',
      'button[aria-label="Generate"]',
      'button[aria-label="Create"]',
      'button[aria-label="Send"]',
      'button[aria-label="发送"]',
    ];
    for (const sel of directSelectors) {
      for (const btn of document.querySelectorAll(sel)) {
        if (isVisible(btn) && isEnabledBtn(btn)) return btn;
      }
    }

    const scored = [];
    for (const btn of allBtns) {
      if (!isEnabledBtn(btn)) continue;
      const label = `${btn.getAttribute("aria-label") || ""} ${btn.innerText || ""} ${btn.getAttribute("title") || ""}`.trim();
      const lower = label.toLowerCase();
      if (
        /(feedback|反馈|share|分享|download|下载|delete|删除|settings|设置|close|关闭|cancel|取消|sign out|logout|menu|菜单|查看全部|查看所有|see all|view all|快速操作|quick action|帮助|help)/i.test(
          lower
        )
      ) {
        continue;
      }
      const r = btn.getBoundingClientRect();
      // 严禁跨大距离误点卡片按钮：必须在输入框垂直 160px 范围内
      const nearInput = inputRect ? Math.abs(r.top - inputRect.top) < 160 && Math.abs(r.bottom - inputRect.bottom) < 160 : true;
      if (!nearInput) continue;

      let score = 0;
      if (/(开始生成|generate|create|send|submit|生成|发送|创作)/i.test(lower)) score += 12;
      const iconText = Array.from(btn.querySelectorAll("i, span, mat-icon, svg"))
        .map((n) => (n.textContent || "").trim().toLowerCase())
        .join(" ");
      if (/(arrow_forward|arrow_upward|send|spark|auto_awesome|east|north)/i.test(iconText)) score += 8;
      if (btn.type === "submit") score += 8;
      if (inputRect && r.left >= inputRect.left + inputRect.width * 0.5) score += 4;

      if (score >= 10) {
        scored.push({ btn, score, dist: inputRect ? Math.hypot(r.left - inputRect.right, r.top - inputRect.top) : 999 });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.dist - b.dist);
    return scored.length > 0 ? scored[0].btn : null;
  }

  function setPromptTextSync(text) {
    const inputEl = findPromptInput();
    if (!inputEl) return { ok: false, error: "no_input" };

    inputEl.focus();
    if (inputEl.tagName === "TEXTAREA" || inputEl.tagName === "INPUT") {
      // React 受控组件必须调用原型链原生 value setter，否则 React 内部状态不更新！
      const proto = inputEl.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) {
        desc.set.call(inputEl, text);
      } else {
        inputEl.value = text;
      }
      inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      inputEl.dispatchEvent(new Event("change", { bubbles: true }));
      return { ok: true, mode: "react_textarea", textLen: getPromptInputText(inputEl).length };
    }

    // contenteditable / Slate 编辑器
    try {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand("delete", false, null);
    } catch (_) {}

    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, text);
    } catch (_) {
      inserted = false;
    }

    if (!inserted || !getPromptInputText(inputEl)) {
      try {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        inputEl.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      } catch (_) {}
    }

    if (!getPromptInputText(inputEl)) {
      inputEl.textContent = text;
      inputEl.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }

    return { ok: true, mode: "contenteditable", textLen: getPromptInputText(inputEl).length };
  }

  function buildDataTransferFromRefs(referenceImages) {
    const dt = new DataTransfer();
    for (const ref of referenceImages) {
      const binaryStr = atob(ref.base64);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      const file = new File([bytes], ref.name || "reference.png", { type: ref.mimeType || "image/png" });
      dt.items.add(file);
    }
    return dt;
  }

  function uploadRefsSync(referenceImages, preferPaste = false) {
    const inputEl = findPromptInput();
    if (!preferPaste) {
      const allInputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const imageInputs = allInputs.filter((fi) => /(image\/|\*\/\*|^$)/i.test(fi.getAttribute("accept") || ""));
      const targets = imageInputs.length > 0 ? imageInputs : allInputs;
      if (targets.length > 0) {
        const fi = targets[0];
        const dt = buildDataTransferFromRefs(referenceImages);
        fi.files = dt.files;
        fi.dispatchEvent(new Event("input", { bubbles: true }));
        fi.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, channel: "file_input", fileInputCount: allInputs.length };
      }
    }
    if (inputEl) {
      inputEl.focus();
      const dt = buildDataTransferFromRefs(referenceImages);
      inputEl.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
      return { ok: true, channel: "paste" };
    }
    return { ok: false, error: "no_upload_target" };
  }

  function scanChatFailureSignals() {
    const raw = ((document.body && document.body.innerText) || "").replace(/\r\n/g, "\n");
    const quotaPatterns = [
      /0\s+images?\s+left\s+in\s+its\s+daily\s+(?:limit|quota)[^\n]{0,140}/gi,
      /(?:reached|exceeded|hit)\s+(?:your|its)?\s*daily\s+(?:limit|quota)[^\n]{0,140}/gi,
      /已达(?:到)?每日(?:上限|限额|配额)[^\n]{0,100}/g,
      /今日(?:剩余|可用)?\s*0\s*张[^\n]{0,80}/g,
    ];
    const policyPatterns = [
      /This result was blocked[^\n]{0,160}/gi,
      /本次生成不计费[^\n]{0,80}/g,
      /violates?\s+our\s+(?:content\s+)?(?:policies|guidelines)[^\n]{0,120}/gi,
      /因可能包含[^\n]{0,80}(?:被拦截|无法生成|被阻止)/g,
    ];
    const collect = (patterns) => {
      const hits = [];
      for (const re of patterns) {
        let m;
        while ((m = re.exec(raw)) !== null) {
          const s = (m[0] || "").trim();
          if (s) hits.push(s);
          if (hits.length >= 50) break;
        }
      }
      return hits;
    };
    const quotaMatches = collect(quotaPatterns);
    const policyMatches = collect(policyPatterns);
    return {
      quotaHits: quotaMatches.length,
      lastQuotaText: quotaMatches.length > 0 ? quotaMatches[quotaMatches.length - 1] : "",
      policyHits: policyMatches.length,
      lastPolicyText: policyMatches.length > 0 ? policyMatches[policyMatches.length - 1] : "",
    };
  }

  function detectStatusBanners(baselineQuotaHits = null, baselinePolicyHits = null) {
    const nodes = Array.from(
      document.querySelectorAll(
        '[role="alert"], [role="status"], [data-sonner-toast], .toast, .snackbar, mat-snack-bar-container, .mdc-snackbar, [class*="toast" i], [class*="error" i], [class*="alert" i]'
      )
    ).filter(isVisible);

    const texts = [];
    for (const n of nodes) {
      const t = (n.innerText || "").trim();
      if (t && t.length >= 4 && t.length <= 300) texts.push(t);
    }
    const unique = Array.from(new Set(texts));
    const joined = unique.join(" | ");

    let rateLimitText = "";
    let policyErrorText = "";
    if (
      /(too many requests|rate limit|limit reached|quota|0 images left|daily limit|try again later|high demand|busy|out of credits|insufficient credits|频率|限流|次数已达|积分不足|额度不足|稍后再试|请求过多)/i.test(
        joined
      )
    ) {
      rateLimitText = joined;
    } else if (
      /(policy|violat|unsafe|blocked|cannot generate|could not generate|something went wrong|failed to generate|本次生成不计费|违反|安全政策|无法生成|生成失败)/i.test(
        joined
      )
    ) {
      policyErrorText = joined;
    }

    // 增量检测对话正文中的新出现限额回复 / 审核拒图卡片（对比提交前基线，绝不误判历史旧记录）
    const chatSig = scanChatFailureSignals();
    if (!rateLimitText && baselineQuotaHits !== null && chatSig.quotaHits > baselineQuotaHits) {
      rateLimitText = chatSig.lastQuotaText;
    }
    if (!policyErrorText && baselinePolicyHits !== null && chatSig.policyHits > baselinePolicyHits) {
      policyErrorText = chatSig.lastPolicyText;
    }

    return {
      bannerTexts: unique,
      rateLimitText,
      policyErrorText,
      quotaHits: chatSig.quotaHits,
      policyHits: chatSig.policyHits,
    };
  }

  function normalizeImageBaseUrl(url) {
    if (!url) return "";
    // 去掉 Flow / Google 图片 URL 末尾的尺寸参数 (=s1600-rw / =w512 等)，精准识别同一张图片的不同缩略图版本！
    return String(url).replace(/=([sw]\d+[^/?#&]*)$/i, "");
  }

  function isGeneratingNow() {
    // 金标准 1：右下角提交按钮变成了「停止 / Stop」按钮
    const stopBtns = document.querySelectorAll(
      'button[aria-label="停止"], button[aria-label="Stop"], button[aria-label*="停止生成"], button[aria-label*="Stop generating"]'
    );
    for (const b of stopBtns) {
      if (isVisible(b) && !b.disabled) return true;
    }
    // 金标准 2：按钮文字为 stop 且位于底部输入栏
    for (const b of document.querySelectorAll('button[type="button"]')) {
      if (!isVisible(b)) continue;
      if ((b.innerText || "").trim().toLowerCase() === "stop" && /(停止|stop)/i.test(b.getAttribute("aria-label") || "")) {
        return true;
      }
    }
    return false;
  }

  function collectCandidateImages(existingSrcSet) {
    const existingBaseSet = new Set();
    for (const s of existingSrcSet) {
      existingBaseSet.add(normalizeImageBaseUrl(s));
    }

    const imgs = Array.from(document.querySelectorAll("img"));
    // 收集页面中所有参考图/素材图片的 base URL（Flow 会同时以 alt="素材图片" 和 alt="显示用户图片的图块" 展示同一张上传参考图！）
    const refBaseSet = new Set();
    for (const img of imgs) {
      if (!img.src) continue;
      const alt = (img.alt || "").toLowerCase();
      if (/(素材图片|参考图|reference|asset image|uploaded)/i.test(alt)) {
        refBaseSet.add(normalizeImageBaseUrl(img.src));
      }
    }

    const results = [];
    const seenBase = new Set();
    for (const img of imgs) {
      if (!img.src) continue;
      const base = normalizeImageBaseUrl(img.src);
      if (existingSrcSet.has(img.src) || existingBaseSet.has(base) || refBaseSet.has(base) || seenBase.has(base)) {
        continue;
      }
      if (!img.complete) continue;
      const nw = img.naturalWidth || 0;
      const nh = img.naturalHeight || 0;
      if (nw < 256 || nh < 256) continue;
      const cls = `${img.className || ""} ${img.alt || ""}`.toLowerCase();
      if (/(avatar|profile|favicon|logo|icon|素材图片|参考图|asset image)/i.test(cls)) continue;
      if (/gstatic\.com\/aitestkitchen\/website\/flow\//i.test(img.src)) continue;
      if (/=s(16|24|32|36|40|48|64|72|80|96)(-|$)/i.test(img.src)) continue;
      // 严禁把刚 paste 上去的本地 blob:/data: 参考图预览当成 Flow 生成结果！Flow 生成结果一律为远程 asb/googleusercontent URL
      if (img.src.startsWith("blob:") || img.src.startsWith("data:")) continue;
      seenBase.add(base);
      results.push(img);
    }
    return results;
  }

  async function readInlineImageBase64(url) {
    if (url.startsWith("data:image/")) {
      const idx = url.indexOf(",");
      return idx >= 0 ? url.slice(idx + 1) : url;
    }
    if (url.startsWith("blob:")) {
      const resp = await fetch(url);
      const blob = await resp.blob();
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => {
          const dataUrl = String(reader.result || "");
          const idx = dataUrl.indexOf(",");
          resolve(idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl);
        };
        reader.onerror = () => reject(new Error("读取 Flow blob 图失败"));
        reader.readAsDataURL(blob);
      });
    }
    return null;
  }

  function probeDom() {
    const input = findPromptInput();
    const submitBtn = findSubmitButton();
    const newProjBtn = findNewProjectButton();
    const banners = detectStatusBanners();

    const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], input[type="text"]'))
      .filter(isVisible)
      .slice(0, 10)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          placeholder: el.getAttribute("placeholder") || el.getAttribute("aria-placeholder") || "",
          ariaLabel: el.getAttribute("aria-label") || "",
          role: el.getAttribute("role") || "",
          textPreview: getPromptInputText(el).slice(0, 60),
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        };
      });

    const buttons = Array.from(document.querySelectorAll('button, [role="button"]'))
      .filter(isVisible)
      .slice(0, 35)
      .map((b) => {
        const r = b.getBoundingClientRect();
        return {
          text: (b.innerText || "").replace(/\s+/g, " ").trim().slice(0, 45),
          ariaLabel: b.getAttribute("aria-label") || "",
          disabled: Boolean(b.disabled || b.getAttribute("aria-disabled") === "true"),
          type: b.getAttribute("type") || "",
          dataTestId: b.getAttribute("data-testid") || b.getAttribute("data-test-id") || "",
          rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
        };
      });

    const fileInputs = Array.from(document.querySelectorAll('input[type="file"]')).map((fi, idx) => ({
      index: idx,
      accept: fi.getAttribute("accept") || "",
      multiple: Boolean(fi.multiple),
      id: fi.id || "",
    }));

    const largeImgs = Array.from(document.querySelectorAll("img"))
      .filter((i) => (i.naturalWidth || 0) >= 256)
      .slice(0, 12)
      .map((i) => ({
        srcPrefix: String(i.src || "").slice(0, 100),
        naturalSize: [i.naturalWidth || 0, i.naturalHeight || 0],
        alt: (i.alt || "").slice(0, 40),
      }));

    return {
      contentVersion: CONTENT_VER,
      url: location.href,
      title: document.title,
      needsLogin: location.hostname.includes("accounts.google.com"),
      foundPromptInput: Boolean(input),
      foundSubmitButton: Boolean(submitBtn),
      submitButtonSummary: submitBtn
        ? {
            text: (submitBtn.innerText || "").trim().slice(0, 40),
            ariaLabel: submitBtn.getAttribute("aria-label") || "",
            disabled: Boolean(submitBtn.disabled),
          }
        : null,
      foundNewProjectButton: Boolean(newProjBtn),
      newProjectButtonText: newProjBtn ? (newProjBtn.innerText || "").trim().slice(0, 40) : null,
      inputs,
      buttons,
      fileInputs,
      largeImgs,
      banners,
      isGeneratingNow: isGeneratingNow(),
    };
  }

  const msgListener = (message, _sender, sendResponse) => {
    if (!message || !message.type) return;
    try {
      if (message.type === "probe_dom") {
        sendResponse(probeDom());
        return;
      }

      if (message.type === "step_find_element_rect") {
        // 按文案或 CSS 选择器查找可见元素中心坐标，供 CDP 真点击探测图层拆分等新功能界面
        const textRegex = message.textRegex ? new RegExp(message.textRegex, "i") : null;
        const selector = message.selector || 'button, a, [role="button"], [role="menuitem"], [role="tab"], img';
        const nodes = Array.from(document.querySelectorAll(selector)).filter(isVisible);
        let hit = null;
        if (textRegex) {
          for (const el of nodes) {
            const lbl = `${el.innerText || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("alt") || ""}`
              .replace(/\s+/g, " ")
              .trim();
            if (textRegex.test(lbl)) {
              hit = el;
              break;
            }
          }
        } else if (nodes.length > 0) {
          const idx = Math.max(0, Math.min(Number(message.index) || 0, nodes.length - 1));
          hit = nodes[idx];
        }
        if (hit && typeof hit.scrollIntoView === "function") {
          try {
            hit.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          } catch (_) {
            try {
              hit.scrollIntoView(true);
            } catch (_) {}
          }
        }
        sendResponse({
          found: Boolean(hit),
          rect: getElementCenterRect(hit),
          matchedText: hit
            ? `${hit.innerText || ""} ${hit.getAttribute("aria-label") || ""} ${hit.getAttribute("alt") || ""}`
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, 80)
            : "",
        });
        return;
      }

      if (message.type === "step_check_ready") {
        dismissWelcomeBannersSync();
        const input = findPromptInput();
        const inputAria = input ? (input.getAttribute("aria-label") || "") : "";
        const isInCreateImageForm =
          /(描述您想要的图片|describe.*image)/i.test(inputAria) || Boolean(findUploadRefButton() && /(添加参考图片|reference image)/i.test((findUploadRefButton().innerText || "")));
        const isInCreateVideoForm =
          /(描述您想要的视频|describe.*video|动起来|animate|motion)/i.test(inputAria) ||
          /(制作视频|让图片动起来|create video|animate image)/i.test((document.title || ""));
        const newProj = findNewProjectButton();
        const createImgCard = findCreateImageCard();
        const createVidCard = findCreateVideoCard(Boolean(message.preferAnimate));
        sendResponse({
          ready: Boolean(input),
          isInCreateImageForm,
          isInCreateVideoForm,
          hasNewProjectButton: Boolean(newProj),
          hasCreateImageCard: Boolean(createImgCard),
          hasCreateVideoCard: Boolean(createVidCard),
          needsLogin: location.hostname.includes("accounts.google.com"),
          url: location.href,
        });
        return;
      }

      if (message.type === "step_get_submit_button_rect") {
        dismissWelcomeBannersSync();
        const btn = findSubmitButton();
        if (btn && typeof btn.scrollIntoView === "function") {
          try {
            btn.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          } catch (_) {}
        }
        const rect = getElementCenterRect(btn);
        sendResponse({
          found: Boolean(rect),
          rect,
          ariaLabel: btn ? btn.getAttribute("aria-label") || "" : "",
        });
        return;
      }

      if (message.type === "step_get_upload_button_rect") {
        dismissWelcomeBannersSync();
        const btn = findUploadRefButton();
        if (btn && typeof btn.scrollIntoView === "function") {
          try {
            btn.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
          } catch (_) {}
        }
        const rect = getElementCenterRect(btn);
        sendResponse({
          found: Boolean(rect),
          rect,
          label: btn ? `${btn.innerText || ""} ${btn.getAttribute("aria-label") || ""}`.trim().slice(0, 50) : "",
        });
        return;
      }

      if (message.type === "step_enter_image_mode") {
        dismissWelcomeBannersSync();
        const card = findCreateImageCard();
        if (card) {
          clickButtonProperly(card);
          sendResponse({ ok: true, clicked: true });
        } else {
          sendResponse({ ok: false, clicked: false });
        }
        return;
      }

      if (message.type === "step_enter_video_mode") {
        dismissWelcomeBannersSync();
        const card = findCreateVideoCard(Boolean(message.preferAnimate));
        if (card) {
          clickButtonProperly(card);
          sendResponse({ ok: true, clicked: true, label: (card.innerText || "").trim().slice(0, 50) });
        } else {
          sendResponse({ ok: false, clicked: false });
        }
        return;
      }

      if (message.type === "step_prepare_video_mode") {
        const btns = Array.from(document.querySelectorAll('button, [role="tab"], [role="button"]')).filter(isVisible);
        let switched = false;
        for (const b of btns) {
          const txt = (b.innerText || b.getAttribute("aria-label") || "").trim();
          if (/^(videos?|create videos?|视频|生成视频)$/i.test(txt)) {
            const active = b.getAttribute("aria-selected") === "true" || b.getAttribute("aria-pressed") === "true";
            if (!active) {
              clickButtonProperly(b);
              switched = true;
            }
            break;
          }
        }
        sendResponse({ ok: true, switched });
        return;
      }

      if (message.type === "step_baseline_videos") {
        const existingVideoSrcs = collectAllVideoSources().map((v) => v.src);
        sendResponse({ existingVideoSrcs });
        return;
      }

      if (message.type === "step_poll_video") {
        const existingSet = new Set(message.existingVideoSrcs || []);
        const vids = collectCandidateVideos(existingSet);
        const banners = detectStatusBanners();
        const input = findPromptInput();
        const inputCleared = Boolean(input && getPromptInputText(input).length === 0);
        sendResponse({
          generating: isGeneratingNow(),
          inputCleared,
          videoCount: vids.length,
          videos: vids,
          rateLimitText: banners.rateLimitText,
          policyErrorText: banners.policyErrorText,
          bannerTexts: banners.bannerTexts,
        });
        return;
      }

      if (message.type === "step_extract_videos") {
        const existingSet = new Set(message.existingVideoSrcs || []);
        const vids = collectCandidateVideos(existingSet);
        Promise.all(
          vids.map(async (v) => ({
            url: v.src,
            width: v.width,
            height: v.height,
            duration: v.duration,
            inlineBase64: await readInlineVideoBase64(v.src),
          }))
        )
          .then((serialized) => sendResponse({ ok: true, videos: serialized }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
      }

      if (message.type === "step_enter_project") {
        const btn = findNewProjectButton();
        if (btn) {
          clickButtonProperly(btn);
          sendResponse({ ok: true, clicked: true });
        } else {
          sendResponse({ ok: false, clicked: false });
        }
        return;
      }

      if (message.type === "step_prepare_image_mode") {
        // 如页面上有独立的 Images / 图片 标签按钮，尝试切到图片模式
        const btns = Array.from(document.querySelectorAll('button, [role="tab"], [role="button"]')).filter(isVisible);
        let switched = false;
        for (const b of btns) {
          const txt = (b.innerText || b.getAttribute("aria-label") || "").trim();
          if (/^(images?|create images?|图片|图像)$/i.test(txt)) {
            const active = b.getAttribute("aria-selected") === "true" || b.getAttribute("aria-pressed") === "true";
            if (!active) {
              clickButtonProperly(b);
              switched = true;
            }
            break;
          }
        }
        sendResponse({ ok: true, switched });
        return;
      }

      if (message.type === "step_baseline") {
        const existingSrcs = Array.from(document.querySelectorAll("img"))
          .map((i) => i.src)
          .filter(Boolean);
        const chatSig = scanChatFailureSignals();
        sendResponse({
          existingSrcs,
          baselineQuotaHits: chatSig.quotaHits,
          baselinePolicyHits: chatSig.policyHits,
        });
        return;
      }

      if (message.type === "step_upload_refs") {
        sendResponse(uploadRefsSync(message.referenceImages || [], Boolean(message.preferPaste)));
        return;
      }

      if (message.type === "step_set_prompt") {
        sendResponse(setPromptTextSync(String(message.prompt || "").trim()));
        return;
      }

      if (message.type === "step_try_submit") {
        dismissWelcomeBannersSync();
        const input = findPromptInput();
        const btn = findSubmitButton();
        const triggerSubmit = (targetBtn) => {
          targetBtn.focus();
          clickButtonProperly(targetBtn);
          const form = targetBtn.closest("form");
          if (form && typeof form.requestSubmit === "function") {
            try {
              form.requestSubmit(targetBtn);
            } catch (_) {}
          }
        };

        if (message.strategy === "click" && btn) {
          triggerSubmit(btn);
          sendResponse({ ok: true, tried: "click", foundBtn: true });
          return;
        }
        if (message.strategy === "nudge_click") {
          if (input) {
            input.focus();
            try {
              const sel = window.getSelection();
              const range = document.createRange();
              range.selectNodeContents(input);
              range.collapse(false);
              sel.removeAllRanges();
              sel.addRange(range);
              document.execCommand("insertText", false, " ");
              document.execCommand("delete", false, null);
            } catch (_) {
              input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: " " }));
            }
          }
          const retryBtn = findSubmitButton();
          if (retryBtn) {
            triggerSubmit(retryBtn);
            sendResponse({ ok: true, tried: "nudge_click", foundBtn: true });
            return;
          }
        }
        if (message.strategy === "enter" && input) {
          input.focus();
          for (const evType of ["keydown", "keypress", "keyup"]) {
            input.dispatchEvent(
              new KeyboardEvent(evType, {
                key: "Enter",
                code: "Enter",
                keyCode: 13,
                which: 13,
                bubbles: true,
                cancelable: true,
              })
            );
          }
          sendResponse({ ok: true, tried: "enter", foundBtn: Boolean(btn) });
          return;
        }
        if (btn) {
          triggerSubmit(btn);
          sendResponse({ ok: true, tried: "fallback_click", foundBtn: true });
          return;
        }
        sendResponse({ ok: false, tried: "none", foundBtn: false });
        return;
      }

      if (message.type === "step_click_model_switch") {
        const want = String(message.modelName || "").trim().toLowerCase();
        const btns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(isVisible);
        let hit = null;
        for (const b of btns) {
          const txt = `${b.innerText || ""} ${b.getAttribute("aria-label") || ""}`.replace(/\s+/g, " ").trim();
          const low = txt.toLowerCase();
          if (!/(switch to|切换|改用)/i.test(low)) continue;
          if (!want || low.includes(want)) {
            hit = b;
            break;
          }
        }
        if (hit) {
          if (typeof hit.scrollIntoView === "function") {
            try { hit.scrollIntoView({ block: "center", inline: "center", behavior: "instant" }); } catch (_) {}
          }
          const rect = getElementCenterRect(hit);
          clickButtonProperly(hit);
          const chatSig = scanChatFailureSignals();
          sendResponse({
            ok: true,
            clicked: true,
            label: (hit.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80),
            rect,
            quotaHits: chatSig.quotaHits,
          });
        } else {
          sendResponse({ ok: false, clicked: false });
        }
        return;
      }

      if (message.type === "step_poll_generation") {
        const existingSrcSet = new Set(message.existingSrcs || []);
        const imgs = collectCandidateImages(existingSrcSet);
        const baseQ = typeof message.baselineQuotaHits === "number" ? message.baselineQuotaHits : 0;
        const baseP = typeof message.baselinePolicyHits === "number" ? message.baselinePolicyHits : 0;
        const banners = detectStatusBanners(baseQ, baseP);
        const input = findPromptInput();
        const inputCleared = Boolean(input && getPromptInputText(input).length === 0);
        sendResponse({
          generating: isGeneratingNow(),
          inputCleared,
          imageCount: imgs.length,
          imageUrls: imgs.map((i) => i.src),
          rateLimitText: banners.rateLimitText,
          policyErrorText: imgs.length === 0 ? banners.policyErrorText : "",
          bannerTexts: banners.bannerTexts,
        });
        return;
      }

      if (message.type === "step_extract_images") {
        const existingSrcSet = new Set(message.existingSrcs || []);
        const imgs = collectCandidateImages(existingSrcSet);
        Promise.all(
          imgs.map(async (img) => ({
            url: img.src,
            width: img.naturalWidth,
            height: img.naturalHeight,
            alt: img.alt || "",
            inlineBase64: await readInlineImageBase64(img.src),
          }))
        )
          .then((serialized) => sendResponse({ ok: true, images: serialized }))
          .catch((err) => sendResponse({ ok: false, error: err.message }));
        return true;
      }
    } catch (err) {
      sendResponse({ ok: false, error: `Flow content.js 异常: ${err.message}` });
    }
  };

  window.__GOOGLE_FLOW_MSG_LISTENER__ = msgListener;
  chrome.runtime.onMessage.addListener(msgListener);
})();
