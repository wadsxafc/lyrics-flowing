"""Two real Python threads and real atomic sidecars; synthetic Win32 and OCR results only."""
from __future__ import annotations

import argparse
import asyncio
import copy
import ctypes
import io
import json
from pathlib import Path
import sys
import tempfile
import threading
import time
from types import SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).absolute().parents[1]
sys.path.insert(0, str(ROOT / "backend"))
FONT = "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"


class WinDll:
    def __getattr__(self, name):
        item = Mock(return_value=True)
        setattr(self, name, item)
        return item


with patch.object(ctypes, "WinDLL", lambda *_a, **_kw: WinDll(), create=True), patch.object(
        ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, create=True):
    import kugou_ui_ocr as ocr
import kugou_fast_pipeline as fp


PIXELS = {}
BOX = (637, 55, 877, 109)
POSITION_CASES = (6, 49, 66, 99, 119, 132, 57, 68, 32, 29, 48, 57, 28, 13, 30)


def token(seconds):
    return f"{seconds//60:02}:{seconds%60:02}/03:00"


def frame(seconds):
    if seconds not in PIXELS:
        ts = f"{seconds//60:02}:{seconds%60:02} / 03:00"
        img = Image.new("RGB", (880,150), (22,25,30))
        ImageDraw.Draw(img).text((646,65),ts,fill="white",font=ImageFont.truetype(FONT,27))
        encoded = io.BytesIO()
        img.save(encoded, format="BMP")
        PIXELS[seconds] = (img, encoded.getvalue())
    return PIXELS[seconds]


def train(locator, geometry, seen, current):
    locator.clear()
    ticks = list(POSITION_CASES)
    for i,s in enumerate(ticks * 2 + [current]):
        stamp = seen - 60 + i if i < len(ticks) * 2 else seen
        locator.accept_generic(frame(s)[0], geometry, stamp, (token(s),BOX), (s*1000,180000), full=True)


def await_(predicate, seconds=2., reason="timed out"):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        found = predicate()
        if found:
            return found
        time.sleep(.004)
    raise AssertionError(reason)


class Fixture:
    def __init__(self, path):
        self.ctx = (1,1)
        self.source = 6
        self.visible = True
        self.capture_delay = .003
        self.native_delay = .035
        self.hold = threading.Event()
        self.hold.set()
        self.window_id = 1
        self.scans = []
        self.published = []
        self.verified = []
        self.active = self.max_work = 0
        self.captured_images = {data:s for s,(_,data) in [(s,frame(s)) for s in POSITION_CASES]}
        self.state = path / "slow.json"
        self.fast = path / "fast.json"
        self.verify = path / "verify.json"
        self.stop = threading.Event()
        a = {
            "find_kugou_window": self.find,
            "capture_bottom_bmp": self.capture,
            "_window_ready": self.ready,
            "USER32": SimpleNamespace(GetDpiForWindow=lambda _hwnd: 96),
            "_clock_locator": ocr._clock_locator,
            "_read_ocr_bmp": self.slow,
            "_recheck_fast_frame": self.recheck,
            "_write_json_atomic": self.publish,
            "parse_clock_text": ocr.parse_clock_text,
        }
        self.pipeline = fp.Pipeline(SimpleNamespace(**a), self.state, self.fast, self.verify, "fixture-run",
                                    .8, lambda: self.ctx, self.stop)
        self.thread = threading.Thread(target=self.pipeline.loop, daemon=True)
        self.thread.start()

    def find(self):
        return {"hwnd":self.window_id, "width":880, "height":745} if self.visible else None

    def ready(self, hwnd):
        return self.visible and self.window_id==hwnd

    def capture(self, hwnd, bounds):
        assert self.ready(hwnd), "snapshot started while hidden"
        self.scans.append((time.monotonic(), self.source, self.ctx, hwnd))
        begin, began, bit = time.time_ns()//1_000_000, time.monotonic(), self.source
        time.sleep(self.capture_delay)
        if not self.ready(hwnd):
            raise RuntimeError("no-visible-kugou-window")
        ended = time.monotonic()
        bounds.update(captureStartAt=begin, captureEndAt=begin+round((ended-began)*1000),
                      captureMethod="synthetic",captureStartMonoMs=began*1000,captureEndMonoMs=ended*1000)
        return frame(bit)[1]

    async def slow(self, pixels, geometry, seen, *, force_generic):
        assert force_generic  # slow path not shortcut by the template matcher
        self.active += 1
        self.max_work = max(self.max_work,self.active)
        try:
            await asyncio.sleep(self.native_delay)
            s = self.captured_images[pixels]
            train(ocr._clock_locator(),geometry,seen,s)
            return SimpleNamespace(text=token(s),recognizer="windows-full")
        finally:
            self.active -= 1

    async def recheck(self, img, locator, geometry, seen, result):
        self.active += 1
        self.max_work = max(self.max_work,self.active)
        self.verified.append((result, seen, self.ctx, img.getbbox()))
        try:
            # Ensure this is the *same* bitmap used for the fast packet.
            assert any(result == token(s) and img.tobytes() == frame(s)[0].tobytes()
                       for s in POSITION_CASES), result
            while not self.hold.is_set():
                await asyncio.sleep(.004)
            await asyncio.sleep(.04)
            s = next(s for s in POSITION_CASES if token(s) == result)
            train(locator,geometry,seen,s)
            return SimpleNamespace(text=result,recognizer="windows-roi",verifiedClock=True)
        finally:
            self.active -= 1

    def publish(self, path, record, **kwargs):
        ok=ocr._write_json_atomic(path,record,**kwargs)
        if ok:
            self.published.append((time.monotonic(),path.name,dict(record)))
        return ok

    def latest(self, lane, **fields):
        return next((x for x in reversed(self.published) if x[1]==lane and
                     all(x[2].get(k)==v for k,v in fields.items())), None)

    def close(self):
        self.stop.set()
        self.hold.set()
        self.thread.join(2)
        assert not self.thread.is_alive()


def run_test(path):
    f = Fixture(path)
    out = {}
    try:
        n1=await_(lambda: f.latest("slow.json",stage="normal",ok=True,positionMs=6000),
                  reason="locate and train via first slow normal")
        f.hold.clear()
        t1=time.monotonic()
        f.source=66
        first=await_(lambda: f.latest("fast.json",stage="fast",positionMs=66000),
                     reason="trusted jump should use fast lane")
        await_(lambda: bool(f.verified),reason="an in-flight verification should exist")
        f.source=99
        middle=await_(lambda: f.latest("fast.json",stage="fast",positionMs=99000),
                      reason="capture must continue while an older verify is blocked")
        f.source=6
        last=await_(lambda: f.latest("fast.json",stage="fast",positionMs=6000),
                    reason="the return to the original position supersedes the in-flight scrub")
        assert first[2]["generation"] < middle[2]["generation"] < last[2]["generation"]
        assert not f.latest("verify.json", generation=first[2]["generation"])
        published_while_blocked=sum(t1 <= row[0] <= last[0] for row in f.scans)
        f.hold.set()
        good=await_(lambda: f.latest("verify.json",stage="verify",ok=True,generation=last[2]["generation"]),
                    reason="same-frame verification of the last preview")
        for k in ("uiRun","uiEpoch","uiSurface","generation","observedAt","captureStartAt","captureEndAt"):
            assert good[2][k]==last[2][k],k
        assert not f.latest("verify.json",generation=first[2]["generation"])
        assert not f.latest("verify.json",generation=middle[2]["generation"])
        out["scrub"]={"first_fast_ms":round((first[0]-t1)*1000,2),
                      "three_fast_latest_ms":round((last[0]-t1)*1000,2),
                      "copies_while_old_verification_in_flight":published_while_blocked,
                      "verified_generation":good[2]["generation"],"max_native_workers":f.max_work}
        assert f.max_work==1

        f.hold.clear()
        f.source=66
        before_hide=await_(lambda: f.latest("fast.json",stage="fast",positionMs=66000) if
                           f.latest("fast.json",stage="fast",positionMs=66000)[2]["generation"]>last[2]["generation"] else None)
        await_(lambda: f.verified[-1][0]==token(66) and f.verified[-1][1]==before_hide[2]["observedAt"])
        hidden_at=time.monotonic()
        f.visible=False
        hidden=await_(lambda: f.latest("slow.json",ok=False,error="no-visible-kugou-window"))
        assert hidden[2]["uiSurface"]>before_hide[2]["uiSurface"]
        f.hold.set()
        time.sleep(.92)
        assert not f.latest("verify.json",generation=before_hide[2]["generation"])
        assert not [r for r in f.scans if r[0] >= hidden_at]
        restored_at=time.monotonic()
        f.ctx=(2,2)
        f.window_id=2
        f.source=132
        f.visible=True
        normal=await_(lambda: f.latest("slow.json",stage="normal",ok=True,positionMs=132000,uiEpoch=2))
        assert normal[2]["uiSurface"]>hidden[2]["uiSurface"]>n1[2]["uiSurface"]
        assert not [x for x in f.published if x[0]>=hidden_at and x[2].get("ok") and x[2]["uiEpoch"]==1]
        out["hide_restore"]={"restored_first_slow_ms":round((normal[0]-restored_at)*1000,2),
                             "screen_copies_while_hidden":0,
                             "surface_increased":True,"late_old_verify_dropped":True}
        f.hold.clear()
        f.source=49
        old=await_(lambda: f.latest("fast.json",stage="fast",positionMs=49000,uiEpoch=2))
        await_(lambda: f.verified[-1][1]==old[2]["observedAt"])
        f.ctx=(3,3)  # same HWND, another track; must invalidate the old reply
        f.source=29
        f.hold.set()
        newer=await_(lambda: f.latest("slow.json",stage="normal",positionMs=29000,ok=True,uiEpoch=3))
        assert newer[2]["uiSurface"]>old[2]["uiSurface"]
        assert not f.latest("verify.json",generation=old[2]["generation"])
        out["epoch"]={"same_hwnd_new_track_shields_late_reply":True}
        await_(lambda: bool(f.pipeline.phase_previous),reason="strict template sees the current second")
        f.source=30
        edge_record=await_(lambda: f.latest("fast.json",stage="digits",positionMs=30000,uiEpoch=3),
                           reason="one-second advancement must use continuous digits stage")
        info=edge_record[2]["phaseEdge"]
        assert info["previousPositionMs"]==29000
        assert info["previousStartMonoMs"] <= info["previousEndMonoMs"] <= info["startMonoMs"] <= info["endMonoMs"]
        assert info["endMonoMs"]-info["previousStartMonoMs"] <= 80
        assert not any("phaseEdge" in x[2] for x in f.published if x[2]["stage"] in ("fast","verify"))
        out["phase_edge"]={"natural_plus_one":True,"real_recapture_bracket_ms":
                           round(info["endMonoMs"]-info["previousStartMonoMs"],2)}
        assert all(x[2]["stage"]=="normal" for x in f.published if x[1]=="slow.json")
        assert all(x[2]["stage"]=="verify" for x in f.published if x[1]=="verify.json")
        assert all(x[2]["stage"] in ("fast","digits") for x in f.published if x[1]=="fast.json")
        for sidecar in (f.state,f.fast,f.verify):
            assert json.loads(sidecar.read_text())["uiRun"]=="fixture-run"
    finally:
        f.close()
    out["capture_worker_stops"]=True
    out["scope"]="Native Python thread, Pillow digit matching and disk sidecars; generated digits, mocked Win32/recognizer, no Windows/KuGou."
    return out


if __name__=="__main__":
    p=argparse.ArgumentParser()
    p.add_argument("--out",type=Path)
    args=p.parse_args()
    with tempfile.TemporaryDirectory(prefix="synthetic-dual-ocr-") as scratch:
        out=run_test(Path(scratch))
    rendered=json.dumps(out,indent=2,ensure_ascii=False)
    if args.out:
        args.out.write_text(rendered+"\n")
    print(rendered)
