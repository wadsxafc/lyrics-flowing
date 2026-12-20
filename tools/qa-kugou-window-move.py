"""Reproducible KuGou window movement; only generated pixels and stub Win32."""
import ctypes
import io
import json
from pathlib import Path
import runpy
import struct
import tempfile
import time
from unittest.mock import patch

from PIL import Image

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
        self.change_during_bitblt = None
        self.copies = []
        self.clear = None
        self.region = None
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
        if self.print_ok:
            self.clear = self.region = None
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

    def PatBlt(self, dc, x, y, w, h, rop):
        assert dc == 36 and rop == 0x42
        self.clear = (x,y,w,h)
        self.copies.append(("black",x,y,w,h))
        return True

    def BitBlt(self, _dest, x, y, w, h, dc, sx, sy, rop):
        assert dc == 30 and x == sx and y == sy and rop == 0x00cc0020
        self.copies.append(("bitblt", x, y, w, h))
        self.region = (x,y,w,h)
        if self.change_during_bitblt:
            move, self.change_during_bitblt = self.change_during_bitblt, None
            move()
        return True

    def GetDIBits(self, _mem, _bitmap, _first, h, buffer, info, _format):
        width = info._obj.bmiHeader.biWidth
        stride = (width*3 + 3) & ~3
        ctypes.memset(buffer, 19, len(buffer))
        def paint(rect, shade):
            x,y,w,h = rect
            for row in range(y,y+h):
                ctypes.memset(ctypes.addressof(buffer)+row*stride+x*3,shade,w*3)
        if self.clear:
            paint(self.clear,0)
        if self.region:
            paint(self.region,77)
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
        assert info["captureMethod"]=="bitblt" and win.copies[-1]==("bitblt",0,625,880,120)
        original = win.rect
        # A maximized HWND can extend 8 px outside every monitor edge even
        # though Windows still renders the clock normally. P3/P4 failed before
        # calling BitBlt; the earlier .13/.14 allowed a much wider capture.
        win.rect=(-8,-8,1928,1088)
        info={}
        bitmap=ocr.capture_bottom_bmp(1,info)
        assert info["captureMethod"]=="bitblt"
        assert win.copies[-2:]==[("black",0,920,1936,176),("bitblt",8,920,1920,168)]
        with Image.open(io.BytesIO(bitmap)) as painted:
            assert painted.size==(1936,176)
            assert painted.getpixel((7,50))==(0,0,0)
            assert painted.getpixel((8,50))==(77,77,77)
            assert painted.getpixel((1927,50))==(77,77,77)
            assert painted.getpixel((1928,50))==(0,0,0)
            assert painted.getpixel((100,167))==(77,77,77)
            assert painted.getpixel((100,168))==(0,0,0)
        # Only one display's visible intersection is sampled. Restoring the
        # position on the same display must not shift bitmap-local OCR.
        win.rect=(-130,180,750,925)
        ocr.capture_bottom_bmp(1)
        assert win.copies[-1]==("bitblt",130,625,750,120)
        win.occluder=(0,820,25,865)
        failure(lambda:ocr.capture_bottom_bmp(1),"kugou-window-band-not-visible")
        win.occluder=None
        win.change_during_bitblt=lambda:setattr(win,"rect",(-128,180,752,925))
        failure(lambda:ocr.capture_bottom_bmp(1),"kugou-window-band-not-visible")
        win.rect=(-8,-8,1928,1500) # player bar is entirely below the monitor
        before=len(win.copies)
        failure(lambda:ocr.capture_bottom_bmp(1),"kugou-window-band-not-visible")
        assert not any(row[0]=="bitblt" for row in win.copies[before:])
        win.rect=original
        class DwmBounds:
            def DwmGetWindowAttribute(self, hwnd, flag, target, size):
                assert hwnd==1
                if flag==14:  # DWMWA_CLOAKED
                    assert size==ctypes.sizeof(target._obj)
                    target._obj.value=0
                elif flag==9:  # DWMWA_EXTENDED_FRAME_BOUNDS
                    rect=target._obj
                    rect.left, rect.top, rect.right, rect.bottom=(78,105,942,837)
                else:
                    raise AssertionError(flag)
                return 0
        with patch.object(ocr,'DWM',DwmBounds()):
            ocr.capture_bottom_bmp(1)
            assert win.copies[-1]==("bitblt",8,625,864,112)
        win.clear = None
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
            "maximized_overhang":"only visible intersection; unused pixels black",
            "partly_across_monitor":"bitmap origin preserved; mid-copy move discarded",
            "dwm_visible_bounds":"invisible resize border masked",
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
