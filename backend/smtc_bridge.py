#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Read KuGou's Windows media session and stream it as JSON lines.

KuGou publishes title / artist / album / artwork / playback status through the
Windows System Media Transport Controls (SMTC) API.  The timeline fields are not
published by the current KuGou desktop build, so the Electron side combines this
stream with KuGou's own playback checkpoint (see backend/player.js).

Dependencies (vendored in backend/vendor): winrt-runtime,
winrt-Windows.Foundation, winrt-Windows.Foundation.Collections,
winrt-Windows.Media.Control, winrt-Windows.Storage.Streams,
winrt-Windows.Media.Ocr, winrt-Windows.Graphics.Imaging, and Pillow (for
multi-scale Lanczos enlargement of the OCR crop).

An optional background thread also captures KuGou's visible bottom player clock
with PrintWindow and OCR (see kugou_ui_ocr.py). That source is best-effort: it
needs KuGou's main window to exist and not be minimized.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import hashlib
import json
import os
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
VENDOR = os.path.join(HERE, "vendor")
if HERE not in sys.path:
    sys.path.insert(0, HERE)
if VENDOR not in sys.path:
    sys.path.insert(0, VENDOR)

from winrt.windows.media.control import (  # noqa: E402
    GlobalSystemMediaTransportControlsSessionManager as SessionManager,
)
from winrt.windows.storage.streams import DataReader  # noqa: E402

STATUS_BY_VALUE = {
    0: "closed",
    1: "opened",
    2: "changing",
    3: "stopped",
    4: "playing",
    5: "paused",
}

MAX_COVER_BYTES = 16 * 1024 * 1024


def _status_name(value) -> str:
    try:
        return STATUS_BY_VALUE.get(int(value), "unknown")
    except Exception:
        return "unknown"


def _timedelta_ms(td) -> int:
    try:
        return int(td.total_seconds() * 1000)
    except Exception:
        return 0


def _is_kugou(session) -> bool:
    app_id = (getattr(session, "source_app_user_model_id", "") or "").lower()
    return "kugou" in app_id or "kgmusic" in app_id


def _replace_with_retry(tmp: str, target: str) -> bool:
    """os.replace() can hit a transient sharing violation while Electron is
    polling the same file on Windows. Retry briefly, then fall back to a direct
    overwrite if necessary; the reader tolerates a partial read between ticks."""
    for attempt in range(6):
        try:
            os.replace(tmp, target)
            return True
        except PermissionError:
            time.sleep(0.02 * (attempt + 1))
    try:
        with open(target, "w", encoding="utf-8", newline="\n") as handle:
            with open(tmp, "r", encoding="utf-8") as source:
                handle.write(source.read())
            handle.flush()
        try:
            os.remove(tmp)
        except Exception:
            pass
        return True
    except Exception:
        pass
    try:
        os.remove(tmp)
    except Exception:
        pass
    return False


def _write_state_file(state_file: str, line: str, suffix: str = "tmp") -> bool:
    tmp = f"{state_file}.{os.getpid()}.{suffix}"
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(line)
            handle.flush()
        return _replace_with_retry(tmp, state_file)
    except Exception:
        try:
            os.remove(tmp)
        except Exception:
            pass
        return False


class MediaBridge:
    def __init__(self) -> None:
        self.manager = None
        self.last_payload: str | None = None
        self.sequence = 0
        self.last_cover_hash: str | None = None
        self.last_cover_mime: str = ""
        self._ui_fields = ((), ())
        self.ui_context = (0, 0)  # immutable (media-state epoch, track epoch)

    async def _manager(self):
        if self.manager is None:
            self.manager = await SessionManager.request_async()
        return self.manager

    async def read_state(self) -> dict:
        manager = await self._manager()
        sessions = list(manager.get_sessions())

        candidates = [s for s in sessions if _is_kugou(s)]
        session = None
        for s in candidates:
            try:
                if _status_name(s.get_playback_info().playback_status) == "playing":
                    session = s
                    break
            except Exception:
                continue
        if session is None and candidates:
            session = candidates[0]

        if session is None:
            self.last_cover_hash = None
            return self._idle("等待酷狗音乐播放")

        source = getattr(session, "source_app_user_model_id", "") or "kugou"
        title = artist = album = ""
        media = None
        try:
            media = await session.try_get_media_properties_async()
            if media is not None:
                title = media.title or ""
                artist = media.artist or ""
                album = media.album_title or ""
                # KuGou currently puts the album name into album_artist while
                # leaving album_title empty. Used as a fallback candidate
                # signal, never as an override of a present album_title.
                if not album:
                    try:
                        album = media.album_artist or ""
                    except Exception:
                        album = ""
        except Exception:
            pass

        # Read status next to the timeline, after the asynchronous metadata
        # request. Position is only valid at LastUpdatedTime; the Electron
        # clock advances from each new anchor, not from repeated snapshots.
        status = "unknown"
        playback_rate = None
        try:
            playback = session.get_playback_info()
            status = _status_name(playback.playback_status)
            value = playback.playback_rate
            if value is not None and 0.25 <= value <= 4:
                playback_rate = float(value)
        except Exception:
            pass
        position_ms = 0
        duration_ms = 0
        timeline_updated_at = None
        try:
            timeline = session.get_timeline_properties()
            start_ms = _timedelta_ms(timeline.start_time)
            duration_ms = max(0, _timedelta_ms(timeline.end_time) - start_ms)
            position_ms = max(0, _timedelta_ms(timeline.position) - start_ms)
            updated = int(timeline.last_updated_time.timestamp() * 1000)
            if updated > 0:
                timeline_updated_at = updated
        except Exception:
            pass

        data = {
            "type": "state",
            "sourceAppId": source,
            "title": title,
            "artist": artist,
            "album": album,
            "status": status,
            "playbackRate": playback_rate,
            "positionMs": int(position_ms),
            "durationMs": int(duration_ms),
            "timelineUpdatedAt": timeline_updated_at,
            "coverHash": "",
            "coverMime": "",
        }

        if not title:
            # A session can exist briefly before KuGou fills in metadata.
            return data

        if media is not None and getattr(media, "thumbnail", None) is not None:
            try:
                stream = await media.thumbnail.open_read_async()
                try:
                    size = int(stream.size)
                    mime = stream.content_type or "image/jpeg"
                    if 0 < size <= MAX_COVER_BYTES:
                        reader = DataReader(stream.get_input_stream_at(0))
                        await reader.load_async(size)
                        raw = bytearray(size)
                        reader.read_bytes(raw)
                        digest = hashlib.md5(bytes(raw)).hexdigest()
                        data["coverHash"] = digest
                        data["coverMime"] = mime
                        # Keep the complete state self-contained: the Electron
                        # side can read it at any time (file mode) or may have
                        # attached after the first change (stdout mode).
                        data["coverBase64"] = base64.b64encode(bytes(raw)).decode("ascii")
                        self.last_cover_hash = digest
                        self.last_cover_mime = mime
                    else:
                        self.last_cover_hash = None
                finally:
                    try:
                        stream.close()
                    except Exception:
                        pass
            except Exception:
                # Artwork is optional. Keep whatever the app already has.
                pass

        return data

    @staticmethod
    def _idle(note: str) -> dict:
        return {
            "type": "state",
            "sourceAppId": "",
            "title": "",
            "artist": "",
            "album": "",
            "status": "idle",
            "positionMs": 0,
            "durationMs": 0,
            "coverHash": "",
            "coverMime": "",
            "note": note,
        }

    async def emit(self, only_on_change: bool, state_file: str | None = None) -> None:
        try:
            state = await self.read_state()
        except Exception as exc:  # keep the bridge alive; Electron restarts it if needed
            self.manager = None
            err = {"type": "error", "error": str(exc) or exc.__class__.__name__}
            self._write_error(err, state_file)
            return
        ui_track = tuple(state.get(k) for k in ("sourceAppId","title","artist","album"))
        ui_transport = (state.get("status"), state.get("playbackRate"))
        fields = (ui_track, ui_transport)
        epoch, track_epoch = self.ui_context
        context = (epoch + (self._ui_fields != fields), track_epoch + (self._ui_fields[0] != ui_track))
        state["uiEpoch"] = context[0]
        payload = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        if only_on_change and payload == self.last_payload:
            return
        state["bridgeSequence"] = self.sequence + 1
        line = json.dumps(state, ensure_ascii=False, separators=(",", ":"))
        if state_file:
            if not _write_state_file(state_file, line):
                # Keep last_payload unchanged so the next tick retries the write.
                return
        else:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        self._ui_fields = fields
        self.ui_context = context
        self.sequence += 1
        self.last_payload = payload

    @staticmethod
    def _write_error(err: dict, state_file: str | None) -> None:
        line = json.dumps(err, ensure_ascii=False, separators=(",", ":"))
        if state_file:
            _write_state_file(state_file, line, suffix="err.tmp")
        else:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()


async def main_async(args) -> int:
    bridge = MediaBridge()
    state_file = args.state_file
    fast_file = getattr(args, "ui_fast_file", "")
    for candidate in (state_file, args.ui_state_file, args.ui_verify_file, fast_file):
        if candidate:
            parent = os.path.dirname(os.path.abspath(candidate))
            try:
                os.makedirs(parent, exist_ok=True)
            except Exception:
                pass
    ocr_stop = None
    pipe = None
    if getattr(args, "ui_push", False) and state_file and fast_file and args.ui_run:
        try:
            from ocr_pipe_push import OcrPipePush
            pipe = OcrPipePush(args.ui_run, sys.stdout.fileno())
        except (OSError, ValueError):
            pass  # Existing file transport remains usable without stdout.
    if args.ui_state_file and not args.once:
        try:
            from kugou_ui_ocr import start_ui_reader_thread

            ocr_stop = threading.Event()
            start_ui_reader_thread(args.ui_state_file, interval=args.ui_interval,
                                   verify_file=args.ui_verify_file, bridge_run=args.ui_run,
                                   get_context=lambda: bridge.ui_context,
                                   fast_file=fast_file, stop_event=ocr_stop,
                                   notify=pipe.offer if pipe else None)
        except Exception as exc:
            sys.stderr.write(
                "[ui-ocr] unavailable: %s\n" % (str(exc) or exc.__class__.__name__)
            )
            sys.stderr.flush()
    try:
        await bridge.emit(only_on_change=False, state_file=state_file)
        if args.once:
            return 0
        while True:
            await asyncio.sleep(max(0.2, args.interval))
            await bridge.emit(only_on_change=not args.all, state_file=state_file)
    except KeyboardInterrupt:
        return 0
    except Exception as exc:
        MediaBridge._write_error(
            {"type": "error", "error": str(exc) or exc.__class__.__name__}, state_file
        )
        return 2
    finally:
        if ocr_stop is not None:
            ocr_stop.set()
        if pipe is not None:
            pipe.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--interval", type=float, default=0.4)
    parser.add_argument("--once", action="store_true")
    parser.add_argument("--all", action="store_true", help="emit every tick, even when unchanged")
    parser.add_argument("--state-file", default="", help="write the latest state atomically to this file instead of stdout")
    parser.add_argument(
        "--ui-state-file",
        default="",
        help="also read KuGou's visible bottom time clock with PrintWindow+OCR and write it here",
    )
    parser.add_argument("--ui-verify-file", default="")
    parser.add_argument("--ui-fast-file", default="",
                        help="enable bounded 25 ms visible clock reads in a separate state file")
    parser.add_argument("--ui-run", default="")
    parser.add_argument("--ui-push", action="store_true")
    parser.add_argument("--ui-interval", type=float, default=0.8)
    args = parser.parse_args()

    try:
        sys.stdout.reconfigure(encoding="utf-8", newline="\n")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    try:
        return asyncio.run(main_async(args))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
