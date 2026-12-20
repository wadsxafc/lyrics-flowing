"""Reproducible KuGou window movement; only generated pixels and stub Win32."""
import ctypes
import json
from pathlib import Path
import runpy
import struct
import tempfile
import time
from unittest.mock import patch

fixtures = runpy.run_path(str(Path(__file__).with_name("qa-dual-ocr-worker.py")))
ocr, Fixture, await_, token = (fixtures[n] for n in ("ocr", "Fixture", "await_", "token"))


class Native:
    """Execute the real Window DC / geometry code without any desktop."""
    def __init__(self):
        self.rect = (-1700, 100, -820, 845)
        self.offset_monitor = 1
        self.dpi = 96
        self.pid = 975
        self.minimized = False
        self.occluder = None
        self.print_ok = True
        self.change_during_capture = None
        self.copies = []
        self.lines = None

    def IsWindowVisible(self, hwnd):
        return hwnd == 1 or hwnd == 2 and self.occluder is not None

    def IsIconic(self, hwnd):
        return hwnd == 1 and self.minimized

    def GetWindowRect(self, hwnd, ptr):
        rect = ptr._obj
        hit = self.rect if hwnd == 1 else self.occluder
        if hit is None:
            return False
        rect.left, rect.top, rect.right, rect.bottom = hit
        return True

    def GetWindowThreadProcessId(self, _hwnd, pid):
        pid._obj.value = self.pid
        return 8

    def MonitorFromWindow(self, _hwnd, flag):
        assert flag == 0
        return self.offset_monitor

    def GetDpiForWindow(self, _hwnd):
        return self.dpi

    def GetWindow(self, hwnd, relationship):
        return 2 if relationship == 3 and hwnd == 1 and self.occluder else 0

    def GetMonitorInfoW(self, monitor, result):
        bounds = result._obj.rcMonitor
        bounds.left, bounds.top, bounds.right, bounds.bottom = (
            (-1920, 0, 0, 1080) if monitor == 1 else (0, 0, 1920, 1080)
        )
        return True

    def GetWindowDC(self, hwnd):
        assert hwnd == 1, "never acquire another window or desktop DC"
        return 30

    def ReleaseDC(self, *_):
        return 1

    def PrintWindow(self, hwnd, _dc, flag):
        assert hwnd == 1
        self.copies.append(("printwindow", flag))
        if self.change_during_capture:
            move, self.change_during_capture = self.change_during_capture, None
            move()
        return self.print_ok

    def CreateCompatibleDC(self, dc):
        assert dc == 30
        return 36

    def CreateCompatibleBitmap(self, dc, w, h):
        assert dc == 30
        assert w == self.rect[2] - self.rect[0] and h == self.rect[3] - self.rect[1]
        return 43

    def SelectObject(self, *_):
        return 80

    def BitBlt(self, _dest, x, y, w, h, dc, sx, sy, _rop):
        assert dc == 30 and x == sx == 0 and y == sy
        self.copies.append(("bitblt", w, h, y))
        return True

    def GetDIBits(self, _mem, _bitmap, _first, h, buffer, _info, _format):
        ctypes.memset(buffer, 19, len(buffer))
        return self.lines if self.lines is not None else h

    def DeleteObject(self, *_):
        pass

    def DeleteDC(self, *_):
        pass


def failure(action, phrase):
    try:
        action()
    except (OSError, RuntimeError) as exc:
        assert phrase == str(exc), str(exc)
    else:
        raise AssertionError("an invalid capture was emitted")


def native_checks():
    win = Native()
    with patch.multiple(ocr,USER32=win,GDI32=win,DWM=None,_SET_THREAD_DPI=None,
                        _class_name=lambda hwnd:"kugou_ui" if hwnd==1 else "OtherApp"):
        initial = ocr.get_window_geometry(1)
        assert initial == (1, 880, 745, 96, 1, 975)
        # Moving on a negative-origin monitor does not change bitmap-local ROI.
        win.change_during_capture=lambda:setattr(win,"rect",(-1500, 140,-620,885))
        info={"expectedGeometry":initial}
        bmp=ocr.capture_bottom_bmp(1,info)
        assert struct.unpack_from("<ii",bmp,18)==(880,120)
        assert info["captureGeometry"]==initial and info["captureMethod"]=="printwindow"
        def across():
            win.rect=(70,100,950,845)
            win.offset_monitor=2
        win.change_during_capture=across
        failure(lambda:ocr.capture_bottom_bmp(1,{"expectedGeometry":initial}),"kugou-window-geometry-changed")
        # An equal-DPI display change invalidates old layout just like DPI/resizing.
        moved=ocr.get_window_geometry(1)
        assert moved[:4]==initial[:4] and moved[4]!=initial[4]
        win.change_during_capture=lambda:setattr(win,"dpi",144)
        failure(lambda:ocr.capture_bottom_bmp(1,{"expectedGeometry":moved}),"kugou-window-geometry-changed")
        win.change_during_capture=lambda:setattr(win,"pid",999)
        failure(lambda:ocr.capture_bottom_bmp(1),"kugou-window-geometry-changed")
        win.print_ok=False
        win.occluder=(110,720,250,810)
        before=len(win.copies)
        failure(lambda:ocr.capture_bottom_bmp(1),"kugou-window-band-not-visible")
        assert not any(row[0]=="bitblt" for row in win.copies[before:])
        win.occluder=None
        info={}
        ocr.capture_bottom_bmp(1,info)
        assert info["captureMethod"]=="bitblt" and win.copies[-1]==("bitblt",880,120,625)
        win.lines=20
        failure(lambda:ocr.capture_bottom_bmp(1),"GetDIBits returned an incomplete surface")
        win.minimized=True
        before=len(win.copies)
        assert ocr.get_window_geometry(1) is None
        failure(lambda:ocr.capture_bottom_bmp(1),"no-visible-kugou-window")
        assert before==len(win.copies)
        win.minimized=False
        win.offset_monitor=0
        assert ocr.get_window_geometry(1) is None
    return {"negative_origin_translation":"same ROI", "moved_during_copy":"discard",
            "equal_scale_monitor_change":"discard", "dpi_changed":"discard", "reused_hwnd":"discard",
            "occluded_bitblt":"never called", "valid_window_bitblt":"bottom band only",
            "partial_copy":"discard", "minimized_or_offscreen":"no pixels"}


class MovingFixture(Fixture):
    def __init__(self, root):
        self.monitor, self.dpi, self.pid, self.origin = 1,96,975,(40,60)
        super().__init__(root)
        self.pipeline.api.get_window_geometry=self.geometry

    def geometry(self, hwnd):
        if not self.ready(hwnd):
            return None
        return self.window_id,880,745,self.dpi,self.monitor,self.pid

    def find(self):
        item=super().find()
        if item:
            x,y=self.origin
            item.update(geometry=self.geometry(item["hwnd"]),rect=(x,y,x+880,y+745))
        return item

    def capture(self, hwnd, info):
        pixels=super().capture(hwnd,info)
        info["captureGeometry"]=self.geometry(hwnd)
        return pixels


def loop_checks(root):
    f=MovingFixture(root)
    try:
        seed=await_(lambda:f.latest("slow.json",ok=True,positionMs=6000))
        await_(lambda:f.pipeline.clock.box is not None)
        f.origin=(-1400,80)
        f.hold.clear()
        f.source=66
        first=await_(lambda:f.latest("fast.json",stage="fast",positionMs=66000))
        assert first[2]["uiSurface"]==seed[2]["uiSurface"]
        await_(lambda:any(e[0]==token(66) for e in f.verified))
        f.monitor,f.dpi,f.origin,f.source=2,144,(30,80),99
        notice=await_(lambda:f.latest("slow.json",ok=False,error="kugou-window-geometry-changed"))
        assert notice[2]["uiSurface"]>first[2]["uiSurface"]
        f.hold.set()
        normal=await_(lambda:f.latest("slow.json",ok=True,positionMs=99000))
        assert normal[2]["uiSurface"]==notice[2]["uiSurface"]
        assert not f.latest("verify.json",generation=first[2]["generation"]), "stale old layout emitted"
        await_(lambda:f.pipeline.clock.box is not None)
        f.source=132
        seek=await_(lambda:f.latest("fast.json",stage="fast",positionMs=132000))
        check=await_(lambda:f.latest("verify.json",ok=True,generation=seek[2]["generation"]))
        for field in ("uiEpoch","uiSurface","generation","observedAt","captureStartAt","captureEndAt"):
            assert seek[2][field]==check[2][field],field
        f.visible=False
        await_(lambda:f.latest("slow.json",ok=False,error="no-visible-kugou-window"))
        count=len(f.scans)
        time.sleep(.08)
        assert len(f.scans)==count
        return {"same_monitor_move":"no reset","dropped_older_verifier":True,
                "new_monitor_normal_ms":round((normal[0]-notice[0])*1000,2),
                "seek_after_move_verified_same_frame":True}
    finally:
        f.close()


if __name__=="__main__":
    with tempfile.TemporaryDirectory() as d:
        print(json.dumps({"native_api_stub":native_checks(),"python_threads":loop_checks(Path(d)),
                          "scope":"Windows API stub with generated pixels, real Python workers; no desktop capture"},
                         indent=2,ensure_ascii=False))
