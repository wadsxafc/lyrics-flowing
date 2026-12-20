"""Serial visible-window capture, with one independently budgeted WinRT worker.

Frames are immutable BMP bytes. Only the slow worker makes WinRT OCR calls.
The mailbox has one replaceable pending entry; dense scrub changes never
accumulate a queue of old screenshots.
"""
from __future__ import annotations

import asyncio
import copy
from dataclasses import dataclass, replace
import io
import math
import threading
import time

from kugou_clock_fast import ClockRoi, position_and_total

FAST_TARGET = .025
SLOW_TARGET = .8
HIDDEN_PROBE = .8
VERIFY_WINDOW = 1.7
MAX_CAPTURE_SPAN = 600
MAX_PHASE_COPY = 40.
MAX_PHASE_GAP = 55.
MAX_PHASE_BRACKET = 80.
SOURCE = "kugou-window-ocr"


@dataclass(frozen=True)
class Frame:
    number: int
    context: tuple
    surface: int
    geometry: tuple
    bmp: bytes
    capture_method: str
    started: int
    finished: int
    copied_at: float
    start_mono: float | None = None
    end_mono: float | None = None

    @property
    def seen(self):
        return (self.started + self.finished) // 2

    @property
    def hwnd(self):
        return self.geometry[0]

    @property
    def window_geometry(self):
        return self.geometry[:-2]


@dataclass
class Job:
    frame: Frame
    token: str | None = None
    reference: ClockRoi | None = None


def _decode(encoded):
    from PIL import Image

    with Image.open(io.BytesIO(encoded)) as image:
        return image.convert("RGB")


class Pipeline:
    def __init__(self, api, state, fast, verify, run_id, interval, context, stop, notify=None):
        self.api, self.state, self.fast, self.verify = api, state, fast, verify
        self.run_id, self.context, self.stop = run_id, context, stop
        self.notify = notify
        self.interval = max(SLOW_TARGET, interval) if math.isfinite(interval) else SLOW_TARGET
        self.mailbox = threading.Condition()
        self.wake = threading.Event()
        self.done = False
        self.pending = None
        self.surface = 0
        self.signature = None
        self.method = None
        self.generation = 0
        self.latest_fast = 0
        self.provisional = None  # (generation, numeric pair, capture stamp)
        self.completed = None    # (frame, trusted locator, normalized position or None)
        self.clock = ClockRoi()
        self.next_normal = 0.
        self.last_sent = None
        self.phase_previous = None

    def set_surface(self, signature, *, reset=False):
        if signature == self.signature and not reset:
            return
        with self.mailbox:
            self.surface += 1
            self.signature = signature
            self.method = None
            self.pending = self.completed = self.provisional = None
            self.latest_fast = 0
            self.clock.clear()
            self.last_sent = None
            self.phase_previous = None
            self.next_normal = 0.
            self.mailbox.notify_all()

    def eligible(self, frame, *, verify=False, normal=False):
        def current():
            if (self.done or self.stop.is_set() or frame.surface != self.surface
                    or frame.context != self.context()):
                return False
            if verify and (frame.number != self.latest_fast
                           or time.monotonic() - frame.copied_at > VERIFY_WINDOW):
                return False
            return not normal or frame.number >= self.latest_fast

        with self.mailbox:
            if not current():
                return False
        probe = getattr(self.api, "get_window_geometry", None)
        visible = (probe(frame.hwnd) == frame.window_geometry if probe is not None
                   else self.api._window_ready(frame.hwnd))
        # The OS read is outside the mailbox. Recheck generation *and* freshness
        # so a new seek/resize cannot overtake us during the Win32 calls.
        with self.mailbox:
            return visible and current()

    def packet(self, frame, kind, payload):
        return dict(payload, stage=kind, uiRun=self.run_id, uiEpoch=frame.context[0],
                    uiSurface=frame.surface, generation=frame.number, observedAt=frame.seen,
                    captureStartAt=frame.started, captureEndAt=frame.finished,
                    captureMethod=frame.capture_method, source=SOURCE)

    def notice(self, context, error):
        if self.stop.is_set() or context != self.context():
            return
        self.generation += 1
        self.api._write_json_atomic(
            self.state, dict(ok=False, error=error, source=SOURCE, stage="normal",
                             uiRun=self.run_id, uiEpoch=context[0], uiSurface=self.surface,
                             generation=self.generation, observedAt=time.time_ns()//1_000_000),
            attempts=1, guard=lambda: not self.stop.is_set() and context == self.context(),
        )

    def offer_normal(self, frame, now):
        with self.mailbox:
            if self.pending and self.pending.token:
                return  # never displace an already published fast token
            if self.pending or now >= self.next_normal:
                if not self.pending:
                    self.next_normal = now + self.interval
                self.pending = Job(frame)
                self.mailbox.notify()

    def adopt_completed(self):
        with self.mailbox:
            completed = self.completed
            self.completed = None
        if completed:
            frame, located, numeric = completed
            if self.eligible(frame, normal=True):
                self.clock = located
                if numeric:
                    self.last_sent = numeric

    def phase_edge(self, frame, numeric, seek):
        previous = self.phase_previous
        self.phase_previous = None
        if seek or not numeric or frame.start_mono is None or frame.end_mono is None:
            return None
        if not (0 <= frame.end_mono - frame.start_mono <= MAX_PHASE_COPY):
            return None
        # Retain only timing metadata for older frames, not their pixels.
        identity = frame.surface, frame.context, frame.geometry
        self.phase_previous = (identity, frame.start_mono, frame.end_mono, numeric)
        if previous is None:
            return None
        old_identity, old_start, old_end, numbers = previous
        if (old_identity != identity or numeric[1] != numbers[1] or numeric[0] - numbers[0] != 1000
                or not 0 <= frame.start_mono - old_end <= MAX_PHASE_GAP
                or not 0 <= frame.end_mono - old_start <= MAX_PHASE_BRACKET):
            return None
        return dict(previousPositionMs=numbers[0], previousStartMonoMs=old_start,
                    previousEndMonoMs=old_end, startMonoMs=frame.start_mono, endMonoMs=frame.end_mono)

    def read_digits(self, frame):
        if not self.clock.box or self.clock.needs_full(frame.seen, hard=True):
            self.phase_previous = None
            return False
        try:
            crop = self.clock.tracked_crop(_decode(frame.bmp), frame.geometry, frame.seen)
        except Exception:
            self.clock.clear()
            return False
        if not crop:
            # Theme or digit-box motion can invalidate a crop with no HWND or
            # size change. Retire the in-flight verification of the old area.
            self.set_surface(self.signature, reset=True)
            return False
        _, ink = crop
        token = self.clock.try_digits(ink, frame.seen, remember=False, strict=True)
        seek = not token
        if token:
            numeric = position_and_total(token)
            with self.mailbox:
                previous = self.provisional
            if previous:
                # A -> B -> A while B is being verified. A is not a change
                # against our last committed sample, but it *is* one against
                # the tentative B that the reader may currently display.
                allowance = math.ceil((frame.seen - previous[2] + 175)/1000) * 1000
                seek = numeric[0] < previous[1][0] or numeric[0] - previous[1][0] > allowance
                if not seek:
                    self.phase_previous = None
                    return False  # continuous digits never supersede a pending check
                token = self.clock.try_digits(ink, frame.seen, remember=False, strict=True, unclassified=True)
        else:
            token = self.clock.try_digits(ink, frame.seen, remember=False, seek_only=True)
        numeric = position_and_total(token) if token else None
        edge = self.phase_edge(frame, numeric, seek)
        if not numeric or numeric == self.last_sent:
            return False
        kind = "fast" if seek else "digits"
        packet = self.packet(frame, kind, dict(ok=True, positionMs=numeric[0], durationMs=numeric[1],
                                               recognizer="digits-roi"))
        if edge:
            packet["phaseEdge"] = edge
        # A small push happens before fallback file I/O. Both paths carry
        # the same generation, so the main process can accept it only once.
        if not self.eligible(frame):
            return False
        queued = self.notify and self.notify(packet)
        if not queued and not self.api._write_json_atomic(
                self.fast, packet, attempts=1, guard=lambda: self.eligible(frame)):
            return False
        self.last_sent = numeric
        if seek:
            with self.mailbox:
                self.latest_fast = frame.number
                self.provisional = (frame.number, numeric, frame.seen)
                self.pending = Job(frame, token, copy.deepcopy(self.clock))
                self.mailbox.notify()
        if queued:
            self.api._write_json_atomic(self.fast, packet, attempts=1, guard=lambda: self.eligible(frame))
        return seek

    def capture_step(self, began):
        ctx = self.context()
        if not ctx or not ctx[0] or not ctx[1]:
            self.set_surface((ctx, None))
            return HIDDEN_PROBE
        self.adopt_completed()
        window = self.api.find_kugou_window()
        if not window:
            self.set_surface((ctx, None))
            self.notice(ctx, "no-visible-kugou-window")
            return HIDDEN_PROBE
        hwnd = window["hwnd"]
        dimensions = window.get("geometry")
        if dimensions is None:
            try:
                dpi = int(self.api.USER32.GetDpiForWindow(hwnd))
            except Exception:
                dpi = 0
            dimensions = (hwnd, window["width"], window["height"], dpi)
        signature = ctx, dimensions
        previous = self.signature
        self.set_surface(signature)
        if previous and previous[0] == ctx and previous[1] is not None and previous != signature:
            self.notice(ctx, "kugou-window-geometry-changed")
        budget_now = time.monotonic()
        with self.mailbox:
            replace_normal = self.pending is not None and self.pending.token is None
        if not self.clock.box and not replace_normal and budget_now < self.next_normal:
            # Until WinRT has located a clock there is no cheap digit reader.
            # Wait for its completion notification or the next slow opportunity.
            return min(.20, max(FAST_TARGET, self.next_normal - budget_now))

        info = {"expectedGeometry": dimensions} if "geometry" in window else {}
        try:
            raw = self.api.capture_bottom_bmp(hwnd, info)
        except Exception as exc:
            message = str(exc) or type(exc).__name__
            if not self.api._window_ready(hwnd):
                self.set_surface((ctx, None))
                self.notice(ctx, message)
                return HIDDEN_PROBE
            if message in ("kugou-window-geometry-changed", "kugou-window-band-not-visible"):
                self.set_surface((ctx, None))
                self.notice(ctx, message)
                return FAST_TARGET if message == "kugou-window-geometry-changed" else .20
            self.notice(ctx, message)
            return .20
        if ctx != self.context() or self.stop.is_set():
            return FAST_TARGET
        if info.get("captureGeometry", dimensions) != dimensions:
            # Even an adapter returning a different but valid image must not
            # stamp it as the earlier search result. Reacquire the new surface.
            self.set_surface((ctx, None))
            self.notice(ctx, "kugou-window-geometry-changed")
            return FAST_TARGET
        method = info["captureMethod"]
        if self.method is not None and method != self.method:
            self.set_surface(signature, reset=True)
        self.method = method
        start, end = info["captureStartAt"], info["captureEndAt"]
        if not 0 <= end - start <= MAX_CAPTURE_SPAN:
            self.notice(ctx, "capture-too-slow")
            return .20
        self.generation += 1
        frame = Frame(self.generation, ctx, self.surface, dimensions + (method, ctx[1]), raw,
                      method, start, end, time.monotonic(),
                      info.get("captureStartMonoMs"), info.get("captureEndMonoMs"))
        if not self.read_digits(frame):
            if frame.surface != self.surface:
                # Same new BMP, not a re-stamped read of an older frame.
                frame = replace(frame, surface=self.surface)
                self.method = method
            self.offer_normal(frame, began)
        spent = time.monotonic() - began
        # A 25 ms target applies when copying/processing fits the budget; never
        # catch up with an old frame nor run the capture worker continuously.
        return max(FAST_TARGET - spent, spent)

    async def process_job(self, job, old_scope):
        frame = job.frame
        if not self.eligible(frame, verify=bool(job.token), normal=not job.token):
            return old_scope
        located = self.api._clock_locator()
        scope = (frame.context, frame.surface)
        if scope != old_scope:
            located.clear()
        result, parsed = None, None
        try:
            if job.token:
                result = await asyncio.wait_for(self.api._recheck_fast_frame(
                    _decode(frame.bmp), job.reference, frame.geometry, frame.seen, job.token,
                ), timeout=.60)
            else:
                result = await self.api._read_ocr_bmp(frame.bmp, frame.geometry, frame.seen, force_generic=True)
            parsed = self.api.parse_clock_text(result.text)
            error = "" if parsed else "clock-not-found"
        except Exception as exc:
            error = str(exc) or type(exc).__name__
        if not self.eligible(frame, verify=bool(job.token), normal=not job.token):
            return scope
        if job.token:
            # Train only with a matching independently read same-frame result.
            # The rechecker clears its locator on disagreement or failure.
            next_clock = job.reference if parsed and getattr(result, "verifiedClock", False) else ClockRoi()
            if next_clock.box:
                located.__dict__.update(copy.deepcopy(next_clock.__dict__))
            else:
                located.clear()
        else:
            next_clock = located
        payload = dict(ok=bool(parsed))
        if parsed:
            numeric = (parsed["positionMs"], parsed["durationMs"])
            payload.update(positionMs=numeric[0], durationMs=numeric[1], recognizer=result.recognizer)
        else:
            numeric = None
            payload["error"] = error
        if job.token:
            payload["verifiedClock"] = bool(parsed and getattr(result, "verifiedClock", False))
        with self.mailbox:
            if frame.surface == self.surface and frame.number >= self.latest_fast:
                self.completed = (replace(frame, bmp=b""), copy.deepcopy(next_clock), numeric)
                self.wake.set()
        target, stage = (self.verify, "verify") if job.token else (self.state, "normal")
        packet = self.packet(frame, stage, payload)
        if job.token and self.notify and self.eligible(frame, verify=True):
            self.notify(packet)
        self.api._write_json_atomic(target, packet, guard=lambda: self.eligible(
            frame, verify=bool(job.token), normal=not job.token,
        ))
        if job.token:
            with self.mailbox:
                if self.provisional and self.provisional[0] == frame.number:
                    self.provisional = None
        return scope

    async def worker(self):
        scope = None
        while not self.stop.is_set():
            with self.mailbox:
                self.mailbox.wait_for(lambda: self.done or self.pending is not None)
                if self.done or self.stop.is_set():
                    return
                job, self.pending = self.pending, None
            began = time.monotonic()
            scope = await self.process_job(job, scope)
            del job
            # Serial native work is isolated from the next snapshot. Avoid
            # pegging a core on a stream of expensive full-frame fallbacks.
            self.stop.wait(max(.012, .5 * (time.monotonic() - began)))

    def loop(self):
        def work():
            asyncio.run(self.worker())

        threading.Thread(target=work, name="kugou-ocr-verify", daemon=True).start()
        try:
            while not self.stop.is_set():
                began = time.monotonic()
                delay = self.capture_step(began)
                if self.clock.box or not self.signature or self.signature[1] is None:
                    self.stop.wait(delay)
                else:
                    self.wake.wait(delay)
                    self.wake.clear()
        finally:
            with self.mailbox:
                self.done = True
                self.pending = None
                self.mailbox.notify_all()


def run(api, state, fast, verify, run_id, interval, context, stop, notify=None):
    Pipeline(api, state, fast, verify, run_id, interval, context, stop, notify).loop()
