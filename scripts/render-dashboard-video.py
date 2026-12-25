#!/usr/bin/env python3

import argparse
import asyncio
import base64
from bisect import bisect_right
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import parse_qs, urlparse
from urllib.request import urlopen

from PIL import Image
import websockets

REPO_ROOT = Path(__file__).resolve().parents[1]
WEB_ROOT = REPO_ROOT / "web"
W, H = 1920, 1080


def find_chromium() -> str:
    candidates = [
        os.path.expanduser("~/.cache/ms-playwright/chromium-1248/chrome-linux64/chrome"),
        os.path.expanduser("~/.cache/ms-playwright/chromium-1234/chrome-linux64/chrome"),
        shutil.which("google-chrome"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
    ]
    for c in candidates:
        if c and Path(c).is_file():
            return str(c)
    raise RuntimeError("Could not find Chromium / Google Chrome executable")


def parse_iso(s: str) -> float:
    return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()


def probe_video(path: Path) -> dict:
    out = subprocess.check_output([
        "ffprobe", "-v", "error",
        "-show_entries", "format=duration:stream=codec_type,codec_name,width,height,r_frame_rate",
        "-of", "json", str(path),
    ], text=True)
    info = json.loads(out)
    dur = float(info["format"]["duration"])
    has_audio = any(s.get("codec_type") == "audio" for s in info.get("streams", []))
    return {"duration": dur, "has_audio": has_audio}


def has_nvenc() -> bool:
    try:
        res = subprocess.run([
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-f", "lavfi", "-i", "color=c=black:s=128x128:d=0.1",
            "-c:v", "h264_nvenc", "-f", "null", "-",
        ], capture_output=True, timeout=8)
        return res.returncode == 0
    except Exception:
        return False


def determine_capture_start(run_dir: Path, video_path: Path, duration: float) -> float:
    for sync_file in [video_path.with_name("capture-sync.json"), run_dir / "recording" / "capture-sync.json"]:
        if sync_file.is_file():
            data = json.loads(sync_file.read_text())
            if data.get("captureStartedAt"):
                return parse_iso(data["captureStartedAt"])
    for rec_json in [video_path.with_name("recording.json"), run_dir / "recording" / "recording.json"]:
        if rec_json.is_file():
            data = json.loads(rec_json.read_text())
            if data.get("finishedAt"):
                return parse_iso(data["finishedAt"]) - duration
            if data.get("startedAt"):
                return parse_iso(data["startedAt"])
    raise RuntimeError(f"Could not determine capture start timestamp for {video_path}")


def parse_view_status(text: str):
    health = None
    food = None
    m_v = re.search(r"Health\s+(\d+(?:\.\d+)?)/20,\s*hunger\s+(\d+(?:\.\d+)?)/20", text, re.I)
    if m_v:
        health = float(m_v.group(1))
        food = float(m_v.group(2))

    if "### Inventory" not in text:
        return health, food, None

    inv_section = text.split("### Inventory", 1)[1].split("\n### ", 1)[0]
    held_name = None
    m_held = re.search(r"-\s*Held:\s*([a-z0-9_]+)\s+x(\d+)", inv_section)
    if m_held:
        held_name = m_held.group(1)

    durabilities = {}
    for m_d in re.finditer(r"-\s*Durability:\s*([a-z0-9_]+)\s*\(slot\s+(\d+)[^)]*\)\s*(\d+)/(\d+)", inv_section):
        durabilities[int(m_d.group(2))] = {"remaining": int(m_d.group(3)), "maximum": int(m_d.group(4))}

    items = []
    equip_slots = {"head": 5, "torso": 6, "legs": 7, "feet": 8, "off-hand": 45}
    m_worn = re.search(r"-\s*Worn:\s*(.+)", inv_section)
    if m_worn:
        for part in m_worn.group(1).split(","):
            part = part.strip()
            for loc, slot_id in equip_slots.items():
                if part.startswith(loc + " "):
                    name = part[len(loc) + 1:].strip()
                    if name and name != "none":
                        items.append({
                            "slot": slot_id,
                            "name": name,
                            "count": 1,
                            "held": False,
                            "durability": durabilities.get(slot_id),
                        })

    held_marked = False
    for line in inv_section.splitlines():
        m_item = re.match(r"^-\s*([a-z0-9_]+)\s+x(\d+)\s+\(slots?\s+([0-9,\s]+)\)", line.strip())
        if not m_item:
            continue
        name = m_item.group(1)
        total = int(m_item.group(2))
        slots = [int(s.strip()) for s in m_item.group(3).split(",") if s.strip().isdigit()]
        if not slots:
            continue
        rem = total
        for idx, slot_id in enumerate(slots):
            if idx == len(slots) - 1:
                cnt = rem
            else:
                cnt = min(64, rem)
                rem -= cnt
            is_held = (not held_marked and name == held_name and 36 <= slot_id <= 44)
            if is_held:
                held_marked = True
            items.append({
                "slot": slot_id,
                "name": name,
                "count": max(1, cnt),
                "held": is_held,
                "durability": durabilities.get(slot_id),
            })

    return health, food, items


class ReplayTimeline:

    def __init__(self, run_dir: Path, capture_start_ts: float):
        self.run_dir = run_dir
        self.run_meta = json.loads((run_dir / "run.json").read_text()) if (run_dir / "run.json").is_file() else {}
        self.result_meta = json.loads((run_dir / "result.json").read_text()) if (run_dir / "result.json").is_file() else {}
        self.capture_start_ts = capture_start_ts

        self.activity = []
        self.act_ts = []
        act_path = run_dir / "activity.jsonl"
        if act_path.is_file():
            for line in act_path.open(errors="replace"):
                line = line.strip()
                if not line:
                    continue
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if ev.get("type") == "catalogue" or not ev.get("time"):
                    continue
                ts = parse_iso(ev["time"])
                self.activity.append((ts, ev))
        self.activity.sort(key=lambda x: x[0])
        self.act_ts = [x[0] for x in self.activity]

        self.messages = []
        self.msg_ts = []
        self.vitals_snapshots = []
        self.vitals_ts = []
        offset = 0
        for sf in sorted(run_dir.glob("2026-*.jsonl")):
            for line in sf.open(errors="replace"):
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except ValueError:
                    continue
                if obj.get("type") != "message" or not obj.get("timestamp"):
                    continue
                msg = obj.get("message") or {}
                role = msg.get("role")
                if role not in ("user", "assistant", "toolResult"):
                    continue
                ts = parse_iso(obj["timestamp"])
                content = msg.get("content")
                text_parts = []
                calls = []
                if isinstance(content, str):
                    text_parts.append(content)
                elif isinstance(content, list):
                    for part in content:
                        if not isinstance(part, dict):
                            continue
                        if part.get("type") == "text" and part.get("text"):
                            text_parts.append(part["text"])
                        elif part.get("type") == "toolCall":
                            calls.append({
                                "id": part.get("id", ""),
                                "name": part.get("name", ""),
                                "args": part.get("arguments") or {},
                            })
                text = "\n".join(text_parts).strip()
                duration_ms = None
                if role == "toolResult":
                    m_dur = re.search(r"\*\*Duration:\*\*\s*(\d+)\s*ms", text)
                    if m_dur:
                        duration_ms = int(m_dur.group(1))
                    if "view_status" in (msg.get("toolName") or ""):
                        h, f, inv = parse_view_status(text)
                        if h is not None or f is not None or inv is not None:
                            self.vitals_snapshots.append((ts, h, f, inv))
                entry = {
                    "offset": offset,
                    "role": role,
                    "timestamp": obj["timestamp"],
                    "text": text,
                    "error": msg.get("errorMessage") or "",
                    "calls": calls,
                    "toolCallId": msg.get("toolCallId"),
                    "toolName": msg.get("toolName"),
                    "isError": bool(msg.get("isError")),
                    "durationMs": duration_ms,
                }
                offset += 1
                self.messages.append((ts, entry))
        self.messages.sort(key=lambda x: x[0])
        self.msg_ts = [x[0] for x in self.messages]
        self.vitals_snapshots.sort(key=lambda x: x[0])
        self.vitals_ts = [x[0] for x in self.vitals_snapshots]

    def state_key(self, wall_ts: float):
        a_idx = bisect_right(self.act_ts, wall_ts)
        m_idx = bisect_right(self.msg_ts, wall_ts)
        v_idx = bisect_right(self.vitals_ts, wall_ts)
        return (a_idx, m_idx, v_idx)

    def build_payloads(self, wall_ts: float):
        a_idx = bisect_right(self.act_ts, wall_ts)
        m_idx = bisect_right(self.msg_ts, wall_ts)
        v_idx = bisect_right(self.vitals_ts, wall_ts)

        recent_act = []
        last_decision = None
        live_health = None
        state = "running"
        detail = None
        for _ts, ev in self.activity[:a_idx]:
            t = ev.get("type")
            if ev.get("decision"):
                last_decision = ev["decision"]
            if t == "action_progress":
                if ev.get("health") is not None:
                    live_health = ev["health"]
                recent_act = [x for x in recent_act if not (x.get("type") == "action_progress" and x.get("id") == ev.get("id"))][-79:] + [ev]
            else:
                recent_act = recent_act[-79:] + [ev]
            if t == "death":
                state = "dead"
                detail = ev.get("cause") or ev.get("detail")
            elif t == "advancement" and ev.get("advancement") == "minecraft:end/kill_dragon":
                state = "won"
                detail = ev.get("evidence")

        health = None
        food = None
        inventory = None
        if v_idx > 0:
            _vts, vh, vf, vinv = self.vitals_snapshots[v_idx - 1]
            health, food, inventory = vh, vf, vinv
        if live_health is not None:
            health = live_health
        if state == "dead":
            health = 0

        world = {
            "id": self.run_meta.get("id", self.run_dir.name),
            "seed": self.run_meta.get("seed"),
            "hardcore": self.run_meta.get("hardcore", True),
            "defaultMode": "hardcore" if self.run_meta.get("hardcore", True) else "survival",
            "model": self.run_meta.get("model", "claude-sonnet-5-6"),
            "thinkingLevel": self.run_meta.get("thinkingLevel", "low"),
            "state": state,
            "detail": detail,
            "viewer": "",
            "spectator": None,
            "decision": last_decision,
            "activity": recent_act,
            "player": {
                "health": health,
                "food": food,
                "inventory": inventory,
            },
        }
        msgs = [m for _ts, m in self.messages[:m_idx]][-60:]
        return [world], {"messages": msgs, "before": None}


def start_replay_server(timeline: ReplayTimeline):
    state = {"wall_ts": timeline.capture_start_ts}
    lock = threading.Lock()

    dashboard_js = (WEB_ROOT / "dashboard.mjs").read_text(encoding="utf-8")
    dashboard_js = dashboard_js.replace(
        "setTimeout(refresh, 1500);",
        "/* replay mode: driven externally */",
    )
    dashboard_js += "\nwindow.__replayRefresh = async () => { await refresh(); };\n"

    index_html = (WEB_ROOT / "index.html").read_text(encoding="utf-8")
    index_html = index_html.replace(
        "const theme = savedTheme || 'dark';",
        "const theme = 'light';",
    ).replace(
        "document.documentElement.dataset.theme = 'dark';\n      document.documentElement.dataset.webtuiTheme = 'dark';",
        "document.documentElement.dataset.theme = 'light';\n      document.documentElement.dataset.webtuiTheme = 'light';",
    )
    replay_css = (
        "<style>"
        "#worlds, #auth, .context-tabs, #run-mode, #start, #stop, "
        "#checkpoint-control, #theme-toggle, #trace-bottom { display: none !important; }"
        "</style></head>"
    )
    index_html = index_html.replace("</head>", replay_css, 1)
    index_html = index_html.replace(
        "<div class=\"viewer\" id=\"viewer\"><div class=\"viewer-empty\">Start a run to open the live first-person world view.</div></div>",
        "<div class=\"viewer\" id=\"viewer\" style=\"background:#000\"></div>",
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt, *args):
            return

        def send_bytes(self, data: bytes, ctype: str, code=200):
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            parsed = urlparse(self.path)
            p = parsed.path
            if p == "/" or p == "/index.html":
                self.send_bytes(index_html.encode("utf-8"), "text/html; charset=utf-8")
            elif p == "/dashboard.mjs":
                self.send_bytes(dashboard_js.encode("utf-8"), "application/javascript; charset=utf-8")
            elif p.startswith("/assets/"):
                asset = (WEB_ROOT / p.lstrip("/")).resolve()
                if asset.is_file() and str(asset).startswith(str(WEB_ROOT.resolve())):
                    ctype = "image/svg+xml" if asset.suffix == ".svg" else "application/octet-stream"
                    self.send_bytes(asset.read_bytes(), ctype)
                else:
                    self.send_bytes(b"Not found", "text/plain", 404)
            elif p == "/api/worlds":
                with lock:
                    ts = state["wall_ts"]
                worlds, _ = timeline.build_payloads(ts)
                self.send_bytes(json.dumps(worlds).encode("utf-8"), "application/json")
            elif p == "/api/conversation":
                with lock:
                    ts = state["wall_ts"]
                _, conv = timeline.build_payloads(ts)
                self.send_bytes(json.dumps(conv).encode("utf-8"), "application/json")
            elif p == "/api/runs":
                self.send_bytes(b"[]", "application/json")
            elif p == "/api/lab":
                self.send_bytes(json.dumps({"fixtures": [], "checkpoints": [], "candidateAvailable": False}).encode("utf-8"), "application/json")
            else:
                self.send_bytes(b"Not found", "text/plain", 404)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, port, state, lock


class CDPClient:
    def __init__(self, ws):
        self.ws = ws
        self.seq = 0

    async def call(self, method: str, params=None):
        self.seq += 1
        cid = self.seq
        await self.ws.send(json.dumps({"id": cid, "method": method, "params": params or {}}))
        while True:
            raw = await self.ws.recv()
            msg = json.loads(raw)
            if msg.get("id") == cid:
                if "error" in msg:
                    raise RuntimeError(f"CDP {method} failed: {msg['error']}")
                return msg.get("result", {})


async def render_video_async(args):
    run_dir = args.run_dir.resolve()
    video_path = (args.video or (run_dir / "recording" / "recording.webm")).resolve()
    output_path = (args.output or (run_dir / "recording" / "dashboard.mp4")).resolve()

    info = probe_video(video_path)
    total_dur = info["duration"]
    start_s = max(0.0, args.start)
    render_dur = (total_dur - start_s) if args.duration <= 0 else min(args.duration, total_dur - start_s)
    if render_dur <= 0:
        raise ValueError("Nothing to render (start >= video duration)")

    capture_start_ts = determine_capture_start(run_dir, video_path, total_dur)
    timeline = ReplayTimeline(run_dir, capture_start_ts)
    print(
        f"[dashboard-1to1] Run {run_dir.name} | video={total_dur:.1f}s | slice={start_s:.1f}s..{start_s+render_dur:.1f}s "
        f"| msgs={len(timeline.messages)} | act={len(timeline.activity)} | sync_t0={datetime.fromtimestamp(capture_start_ts, tz=timezone.utc).isoformat()}",
        flush=True,
    )

    server, port, state, lock = start_replay_server(timeline)
    chrome_bin = find_chromium()
    with tempfile.TemporaryDirectory(prefix="acacia-dash-chrome-") as user_data:
        chrome = subprocess.Popen([
            chrome_bin,
            "--headless=new",
            "--disable-gpu",
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--hide-scrollbars",
            f"--user-data-dir={user_data}",
            f"--window-size={W},{H}",
            "--force-device-scale-factor=1",
            "--remote-debugging-port=0",
            "about:blank",
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            port_file = Path(user_data) / "DevToolsActivePort"
            deadline = time.monotonic() + 15
            while not port_file.is_file() and time.monotonic() < deadline:
                time.sleep(0.1)
            if not port_file.is_file():
                raise RuntimeError("Chromium did not publish DevToolsActivePort")
            cdp_port = int(port_file.read_text().splitlines()[0].strip())

            targets = json.loads(urlopen(f"http://127.0.0.1:{cdp_port}/json/list", timeout=5).read())
            page_ws_url = next(t["webSocketDebuggerUrl"] for t in targets if t.get("type") == "page")

            async with websockets.connect(page_ws_url, max_size=32 * 1024 * 1024, ping_interval=None, ping_timeout=None) as ws:
                cdp = CDPClient(ws)
                await cdp.call("Page.enable")
                await cdp.call("Runtime.enable")
                await cdp.call("Emulation.setDeviceMetricsOverride", {
                    "width": W, "height": H, "deviceScaleFactor": 1, "mobile": False,
                })

                with lock:
                    state["wall_ts"] = capture_start_ts + start_s
                await cdp.call("Page.navigate", {"url": f"http://127.0.0.1:{port}/"})
                await asyncio.sleep(2.5)

                rect_res = await cdp.call("Runtime.evaluate", {
                    "expression": """(async () => {
                        await document.fonts.ready;
                        if (window.__replayRefresh) await window.__replayRefresh();
                        const v = document.getElementById('viewer');
                        if (v) v.innerHTML = '';
                        const imgs = [...document.querySelectorAll('img')].filter(i => !i.hidden && i.src);
                        await Promise.all(imgs.map(i => i.complete ? Promise.resolve() : new Promise(r => { i.onload = r; i.onerror = r; setTimeout(r, 1500); })));
                        const r = v.getBoundingClientRect();
                        return JSON.stringify({ x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) });
                    })()""",
                    "awaitPromise": True,
                    "returnByValue": True,
                })
                rect = json.loads(rect_res["result"]["value"])
                vx, vy = rect["x"], rect["y"]
                vw = rect["w"] - (rect["w"] % 2)
                vh = rect["h"] - (rect["h"] % 2)
                print(f"[dashboard-1to1] Real .viewer box: x={vx}, y={vy}, w={vw}, h={vh}", flush=True)

                use_nvenc = has_nvenc()
                vcodec = ["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "22"] if use_nvenc else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "22"]
                print(f"[dashboard-1to1] Encoder: {'h264_nvenc (RTX GPU)' if use_nvenc else 'libx264 (CPU)'}", flush=True)

                target_fps = 30
                ff_cmd = [
                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "warning",
                    "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{W}x{H}", "-framerate", str(args.overlay_fps),
                    "-i", "pipe:0",
                    "-ss", f"{start_s:.3f}", "-t", f"{render_dur:.3f}", "-i", str(video_path),
                    "-filter_complex",
                    f"[0:v]fps={target_fps}[bg];"
                    f"[1:v]fps={target_fps},scale={vw}:{vh}:flags=lanczos:force_original_aspect_ratio=decrease,pad={vw}:{vh}:(ow-iw)/2:(oh-ih)/2:black[game];"
                    f"[bg][game]overlay={vx}:{vy}:shortest=1[outv]",
                    "-map", "[outv]",
                ]
                if args.audio and info["has_audio"]:
                    ff_cmd += ["-map", "1:a:0", "-c:a", "aac", "-b:a", "128k"]
                else:
                    ff_cmd += ["-an"]
                ff_cmd += [
                    *vcodec, "-pix_fmt", "yuv420p", "-fps_mode", "cfr", "-r", str(target_fps), "-movflags", "+faststart",
                    str(output_path),
                ]

                t0 = time.monotonic()
                proc = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE)
                total_frames = int(render_dur * args.overlay_fps) + 1
                last_key = None
                last_rgb = None
                captures = 0

                try:
                    for i in range(total_frames):
                        t = start_s + (i / args.overlay_fps)
                        wall_ts = capture_start_ts + t
                        key = timeline.state_key(wall_ts)
                        if key != last_key or last_rgb is None:
                            with lock:
                                state["wall_ts"] = wall_ts
                            await cdp.call("Runtime.evaluate", {
                                "expression": """(async () => {
                                    if (window.__replayRefresh) await window.__replayRefresh();
                                    const v = document.getElementById('viewer');
                                    if (v && v.innerHTML) v.innerHTML = '';
                                    const tl = document.getElementById('timeline');
                                    if (tl) tl.scrollTop = tl.scrollHeight;
                                    const imgs = [...document.querySelectorAll('img')].filter(i => !i.hidden && i.src && !i.complete);
                                    if (imgs.length) await Promise.all(imgs.map(i => new Promise(r => { i.onload = r; i.onerror = r; setTimeout(r, 800); })));
                                })()""",
                                "awaitPromise": True,
                            })
                            shot = await cdp.call("Page.captureScreenshot", {"format": "png"})
                            png_bytes = base64.b64decode(shot["data"])
                            img = Image.open(io.BytesIO(png_bytes)).convert("RGB")
                            if img.size != (W, H):
                                img = img.resize((W, H), Image.LANCZOS)
                            last_rgb = img.tobytes()
                            last_key = key
                            captures += 1
                        proc.stdin.write(last_rgb)
                    proc.stdin.close()
                except BrokenPipeError:
                    pass
                ret = proc.wait()
                elapsed = time.monotonic() - t0
                if ret != 0:
                    raise RuntimeError(f"ffmpeg exited with code {ret}")
                size_mb = output_path.stat().st_size / (1024 * 1024)
                print(
                    f"[dashboard-1to1] Done in {elapsed:.1f}s ({captures} browser captures for {total_frames} frames) -> {output_path} ({size_mb:.2f} MiB)",
                    flush=True,
                )
        finally:
            chrome.terminate()
            try:
                chrome.wait(timeout=5)
            except subprocess.TimeoutExpired:
                chrome.kill()
                chrome.wait()
            server.shutdown()


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("run_dir", type=Path, help="Run directory (e.g. ~/.local/share/acacia-sonnet/<id>)")
    p.add_argument("--video", type=Path, help="Input gameplay video (default: <run_dir>/recording/recording.webm)")
    p.add_argument("--output", type=Path, help="Output MP4 path (default: <run_dir>/recording/dashboard.mp4)")
    p.add_argument("--start", type=float, default=0.0, help="Start offset in seconds into gameplay video")
    p.add_argument("--duration", type=float, default=0.0, help="Duration in seconds (0 = full video)")
    p.add_argument("--overlay-fps", type=int, default=2, help="Dashboard check rate in FPS (default: 2)")
    p.add_argument("--audio", action="store_true", help="Include audio track if present (default: silent for smoother encoding)")
    args = p.parse_args()
    asyncio.run(render_video_async(args))


if __name__ == "__main__":
    sys.exit(main())
