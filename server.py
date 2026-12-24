#!/usr/bin/env python3
"""
Google Labs Flow MCP Server v1.0.0 (Stdio + Local WebSocket/HTTP Bridge + Auto Rate-Limit Circuit Breaker)

架构：
  Antigravity (多项目 / 多对话 MCP Client)
      <-- stdio JSON-RPC -->
  server.py (FastMCP + aiohttp Bridge on 127.0.0.1:18924)
      ├── 自动联动本机 18923 槽位调度器（遇 Flow 429/403/限流提示自动秒熔断并上报 300s 全局冷却）
      └── WebSocket (/ws) --> Chrome MV3 Extension (Service Worker 驱动无冻结 + webRequest 实时抓限流)
          └── https://labs.google/fx/tools/flow

核心特性：
- 彻底免手动提交：在用户已登录的真实 Chrome 里自动填写提示词、挂载参考图并触发提交，不再卡在浏览器子代理人工确认。
- 限流秒级熔断不卡对话：实时监听 labs.google / aisandbox-pa.googleapis.com 底层请求与页面 Toast，遇到 429/限流/额度不足几秒内立刻返回清晰状态，绝不傻等几分钟卡死对话。
- 后台任务机制防 MCP 180s 超时：超过 150s 先返 pending + job_id，完成后自动无损封装 RGBA PNG 落盘。
- Leader/Follower 多窗口无缝复用 18924 端口，256MiB 大图回传上限。
"""

from __future__ import annotations

import asyncio
import atexit
import base64
import ctypes
import json
import logging
import mimetypes
import os
import struct
import sys
import threading
import time
import uuid
from contextlib import asynccontextmanager
from io import BytesIO
from pathlib import Path
from typing import Any

import aiohttp
from aiohttp import web
from mcp.server.fastmcp import FastMCP

try:
    from PIL import Image as PILImage
except ImportError:
    PILImage = None

SERVER_VERSION = "1.3.1"
DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = int(os.environ.get("GOOGLE_FLOW_PORT", "18924"))
SLOT_BROKER_URL = os.environ.get("GEMINI_SLOT_BROKER_URL", "http://127.0.0.1:18923")
MAX_CONCURRENCY = max(1, int(os.environ.get("GOOGLE_FLOW_MAX_CONCURRENCY", "10")))
SPLIT_MAX_CONCURRENCY = max(1, int(os.environ.get("GOOGLE_FLOW_SPLIT_MAX_CONCURRENCY", "5")))
MAX_PAYLOAD_BYTES = 256 * 1024 * 1024  # 256 MB
DEFAULT_RATE_LIMIT_COOLDOWN = int(os.environ.get("GOOGLE_FLOW_COOLDOWN_SECONDS", "180"))
DAILY_QUOTA_COOLDOWN = int(os.environ.get("GOOGLE_FLOW_DAILY_QUOTA_COOLDOWN", "600"))
CUSTOM_EXTRACT_TOOL_URL_FILE = Path(__file__).resolve().parent / "custom_extract_tool_url.txt"
WORKER_REGISTRY_FILE = Path(__file__).resolve().parent / "worker_registry.json"


def _resolve_default_extract_tool_url(slot_num: int = 1) -> str | None:
    """
    解析默认自定义 Image Extract 工具页 URL。
    支持：
    - 环境变量 GOOGLE_FLOW_EXTRACT_TOOL_URL（作用于主账号 1）或 GOOGLE_FLOW_EXTRACT_TOOL_URL_2（作用于账号 2）
    - custom_extract_tool_url.txt：单行 URL（仅作用于账号 1，防多账号私有 URL 串号 403），
      或 JSON 对象 {"1": "https://...", "2": "https://..."} 按账号映射！
    """
    env_specific = os.environ.get(f"GOOGLE_FLOW_EXTRACT_TOOL_URL_{slot_num}", "").strip()
    if env_specific.startswith("https://flow.google.com/"):
        return env_specific
    if slot_num == 1:
        env_url = os.environ.get("GOOGLE_FLOW_EXTRACT_TOOL_URL", "").strip()
        if env_url.startswith("https://flow.google.com/"):
            return env_url
    try:
        if CUSTOM_EXTRACT_TOOL_URL_FILE.is_file():
            txt = CUSTOM_EXTRACT_TOOL_URL_FILE.read_text(encoding="utf-8").strip()
            if txt.startswith("{"):
                mapping = json.loads(txt)
                if isinstance(mapping, dict):
                    u = str(mapping.get(str(slot_num)) or "").strip()
                    if u.startswith("https://flow.google.com/"):
                        return u
            elif slot_num == 1 and txt.startswith("https://flow.google.com/"):
                return txt
    except Exception:
        pass
    return None

LOG_DIR = Path(__file__).resolve().parent
LOG_FILE = LOG_DIR / "flow_bridge.log"

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    handlers=[
        logging.FileHandler(LOG_FILE, encoding="utf-8"),
        logging.StreamHandler(sys.stderr),
    ],
)
logger = logging.getLogger("google-flow-mcp")


class _Win32OffscreenWaker:
    """Windows 专属：将最小化的 Chrome 窗口原子瞬移至屏幕可视区外并压底（HWND_BOTTOM）短暂唤醒合成器，
    操作完成后 100% 还原原始 WINDOWPLACEMENT（含最大化记忆）并重新最小化；
    内置 12 秒看门狗与 atexit 兜底，绝不闪屏、绝不丢窗、绝不抢前台焦点。
    """

    def __init__(self) -> None:
        self._supported = sys.platform == "win32"
        self._lock = threading.Lock()
        self._orig_by_hwnd: dict[int, Any] = {}
        self._refcount_by_hwnd: dict[int, int] = {}
        self._tokens: dict[str, tuple[list[int], threading.Timer]] = {}

        if self._supported:
            from ctypes import wintypes

            class POINT(ctypes.Structure):
                _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

            class RECT(ctypes.Structure):
                _fields_ = [
                    ("left", ctypes.c_long),
                    ("top", ctypes.c_long),
                    ("right", ctypes.c_long),
                    ("bottom", ctypes.c_long),
                ]

            class WINDOWPLACEMENT(ctypes.Structure):
                _fields_ = [
                    ("length", wintypes.UINT),
                    ("flags", wintypes.UINT),
                    ("showCmd", wintypes.UINT),
                    ("ptMinPosition", POINT),
                    ("ptMaxPosition", POINT),
                    ("rcNormalPosition", RECT),
                ]

            self._wintypes = wintypes
            self._RECT = RECT
            self._WINDOWPLACEMENT = WINDOWPLACEMENT
            self._user32 = ctypes.windll.user32
            atexit.register(self.restore_all)

    def _find_minimized_chrome_hwnds(self, title_hint: str = "") -> list[int]:
        if not self._supported:
            return []
        user32 = self._user32
        wintypes = self._wintypes
        matched: list[tuple[int, str]] = []

        @ctypes.WINFUNCTYPE(ctypes.c_bool, wintypes.HWND, wintypes.LPARAM)
        def enum_cb(hwnd: int, _lparam: int) -> bool:
            if not user32.IsWindowVisible(hwnd):
                return True
            if not user32.IsIconic(hwnd):
                return True
            cls = ctypes.create_unicode_buffer(128)
            user32.GetClassNameW(hwnd, cls, 128)
            if cls.value != "Chrome_WidgetWin_1":
                return True
            tlen = user32.GetWindowTextLengthW(hwnd)
            if tlen <= 0:
                return True
            buf = ctypes.create_unicode_buffer(tlen + 1)
            user32.GetWindowTextW(hwnd, buf, tlen + 1)
            title = buf.value
            if "Chrome" in title or "Flow" in title or "Gemini" in title:
                matched.append((int(hwnd), title))
            return True

        user32.EnumWindows(enum_cb, 0)
        if not matched:
            return []
        hint = (title_hint or "").strip().lower()
        if hint:
            exact = [h for h, t in matched if hint in t.lower()]
            if exact:
                return exact
        return [h for h, _ in matched]

    def _restore_hwnd_locked(self, hwnd: int) -> None:
        orig = self._orig_by_hwnd.pop(hwnd, None)
        self._refcount_by_hwnd.pop(hwnd, None)
        if orig is None:
            return
        user32 = self._user32
        if not user32.IsWindow(hwnd):
            return
        # 若用户在这 0.5 秒内主动点击任务栏将 Chrome 切到前台，仅恢复原位置而不强行重新最小化
        fg_hwnd = int(user32.GetForegroundWindow() or 0)
        wp = self._WINDOWPLACEMENT()
        wp.length = ctypes.sizeof(self._WINDOWPLACEMENT)
        wp.flags = orig.flags
        wp.ptMinPosition = orig.ptMinPosition
        wp.ptMaxPosition = orig.ptMaxPosition
        wp.rcNormalPosition = orig.rcNormalPosition
        if fg_hwnd == hwnd:
            WPF_RESTORETOMAXIMIZED = 0x0002
            wp.showCmd = 3 if (orig.flags & WPF_RESTORETOMAXIMIZED) else 1
        else:
            wp.showCmd = 7  # SW_SHOWMINNOACTIVE
        user32.SetWindowPlacement(hwnd, ctypes.byref(wp))

    def wake_offscreen(self, title_hint: str = "", max_hold_seconds: float = 12.0) -> dict[str, Any]:
        if not self._supported:
            return {"ok": True, "supported": False, "woken": False}
        user32 = self._user32
        wintypes = self._wintypes
        with self._lock:
            # 包含已被其他并发任务唤醒到屏幕外的窗口，保证嵌套调用共享引用计数
            target_hwnds = list(self._orig_by_hwnd.keys())
            fresh_minimized = self._find_minimized_chrome_hwnds(title_hint)
            for h in fresh_minimized:
                if h not in target_hwnds:
                    target_hwnds.append(h)

            if not target_hwnds:
                return {"ok": True, "supported": True, "woken": False, "reason": "not_minimized"}

            SM_XVIRTUALSCREEN = 76
            vleft = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
            HWND_BOTTOM = wintypes.HWND(1)
            SWP_NOACTIVATE = 0x0010
            SWP_NOSIZE = 0x0001
            SWP_NOOWNERZORDER = 0x0200

            woken_hwnds: list[int] = []
            for hwnd in target_hwnds:
                if hwnd not in self._orig_by_hwnd:
                    wp_orig = self._WINDOWPLACEMENT()
                    wp_orig.length = ctypes.sizeof(self._WINDOWPLACEMENT)
                    if not user32.GetWindowPlacement(hwnd, ctypes.byref(wp_orig)):
                        continue
                    self._orig_by_hwnd[hwnd] = wp_orig
                    w = max(1280, wp_orig.rcNormalPosition.right - wp_orig.rcNormalPosition.left)
                    h = max(820, wp_orig.rcNormalPosition.bottom - wp_orig.rcNormalPosition.top)
                    off_left = vleft - w - 3200
                    off_top = -3200 - h
                    wp_off = self._WINDOWPLACEMENT()
                    wp_off.length = ctypes.sizeof(self._WINDOWPLACEMENT)
                    wp_off.flags = 0
                    wp_off.showCmd = 4  # SW_SHOWNOACTIVATE
                    wp_off.ptMinPosition = wp_orig.ptMinPosition
                    wp_off.ptMaxPosition = wp_orig.ptMaxPosition
                    wp_off.rcNormalPosition = self._RECT(off_left, off_top, off_left + w, off_top + h)
                    user32.SetWindowPlacement(hwnd, ctypes.byref(wp_off))
                    user32.SetWindowPos(
                        hwnd,
                        HWND_BOTTOM,
                        off_left,
                        off_top,
                        0,
                        0,
                        SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOOWNERZORDER,
                    )
                self._refcount_by_hwnd[hwnd] = self._refcount_by_hwnd.get(hwnd, 0) + 1
                woken_hwnds.append(hwnd)

            if not woken_hwnds:
                return {"ok": True, "supported": True, "woken": False, "reason": "placement_failed"}

            token = f"w32_{uuid.uuid4().hex[:10]}"
            hold_sec = max(3.0, min(float(max_hold_seconds), 20.0))
            timer = threading.Timer(hold_sec, self.restore, args=(token,))
            timer.daemon = True
            timer.start()
            self._tokens[token] = (woken_hwnds, timer)
            return {
                "ok": True,
                "supported": True,
                "woken": True,
                "token": token,
                "hwndCount": len(woken_hwnds),
            }

    def restore(self, token: str) -> dict[str, Any]:
        if not self._supported:
            return {"ok": True, "supported": False, "restored": False}
        with self._lock:
            entry = self._tokens.pop(token, None)
            if not entry:
                return {"ok": True, "supported": True, "restored": False}
            hwnds, timer = entry
            timer.cancel()
            restored_count = 0
            for hwnd in hwnds:
                cnt = self._refcount_by_hwnd.get(hwnd, 1) - 1
                if cnt <= 0:
                    self._restore_hwnd_locked(hwnd)
                    restored_count += 1
                else:
                    self._refcount_by_hwnd[hwnd] = cnt
            return {"ok": True, "supported": True, "restored": True, "restoredCount": restored_count}

    def restore_all(self) -> None:
        if not self._supported:
            return
        with self._lock:
            for _, timer in self._tokens.values():
                try:
                    timer.cancel()
                except Exception:
                    pass
            self._tokens.clear()
            for hwnd in list(self._orig_by_hwnd.keys()):
                try:
                    self._restore_hwnd_locked(hwnd)
                except Exception:
                    pass


_win32_waker = _Win32OffscreenWaker()


def _detect_image_info(data: bytes) -> tuple[str, tuple[int, int] | None]:
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 24:
        w, h = struct.unpack(">II", data[16:24])
        return ".png", (w, h)
    if data.startswith(b"\xff\xd8\xff"):
        return ".jpg", None
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return ".webp", None
    if data.startswith(b"GIF8"):
        return ".gif", None
    return ".png", None


def _encode_reference_image(file_path: str) -> dict[str, Any]:
    p = Path(file_path).expanduser().resolve()
    if not p.is_file():
        raise FileNotFoundError(f"参考图不存在: {file_path}")
    raw = p.read_bytes()
    if not raw:
        raise ValueError(f"参考图为空文件: {file_path}")
    mime, _ = mimetypes.guess_type(str(p))
    if not mime or not mime.startswith("image/"):
        ext, _ = _detect_image_info(raw)
        mime = {
            ".png": "image/png",
            ".jpg": "image/jpeg",
            ".webp": "image/webp",
            ".gif": "image/gif",
        }.get(ext, "image/png")
    return {
        "name": p.name,
        "localPath": str(p),
        "mimeType": mime,
        "size": len(raw),
        "base64": base64.b64encode(raw).decode("ascii"),
    }


def _resolve_output_targets(
    output_path: str, count: int, detected_exts: list[str]
) -> list[Path]:
    base = Path(output_path).expanduser().resolve()
    base.parent.mkdir(parents=True, exist_ok=True)
    targets: list[Path] = []
    for idx in range(count):
        ext = base.suffix or detected_exts[idx] or ".png"
        if count == 1:
            targets.append(base.with_suffix(ext))
        else:
            targets.append(base.with_name(f"{base.stem}_{idx + 1}{ext}"))
    return targets


async def _notify_slot_broker_release(
    lease_id: str | None = None,
    cooldown_seconds: int = 0,
) -> None:
    """将 flow 租约归还或全局冷却熔断同步上报给本机 18923 槽位调度器（静默容错）。"""
    if not lease_id and cooldown_seconds <= 0:
        return
    payload: dict[str, Any] = {
        "leaseIds": [lease_id] if lease_id else [],
        "cooldownChannel": "flow" if cooldown_seconds > 0 else None,
        "cooldownSeconds": int(cooldown_seconds or 0),
    }
    try:
        timeout = aiohttp.ClientTimeout(total=4)
        async with aiohttp.ClientSession(timeout=timeout) as session:
            async with session.post(f"{SLOT_BROKER_URL}/api/slots/release", json=payload) as resp:
                if resp.status == 200:
                    logger.info(
                        "已向全局槽位调度器上报 Flow 状态: lease=%s cooldown=%ds",
                        lease_id,
                        cooldown_seconds,
                    )
    except Exception as exc:
        logger.debug("上报全局槽位调度器跳过（18923 未运行或不可达）: %s", exc)


class WorkerConn:
    """单个 Chrome Profile / Google 账号的独立连接、并发信号量与独立冷却熔断器。"""

    def __init__(self, worker_id: str, slot_num: int, ws: web.WebSocketResponse) -> None:
        self.worker_id = worker_id
        self.slot_num = slot_num
        self.label = f"账号{slot_num}"
        self.ws = ws
        self.ext_info: dict[str, Any] = {}
        self.last_seen: float = time.time()
        self.connected_at: str = time.strftime("%Y-%m-%d %H:%M:%S")
        self.gen_sem = asyncio.Semaphore(MAX_CONCURRENCY)
        self.split_sem = asyncio.Semaphore(SPLIT_MAX_CONCURRENCY)
        self.gen_active: int = 0
        self.split_active: int = 0
        self.gen_cooldown_until: float = 0.0
        self.gen_rate_limit_reason: str = ""
        self.split_cooldown_until: float = 0.0
        self.split_rate_limit_reason: str = ""

    @property
    def alive(self) -> bool:
        return self.ws is not None and not self.ws.closed

    def cooldown_remaining(self, pool: str) -> int:
        until = self.split_cooldown_until if pool == "split" else self.gen_cooldown_until
        return max(0, int(round(until - time.time())))

    def cooldown_reason(self, pool: str) -> str:
        if self.cooldown_remaining(pool) <= 0:
            return ""
        return self.split_rate_limit_reason if pool == "split" else self.gen_rate_limit_reason

    def record_rate_limit(self, seconds: int, reason: str, pool: str) -> None:
        until = time.time() + max(30, seconds)
        if pool == "split":
            if until > self.split_cooldown_until:
                self.split_cooldown_until = until
            self.split_rate_limit_reason = reason
            logger.warning("Flow 拆图层 [%s] 触发独立冷却熔断 (%ds): %s", self.label, seconds, reason)
        else:
            if until > self.gen_cooldown_until:
                self.gen_cooldown_until = until
            self.gen_rate_limit_reason = reason
            logger.warning("Flow 生图 [%s] 触发独立冷却熔断 (%ds): %s", self.label, seconds, reason)

    def clear_cooldown(self, pool: str) -> list[str]:
        cleared: list[str] = []
        if pool in ("gen", "all") and self.cooldown_remaining("gen") > 0:
            self.gen_cooldown_until = 0.0
            self.gen_rate_limit_reason = ""
            cleared.append(f"{self.label}:gen")
        if pool in ("split", "all") and self.cooldown_remaining("split") > 0:
            self.split_cooldown_until = 0.0
            self.split_rate_limit_reason = ""
            cleared.append(f"{self.label}:split")
        return cleared


class FlowBridge:
    """
    本地 Bridge，支持 Leader / Follower 双模式 + 多 Chrome 账号 Worker 池：
    - Leader：独占 127.0.0.1:18924，支持同时挂载多个独立 Chrome 浏览器（多 Google 账号），
      每个账号拥有独立拆图/生图并发与独立冷却熔断，拆图支持多号负载均衡与自动故障转移
    - Follower：自动通过 HTTP 转发命令到 Leader，支持多 Antigravity 窗口并发共享
    """

    def __init__(self, host: str = DEFAULT_HOST, port: int = DEFAULT_PORT) -> None:
        self.host = host
        self.port = port
        self.mode: str = "init"
        self.runner: web.AppRunner | None = None
        self.workers: dict[str, WorkerConn] = {}
        self._worker_slot_map: dict[str, int] = self._load_worker_registry()
        self._session_worker: dict[str, str] = {}
        self.pending: dict[str, asyncio.Future[dict[str, Any]]] = {}
        self.pending_meta: dict[str, dict[str, Any]] = {}
        self._session_locks: dict[str, asyncio.Lock] = {}

    def _load_worker_registry(self) -> dict[str, int]:
        try:
            if WORKER_REGISTRY_FILE.is_file():
                raw = json.loads(WORKER_REGISTRY_FILE.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    return {str(k): int(v) for k, v in raw.items() if isinstance(v, int) and v >= 1}
        except Exception:
            pass
        return {}

    def _save_worker_registry(self) -> None:
        try:
            WORKER_REGISTRY_FILE.write_text(
                json.dumps(self._worker_slot_map, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        except Exception:
            pass

    def _alloc_slot_num(self, worker_id: str) -> int:
        if worker_id == "legacy_worker_1":
            return 1
        if worker_id in self._worker_slot_map:
            return self._worker_slot_map[worker_id]
        used = set(self._worker_slot_map.values())
        n = 1
        while n in used:
            n += 1
        self._worker_slot_map[worker_id] = n
        self._save_worker_registry()
        return n

    def _alive_workers(self) -> list[WorkerConn]:
        return sorted([w for w in self.workers.values() if w.alive], key=lambda w: w.slot_num)

    def _primary_worker(self) -> WorkerConn | None:
        ws_list = self._alive_workers()
        return ws_list[0] if ws_list else None

    def _get_session_lock(self, session_id: str | None) -> asyncio.Lock | None:
        if not session_id:
            return None
        lock = self._session_locks.get(session_id)
        if lock is None:
            lock = asyncio.Lock()
            self._session_locks[session_id] = lock
        return lock

    @property
    def extension_connected(self) -> bool:
        return len(self._alive_workers()) > 0

    @staticmethod
    def _pool_for_cmd(cmd_type: str | None) -> str:
        return "split" if cmd_type == "split_layers" else "gen"

    def cooldown_remaining_for(self, pool: str) -> int:
        alive = self._alive_workers()
        if not alive:
            return 0
        # 只要有任意 1 个在线账号未冷却，整体池子就处于可用状态（冷却为 0）；全部冷却时取最快恢复的那个倒计时
        rems = [w.cooldown_remaining(pool) for w in alive]
        return 0 if any(r == 0 for r in rems) else min(rems)

    def cooldown_reason_for(self, pool: str) -> str:
        alive = self._alive_workers()
        if not alive:
            return ""
        if any(w.cooldown_remaining(pool) == 0 for w in alive):
            return ""
        for w in alive:
            r = w.cooldown_reason(pool)
            if r:
                return f"[{w.label}] {r}"
        return ""

    @property
    def cooldown_remaining(self) -> int:
        return self.cooldown_remaining_for("gen")

    def clear_cooldown(self, pool: str = "all", account: int | None = None) -> dict[str, Any]:
        cleared: list[str] = []
        for w in self._alive_workers():
            if account is not None and w.slot_num != account:
                continue
            cleared.extend(w.clear_cooldown(pool))
        if cleared:
            logger.info("手动清除 Flow 本地冷却: %s", cleared)
        return {"ok": True, "cleared": cleared, "status": self._local_status()}

    def _pick_worker(
        self,
        pool: str,
        session_id: str | None = None,
        account: int | None = None,
        exclude_worker_ids: set[str] | None = None,
        ignore_cooldown: bool = False,
        prefer_custom_extract: bool = False,
    ) -> WorkerConn | None:
        exclude = exclude_worker_ids or set()
        alive = [w for w in self._alive_workers() if w.worker_id not in exclude]
        if not alive:
            return None
        if account is not None:
            for w in alive:
                if w.slot_num == account:
                    if ignore_cooldown or w.cooldown_remaining(pool) == 0:
                        return w
                    return None
            return None

        # 对生图类任务：若该 session 已绑定过某在线且未冷却的账号，优先续写同账号同项目
        if pool == "gen" and session_id:
            bound_wid = self._session_worker.get(session_id)
            if bound_wid and bound_wid not in exclude:
                bw = self.workers.get(bound_wid)
                if bw and bw.alive and (ignore_cooldown or bw.cooldown_remaining("gen") == 0):
                    return bw

        ready = [w for w in alive if (ignore_cooldown or w.cooldown_remaining(pool) == 0)]
        if not ready:
            return None

        if pool == "split":
            # 拆图主备保底路由：
            # 1) 始终优先使用主账号（账号1，slot_num 最小）直到满槽、冷却或离线；
            # 2) 账号2及以上作为保底热备渠道：仅当主账号满槽、冷却、离线或触发限流自动 Failover 时接管！
            # 3) 若带 split_prompt 且有未满槽账号已配置自定义指令工具，优先选用支持自定义指令的账号。
            def _split_sort_key(w: WorkerConn) -> tuple[int, int, int, int]:
                has_custom = bool(
                    w.ext_info.get("hasCustomExtract") or _resolve_default_extract_tool_url(w.slot_num)
                )
                is_full = 1 if w.split_active >= SPLIT_MAX_CONCURRENCY else 0
                if prefer_custom_extract:
                    return (is_full, 0 if has_custom else 1, w.slot_num, w.split_active)
                return (is_full, w.slot_num, w.split_active, 0 if has_custom else 1)

            ready.sort(key=_split_sort_key)
            return ready[0]

        # 生图默认优先主账号（账号1），仅当主号已满槽时自然借用副账号
        ready.sort(key=lambda w: (1 if w.gen_active >= MAX_CONCURRENCY else 0, w.slot_num, w.gen_active))
        return ready[0]

    async def start(self) -> None:
        app = web.Application(client_max_size=MAX_PAYLOAD_BYTES)
        app.router.add_get("/health", self._handle_health)
        app.router.add_get("/ws", self._handle_ws)
        app.router.add_post("/api/command", self._handle_http_command)
        app.router.add_post("/api/result", self._handle_http_result)
        app.router.add_post("/api/win32_window", self._handle_win32_window)
        app.router.add_post("/api/clear_cooldown", self._handle_clear_cooldown)

        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        site = web.TCPSite(runner, self.host, self.port)
        try:
            await site.start()
            self.runner = runner
            self.mode = "leader"
            logger.info(
                "Google Flow Bridge 启动成功 (LEADER v%s 多账号池): ws://%s:%d/ws (单号生图并发=%d, 单号拆图并发=%d)",
                SERVER_VERSION,
                self.host,
                self.port,
                MAX_CONCURRENCY,
                SPLIT_MAX_CONCURRENCY,
            )
        except OSError as exc:
            await runner.cleanup()
            self.mode = "follower"
            logger.info(
                "端口 %d 已有 Leader 运行，切换 FOLLOWER 转发模式 (%s)",
                self.port,
                exc,
            )

    async def stop(self) -> None:
        for w in list(self.workers.values()):
            if w.alive:
                try:
                    await w.ws.close()
                except Exception:
                    pass
        self.workers.clear()
        if self.runner:
            await self.runner.cleanup()
            self.runner = None

    async def _handle_ws(self, request: web.Request) -> web.WebSocketResponse:
        ws = web.WebSocketResponse(
            max_msg_size=MAX_PAYLOAD_BYTES,
            heartbeat=25.0,
            autoping=True,
        )
        await ws.prepare(request)

        # 支持 query 参数 ?workerId=xxx（或由首次 hello 消息携带 workerId）
        initial_wid = str(request.query.get("workerId") or "").strip()
        temp_wid = initial_wid or f"conn_{uuid.uuid4().hex[:10]}"
        worker: WorkerConn | None = None

        if initial_wid:
            old = self.workers.get(initial_wid)
            if old and old.alive:
                logger.info("Flow 扩展 [%s] 重新连接，平滑替换旧连接", old.label)
                try:
                    await old.ws.close(code=4000, message=b"replaced")
                except Exception:
                    pass
            slot_num = self._alloc_slot_num(initial_wid)
            worker = WorkerConn(initial_wid, slot_num, ws)
            # 保留重连前仍在冷却的熔断状态，防重连绕过冷却
            if old:
                worker.gen_cooldown_until = old.gen_cooldown_until
                worker.gen_rate_limit_reason = old.gen_rate_limit_reason
                worker.split_cooldown_until = old.split_cooldown_until
                worker.split_rate_limit_reason = old.split_rate_limit_reason
            self.workers[initial_wid] = worker
            logger.info("Flow Chrome 扩展 [%s | %s] 已连接 WebSocket (当前在线账号=%d)", worker.label, initial_wid, len(self._alive_workers()))
        else:
            logger.info("Flow Chrome 扩展新连接接入 (%s)，等待 hello 握手...", temp_wid)

        try:
            async for msg in ws:
                if worker:
                    worker.last_seen = time.time()
                if msg.type == aiohttp.WSMsgType.TEXT:
                    try:
                        data = json.loads(msg.data)
                    except json.JSONDecodeError:
                        continue
                    worker = await self._on_ws_message(ws, worker, data)
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    logger.warning("Flow WebSocket 异常: %s", ws.exception())
        finally:
            if worker and self.workers.get(worker.worker_id) is worker:
                self.workers.pop(worker.worker_id, None)
                logger.info(
                    "Flow Chrome 扩展 [%s | %s] WebSocket 已断开 (剩余在线账号=%d)",
                    worker.label,
                    worker.worker_id,
                    len(self._alive_workers()),
                )
                for req_id, meta in list(self.pending_meta.items()):
                    if meta.get("workerId") == worker.worker_id:
                        fut = self.pending.pop(req_id, None)
                        self.pending_meta.pop(req_id, None)
                        if fut and not fut.done():
                            fut.set_exception(
                                RuntimeError(f"任务执行期间 Flow Chrome 扩展 [{worker.label}] 断开连接")
                            )
        return ws

    async def _on_ws_message(
        self, ws: web.WebSocketResponse, worker: WorkerConn | None, data: dict[str, Any]
    ) -> WorkerConn | None:
        msg_type = data.get("type")
        if msg_type == "hello":
            wid = str(data.get("workerId") or "").strip() or "legacy_worker_1"
            if worker is None or worker.worker_id != wid:
                old = self.workers.get(wid)
                if old and old.alive and old.ws is not ws:
                    logger.info("Flow 扩展 [%s] 新连接握手完成，平滑替换旧连接", old.label)
                    try:
                        await old.ws.close(code=4000, message=b"replaced")
                    except Exception:
                        pass
                slot_num = self._alloc_slot_num(wid)
                new_worker = WorkerConn(wid, slot_num, ws)
                if old:
                    new_worker.gen_cooldown_until = old.gen_cooldown_until
                    new_worker.gen_rate_limit_reason = old.gen_rate_limit_reason
                    new_worker.split_cooldown_until = old.split_cooldown_until
                    new_worker.split_rate_limit_reason = old.split_rate_limit_reason
                self.workers[wid] = new_worker
                worker = new_worker

            worker.last_seen = time.time()
            worker.ext_info = {
                "workerId": worker.worker_id,
                "slotNum": worker.slot_num,
                "label": worker.label,
                "version": data.get("version"),
                "flowTabs": data.get("flowTabs", []),
                "managedSessions": data.get("managedSessions", []),
                "imageExtractToolUrl": data.get("imageExtractToolUrl"),
                "hasCustomExtract": bool(data.get("hasCustomExtract")),
                "connectedAt": worker.connected_at,
            }
            logger.info(
                "Flow 扩展握手完成 [%s | %s]: version=%s tabs=%d (在线账号=%d)",
                worker.label,
                worker.worker_id,
                data.get("version"),
                len(data.get("flowTabs", [])),
                len(self._alive_workers()),
            )
            if worker.alive:
                try:
                    await worker.ws.send_json(
                        {
                            "type": "hello_ack",
                            "workerId": worker.worker_id,
                            "slotNum": worker.slot_num,
                            "label": worker.label,
                            "serverVersion": SERVER_VERSION,
                        }
                    )
                except Exception:
                    pass
            return worker

        if worker is None:
            return None

        if msg_type == "ping":
            if worker.alive:
                await worker.ws.send_json({"type": "pong", "ts": time.time(), "slotNum": worker.slot_num, "label": worker.label})
            return worker
        if msg_type == "tabs_update":
            worker.ext_info["flowTabs"] = data.get("flowTabs", [])
            if "managedSessions" in data:
                worker.ext_info["managedSessions"] = data["managedSessions"]
            if "imageExtractToolUrl" in data:
                worker.ext_info["imageExtractToolUrl"] = data.get("imageExtractToolUrl")
            if "hasCustomExtract" in data:
                worker.ext_info["hasCustomExtract"] = bool(data.get("hasCustomExtract"))
            return worker
        if msg_type == "progress":
            logger.info(
                "[Flow任务 %s | %s] %s",
                data.get("requestId", "?"),
                worker.label,
                data.get("message", ""),
            )
            return worker
        if msg_type == "result":
            req_id = data.get("requestId")
            fut = self.pending.pop(req_id, None)
            self.pending_meta.pop(req_id, None)
            if fut and not fut.done():
                fut.set_result(data)
        return worker

    def _local_status(self) -> dict[str, Any]:
        alive = self._alive_workers()
        connected = len(alive) > 0
        now = time.time()

        gen_active = sum(w.gen_active for w in alive)
        split_active = sum(w.split_active for w in alive)
        gen_cap = MAX_CONCURRENCY * max(1, len(alive))
        split_cap = SPLIT_MAX_CONCURRENCY * max(1, len(alive))
        gen_avail = sum(
            max(0, MAX_CONCURRENCY - w.gen_active) for w in alive if w.cooldown_remaining("gen") == 0
        )
        split_avail = sum(
            max(0, SPLIT_MAX_CONCURRENCY - w.split_active) for w in alive if w.cooldown_remaining("split") == 0
        )
        gen_cd = self.cooldown_remaining_for("gen")
        split_cd = self.cooldown_remaining_for("split")

        active_tasks: list[dict[str, Any]] = []
        for req_id in list(self.pending.keys()):
            meta = self.pending_meta.get(req_id)
            if not meta:
                continue
            pool = meta.get("pool")
            if pool in ("gen", "split"):
                active_tasks.append(
                    {
                        "requestId": req_id,
                        "pool": pool,
                        "cmdType": meta.get("cmdType", ""),
                        "sessionId": meta.get("sessionId") or "unknown",
                        "workerLabel": meta.get("workerLabel") or "账号1",
                        "ageSeconds": max(0, int(round(now - meta.get("startedAt", now)))),
                    }
                )

        workers_list = [
            {
                "workerId": w.worker_id,
                "slotNum": w.slot_num,
                "label": w.label,
                "version": w.ext_info.get("version"),
                "tabCount": len(w.ext_info.get("flowTabs") or []),
                "genActive": w.gen_active,
                "genCap": MAX_CONCURRENCY,
                "genCooldownSeconds": w.cooldown_remaining("gen"),
                "genCooldownReason": w.cooldown_reason("gen"),
                "splitActive": w.split_active,
                "splitCap": SPLIT_MAX_CONCURRENCY,
                "splitCooldownSeconds": w.cooldown_remaining("split"),
                "splitCooldownReason": w.cooldown_reason("split"),
                "imageExtractToolUrl": w.ext_info.get("imageExtractToolUrl")
                or _resolve_default_extract_tool_url(w.slot_num),
                "hasCustomExtract": bool(
                    w.ext_info.get("hasCustomExtract") or _resolve_default_extract_tool_url(w.slot_num)
                ),
                "lastSeenSecondsAgo": round(now - w.last_seen, 1),
                "connectedAt": w.connected_at,
            }
            for w in alive
        ]

        # 汇总兼容 extensionInfo（合并全部在线浏览器的 flowTabs，版本取主账号）
        primary = alive[0] if alive else None
        merged_tabs: list[dict[str, Any]] = []
        for w in alive:
            for t in (w.ext_info.get("flowTabs") or []):
                merged_tabs.append({**t, "workerLabel": w.label, "slotNum": w.slot_num})
        ext_info_compat = (
            {
                "version": primary.ext_info.get("version"),
                "workerCount": len(alive),
                "flowTabs": merged_tabs,
                "managedSessions": primary.ext_info.get("managedSessions", []),
                "connectedAt": primary.connected_at,
            }
            if primary
            else None
        )
        last_seen_ago = min((round(now - w.last_seen, 1) for w in alive), default=None)

        return {
            "ok": True,
            "serverVersion": SERVER_VERSION,
            "mode": self.mode,
            "bridgeUrl": f"ws://{self.host}:{self.port}/ws",
            "maxConcurrency": gen_cap,
            "splitMaxConcurrency": split_cap,
            "workerCount": len(alive),
            "activeRequests": gen_active + split_active,
            "extensionConnected": connected,
            "lastSeenSecondsAgo": last_seen_ago,
            "cooldownSeconds": gen_cd,
            "lastRateLimitReason": self.cooldown_reason_for("gen"),
            "pools": {
                "gen": {
                    "active": gen_active,
                    "cap": gen_cap,
                    "available": gen_avail,
                    "cooldownSeconds": gen_cd,
                    "reason": self.cooldown_reason_for("gen"),
                },
                "split": {
                    "active": split_active,
                    "cap": split_cap,
                    "available": split_avail,
                    "cooldownSeconds": split_cd,
                    "reason": self.cooldown_reason_for("split"),
                },
            },
            "workers": workers_list,
            "activeTasks": active_tasks,
            "extensionInfo": ext_info_compat,
        }

    async def _handle_clear_cooldown(self, request: web.Request) -> web.Response:
        try:
            body = await request.json()
        except Exception:
            body = {}
        pool = str(body.get("pool") or "all").strip().lower()
        account = body.get("account")
        acc_int = int(account) if account is not None and str(account).isdigit() else None
        return web.json_response(self.clear_cooldown(pool, account=acc_int))

    async def _handle_health(self, _request: web.Request) -> web.Response:
        return web.json_response(self._local_status())

    async def _handle_http_command(self, request: web.Request) -> web.Response:
        payload = await request.json()
        timeout = float(payload.get("timeoutSeconds", 150)) + 25.0
        try:
            result = await self._send_command_as_leader(payload, timeout=timeout)
            return web.json_response(result)
        except Exception as exc:
            return web.json_response({"ok": False, "error": str(exc)}, status=500)

    async def _handle_http_result(self, request: web.Request) -> web.Response:
        """接收 Chrome 扩展通过 HTTP POST 回传的大体积多图结果（彻底规避 Chrome WebSocket 单帧大小上限）。"""
        data = await request.json()
        req_id = data.get("requestId")
        fut = self.pending.pop(req_id, None)
        self.pending_meta.pop(req_id, None)
        if fut and not fut.done():
            fut.set_result(data)
            return web.json_response({"ok": True, "delivered": True})
        return web.json_response({"ok": False, "delivered": False, "error": "requestId not pending"})

    async def _handle_win32_window(self, request: web.Request) -> web.Response:
        """Windows 屏幕外幕后唤醒/还原接口：让最小化 Chrome 在屏幕外 0 闪屏完成 CDP 真实鼠标点击。"""
        try:
            data = await request.json()
        except Exception:
            data = {}
        action = str(data.get("action") or "").strip().lower()
        if action == "wake_offscreen":
            title_hint = str(data.get("titleHint") or "")
            max_hold = float(data.get("maxHoldSeconds") or 12.0)
            res = await asyncio.to_thread(_win32_waker.wake_offscreen, title_hint, max_hold)
            return web.json_response(res)
        if action == "restore":
            token = str(data.get("token") or "")
            res = await asyncio.to_thread(_win32_waker.restore, token)
            return web.json_response(res)
        return web.json_response({"ok": False, "error": f"unsupported action: {action}"}, status=400)

    async def _dispatch_to_worker(
        self,
        worker: WorkerConn,
        payload: dict[str, Any],
        timeout: float,
        pool: str,
        is_failover: bool = False,
    ) -> dict[str, Any]:
        if not worker.alive:
            raise RuntimeError(f"Flow Chrome 扩展 [{worker.label}] 未连接")
        req_id = str(uuid.uuid4())
        fut: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        cmd_type = str(payload.get("type") or "")
        self.pending[req_id] = fut
        self.pending_meta[req_id] = {
            "pool": pool,
            "cmdType": cmd_type,
            "sessionId": str(payload.get("sessionId") or ""),
            "workerId": worker.worker_id,
            "workerLabel": worker.label,
            "startedAt": time.time(),
        }
        # 针对 split_layers 按账号安全解析默认自定义工具 URL，绝不把账号 1 的私有工具链接串发给账号 2！
        # 即使调用方首次显式传了 tool_url，发生自动 Failover 换账号时也强制切换为目标账号自己的工具 URL。
        eff_payload = dict(payload)
        if cmd_type == "split_layers" and (is_failover or not eff_payload.get("explicitToolUrl")):
            per_acc_url = _resolve_default_extract_tool_url(worker.slot_num)
            eff_payload["toolUrl"] = per_acc_url
            if is_failover:
                eff_payload["explicitToolUrl"] = False

        message = {**eff_payload, "requestId": req_id}
        if pool == "split":
            worker.split_active += 1
        elif pool == "gen":
            worker.gen_active += 1
        try:
            await worker.ws.send_json(message)
            res = await asyncio.wait_for(fut, timeout=timeout)
            if isinstance(res, dict):
                res.setdefault("workerLabel", worker.label)
                res.setdefault("account", worker.slot_num)
            return res
        except asyncio.TimeoutError:
            self.pending.pop(req_id, None)
            self.pending_meta.pop(req_id, None)
            raise RuntimeError(
                f"等待 Flow Chrome 扩展 [{worker.label}] 执行超时（>{int(timeout)}s），请查看对应 Flow 标签页状态。"
            )
        except Exception:
            self.pending.pop(req_id, None)
            self.pending_meta.pop(req_id, None)
            raise
        finally:
            if pool == "split":
                worker.split_active = max(0, worker.split_active - 1)
            elif pool == "gen":
                worker.gen_active = max(0, worker.gen_active - 1)

    async def _send_command_as_leader(
        self, payload: dict[str, Any], timeout: float
    ) -> dict[str, Any]:
        cmd_type = payload.get("type")
        req_account = payload.get("account")
        acc_int = int(req_account) if req_account is not None and str(req_account).isdigit() else None

        if not self.extension_connected:
            raise RuntimeError(
                f"Flow Chrome 扩展未连接本地 Bridge (ws://{self.host}:{self.port}/ws)。请确认：\n"
                "1. 已在 chrome://extensions/ 加载 google_flow/chrome_extension 扩展；\n"
                "2. Chrome 浏览器已打开且点击扩展图标显示「已连接」。"
            )

        if cmd_type not in (
            "generate_image",
            "split_layers",
            "grid_architect",
            "sticker_maker",
            "parallax_poster",
            "mask_magic",
        ):
            # 诊断/探测类命令：若传了 tabId 则精准路由到拥有该 tabId 的浏览器，否则走指定账号或主账号
            target_worker: WorkerConn | None = None
            tab_id = payload.get("tabId")
            if isinstance(tab_id, int):
                for w in self._alive_workers():
                    if any(t.get("id") == tab_id for t in (w.ext_info.get("flowTabs") or [])):
                        target_worker = w
                        break
            if target_worker is None and acc_int is not None:
                for w in self._alive_workers():
                    if w.slot_num == acc_int:
                        target_worker = w
                        break
            if target_worker is None:
                target_worker = self._primary_worker()
            assert target_worker is not None
            return await self._dispatch_to_worker(target_worker, payload, timeout=timeout, pool="other")

        pool = self._pool_for_cmd(cmd_type)
        pool_label = "Flow 图层拆分" if pool == "split" else "Google Flow 生图"
        ignore_cd = bool(payload.get("ignoreCooldown"))
        session_id = payload.get("sessionId")
        session_lock = self._get_session_lock(session_id)

        async def _execute_with_failover() -> dict[str, Any]:
            tried_wids: set[str] = set()
            last_res: dict[str, Any] | None = None
            max_failovers = max(1, len(self._alive_workers())) if acc_int is None else 1
            wants_custom_prompt = bool(cmd_type == "split_layers" and str(payload.get("splitPrompt") or "").strip())

            for attempt in range(max_failovers):
                worker = self._pick_worker(
                    pool=pool,
                    session_id=session_id,
                    account=acc_int,
                    exclude_worker_ids=tried_wids,
                    ignore_cooldown=ignore_cd,
                    prefer_custom_extract=wants_custom_prompt,
                )
                if worker is None:
                    if last_res is not None:
                        return last_res
                    pool_cd = self.cooldown_remaining_for(pool)
                    pool_reason = self.cooldown_reason_for(pool)
                    hint = (
                        "请稍候重试或使用 ignore_cooldown=True 强制尝试。"
                        if pool == "split"
                        else "已秒级跳过防卡死；请优先改用 gemini_web / builtin 或保底通道。"
                    )
                    return {
                        "ok": False,
                        "rateLimited": True,
                        "cooldownSeconds": pool_cd,
                        "error": (
                            f"{pool_label} 所有在线账号均处于独立限流熔断冷却中（最快恢复剩余 {pool_cd}s，"
                            f"原因：{pool_reason or '近期触发限流'}），{hint}"
                        ),
                    }

                tried_wids.add(worker.worker_id)
                if pool == "gen" and session_id:
                    self._session_worker[session_id] = worker.worker_id

                sem = worker.split_sem if pool == "split" else worker.gen_sem
                async with sem:
                    res = await self._dispatch_to_worker(
                        worker,
                        payload,
                        timeout=timeout,
                        pool=pool,
                        is_failover=(attempt > 0),
                    )
                last_res = res

                if isinstance(res, dict) and res.get("rateLimited"):
                    cd = int(res.get("cooldownSeconds") or DEFAULT_RATE_LIMIT_COOLDOWN)
                    worker.record_rate_limit(cd, str(res.get("error") or f"{pool_label} rate limited"), pool=pool)
                    # 若还有其他未冷却在线账号，无缝自动故障转移到下一账号重试！
                    next_candidate = self._pick_worker(
                        pool=pool,
                        session_id=None,
                        account=acc_int,
                        exclude_worker_ids=tried_wids,
                        ignore_cooldown=False,
                    )
                    if next_candidate is not None:
                        logger.info(
                            "[%s] %s 触发限流/风控，自动无缝故障转移至 [%s] 重试！",
                            pool_label,
                            worker.label,
                            next_candidate.label,
                        )
                        continue
                return res
            return last_res or {"ok": False, "error": f"{pool_label} 无可用浏览器账号"}

        if session_lock is not None:
            async with session_lock:
                return await _execute_with_failover()
        return await _execute_with_failover()

    async def get_status(self) -> dict[str, Any]:
        if self.mode == "leader":
            return self._local_status()
        try:
            async with aiohttp.ClientSession(
                timeout=aiohttp.ClientTimeout(total=8)
            ) as session:
                async with session.get(f"http://{self.host}:{self.port}/health") as resp:
                    data = await resp.json()
                    data["localProcessMode"] = "follower"
                    return data
        except Exception as exc:
            return {
                "ok": False,
                "mode": "follower",
                "error": f"无法连接本地 Flow Leader Bridge (http://{self.host}:{self.port}): {exc}",
            }

    async def send_command(
        self, payload: dict[str, Any], timeout: float = 180.0
    ) -> dict[str, Any]:
        if self.mode == "leader":
            return await self._send_command_as_leader(payload, timeout=timeout)
        async with aiohttp.ClientSession(
            timeout=aiohttp.ClientTimeout(total=timeout + 15.0)
        ) as session:
            async with session.post(
                f"http://{self.host}:{self.port}/api/command",
                json=payload,
            ) as resp:
                return await resp.json()


bridge = FlowBridge()


@asynccontextmanager
async def _lifespan(_server: FastMCP):
    await bridge.start()
    try:
        yield
    finally:
        await bridge.stop()


mcp = FastMCP("google-flow", lifespan=_lifespan)

FLOW_JOBS: dict[str, dict[str, Any]] = {}
TOOL_WAIT_BUDGET_SECONDS = float(os.environ.get("GOOGLE_FLOW_TOOL_BUDGET", "150"))


@mcp.tool()
async def flow_status(include_all_sessions: bool = False) -> str:
    """
    检查 Google Flow MCP 本地 Bridge、Chrome 扩展连接状态、Flow 标签页与限流冷却状态。

    Args:
        include_all_sessions: 默认 False，仅返回当前打开着标签页的活跃会话及总数统计（避免上千行历史会话撑爆对话上下文）；传 True 返回全部历史会话映射。
    """
    status = await bridge.get_status()
    if not include_all_sessions and isinstance(status, dict):
        ext = status.get("extensionInfo")
        if isinstance(ext, dict) and isinstance(ext.get("managedSessions"), list):
            all_sess = ext["managedSessions"]
            active_sess = [s for s in all_sess if isinstance(s, dict) and s.get("tabId") is not None]
            ext = dict(ext)
            ext["managedSessionTotalCount"] = len(all_sess)
            ext["managedSessions"] = active_sess
            status = dict(status)
            status["extensionInfo"] = ext
    return json.dumps(status, ensure_ascii=False, indent=2)


@mcp.tool()
async def flow_probe_dom(session_id: str | None = None) -> str:
    """深度探测 https://labs.google/fx/tools/flow 页面真实 DOM（输入框、按钮、上传口、模型控件、Toast 与底层 API 请求）。"""
    payload: dict[str, Any] = {"type": "probe_dom"}
    if session_id:
        payload["sessionId"] = session_id.strip()
    result = await bridge.send_command(payload, timeout=25.0)
    return json.dumps(result, ensure_ascii=False, indent=2)


async def _run_and_save(
    payload: dict[str, Any],
    output_path: str,
    effective_session_id: str,
    timeout_seconds: int,
    lease_id: str | None,
) -> str:
    rate_limited = False
    cooldown_sec = 0
    try:
        result = await bridge.send_command(payload, timeout=float(timeout_seconds) + 25.0)
        if not result.get("ok"):
            err = result.get("error") or "未知错误"
            rate_limited = bool(result.get("rateLimited"))
            is_daily_quota = any(
                kw in err.lower() for kw in ("daily limit", "daily quota", "0 images left", "每日上限", "每日限额")
            )
            default_cd = DAILY_QUOTA_COOLDOWN if is_daily_quota else DEFAULT_RATE_LIMIT_COOLDOWN
            cooldown_sec = int(result.get("cooldownSeconds") or (default_cd if rate_limited else 0))
            if is_daily_quota and rate_limited:
                cooldown_sec = max(cooldown_sec, DAILY_QUOTA_COOLDOWN)
            detail: dict[str, Any] = {"ok": False, "error": err}
            if rate_limited:
                detail["rateLimited"] = True
                detail["cooldownSeconds"] = cooldown_sec
            if result.get("httpStatus") is not None:
                detail["httpStatus"] = result["httpStatus"]
            if result.get("tabId"):
                detail["tabId"] = result["tabId"]
            if result.get("debug"):
                detail["debug"] = result["debug"]
            logger.warning(
                "Flow 生图失败 [session=%s tab=%s rateLimited=%s http=%s]: %s",
                effective_session_id,
                result.get("tabId"),
                rate_limited,
                result.get("httpStatus"),
                err,
            )
            return json.dumps(detail, ensure_ascii=False, indent=2)

        images = result.get("images") or []
        if not images:
            return json.dumps(
                {
                    "ok": False,
                    "error": "Flow 扩展返回成功但未包含图片数据",
                    "debug": result.get("debug"),
                },
                ensure_ascii=False,
                indent=2,
            )

        decoded_items: list[tuple[bytes, str, tuple[int, int] | None, dict[str, Any]]] = []
        for item in images:
            b64 = item.get("base64", "")
            if "," in b64 and b64.startswith("data:"):
                b64 = b64.split(",", 1)[1]
            raw = base64.b64decode(b64)
            ext, dims = _detect_image_info(raw)
            decoded_items.append((raw, ext, dims, item))

        target_paths = _resolve_output_targets(
            output_path, len(decoded_items), [x[1] for x in decoded_items]
        )

        saved: list[dict[str, Any]] = []
        for (raw, ext, dims, meta), save_path in zip(decoded_items, target_paths):
            final_bytes = raw
            final_ext = ext
            final_dims = list(dims) if dims else [meta.get("width"), meta.get("height")]
            has_alpha = None
            target_ext = save_path.suffix.lower()

            if PILImage is not None:
                try:
                    with PILImage.open(BytesIO(raw)) as im:
                        final_dims = [im.width, im.height]
                        has_alpha = "A" in im.getbands()
                        ext_to_fmt = {
                            ".png": "PNG",
                            ".webp": "WEBP",
                            ".jpg": "JPEG",
                            ".jpeg": "JPEG",
                            ".gif": "GIF",
                        }
                        desired_fmt = ext_to_fmt.get(target_ext)
                        actual_fmt = (im.format or "").upper()
                        if desired_fmt and actual_fmt != desired_fmt:
                            buf = BytesIO()
                            out_im = im.convert("RGB") if desired_fmt == "JPEG" else im
                            save_kwargs: dict[str, Any] = {}
                            if desired_fmt == "WEBP":
                                save_kwargs["lossless"] = True
                            elif desired_fmt == "JPEG":
                                save_kwargs["quality"] = 95
                            out_im.save(buf, format=desired_fmt, **save_kwargs)
                            final_bytes = buf.getvalue()
                            final_ext = target_ext
                except Exception as conv_exc:
                    logger.warning("Pillow 无损封装失败，按原始字节写入: %s", conv_exc)

            save_path.write_bytes(final_bytes)
            saved.append(
                {
                    "path": str(save_path),
                    "bytes": len(final_bytes),
                    "detectedFormat": ext.lstrip("."),
                    "savedFormat": final_ext.lstrip("."),
                    "pixelSize": final_dims,
                    "hasAlpha": has_alpha,
                    "sourceUrl": meta.get("sourceUrl"),
                }
            )
            logger.info("已保存 Flow 生成图片: %s (%d bytes)", save_path, len(final_bytes))

        summary = {
            "ok": True,
            "count": len(saved),
            "savedFiles": saved,
            "sessionId": effective_session_id,
            "tabId": result.get("tabId"),
            "uploadMethod": result.get("uploadMethod"),
            "elapsedSeconds": result.get("elapsedSeconds"),
        }
        return json.dumps(summary, ensure_ascii=False, indent=2)
    finally:
        await _notify_slot_broker_release(
            lease_id=lease_id,
            cooldown_seconds=cooldown_sec if rate_limited else 0,
        )


async def _flow_job_runner(
    job_id: str,
    payload: dict[str, Any],
    output_path: str,
    sid: str,
    tsec: int,
    lease_id: str | None,
) -> None:
    job = FLOW_JOBS[job_id]
    try:
        job["result"] = await _run_and_save(payload, output_path, sid, tsec, lease_id)
    except Exception as exc:
        job["result"] = json.dumps(
            {"ok": False, "error": f"Flow 后台生图任务异常: {exc}"},
            ensure_ascii=False,
            indent=2,
        )
    finally:
        job["done"] = True
        job["finishedAt"] = time.time()
        logger.info("Flow 后台生图任务结束: %s", job_id)


@mcp.tool()
async def flow_generate_image(
    prompt: str,
    output_path: str,
    reference_images: list[str] | None = None,
    aspect_ratio: str | None = None,
    session_id: str | None = None,
    new_project: bool = False,
    timeout_seconds: int = 120,
    lease_id: str | None = None,
    ignore_cooldown: bool = False,
    fallback_model: str | None = None,
) -> str:
    """
    通过已登录的 Chrome 扩展全自动操作 Google Labs Flow (https://labs.google/fx/tools/flow) 生成图片并无损保存至本地。
    内置网络级限流监测：一旦遇 429/403/限流提示几秒内立刻中止并自动上报全局冷却，绝不卡死对话！

    Args:
        prompt: 生图提示词（建议英文，透明底游戏素材务必写明 transparent background / isolated PNG with true alpha）。
        output_path: 图片保存绝对路径（如 D:/assets/hero.png；生成多张时自动加 _1, _2）。
        reference_images: 可选，参考图绝对路径列表（用于垫图生成/风格统一/拆件）。
        aspect_ratio: 可选，画幅比例提示（如 "1:1"、"16:9"、"9:16"、"4:3"）。
        session_id: 强烈建议传入当前对话 ID，实现 1 对 1 专属 Flow 项目标签页复用。
        new_project: 是否强制在 Flow 中新建一个空白项目（默认 false 复用已绑定项目页）。
        timeout_seconds: 最大等待生成秒数（默认 160）。
        lease_id: 可选，从全局槽位调度器申请到的 flow 租约 ID，完成后自动归还（遇限流自动上报 300s 冷却）。
        ignore_cooldown: 是否强制忽略本地限流冷却期（默认 false）。
        fallback_model: 可选，当 Nano Banana 3 每日限额耗尽时自动点击页面切换的备选模型名（如 "Nano Banana Pro"、"Nano Banana 2.1"、"Nano Banana 2 Lite"）。仅推荐用于不需要原生透明底的背景图、海报、UI 效果图；需要原生透明底（RGBA）的角色/道具/拆件请保持默认 None 直接熔断切走。
    """
    clean_prompt = (prompt or "").strip()
    if not clean_prompt:
        return json.dumps({"ok": False, "error": "prompt 不能为空"}, ensure_ascii=False)

    encoded_refs: list[dict[str, Any]] = []
    if reference_images:
        for img_path in reference_images:
            encoded_refs.append(_encode_reference_image(img_path))

    effective_session_id = (
        session_id.strip() if session_id and session_id.strip() else f"flow_{uuid.uuid4().hex[:8]}"
    )

    payload: dict[str, Any] = {
        "type": "generate_image",
        "prompt": clean_prompt,
        "referenceImages": encoded_refs,
        "aspectRatio": aspect_ratio.strip() if aspect_ratio else None,
        "sessionId": effective_session_id,
        "newProject": bool(new_project),
        "timeoutSeconds": max(30, min(int(timeout_seconds), 480)),
        "ignoreCooldown": bool(ignore_cooldown),
        "fallbackModel": fallback_model.strip() if fallback_model and fallback_model.strip() else None,
    }

    job_id = f"flow_job_{uuid.uuid4().hex[:10]}"
    now = time.time()
    for old_id, old_job in list(FLOW_JOBS.items()):
        if old_job.get("done") and now - float(old_job.get("finishedAt") or 0) > 1800:
            FLOW_JOBS.pop(old_id, None)

    FLOW_JOBS[job_id] = {
        "jobId": job_id,
        "sessionId": effective_session_id,
        "outputPath": str(Path(output_path).expanduser().resolve()),
        "startedAt": now,
        "finishedAt": None,
        "done": False,
        "result": None,
    }
    task = asyncio.create_task(
        _flow_job_runner(
            job_id,
            payload,
            output_path,
            effective_session_id,
            payload["timeoutSeconds"],
            lease_id.strip() if lease_id and lease_id.strip() else None,
        )
    )
    FLOW_JOBS[job_id]["task"] = task

    wait_budget = min(float(payload["timeoutSeconds"]) + 20.0, TOOL_WAIT_BUDGET_SECONDS)
    done_set, _ = await asyncio.wait({task}, timeout=wait_budget)
    if task in done_set:
        return str(FLOW_JOBS[job_id]["result"])

    return json.dumps(
        {
            "ok": False,
            "pending": True,
            "jobId": job_id,
            "sessionId": effective_session_id,
            "outputPath": FLOW_JOBS[job_id]["outputPath"],
            "message": (
                f"Flow 生图任务仍在后台执行中（已运行 {int(time.time() - now)}s）。"
                f"为避免 MCP 180 秒超时中断，已先行返回 jobId={job_id}；"
                "请等待 20~40 秒后调用 flow_get_result(job_id) 获取落盘结果。"
            ),
        },
        ensure_ascii=False,
        indent=2,
    )


@mcp.tool()
async def flow_get_result(job_id: str) -> str:
    """查询后台运行中的 Flow 生图/分图层任务状态或直接获取已落盘结果。"""
    job = FLOW_JOBS.get((job_id or "").strip())
    if not job:
        return json.dumps(
            {"ok": False, "error": f"未找到任务 {job_id}（可能已过期或由其他窗口发起）"},
            ensure_ascii=False,
            indent=2,
        )
    if job["done"]:
        return str(job["result"])

    elapsed = int(time.time() - float(job["startedAt"]))
    return json.dumps(
        {
            "ok": False,
            "pending": True,
            "jobId": job["jobId"],
            "sessionId": job["sessionId"],
            "outputPath": job["outputPath"],
            "elapsedSeconds": elapsed,
            "message": f"Flow 任务仍在后台运行中（已运行 {elapsed}s），请稍后再次调用 flow_get_result。",
        },
        ensure_ascii=False,
        indent=2,
    )


def _sanitize_layer_name(name: str, fallback: str) -> str:
    cleaned = "".join(ch if (ch.isalnum() or ch in ("_", "-")) else "_" for ch in (name or "").strip().lower())
    while "__" in cleaned:
        cleaned = cleaned.replace("__", "_")
    cleaned = cleaned.strip("_")
    return cleaned or fallback


async def _run_split_layers_and_save(
    payload: dict[str, Any],
    output_dir: str,
    effective_session_id: str,
    timeout_seconds: int,
) -> str:
    result = await bridge.send_command(payload, timeout=timeout_seconds + 35)
    if not result.get("ok"):
        return json.dumps(result, ensure_ascii=False, indent=2)

    layers = result.get("layers") or []
    if not layers:
        return json.dumps(
            {
                "ok": False,
                "error": "Flow Image Extract 执行完成但未提取到有效透明图层",
                "rawResult": {k: v for k, v in result.items() if k != "layers"},
            },
            ensure_ascii=False,
            indent=2,
        )

    out_root = Path(output_dir).expanduser().resolve()
    out_root.mkdir(parents=True, exist_ok=True)

    saved_layers: list[dict[str, Any]] = []
    canvas_w = int((result.get("canvasSize") or {}).get("width") or 0)
    canvas_h = int((result.get("canvasSize") or {}).get("height") or 0)

    for idx, layer in enumerate(layers):
        b64 = layer.get("base64") or ""
        if "," in b64 and b64.startswith("data:"):
            b64 = b64.split(",", 1)[1]
        raw = base64.b64decode(b64)
        ext, dims = _detect_image_info(raw)
        has_alpha = None
        final_bytes = raw
        final_ext = ext
        final_dims = list(dims) if dims else [
            int(layer.get("naturalWidth") or layer.get("width") or 0),
            int(layer.get("naturalHeight") or layer.get("height") or 0),
        ]

        if PILImage is not None:
            try:
                with PILImage.open(BytesIO(raw)) as im:
                    has_alpha = "A" in im.getbands()
                    final_dims = [im.width, im.height]
                    if ext != ".png":
                        buf = BytesIO()
                        im.save(buf, format="PNG")
                        final_bytes = buf.getvalue()
                        final_ext = ".png"
            except Exception as conv_exc:
                logger.warning("图层 Pillow 只读校验异常，按原始字节写入: %s", conv_exc)

        raw_name = str(layer.get("name") or f"layer_{idx}")
        safe_name = _sanitize_layer_name(raw_name, f"layer_{idx}")
        file_name = f"{idx:02d}_{safe_name}{final_ext}"
        save_path = out_root / file_name
        save_path.write_bytes(final_bytes)

        if final_dims[0] > canvas_w:
            canvas_w = final_dims[0]
        if final_dims[1] > canvas_h:
            canvas_h = final_dims[1]

        saved_layers.append(
            {
                "zOrder": idx,
                "name": raw_name,
                "file": file_name,
                "path": str(save_path),
                "bytes": len(final_bytes),
                "pixelSize": final_dims,
                "x": int(layer.get("left") or 0),
                "y": int(layer.get("top") or 0),
                "width": int(layer.get("width") or final_dims[0]),
                "height": int(layer.get("height") or final_dims[1]),
                "zTransform": layer.get("zTransform"),
                "hasAlpha": has_alpha,
            }
        )
        logger.info("已保存 Flow 拆分图层: %s (%d bytes, %s)", save_path, len(final_bytes), final_dims)

    manifest = {
        "sourceImage": payload.get("imagePath"),
        "splitPrompt": payload.get("splitPrompt") or "",
        "canvasSize": {"width": canvas_w, "height": canvas_h},
        "layerCount": len(saved_layers),
        "toolUrl": result.get("toolUrl"),
        "elapsedSeconds": result.get("elapsedSeconds"),
        "layers": saved_layers,
    }
    manifest_path = out_root / "layers_manifest.json"
    manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    summary = {
        "ok": True,
        "count": len(saved_layers),
        "outputDir": str(out_root),
        "manifestPath": str(manifest_path),
        "canvasSize": manifest["canvasSize"],
        "layers": saved_layers,
        "sessionId": effective_session_id,
        "account": result.get("account"),
        "workerLabel": result.get("workerLabel"),
        "tabId": result.get("tabId"),
        "toolUrl": result.get("toolUrl"),
        "elapsedSeconds": result.get("elapsedSeconds"),
    }
    return json.dumps(summary, ensure_ascii=False, indent=2)


async def _flow_split_job_runner(
    job_id: str,
    payload: dict[str, Any],
    output_dir: str,
    sid: str,
    tsec: int,
) -> None:
    job = FLOW_JOBS[job_id]
    try:
        job["result"] = await _run_split_layers_and_save(payload, output_dir, sid, tsec)
    except Exception as exc:
        job["result"] = json.dumps(
            {"ok": False, "error": f"Flow 后台分图层任务异常: {exc}"},
            ensure_ascii=False,
            indent=2,
        )
    finally:
        job["done"] = True
        job["finishedAt"] = time.time()
        logger.info("Flow 后台分图层任务结束: %s", job_id)


@mcp.tool()
async def flow_split_layers(
    image_path: str,
    output_dir: str,
    split_prompt: str | None = None,
    tool_url: str | None = None,
    account: int | None = None,
    session_id: str | None = None,
    timeout_seconds: int = 180,
    ignore_cooldown: bool = False,
) -> str:
    """
    通过 Google Flow 内置 Nano Banana 3 分图层工具（Image Extract）全自动将一张平面图片（UI 效果图 / 角色立绘 / 场景图）
    拆分为多个独立透明背景（RGBA）PNG 图层（并自动补全被前景遮挡的区域），同时输出带精确坐标的 layers_manifest.json。
    支持多 Chrome 账号池（双账号最高 10 路并行 + 单号触限/风控自动无缝切另一账号重试）。

    Args:
        image_path: 待拆分图片的本地绝对路径（PNG/JPG/WEBP）。
        output_dir: 拆分后各透明图层 PNG 与 layers_manifest.json 的保存目录（绝对路径，自动创建）。
        split_prompt: 可选，自定义拆分指令（适用于在 Flow 工具构建台开启了「指定拆分方式」的增强版 Image Extract；留空则按默认自动拆分）。
        tool_url: 可选，显式指定某个 Flow Image Extract 工具页 URL（留空时由各账号自动读取各自绑定的增强版或默认工具页，互不串号）。
        account: 可选，指定执行的浏览器账号编号（如 1 或 2；留空则自动多账号负载均衡并在触限时自动故障转移）。
        session_id: 可选，会话 ID（留空时自动分配独立并发槽位）。
        timeout_seconds: 最大等待拆分秒数（默认 180）。
        ignore_cooldown: 是否强制忽略本地限流冷却期（默认 false）。
    """
    src_path = Path(image_path).expanduser().resolve()
    if not src_path.exists() or not src_path.is_file():
        return json.dumps(
            {"ok": False, "error": f"待拆分图片不存在: {src_path}"},
            ensure_ascii=False,
            indent=2,
        )

    effective_session_id = (
        session_id.strip() if session_id and session_id.strip() else f"flow_split_{uuid.uuid4().hex[:8]}"
    )
    tsec = max(45, min(int(timeout_seconds), 480))
    explicit_tool_url = (tool_url or "").strip() or None

    payload: dict[str, Any] = {
        "type": "split_layers",
        "imagePath": str(src_path),
        "splitPrompt": (split_prompt or "").strip(),
        "toolUrl": explicit_tool_url,
        "explicitToolUrl": bool(explicit_tool_url),
        "account": account,
        "sessionId": effective_session_id,
        "timeoutSeconds": tsec,
        "ignoreCooldown": bool(ignore_cooldown),
    }

    job_id = f"flow_split_{uuid.uuid4().hex[:10]}"
    now = time.time()
    for old_id, old_job in list(FLOW_JOBS.items()):
        if old_job.get("done") and now - float(old_job.get("finishedAt") or 0) > 1800:
            FLOW_JOBS.pop(old_id, None)

    FLOW_JOBS[job_id] = {
        "jobId": job_id,
        "sessionId": effective_session_id,
        "outputPath": str(Path(output_dir).expanduser().resolve()),
        "startedAt": now,
        "finishedAt": None,
        "done": False,
        "result": None,
    }
    task = asyncio.create_task(
        _flow_split_job_runner(job_id, payload, output_dir, effective_session_id, tsec)
    )
    FLOW_JOBS[job_id]["task"] = task

    wait_budget = min(float(tsec) + 20.0, TOOL_WAIT_BUDGET_SECONDS)
    done_set, _ = await asyncio.wait({task}, timeout=wait_budget)
    if task in done_set:
        return str(FLOW_JOBS[job_id]["result"])

    return json.dumps(
        {
            "ok": False,
            "pending": True,
            "jobId": job_id,
            "sessionId": effective_session_id,
            "outputPath": FLOW_JOBS[job_id]["outputPath"],
            "message": (
                f"Flow 图层拆分仍在后台执行中（已运行 {int(time.time() - now)}s）。"
                f"为避免 MCP 180 秒超时中断，已先行返回 jobId={job_id}；"
                "请等待 20~40 秒后调用 flow_get_result(job_id) 获取全部透明图层与 layers_manifest.json。"
            ),
        },
        ensure_ascii=False,
        indent=2,
    )


def _save_b64_as_png(b64_str: str, save_path: Path) -> dict[str, Any]:
    """无损解包并按标准 PNG 容器写入，严禁修改任何 RGBA 像素。"""
    clean_b64 = b64_str.split(",", 1)[1] if ("," in b64_str and b64_str.startswith("data:")) else b64_str
    raw = base64.b64decode(clean_b64)
    ext, dims = _detect_image_info(raw)
    has_alpha = None
    final_bytes = raw
    final_dims = list(dims) if dims else [0, 0]

    if PILImage is not None:
        try:
            with PILImage.open(BytesIO(raw)) as im:
                has_alpha = "A" in im.getbands()
                final_dims = [im.width, im.height]
                if ext != ".png":
                    buf = BytesIO()
                    im.save(buf, format="PNG")
                    final_bytes = buf.getvalue()
        except Exception as exc:
            logger.warning("Pillow 无损 PNG 容器转换跳过: %s", exc)

    save_path.parent.mkdir(parents=True, exist_ok=True)
    save_path.write_bytes(final_bytes)
    return {
        "path": str(save_path),
        "bytes": len(final_bytes),
        "pixelSize": final_dims,
        "hasAlpha": has_alpha,
    }


async def _dispatch_bg_job(
    job_prefix: str,
    session_id: str,
    output_target: str,
    timeout_seconds: int,
    coro_factory,
) -> str:
    job_id = f"{job_prefix}_{uuid.uuid4().hex[:10]}"
    now = time.time()
    for old_id, old_job in list(FLOW_JOBS.items()):
        if old_job.get("done") and now - float(old_job.get("finishedAt") or 0) > 1800:
            FLOW_JOBS.pop(old_id, None)

    FLOW_JOBS[job_id] = {
        "jobId": job_id,
        "sessionId": session_id,
        "outputPath": output_target,
        "startedAt": now,
        "finishedAt": None,
        "done": False,
        "result": None,
    }

    async def _runner() -> None:
        try:
            FLOW_JOBS[job_id]["result"] = await coro_factory()
        except Exception as exc:
            FLOW_JOBS[job_id]["result"] = json.dumps(
                {"ok": False, "error": f"Flow 工具后台任务异常: {exc}"},
                ensure_ascii=False,
                indent=2,
            )
        finally:
            FLOW_JOBS[job_id]["done"] = True
            FLOW_JOBS[job_id]["finishedAt"] = time.time()

    task = asyncio.create_task(_runner())
    FLOW_JOBS[job_id]["task"] = task

    wait_budget = min(float(timeout_seconds) + 20.0, TOOL_WAIT_BUDGET_SECONDS)
    done_set, _ = await asyncio.wait({task}, timeout=wait_budget)
    if task in done_set:
        return str(FLOW_JOBS[job_id]["result"])

    return json.dumps(
        {
            "ok": False,
            "pending": True,
            "jobId": job_id,
            "sessionId": session_id,
            "outputPath": output_target,
            "message": (
                f"Flow 工具任务仍在后台执行中（已运行 {int(time.time() - now)}s）。"
                f"为避免 MCP 180 秒超时中断，已先行返回 jobId={job_id}；"
                "请等待 20~40 秒后调用 flow_get_result(job_id) 获取落盘结果。"
            ),
        },
        ensure_ascii=False,
        indent=2,
    )


@mcp.tool()
async def flow_grid_architect(
    prompt: str,
    output_dir: str,
    aspect_ratio: str = "16:9",
    mode: str = "unified",
    enhance_to_1k: bool = False,
    timeout_seconds: int = 180,
    ignore_cooldown: bool = False,
) -> str:
    """
    通过 Google Flow 内置工具「Grid Architect」一次生成风格完全一致的多格图集，并自动按格拆出多张独立单图保存至本地。
    非常适合游戏开发批量产道具图标、技能图标套组、角色多表情/多动作序列帧与分镜。

    Args:
        prompt: 主题或分镜提示词（建议英文，如 4 种风格统一的 RPG 药水图标 / 角色 4 格动作）。
        output_dir: 独立单图与 grid_manifest.json 的保存目录绝对路径（自动创建）。
        aspect_ratio: 画面比例（如 "16:9"、"1:1"、"9:16"，默认 "16:9"）。
        mode: 模式："unified"（统一主题，默认）、"sequence"（分镜序列）、"wizard"（脚本自动分镜）。
        enhance_to_1k: 是否在生成后自动触发「ENHANCE ALL TO 1K」把全部单格超分增强到 1K 高清（默认 false，开启耗时增加约 40s）。
        timeout_seconds: 最大等待秒数（默认 180）。
        ignore_cooldown: 是否强制忽略本地限流冷却（默认 false）。
    """
    clean_prompt = (prompt or "").strip()
    if not clean_prompt:
        return json.dumps({"ok": False, "error": "prompt 不能为空"}, ensure_ascii=False)

    out_root = Path(output_dir).expanduser().resolve()
    tsec = max(45, min(int(timeout_seconds), 480))
    payload = {
        "type": "grid_architect",
        "prompt": clean_prompt,
        "aspectRatio": (aspect_ratio or "16:9").strip(),
        "mode": (mode or "unified").strip().lower(),
        "enhanceTo1k": bool(enhance_to_1k),
        "sessionId": "flow_grid_architect",
        "timeoutSeconds": tsec,
        "ignoreCooldown": bool(ignore_cooldown),
    }

    async def _exec() -> str:
        res = await bridge.send_command(payload, timeout=tsec + 35)
        if not res.get("ok"):
            return json.dumps(res, ensure_ascii=False, indent=2)
        shots = res.get("shots") or []
        if not shots:
            return json.dumps({"ok": False, "error": "Grid Architect 未返回有效单格图"}, ensure_ascii=False, indent=2)
        out_root.mkdir(parents=True, exist_ok=True)
        saved = []
        for idx, s in enumerate(shots, start=1):
            save_path = out_root / f"{idx:02d}_shot_{idx}.png"
            info = _save_b64_as_png(s.get("base64") or "", save_path)
            saved.append({"index": idx, "file": save_path.name, **info})
        manifest_path = out_root / "grid_manifest.json"
        manifest = {
            "prompt": clean_prompt,
            "mode": payload["mode"],
            "enhanceTo1k": bool(enhance_to_1k),
            "count": len(saved),
            "toolUrl": res.get("toolUrl"),
            "elapsedSeconds": res.get("elapsedSeconds"),
            "shots": saved,
        }
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        return json.dumps(
            {
                "ok": True,
                "count": len(saved),
                "outputDir": str(out_root),
                "manifestPath": str(manifest_path),
                "shots": saved,
                "tabId": res.get("tabId"),
                "elapsedSeconds": res.get("elapsedSeconds"),
            },
            ensure_ascii=False,
            indent=2,
        )

    return await _dispatch_bg_job("flow_grid", "flow_grid_architect", str(out_root), tsec, _exec)


@mcp.tool()
async def flow_sticker_maker(
    output_path: str,
    prompt: str | None = None,
    image_path: str | None = None,
    style: str = "no_style",
    material: str = "flat",
    border: bool = True,
    timeout_seconds: int = 120,
    ignore_cooldown: bool = False,
) -> str:
    """
    通过 Google Flow Nano Banana 3 工具「Sticker Maker」生成原生透明底（RGBA）贴纸/道具图标/徽章 PNG。
    支持纯文生贴纸（传 prompt）与图片转贴纸（传 image_path，可额外附 prompt 描述风格调整）。

    Args:
        output_path: 输出 PNG 文件绝对路径（如 D:/assets/potion_sticker.png）。
        prompt: 贴纸描述提示词（文生模式必填；图转模式可选用于风格修改）。
        image_path: 可选，参考/原图本地绝对路径（传入则进入图转贴纸模式）。
        style: 风格预设："no_style"（默认）、"die_cut_vinyl"、"risograph"、"woven_patch"、"polymer_clay"、"emblem"。
        material: 材质质感："flat"（默认）、"glossy"、"matte"、"puffy_3d"、"holographic"、"gold_foil"、"chrome_foil"、"glitter"。
        border: 是否开启贴纸白色外描边（默认 true；做纯游戏图标不想带白边可设为 false）。
        timeout_seconds: 最大等待秒数（默认 160）。
        ignore_cooldown: 是否强制忽略本地限流冷却（默认 false）。
    """
    clean_prompt = (prompt or "").strip()
    src_str = ""
    if image_path and image_path.strip():
        src_p = Path(image_path).expanduser().resolve()
        if not src_p.exists() or not src_p.is_file():
            return json.dumps({"ok": False, "error": f"输入图片不存在: {src_p}"}, ensure_ascii=False)
        src_str = str(src_p)
    if not clean_prompt and not src_str:
        return json.dumps({"ok": False, "error": "prompt 与 image_path 至少需要提供一个"}, ensure_ascii=False)

    dst_path = Path(output_path).expanduser().resolve()
    if dst_path.suffix.lower() != ".png":
        dst_path = dst_path.with_suffix(".png")
    tsec = max(45, min(int(timeout_seconds), 480))
    payload = {
        "type": "sticker_maker",
        "prompt": clean_prompt,
        "imagePath": src_str,
        "style": (style or "no_style").strip().lower(),
        "material": (material or "flat").strip().lower(),
        "border": bool(border),
        "sessionId": "flow_sticker_maker",
        "timeoutSeconds": tsec,
        "ignoreCooldown": bool(ignore_cooldown),
    }

    async def _exec() -> str:
        res = await bridge.send_command(payload, timeout=tsec + 35)
        if not res.get("ok"):
            return json.dumps(res, ensure_ascii=False, indent=2)
        img = res.get("image") or {}
        if not img.get("base64"):
            return json.dumps({"ok": False, "error": "Sticker Maker 未返回有效透明贴纸图像"}, ensure_ascii=False, indent=2)
        info = _save_b64_as_png(img["base64"], dst_path)
        return json.dumps(
            {
                "ok": True,
                **info,
                "style": res.get("style"),
                "material": res.get("material"),
                "border": res.get("border"),
                "tabId": res.get("tabId"),
                "toolUrl": res.get("toolUrl"),
                "elapsedSeconds": res.get("elapsedSeconds"),
            },
            ensure_ascii=False,
            indent=2,
        )

    return await _dispatch_bg_job("flow_sticker", "flow_sticker_maker", str(dst_path), tsec, _exec)


@mcp.tool()
async def flow_parallax_poster(
    output_dir: str,
    image_path: str | None = None,
    prompt: str | None = None,
    aspect_ratio: str = "3:4",
    timeout_seconds: int = 200,
    ignore_cooldown: bool = False,
) -> str:
    """
    通过 Google Flow Nano Banana 3 工具「Parallax Poster」将 2D 场景/海报一键拆成 2.5D 景深视差多层（原生 RGBA 透明 PNG + 每层语义名与精确 Z 深度）。
    支持传入已有平面图拆层（传 image_path），或纯文字直接生成并拆层（传 prompt）。适合横版卷轴/主界面多层视差背景！

    Args:
        output_dir: 各视差图层 PNG 与 parallax_manifest.json 的保存目录绝对路径（自动创建）。
        image_path: 可选，待拆分为 2.5D 视差层的本地图片绝对路径。
        prompt: 可选，若不传 image_path，则按此描述文字直接生成海报并自动拆成多层 2.5D 图层。
        aspect_ratio: 文字生成时的画幅比例："2:3"、"3:4"（默认）、"4:5"、"9:16"、"1:1"。
        timeout_seconds: 最大等待秒数（默认 200）。
        ignore_cooldown: 是否强制忽略本地限流冷却（默认 false）。
    """
    clean_prompt = (prompt or "").strip()
    src_str = ""
    if image_path and image_path.strip():
        src_p = Path(image_path).expanduser().resolve()
        if not src_p.exists() or not src_p.is_file():
            return json.dumps({"ok": False, "error": f"输入图片不存在: {src_p}"}, ensure_ascii=False)
        src_str = str(src_p)
    if not clean_prompt and not src_str:
        return json.dumps({"ok": False, "error": "image_path 与 prompt 至少需要提供一个"}, ensure_ascii=False)

    out_root = Path(output_dir).expanduser().resolve()
    tsec = max(60, min(int(timeout_seconds), 480))
    payload = {
        "type": "parallax_poster",
        "imagePath": src_str,
        "prompt": clean_prompt,
        "aspectRatio": (aspect_ratio or "3:4").strip(),
        "sessionId": "flow_parallax_poster",
        "timeoutSeconds": tsec,
        "ignoreCooldown": bool(ignore_cooldown),
    }

    async def _exec() -> str:
        res = await bridge.send_command(payload, timeout=tsec + 35)
        if not res.get("ok"):
            return json.dumps(res, ensure_ascii=False, indent=2)
        layers = res.get("layers") or []
        if not layers:
            return json.dumps({"ok": False, "error": "Parallax Poster 未返回有效 2.5D 视差层"}, ensure_ascii=False, indent=2)
        out_root.mkdir(parents=True, exist_ok=True)
        saved = []
        for idx, layer in enumerate(layers):
            raw_name = str(layer.get("name") or f"layer_{idx}")
            safe = _sanitize_layer_name(raw_name, f"layer_{idx}")
            save_path = out_root / f"{idx:02d}_{safe}.png"
            info = _save_b64_as_png(layer.get("base64") or "", save_path)
            saved.append(
                {
                    "zOrder": idx,
                    "name": raw_name,
                    "zDepth": layer.get("zDepth"),
                    "file": save_path.name,
                    **info,
                }
            )
        manifest_path = out_root / "parallax_manifest.json"
        manifest = {
            "sourceImage": src_str or None,
            "prompt": clean_prompt or None,
            "layerCount": len(saved),
            "toolUrl": res.get("toolUrl"),
            "elapsedSeconds": res.get("elapsedSeconds"),
            "layers": saved,
        }
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
        return json.dumps(
            {
                "ok": True,
                "count": len(saved),
                "outputDir": str(out_root),
                "manifestPath": str(manifest_path),
                "layers": saved,
                "tabId": res.get("tabId"),
                "elapsedSeconds": res.get("elapsedSeconds"),
            },
            ensure_ascii=False,
            indent=2,
        )

    return await _dispatch_bg_job("flow_parallax", "flow_parallax_poster", str(out_root), tsec, _exec)


@mcp.tool()
async def flow_mask_magic(
    image_path: str,
    prompt: str,
    output_path: str,
    select_points: list[list[float]] | None = None,
    timeout_seconds: int = 120,
    ignore_cooldown: bool = False,
) -> str:
    """
    通过 Google Flow 工具「Mask Magic」（内置 Nano Banana Pro 自动升级为 Nano Banana 3）进行 AI 语义分割选区与局部精准重绘。
    非常适合角色局部换装、换武器、换帽子/表情、精修局部穿帮而不改动原图其余像素！

    Args:
        image_path: 待局部编辑的原图本地绝对路径。
        prompt: 局部重绘指令（英文效果最佳，如 "replace the wizard hat with a golden Viking helmet"）。
        output_path: 编辑完成后的 PNG 保存绝对路径。
        select_points: 归一化点击坐标列表 [[x_ratio, y_ratio], ...]，范围 0.0~1.0（如 [[0.55, 0.25]] 表示点选画面中上方区域进行 SMART 语义分割；默认 [[0.5, 0.5]]）。
        timeout_seconds: 最大等待秒数（默认 160）。
        ignore_cooldown: 是否强制忽略本地限流冷却（默认 false）。
    """
    src_p = Path(image_path).expanduser().resolve()
    if not src_p.exists() or not src_p.is_file():
        return json.dumps({"ok": False, "error": f"待编辑图片不存在: {src_p}"}, ensure_ascii=False)
    clean_prompt = (prompt or "").strip()
    if not clean_prompt:
        return json.dumps({"ok": False, "error": "prompt 不能为空"}, ensure_ascii=False)

    dst_path = Path(output_path).expanduser().resolve()
    if dst_path.suffix.lower() != ".png":
        dst_path = dst_path.with_suffix(".png")
    pts = select_points if (select_points and len(select_points) > 0) else [[0.5, 0.5]]
    tsec = max(45, min(int(timeout_seconds), 480))
    payload = {
        "type": "mask_magic",
        "imagePath": str(src_p),
        "prompt": clean_prompt,
        "selectPoints": pts,
        "sessionId": "flow_mask_magic",
        "timeoutSeconds": tsec,
        "ignoreCooldown": bool(ignore_cooldown),
    }

    async def _exec() -> str:
        res = await bridge.send_command(payload, timeout=tsec + 35)
        if not res.get("ok"):
            return json.dumps(res, ensure_ascii=False, indent=2)
        img = res.get("image") or {}
        if not img.get("base64"):
            return json.dumps({"ok": False, "error": "Mask Magic 未返回有效重绘图像"}, ensure_ascii=False, indent=2)
        info = _save_b64_as_png(img["base64"], dst_path)
        return json.dumps(
            {
                "ok": True,
                **info,
                "selectPoints": res.get("selectPoints"),
                "tabId": res.get("tabId"),
                "toolUrl": res.get("toolUrl"),
                "elapsedSeconds": res.get("elapsedSeconds"),
            },
            ensure_ascii=False,
            indent=2,
        )

    return await _dispatch_bg_job("flow_mask", "flow_mask_magic", str(dst_path), tsec, _exec)


async def _run_bridge_only() -> None:
    """独立常驻 Bridge 模式（仅运行 :18924 Leader WebSocket/HTTP 池，不依赖单个 IDE stdio 生命周期）。"""
    await bridge.start()
    if bridge.mode != "leader":
        logger.warning("--bridge-only 启动退出：端口 %d 已被其他 Leader 占用", bridge.port)
        return
    try:
        while True:
            await asyncio.sleep(3600)
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    finally:
        await bridge.stop()


if __name__ == "__main__":
    if "--bridge-only" in sys.argv:
        asyncio.run(_run_bridge_only())
    else:
        mcp.run(transport="stdio")
