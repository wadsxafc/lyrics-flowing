# -*- coding: utf-8 -*-
"""Read KuGou's current playback time from its own player window.

KuGou does not publish a timeline through SMTC.  Its main window nevertheless
shows a ``mm:ss / mm:ss`` clock at the bottom.  We can capture that window with
Win32 PrintWindow without activating or bringing it to the front, then read the
clock with the Windows OCR engine.  The captured image and OCR result stay on
this machine.

This is deliberately a best-effort source: KuGou's main window must exist and
must not be minimized.  PrintWindow returns a blank surface for CEF when the
window is minimized.  A lower-integrity process can also be denied PrintWindow
by Windows UIPI; when that happens we fall back to BitBlt from the window DC,
which can still read the already-rendered surface.  Callers should fall back to
their local clock when no OCR sample is available.
"""

from __future__ import annotations

import asyncio
import ctypes
import io
import json
import os
import re
import struct
import sys
import threading
import time
from collections import namedtuple
from contextlib import contextmanager
from ctypes import wintypes
from types import SimpleNamespace

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, "vendor")
if VENDOR not in sys.path:
    sys.path.insert(0, VENDOR)
if HERE not in sys.path:
    sys.path.insert(0, HERE)

from kugou_clock_fast import ClockRoi, find_clock_box, position_and_total

USER32 = ctypes.WinDLL("user32", use_last_error=True)
GDI32 = ctypes.WinDLL("gdi32", use_last_error=True)
try:
    DWM = ctypes.WinDLL("dwmapi", use_last_error=True)
    DWM.DwmGetWindowAttribute.argtypes = [wintypes.HWND, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD]
    DWM.DwmGetWindowAttribute.restype = wintypes.LONG
except Exception:
    DWM = None
try:
    _SET_THREAD_DPI = USER32.SetThreadDpiAwarenessContext
    _SET_THREAD_DPI.argtypes = [ctypes.c_void_p]
    _SET_THREAD_DPI.restype = ctypes.c_void_p
except AttributeError:
    _SET_THREAD_DPI = None


@contextmanager
def _physical_coordinates():
    """Match GetWindowRect to the window bitmap's physical pixels.

    Leave unrelated threads and the app's process DPI context unchanged.
    Older Windows keeps the previous system DPI-aware fallback below.
    """
    previous = None
    if _SET_THREAD_DPI:
        previous = _SET_THREAD_DPI(ctypes.c_void_p(-4)) or _SET_THREAD_DPI(ctypes.c_void_p(-3))
    try:
        yield
    finally:
        if previous:
            _SET_THREAD_DPI(previous)

try:
    USER32.SetProcessDPIAware.restype = wintypes.BOOL
    USER32.SetProcessDPIAware()
except Exception:
    pass

try:
    USER32.GetDpiForWindow.argtypes = [wintypes.HWND]
    USER32.GetDpiForWindow.restype = wintypes.UINT
except Exception:
    pass


class _RECT(ctypes.Structure):
    _fields_ = [
        ("left", ctypes.c_long),
        ("top", ctypes.c_long),
        ("right", ctypes.c_long),
        ("bottom", ctypes.c_long),
    ]


class _MONITORINFO(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", _RECT),
                ("rcWork", _RECT), ("dwFlags", wintypes.DWORD)]


class _WindowSurface(namedtuple("_WindowSurfaceBase", "hwnd pid monitor dpi rect")):
    __slots__ = ()

    @property
    def width(self):
        return self.rect[2] - self.rect[0]

    @property
    def height(self):
        return self.rect[3] - self.rect[1]

    @property
    def geometry(self):
        # Absolute x/y are intentionally NOT part of a window-relative ROI.
        # The display (including when both have the same scale) and owner are.
        return self.hwnd, self.width, self.height, self.dpi, self.monitor, self.pid


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [
        ("biSize", wintypes.DWORD),
        ("biWidth", ctypes.c_long),
        ("biHeight", ctypes.c_long),
        ("biPlanes", wintypes.WORD),
        ("biBitCount", wintypes.WORD),
        ("biCompression", wintypes.DWORD),
        ("biSizeImage", wintypes.DWORD),
        ("biXPelsPerMeter", ctypes.c_long),
        ("biYPelsPerMeter", ctypes.c_long),
        ("biClrUsed", wintypes.DWORD),
        ("biClrImportant", wintypes.DWORD),
    ]


class _BITMAPINFO(ctypes.Structure):
    _fields_ = [
        ("bmiHeader", _BITMAPINFOHEADER),
        ("bmiColors", wintypes.DWORD * 3),
    ]


_ENUM_PROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
USER32.EnumWindows.argtypes = [_ENUM_PROC, wintypes.LPARAM]
USER32.EnumWindows.restype = wintypes.BOOL
USER32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
USER32.GetClassNameW.restype = ctypes.c_int
USER32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
USER32.GetWindowTextW.restype = ctypes.c_int
USER32.IsWindowVisible.argtypes = [wintypes.HWND]
USER32.IsWindowVisible.restype = wintypes.BOOL
USER32.IsIconic.argtypes = [wintypes.HWND]
USER32.IsIconic.restype = wintypes.BOOL
USER32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(_RECT)]
USER32.GetWindowRect.restype = wintypes.BOOL
USER32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
USER32.GetWindowThreadProcessId.restype = wintypes.DWORD
USER32.MonitorFromWindow.argtypes = [wintypes.HWND, wintypes.DWORD]
USER32.MonitorFromWindow.restype = wintypes.HANDLE
USER32.GetMonitorInfoW.argtypes = [wintypes.HANDLE, ctypes.POINTER(_MONITORINFO)]
USER32.GetMonitorInfoW.restype = wintypes.BOOL
USER32.GetWindow.argtypes = [wintypes.HWND, wintypes.UINT]
USER32.GetWindow.restype = wintypes.HWND
USER32.GetWindowDC.argtypes = [wintypes.HWND]
USER32.GetWindowDC.restype = wintypes.HDC
USER32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
USER32.ReleaseDC.restype = ctypes.c_int
USER32.PrintWindow.argtypes = [wintypes.HWND, wintypes.HDC, wintypes.UINT]
USER32.PrintWindow.restype = wintypes.BOOL
GDI32.CreateCompatibleDC.argtypes = [wintypes.HDC]
GDI32.CreateCompatibleDC.restype = wintypes.HDC
GDI32.CreateCompatibleBitmap.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
GDI32.CreateCompatibleBitmap.restype = wintypes.HBITMAP
GDI32.SelectObject.argtypes = [wintypes.HDC, wintypes.HGDIOBJ]
GDI32.SelectObject.restype = wintypes.HGDIOBJ
GDI32.DeleteObject.argtypes = [wintypes.HGDIOBJ]
GDI32.DeleteObject.restype = wintypes.BOOL
GDI32.DeleteDC.argtypes = [wintypes.HDC]
GDI32.DeleteDC.restype = wintypes.BOOL
GDI32.GetDIBits.argtypes = [
    wintypes.HDC,
    wintypes.HBITMAP,
    wintypes.UINT,
    wintypes.UINT,
    ctypes.c_void_p,
    ctypes.POINTER(_BITMAPINFO),
    wintypes.UINT,
]
GDI32.GetDIBits.restype = ctypes.c_int
GDI32.BitBlt.argtypes = [
    wintypes.HDC,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.HDC,
    ctypes.c_int,
    ctypes.c_int,
    wintypes.DWORD,
]
GDI32.BitBlt.restype = wintypes.BOOL
GDI32.PatBlt.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.DWORD]
GDI32.PatBlt.restype = wintypes.BOOL


def _window_text(hwnd):
    buf = ctypes.create_unicode_buffer(512)
    USER32.GetWindowTextW(hwnd, buf, len(buf))
    return buf.value


def _class_name(hwnd):
    buf = ctypes.create_unicode_buffer(256)
    USER32.GetClassNameW(hwnd, buf, len(buf))
    return buf.value


def _rect_tuple(rect):
    return rect.left, rect.top, rect.right, rect.bottom


def _window_surface(hwnd):
    if not _window_ready(hwnd):
        return None
    rect, pid = _RECT(), wintypes.DWORD()
    if not USER32.GetWindowRect(hwnd, ctypes.byref(rect)):
        return None
    if not USER32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid)) or not pid.value:
        return None
    monitor = USER32.MonitorFromWindow(hwnd, 0)  # no fully off-screen windows
    if not monitor:
        return None
    try:
        dpi = int(USER32.GetDpiForWindow(hwnd))
    except Exception:
        dpi = 0
    surface = _WindowSurface(int(hwnd), int(pid.value), int(monitor), dpi, _rect_tuple(rect))
    return surface if 0 < surface.width <= 8000 and 0 < surface.height <= 5000 else None


def get_window_geometry(hwnd):
    """Probe just the selected hwnd; no pixel capture or second window choice."""
    with _physical_coordinates():
        surface = _window_surface(hwnd)
        return surface.geometry if surface and _class_name(hwnd) == "kugou_ui" else None


def find_kugou_window():
    """Select a visible main KuGou window; don't OCR an ambiguous tool window."""
    candidates = []

    def cb(hwnd, _lparam):
        try:
            if not _window_ready(hwnd) or _class_name(hwnd) != "kugou_ui":
                return True
            title = _window_text(hwnd)
            if not title or any(text in title for text in ("桌面歌词", "传歌到设备", "手机传歌")):
                return True
            if title in ("信息", "歌单信息", "消息中心"):
                return True
            main_title = "酷狗音乐" in title
            if not main_title and USER32.GetWindow(hwnd, 4):  # GW_OWNER
                return True
            surface = _window_surface(hwnd)
            if surface and surface.width >= 600 and surface.height >= 400:
                candidates.append(dict(
                    hwnd=surface.hwnd, title=title, rect=surface.rect,
                    width=surface.width, height=surface.height,
                    geometry=surface.geometry, main_title=main_title,
                    score=surface.width * surface.height,
                ))
        except Exception:
            pass
        return True

    with _physical_coordinates():
        USER32.EnumWindows(_ENUM_PROC(cb), 0)
    named = [item for item in candidates if item["main_title"]]
    if named:
        return max(named, key=lambda item: item["score"])
    return candidates[0] if len(candidates) == 1 else None


def _timed_capture(call, *args, timing=None):
    """Measure the image copy itself, without window search or OCR latency."""
    started_at = time.time_ns() // 1_000_000
    started_ns = time.monotonic_ns()
    copied = call(*args)
    ended_ns = time.monotonic_ns()
    elapsed_ns = ended_ns - started_ns
    if timing is not None:
        timing["captureStartMonoMs"] = started_ns / 1_000_000
        timing["captureEndMonoMs"] = ended_ns / 1_000_000
    finished_at = started_at + max(0, (elapsed_ns + 999_999) // 1_000_000)
    return copied, started_at, finished_at


def _window_ready(hwnd):
    if not USER32.IsWindowVisible(hwnd) or USER32.IsIconic(hwnd):
        return False
    if DWM:
        cloaked = wintypes.DWORD()
        if DWM.DwmGetWindowAttribute(hwnd, 14, ctypes.byref(cloaked), ctypes.sizeof(cloaked)) == 0:
            return not cloaked.value
    return True


def _player_band_top(height):
    return max(0, min(height - 1, int(height * 0.84)))


def _visible_bitblt_region(surface, top):
    """Return only the unobscured, on-monitor part of KuGou's player bar.

    GetWindowRect can include invisible borders outside the display even for
    a normal maximized window. Clip rather than reject that whole player bar.
    Use the window's own DC; inspect other windows' geometry, never pixels.
    The returned coordinates are local to the original bitmap (exclusive end).
    """
    mon = _MONITORINFO()
    mon.cbSize = ctypes.sizeof(mon)
    if not USER32.GetMonitorInfoW(surface.monitor, ctypes.byref(mon)):
        return None
    x0, y0, right, bottom = surface.rect
    ml, mt, mr, mb = _rect_tuple(mon.rcMonitor)
    l, t, r, b = max(x0, ml), max(y0 + top, mt), min(right, mr), min(bottom, mb)
    if DWM is not None:
        visible = _RECT()
        if DWM.DwmGetWindowAttribute(surface.hwnd, 9, ctypes.byref(visible), ctypes.sizeof(visible)) == 0:
            # DWMWA_EXTENDED_FRAME_BOUNDS excludes invisible resize borders.
            l, t, r, b = max(l, visible.left), max(t, visible.top), min(r, visible.right), min(b, visible.bottom)
    if l >= r or t >= b:
        return None
    above, seen = surface.hwnd, {surface.hwnd}
    for _ in range(96):
        above = USER32.GetWindow(above, 3)  # GW_HWNDPREV; only inspect bounds above us
        if not above:
            return l - x0, t - y0, r - x0, b - y0
        if above in seen:
            return None
        seen.add(above)
        if _window_ready(above):
            rect = _RECT()
            if not USER32.GetWindowRect(above, ctypes.byref(rect)):
                return None
            if rect.left < r and rect.right > l and rect.top < b and rect.bottom > t:
                return None
    return None


def _copy_visible(hwnd, call, *args, timing=None):
    if not _window_ready(hwnd):
        raise RuntimeError("no-visible-kugou-window")
    copied = _timed_capture(call, *args, timing=timing)
    if not _window_ready(hwnd):
        raise RuntimeError("no-visible-kugou-window")
    return copied


def capture_bottom_bmp(hwnd, info=None):
    """Capture KuGou's bottom player bar as a 24-bit BMP byte string.

    PrintWindow renders into a size-compatible bitmap without activating or
    moving the source window.  If Windows UIPI denies PrintWindow (for example
    a low-integrity app reading a medium-integrity KuGou window), BitBlt reads
    the same already-rendered surface.  We ask GDI for top-down 24-bit pixels,
    crop the last ~16% of the window (the player bar), and wrap the BGR rows in
    a standard bottom-up BMP.
    """
    with _physical_coordinates():
        return _capture_bottom_bmp(hwnd, info)


def _capture_bottom_bmp(hwnd, info):
    surface = _window_surface(hwnd)
    if not surface or _class_name(hwnd) != "kugou_ui":
        raise RuntimeError("no-visible-kugou-window")
    expected = info.get("expectedGeometry") if info is not None else None
    if expected is not None and surface.geometry != expected:
        raise RuntimeError("kugou-window-geometry-changed")
    width, height = surface.width, surface.height
    top = _player_band_top(height)

    window_dc = USER32.GetWindowDC(hwnd)
    if not window_dc:
        raise OSError("GetWindowDC failed")
    mem_dc = None
    bitmap = None
    old = None
    selected = False
    try:
        mem_dc = GDI32.CreateCompatibleDC(window_dc)
        if not mem_dc:
            raise OSError("CreateCompatibleDC failed")
        bitmap = GDI32.CreateCompatibleBitmap(window_dc, width, height)
        if not bitmap:
            raise OSError("CreateCompatibleBitmap failed")
        old = GDI32.SelectObject(mem_dc, bitmap)
        if not old or old == ctypes.c_void_p(-1).value:
            raise OSError("SelectObject failed")
        selected = True
        bitblt_region = None
        ok, capture_start, capture_end = _copy_visible(hwnd, USER32.PrintWindow, hwnd, mem_dc, 2, timing=info)
        if not ok:
            ok, capture_start, capture_end = _copy_visible(hwnd, USER32.PrintWindow, hwnd, mem_dc, 0, timing=info)
        if ok:
            capture_method = "printwindow"
        else:
            # UIPI can deny PrintWindow from a lower-integrity process (for
            # example when this app is started from a low-integrity sandbox
            # while KuGou runs at medium integrity).  The already-rendered
            # window surface is still readable with a GDI BitBlt.
            if _window_surface(hwnd) == surface:
                bitblt_region = _visible_bitblt_region(surface, top)
            if bitblt_region is None:
                raise RuntimeError("kugou-window-band-not-visible")
            l, t, r, b = bitblt_region
            if bitblt_region != (0, top, width, height):
                # Clear off-monitor/transparent pixels left by a failed
                # PrintWindow. Keep the usual BMP origin so OCR ROI stays valid.
                if not GDI32.PatBlt(mem_dc, 0, top, width, height - top, 0x00000042):  # BLACKNESS
                    raise OSError("could not clear uncovered parts of the player band")
            ok, capture_start, capture_end = _copy_visible(
                hwnd, GDI32.BitBlt, mem_dc, l, t, r - l, b - t,
                window_dc, l, t, 0x00CC0020, timing=info,
            )
            if not ok:
                raise OSError("PrintWindow and BitBlt failed")
            capture_method = "bitblt"
        # GetDIBits documents that its bitmap must not be selected into the DC.
        GDI32.SelectObject(mem_dc, old)
        selected = False
        row_stride = ((width * 3 + 3) // 4) * 4
        buffer = ctypes.create_string_buffer(row_stride * height)
        bmi = _BITMAPINFO()
        bmi.bmiHeader.biSize = ctypes.sizeof(_BITMAPINFOHEADER)
        bmi.bmiHeader.biWidth = width
        bmi.bmiHeader.biHeight = -height
        bmi.bmiHeader.biPlanes = 1
        bmi.bmiHeader.biBitCount = 24
        bmi.bmiHeader.biCompression = 0
        lines = GDI32.GetDIBits(mem_dc, bitmap, 0, height, buffer, ctypes.byref(bmi), 0)
        if lines != height:
            raise OSError("GetDIBits returned an incomplete surface")
        after = _window_surface(hwnd)
        if not after or after.geometry != surface.geometry or _class_name(hwnd) != "kugou_ui":
            raise RuntimeError("kugou-window-geometry-changed")
        if bitblt_region is not None and (after != surface or _visible_bitblt_region(after, top) != bitblt_region):
            raise RuntimeError("kugou-window-band-not-visible")
        if info is not None:
            info["captureMethod"] = capture_method
            info["captureStartAt"] = capture_start
            info["captureEndAt"] = capture_end
            info["captureGeometry"] = surface.geometry

        crop_height = height - top
        rows = [buffer[y*row_stride:(y+1)*row_stride] for y in range(top, height)]
        rows.reverse()  # BMP stores rows bottom-up.
        pixels = b"".join(rows)

        info_size = 40
        pixel_offset = 14 + info_size
        file_size = pixel_offset + len(pixels)
        file_header = struct.pack("<2sIHHI", b"BM", file_size, 0, 0, pixel_offset)
        info_header = struct.pack(
            "<IiiHHIIiiII",
            info_size,
            width,
            crop_height,
            1,
            24,
            0,
            len(pixels),
            0,
            0,
            0,
            0,
        )
        return file_header + info_header + pixels
    finally:
        if selected and mem_dc and old:
            try:
                GDI32.SelectObject(mem_dc, old)
            except Exception:
                pass
        if bitmap:
            try:
                GDI32.DeleteObject(bitmap)
            except Exception:
                pass
        if mem_dc:
            try:
                GDI32.DeleteDC(mem_dc)
            except Exception:
                pass
        try:
            USER32.ReleaseDC(hwnd, window_dc)
        except Exception:
            pass


_OCR_THREAD_LOCAL = threading.local()
_TIME_RE = re.compile(r"(\d{1,2})\s+(\d{2})\s*/\s*(\d{1,2})\s+(\d{2})")


def _get_ocr_engine():
    engine = getattr(_OCR_THREAD_LOCAL, "engine", None)
    if engine is not None:
        return engine
    from winrt.windows.media.ocr import OcrEngine

    engine = OcrEngine.try_create_from_user_profile_languages()
    if engine is None:
        raise RuntimeError("Windows OCR has no usable language")
    _OCR_THREAD_LOCAL.engine = engine
    return engine


def parse_clock_text(text):
    """Parse the bottom-player ``mm:ss / mm:ss`` clock from OCR output."""
    normalized = re.sub(r"[^\d/]+", " ", str(text or ""))
    for match in _TIME_RE.finditer(normalized):
        minutes, seconds, total_minutes, total_seconds = (int(x) for x in match.groups())
        if seconds >= 60 or total_seconds >= 60:
            continue
        current = minutes * 60 + seconds
        total = total_minutes * 60 + total_seconds
        if total <= 0 or current > total + 2:
            continue
        return {
            "positionMs": current * 1000,
            "durationMs": total * 1000,
            "raw": match.group(0),
        }
    return None


async def _recognize_ocr_bytes(ocr_bytes):
    from winrt.windows.graphics.imaging import BitmapDecoder
    from winrt.windows.storage.streams import DataWriter, InMemoryRandomAccessStream

    stream = InMemoryRandomAccessStream()
    writer = DataWriter(stream)
    writer.write_bytes(ocr_bytes)
    await writer.store_async()
    await writer.flush_async()
    stream.seek(0)
    decoder = await BitmapDecoder.create_async(stream)
    bitmap = await decoder.get_software_bitmap_async()
    engine = _get_ocr_engine()
    return await engine.recognize_async(bitmap)



def _clock_locator():
    locator = getattr(_OCR_THREAD_LOCAL, "clock_locator", None)
    if locator is None:
        locator = ClockRoi()
        _OCR_THREAD_LOCAL.clock_locator = locator
    return locator


def _ocr_limit():
    # The engine's supported dimensions depend on Windows. Still bound our
    # work independently and always keep a whole-width candidate.
    cached = getattr(_OCR_THREAD_LOCAL, "max_image_dimension", None)
    if cached is not None:
        return cached
    try:
        from winrt.windows.media.ocr import OcrEngine
        bound = int(OcrEngine.max_image_dimension)
        if bound <= 0:
            return 2600
        _OCR_THREAD_LOCAL.max_image_dimension = min(6000, bound)
        return _OCR_THREAD_LOCAL.max_image_dimension
    except Exception:
        return 2600


def _probe_plan(image, box, scales, limit):
    from PIL import Image

    crop = image if box == (0, 0, image.width, image.height) else image.crop(box)
    dims = set()
    for scale in scales:
        factor = min(scale, limit / max(crop.size), (3_000_000 / (crop.width * crop.height)) ** .5)
        size = (max(1, int(crop.width * factor)), max(1, int(crop.height * factor)))
        if size in dims:
            continue
        dims.add(size)
        scaled = crop if crop.size == size else crop.resize(size, Image.Resampling.LANCZOS)
        output = io.BytesIO()
        scaled.save(output, format="PNG")
        yield box, size, output.getvalue()


def _observed(presenter, recognizer):
    return SimpleNamespace(text=presenter.text, recognizer=recognizer)


async def _recheck_fast_frame(frame, locator, geometry, observed_at, token):
    # The general recognizer gets the *same* captured pixels independently.
    # Its reading must be a complete, uniquely located clock in the original
    # ROI. Never use arbitrary text elsewhere in the window as a correction.
    numbers = position_and_total(token)
    verified_box = locator.box
    limit = _ocr_limit()
    whole = (0, 0, frame.width, frame.height)
    for target, scales in ((verified_box, (3, 2)), (whole, (2,))):
        for box, size, encoded in _probe_plan(frame, target, scales, limit):
            try:
                result = await _recognize_ocr_bytes(encoded)
                parsed = parse_clock_text(result.text)
                if not parsed or parsed["durationMs"] != locator.total:
                    continue
                numeric = parsed["positionMs"], parsed["durationMs"]
                located = find_clock_box(result, numeric, box, size, frame.size)
                if not located or max(abs(a-b) for a,b in zip(located[1], verified_box)) > 5:
                    continue
            except Exception:
                continue
            if numeric == numbers:
                locator.accept_generic(frame, geometry, observed_at, located, numeric, full=target==whole)
            else:
                # Disagreement never trains speculative glyph templates.
                locator.clear()
            return SimpleNamespace(text=result.text, recognizer=(
                "windows-full" if target==whole else "windows-roi"), verifiedClock=True)
    locator.clear()
    return SimpleNamespace(text="", recognizer="windows-roi", verifiedClock=False)


async def _read_ocr_bmp(bmp_bytes, geometry=None, observed_at=0, on_fast=None, *, force_generic=False):
    '''PrintWindow still captures the complete window; ROI only reduces OCR work.'''
    last_result = None
    last_error = None
    locator = _clock_locator() if geometry is not None else None
    try:
        from PIL import Image

        with Image.open(io.BytesIO(bmp_bytes)) as source:
            frame = source.convert("RGB")
    except Exception:
        if locator:
            locator.clear()
        return _observed(await _recognize_ocr_bytes(bmp_bytes), "windows-full")

    limit = None
    full_box = (0, 0, frame.width, frame.height)
    if locator:
        try:
            crop_ink = locator.tracked_crop(frame, geometry, observed_at)
        except Exception:
            locator.clear()
            crop_ink = None
        if crop_ink:
            _, ink = crop_ink
            recheck = locator.needs_full(observed_at)
            token = None if force_generic else locator.try_digits(ink, observed_at, remember=not recheck)
            if token and not recheck:
                return SimpleNamespace(text=token, recognizer="digits-roi")
            if on_fast and not token and not locator.needs_full(observed_at, hard=True):
                possible_seek = locator.try_digits(ink, observed_at, remember=False, seek_only=True)
                if possible_seek and on_fast(possible_seek):
                    try:
                        return await asyncio.wait_for(
                            _recheck_fast_frame(frame, locator, geometry, observed_at, possible_seek),
                            timeout=.60,
                        )
                    except asyncio.TimeoutError:
                        locator.clear()
                        return SimpleNamespace(text="", recognizer="windows-roi", verifiedClock=False)
            if not token and not locator.needs_full(observed_at, hard=not force_generic):
                # A likely seek, unfamiliar number or local audit: use WinRT
                # on the known small region first. An apparently misplaced
                # clock or a changed duration forces whole-band localization.
                try:
                    limit = _ocr_limit()
                    for box, size, image in _probe_plan(frame, locator.box, (3,), limit):
                        result = await _recognize_ocr_bytes(image)
                        parsed = parse_clock_text(result.text)
                        if parsed and parsed["durationMs"] == locator.total:
                            numeric = parsed["positionMs"], parsed["durationMs"]
                            located = find_clock_box(result, numeric, box, size, frame.size)
                            if located and max(abs(a-b) for a,b in zip(located[1], locator.box)) <= 5:
                                locator.accept_generic(frame, geometry, observed_at, located, numeric)
                                return _observed(result, "windows-roi")
                except Exception as exc:
                    last_error = exc
                locator.clear()
            # For planned full revalidation do not clear good templates.
            # The new full result must independently confirm the same area.

    # A flat frame has no numbers. Never mine previous OCR or manufacture
    # a progress update when PrintWindow delivered blank pixels.
    if all(lo == hi for lo,hi in frame.getextrema()):
        if locator:
            locator.clear()
        return SimpleNamespace(text="", recognizer="blank")
    if limit is None:
        limit = _ocr_limit()
    narrow = (int(frame.width * .18), int(frame.height * .38),
              int(frame.width * .40), int(frame.height * .88))
    plan = [(full_box, (3, 2, 1))]
    if narrow[2] > narrow[0] and narrow[3] > narrow[1]:
        plan.append((narrow, (3,)))
    for target, scales in plan:
        for box, size, encoded in _probe_plan(frame, target, scales, limit):
            try:
                result = await _recognize_ocr_bytes(encoded)
            except Exception as exc:
                last_error = exc
                continue
            last_result = result
            parsed = parse_clock_text(result.text)
            if parsed:
                if locator:
                    numeric = parsed["positionMs"], parsed["durationMs"]
                    try:
                        located = find_clock_box(result, numeric, box, size, frame.size)
                        if located:
                            locator.accept_generic(frame, geometry, observed_at, located, numeric, full=True)
                        else:
                            locator.clear()
                    except Exception:
                        locator.clear()
                return _observed(result, "windows-full")
    if locator:
        locator.clear()
    if last_result is not None:
        return _observed(last_result, "windows-full")
    if last_error is not None:
        raise last_error
    return _observed(await _recognize_ocr_bytes(bmp_bytes), "windows-full")


async def read_kugou_ui_sample(on_fast=None, media_track=None):
    """Capture and OCR the current KuGou player clock, or return ok=false."""
    started_at = int(time.time() * 1000)
    window = find_kugou_window()
    if not window:
        _clock_locator().clear()
        return {
            "ok": False,
            "error": "no-visible-kugou-window",
            "observedAt": started_at,
            "source": "kugou-window-ocr",
        }
    capture_info = {"expectedGeometry": window["geometry"]} if "geometry" in window else {}
    try:
        bmp = capture_bottom_bmp(window["hwnd"], capture_info)
        center = (capture_info["captureStartAt"] + capture_info["captureEndAt"]) // 2
        captured = capture_info.get("captureGeometry")
        if captured is None:
            # Test and archived single-shot adapters may not expose a surface key.
            try:
                dpi = int(USER32.GetDpiForWindow(window["hwnd"]))
            except Exception:
                dpi = 0
            captured = window["hwnd"], window.get("width"), window.get("height"), dpi
        geometry = captured + (capture_info.get("captureMethod"), media_track)
        def belongs_to_current_window():
            return "captureGeometry" not in capture_info or get_window_geometry(window["hwnd"]) == captured

        def packet(parsed, recognizer):
            return {
                "ok": True,
                "positionMs": parsed["positionMs"],
                "durationMs": parsed["durationMs"],
                "observedAt": center,
                "captureStartAt": capture_info["captureStartAt"],
                "captureEndAt": capture_info["captureEndAt"],
                "source": "kugou-window-ocr",
                "captureMethod": capture_info.get("captureMethod", ""),
                "recognizer": recognizer,
            }

        def send_fast(token):
            parsed = parse_clock_text(token)
            return bool(parsed and on_fast and belongs_to_current_window() and on_fast(packet(parsed, "digits-roi")))

        result = await _read_ocr_bmp(bmp, geometry, center, send_fast if on_fast else None)
        parsed = parse_clock_text(result.text)
        if parsed and belongs_to_current_window():
            reply = packet(parsed, getattr(result, "recognizer", "windows-full"))
            reply["verifiedClock"] = getattr(result, "verifiedClock", False)
            return reply
        error = "clock-not-found"
    except Exception as exc:
        _clock_locator().clear()
        error = str(exc) or exc.__class__.__name__
    bounds = capture_info.get("captureStartAt"), capture_info.get("captureEndAt")
    if all(isinstance(n, int) for n in bounds):
        return {"ok":False, "error":error, "observedAt":sum(bounds)//2,
                "captureStartAt":bounds[0], "captureEndAt":bounds[1], "source":"kugou-window-ocr"}
    return {"ok":False, "error":error, "observedAt":started_at, "source":"kugou-window-ocr"}


def _write_json_atomic(path, payload, *, attempts=6, guard=None):
    target = os.path.abspath(path)
    temp = f"{target}.{os.getpid()}.{threading.get_ident()}.tmp"
    data = json.dumps(payload, ensure_ascii=False)
    try:
        with open(temp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(data)
            handle.flush()
        for attempt in range(attempts):
            if guard is not None and not guard():
                return False
            try:
                os.replace(temp, target)
                return True
            except PermissionError:
                if attempt + 1 < attempts:
                    time.sleep(0.02)
        if guard is not None:
            return False  # do not fall back to a partial direct write on the new lanes
        with open(target, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(data)
        return True
    except Exception:
        return False
    finally:
        try:
            if os.path.exists(temp):
                os.remove(temp)
        except Exception:
            pass


async def _ocr_cycle(state_file, verify_file, bridge_run, generation, get_context, read=None, write=None):
    # The original capture loop remains at 0.8 s. Only a confidently decoded
    # discontinuity uses this extra, separate reply slot before the next tick.
    reader = read or read_kugou_ui_sample
    writer = write or _write_json_atomic
    identity = get_context() if get_context else None
    emitted = None

    def publish_fast(sample):
        nonlocal emitted
        if not identity or get_context() != identity or not state_file:
            return False
        first = dict(sample, stage="fast", uiRun=bridge_run, generation=generation, uiEpoch=identity[0])
        if writer(state_file, first):
            emitted = first
            return True
        return False

    try:
        sample = await reader(publish_fast if verify_file and bridge_run else None, identity[1] if identity else None)
    except Exception as exc:
        sample = {"ok":False, "error":str(exc) or exc.__class__.__name__,
                  "observedAt":int(time.time()*1000), "source":"kugou-window-ocr"}
    if get_context and get_context()!=identity:
        return  # Composition changed while the underlying capture was running.
    if bridge_run:
        if not identity:
            return
        sample.update(stage="verify" if emitted else "normal", uiRun=bridge_run, generation=generation, uiEpoch=identity[0])
        if emitted:
            # An unsuccessful reply still bears the exact original frame id.
            for key in ("observedAt","captureStartAt","captureEndAt"):
                sample[key] = emitted[key]
    target = verify_file if emitted else state_file
    if target:
        writer(target, sample)


async def _ui_reader_loop(state_file, interval, verify_file="", bridge_run="", get_context=None, *, stop=None):
    generation = 0
    while stop is None or not stop.is_set():
        generation += 1
        cycle_start = time.monotonic()
        await _ocr_cycle(state_file, verify_file, bridge_run, generation, get_context)
        elapsed = time.monotonic() - cycle_start
        if stop is None:
            await asyncio.sleep(max(0.2, interval - elapsed))
        else:
            stop.wait(max(0.2, interval - elapsed))


def start_ui_reader_thread(state_file, interval=0.8, verify_file="", bridge_run="", get_context=None,
                           *, fast_file="", stop_event=None, notify=None):
    # The bridge keeps running if Windows OCR is not available.
    def target():
        try:
            if fast_file and verify_file and bridge_run and get_context:
                from kugou_fast_pipeline import run

                run(sys.modules[__name__], state_file, fast_file, verify_file, bridge_run,
                    interval, get_context, stop_event or threading.Event(), notify)
            else:
                asyncio.run(_ui_reader_loop(state_file, interval, verify_file, bridge_run, get_context, stop=stop_event))
        except Exception:
            return

    thread = threading.Thread(target=target, name="kugou-ui-ocr", daemon=True)
    thread.start()
    return thread


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--state-file", default="")
    parser.add_argument("--interval", type=float, default=0.8)
    args = parser.parse_args()
    if args.state_file:
        try:
            asyncio.run(_ui_reader_loop(args.state_file, args.interval))
        except KeyboardInterrupt:
            pass
    else:
        print(json.dumps(asyncio.run(read_kugou_ui_sample()), ensure_ascii=False))
