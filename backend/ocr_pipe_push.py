"""Bounded, write-only timing messages on our own bridge child's stdout."""
from __future__ import annotations

from collections import deque
import json
import os
import re
import threading

HEADER = b"FICI-OCR/1:"
MAX_PAYLOAD = 1024
MAX_PENDING = 4
_SAMPLE_KEYS = ("stage", "uiEpoch", "uiSurface", "generation", "observedAt",
                "captureStartAt", "captureEndAt", "positionMs", "durationMs", "recognizer")
_PHASE_KEYS = ("previousPositionMs", "previousStartMonoMs", "previousEndMonoMs",
               "startMonoMs", "endMonoMs")


class OcrPipePush:
    def __init__(self, run, fd, write=os.write):
        if not re.fullmatch(r"[a-f0-9-]{32,45}", run):
            raise ValueError("invalid bridge run id")
        if os.name == "nt":
            # Length counts bytes from os.write. Prevent CRT line translation
            # on the child stdout pipe independently of Python TextIOWrapper.
            import msvcrt
            msvcrt.setmode(fd, os.O_BINARY)
        self.run, self.fd, self.write = run, fd, write
        self.wake = threading.Condition()
        self.closed = False
        self.pending = deque(maxlen=MAX_PENDING)
        self.seq = 0
        self._enqueue("hello")
        # An OS pipe can block. The dedicated, bounded daemon is the only
        # thread that ever touches it; capture, OCR and SMTC never wait on it.
        self.thread = threading.Thread(target=self._send, name="ocr-clock-push", daemon=True)
        self.thread.start()

    def _enqueue(self, kind, sample=None):
        with self.wake:
            if self.closed:
                return False
            self.seq += 1
            if self.seq >= (1 << 53):
                self.closed = True
                self.pending.clear()
                self.wake.notify_all()
                return False
            packet = {"type": kind, "run": self.run, "seq": self.seq}
            if sample is not None:
                packet["sample"] = sample
            try:
                data = json.dumps(packet, separators=(",", ":"), ensure_ascii=True,
                                  allow_nan=False).encode("ascii")
            except (TypeError, ValueError):
                return False
            if len(data) > MAX_PAYLOAD:
                return False
            if len(self.pending) == MAX_PENDING and self.pending[0][0] == "hello":
                # Never evict the initial handshake before the sender runs.
                del self.pending[1]
            self.pending.append((kind, HEADER + str(len(data)).encode("ascii") + b":" + data + b"\n"))
            self.wake.notify()
            return True

    def offer(self, packet):
        stage = packet.get("stage")
        if packet.get("ok") is not True or stage not in ("fast", "digits", "verify"):
            return False
        if stage == "verify" and packet.get("verifiedClock") is not True:
            return False
        try:
            sample = {key: packet[key] for key in _SAMPLE_KEYS}
            if stage == "digits":
                sample["phaseEdge"] = {key: packet["phaseEdge"][key] for key in _PHASE_KEYS}
        except (TypeError, KeyError):
            return False
        # No bitmap, title, text, exception diagnostics or arbitrary fields.
        return self._enqueue("evidence", sample)

    def _send(self):
        try:
            while True:
                with self.wake:
                    self.wake.wait_for(lambda: self.closed or self.pending)
                    if self.closed:
                        return
                    _, data = self.pending.popleft()
                view = memoryview(data)
                while view:
                    sent = self.write(self.fd, view)
                    if sent <= 0:
                        raise BrokenPipeError("OCR pipe closed")
                    view = view[sent:]
        except (OSError, ValueError):
            # The existing atomic files remain the recovery path.
            self.close()

    def close(self):
        with self.wake:
            self.closed = True
            self.pending.clear()
            self.wake.notify_all()
