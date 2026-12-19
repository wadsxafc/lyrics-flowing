"""Test successful-clock stamp routing without importing Windows binaries."""
import asyncio
import ctypes
import importlib.util
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

class FakeDll:
    def __getattr__(self, name):
        fn = Mock(return_value=True)
        setattr(self, name, fn)
        return fn

spec = importlib.util.spec_from_file_location(
    "window_ocr_under_test", Path(__file__).resolve().parents[1] / "backend" / "kugou_ui_ocr.py"
)
ocr = importlib.util.module_from_spec(spec)
with patch.object(ctypes, "WinDLL", lambda *_args, **_kw: FakeDll(), create=True):
    with patch.object(ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, create=True):
        spec.loader.exec_module(ocr)

class SuccessfulClockCapture(unittest.TestCase):
    def test_stamp_surrounds_native_copy(self):
        copied = Mock(return_value=True)
        with patch.object(ocr.time, "time_ns", return_value=10_000_000_000):
            with patch.object(ocr.time, "monotonic_ns", side_effect=(500_000_000, 520_100_000)):
                self.assertEqual(ocr._timed_capture(copied, 1, 2), (True, 10000, 10021))
        copied.assert_called_once_with(1, 2)

    def test_success_keeps_the_capture_interval_instead_of_old_window_search_time(self):
        def copy(_handle, info):
            info.update(captureMethod="test-copy", captureStartAt=11056, captureEndAt=11090)
            return b"fixture"
        with patch.object(ocr.time, "time", return_value=10):
            with patch.object(ocr, "find_kugou_window", return_value={"hwnd":1,"title":"test"}):
                with patch.object(ocr, "capture_bottom_bmp", copy):
                    with patch.object(ocr, "_read_ocr_bmp", AsyncMock(return_value=SimpleNamespace(text="00:02 / 03:00"))):
                        result = asyncio.run(ocr.read_kugou_ui_sample())
        self.assertEqual((result["positionMs"], result["durationMs"]), (2000, 180000))
        self.assertEqual((result["captureStartAt"], result["observedAt"], result["captureEndAt"]),
                         (11056, 11073, 11090))

if __name__ == "__main__":
    unittest.main()
