"""Conservative, learned digit reader for one previously located KuGou clock.

No OCR fallback or screen access here. The caller owns WinRT/GDI and treats
unknown, uncertain, or discontinuous frames exactly like ordinary OCR frames.
Templates are learned only from independently recognized complete OCR lines.
"""
from dataclasses import dataclass
import math
import re
import unicodedata

_PATTERN = re.compile(r"[0-9]{1,2}:[0-5][0-9]/[0-9]{1,2}:[0-5][0-9]\Z")
_SHAPE_SIZE = (12, 20)
_MATCH_ERROR = 10
_AMBIGUITY_GAP = 13
_MAX_PROTOTYPES = 4
_MAX_FAST_STREAK = 5
_FULL_RELOCALIZE_MS = 12000


def token_text(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", str(text or "")))


def position_and_total(token):
    if not _PATTERN.fullmatch(token):
        return None
    a, b = token.split("/")
    a0, a1 = map(int, a.split(":"))
    b0, b1 = map(int, b.split(":"))
    p, d = (60 * a0 + a1) * 1000, (60 * b0 + b1) * 1000
    return (p, d) if d > 0 and p <= d + 2000 else None


def find_clock_box(result, expected, source_box, recognition_size, frame_size):
    """Return the padded source-image box of one *unique complete* OCR line."""
    try:
        lines = result.lines
    except Exception:
        return None
    wanted = []
    try:
        for line in lines:
            words = list(line.words)
            tokens = [token_text(word.text) for word in words]
            for i in range(len(words)):
                combined = ""
                for j in range(i, min(len(words), i + 14)):
                    combined += tokens[j]
                    if len(combined) > 11:
                        break
                    if position_and_total(combined) != expected:
                        continue
                    rects = [word.bounding_rect for word in words[i:j + 1]]
                    x = min(float(r.x) for r in rects)
                    y = min(float(r.y) for r in rects)
                    rr = max(float(r.x + r.width) for r in rects)
                    br = max(float(r.y + r.height) for r in rects)
                    if not all(math.isfinite(v) for v in (x, y, rr, br)):
                        continue
                    if x < -1 or y < -1 or rr > recognition_size[0] + 1 or br > recognition_size[1] + 1:
                        continue
                    wanted.append((combined, x, y, rr, br))
    except Exception:
        return None
    # Do not reuse an ambiguous location, even when both labels show the same number.
    if len(wanted) != 1:
        return None
    token, x, y, rr, br = wanted[0]
    l, t, r, bottom = source_box
    sx, sy = (r - l) / recognition_size[0], (bottom - t) / recognition_size[1]
    x, rr, y, br = l + x * sx, l + rr * sx, t + y * sy, t + br * sy
    w, h = rr - x, br - y
    if not (46 <= w <= 850 and 8 <= h <= 90 and 3 <= w / h <= 18):
        return None
    hp, vp = max(7, int(h * .30)), max(5, int(h * .28))
    box = (
        max(0, math.floor(x) - hp), max(0, math.floor(y) - vp),
        min(frame_size[0], math.ceil(rr) + hp), min(frame_size[1], math.ceil(br) + vp),
    )
    if box[2] - box[0] < w + 3 or box[3] - box[1] < h + 3:
        return None
    return token, box


def _quantile(items, q):
    return sorted(items)[int((len(items) - 1) * q)]


def _hist_quantile(hist, count, q):
    target = count * q
    seen = 0
    for value, n in enumerate(hist):
        seen += n
        if seen >= target:
            return value
    return 255


@dataclass(frozen=True)
class Glyph:
    bits: int
    width: int
    height: int


@dataclass(frozen=True)
class Ink:
    polarity: int
    background: int
    palette: tuple
    y_top: int
    y_end: int
    x_start: int
    glyphs: tuple


def extract_ink(roi):
    """Extract the bounded, single-row glyphs from a small, plain ROI."""
    from PIL import Image

    gray = roi.convert("L")
    w, h = gray.size
    if not (56 <= w <= 1024 and 16 <= h <= 140):
        return None
    px = gray.tobytes()
    border = px[:w] + px[-w:] + px[0::w] + px[w - 1::w]
    background = _quantile(border, .50)
    # A clouded/theme-shifted bar can have the same grayscale value.
    rgba = roi.convert("RGB")
    points = [(x, 0) for x in range(0, w, max(1, w//12))] + [(x, h-1) for x in range(0,w,max(1,w//12))]
    sampled = [rgba.getpixel(p) for p in points]
    palette = tuple(_quantile([px[c] for px in sampled], .50) for c in range(3))
    if _quantile(border, .90) - _quantile(border, .10) > 33:
        return None
    hist = gray.histogram()
    lo = _hist_quantile(hist, w * h, .015)
    hi = _hist_quantile(hist, w * h, .985)
    upper, lower = hi - background, background - lo
    if max(upper, lower) < 49 or abs(upper - lower) < 22:
        return None
    polarity = 1 if upper > lower else -1
    threshold = round(background + polarity * .48 * max(upper, lower))
    table = [255 if (value - threshold) * polarity > 0 else 0 for value in range(256)]
    mask = gray.point(table)
    bounds = mask.getbbox()
    if not bounds:
        return None
    x0, y0, x1, y1 = bounds
    if x0 < 1 or y0 < 1 or x1 > w - 1 or y1 > h - 1 or y1 - y0 < 8:
        return None
    ink = mask.tobytes()
    active = [any(ink[y * w + x] for y in range(y0, y1)) for x in range(x0, x1)] + [False]
    glyphs = []
    start = None
    for idx, used in enumerate(active):
        if used and start is None:
            start = x0 + idx
        if not used and start is not None:
            end = x0 + idx
            strip = mask.crop((start, y0, end, y1))
            ib = strip.getbbox()
            if not ib:
                return None
            character = strip.crop(ib)
            normalized = character.resize(_SHAPE_SIZE, Image.Resampling.NEAREST).convert("1")
            glyphs.append(Glyph(int.from_bytes(normalized.tobytes(), "big"), character.width, character.height))
            start = None
    if not 9 <= len(glyphs) <= 11 or any(g.width < 2 or g.height < 3 for g in glyphs):
        return None
    return Ink(polarity, background, palette, y0, y1, x0, tuple(glyphs))


def compatible_grammar(ink, grammar):
    return (
        ink is not None and len(ink.glyphs) == len(grammar)
        and all(g.height >= .64 * (ink.y_end - ink.y_top)
                for i, g in enumerate(ink.glyphs) if grammar[i] == "d")
    )


def compatible_ink(a, b):
    return (
        a is not None and b is not None and a.polarity == b.polarity
        and abs(a.background - b.background) <= 24
        and max(abs(q-r) for q,r in zip(a.palette,b.palette)) <= 32
        and abs(a.y_top - b.y_top) <= 2 and abs(a.y_end - b.y_end) <= 3
        and abs(a.x_start - b.x_start) <= 4
    )


def distance(a, b):
    if abs(a.height - b.height) > 3 or abs(a.width - b.width) > 4:
        return 1000
    return (a.bits ^ b.bits).bit_count()


@dataclass
class Variant:
    glyph: Glyph
    seen: int
    last_stamp: int


class ClockRoi:
    def __init__(self):
        self.clear()

    def clear(self):
        self.key = self.box = self.ink = None
        self.grammar = ""
        self.variants = {}
        self.position = self.total = None
        self.last_seen = self.last_full = self.fast_streak = 0

    def tracked_crop(self, frame, key, stamp):
        if (key is None or key != self.key or not self.box or stamp <= self.last_seen
                or stamp - self.last_seen > 3000):
            self.clear()
            return None
        roi = frame.crop(self.box)
        ink = extract_ink(roi)
        if not compatible_ink(ink, self.ink) or not compatible_grammar(ink, self.grammar):
            self.clear()
            return None
        return roi, ink

    def accept_generic(self, frame, key, seen, locate, expected, *, full=False):
        token, box = locate
        grammar = "".join("d" if char.isdigit() else char for char in token)
        keep = (self.key == key and self.box and self.grammar == grammar
                and self.total == expected[1] and max(abs(a-b) for a,b in zip(box,self.box)) <= 4)
        if keep:
            box = self.box
        new_ink = extract_ink(frame.crop(box))
        if keep and not compatible_ink(new_ink, self.ink):
            keep = False
            _, box = locate
            new_ink = extract_ink(frame.crop(box))
        if not keep:
            self.clear()
        self.key, self.box, self.ink, self.grammar = key, box, new_ink, grammar
        self.position, self.total = expected
        self.last_seen, self.fast_streak = seen, 0
        if full or not self.last_full:
            self.last_full = seen
        if not compatible_grammar(new_ink, grammar):
            return
        for char, glyph in zip(token, new_ink.glyphs):
            variants = self.variants.setdefault(char, [])
            match = min(variants, key=lambda v: distance(glyph, v.glyph), default=None)
            if match and distance(glyph, match.glyph) <= 6:
                if match.last_stamp != seen:
                    match.seen += 1
                    match.last_stamp = seen
            elif len(variants) < _MAX_PROTOTYPES:
                variants.append(Variant(glyph, 1, seen))

    def needs_full(self, stamp, *, hard=False):
        # A planned check does not invalidate the tracked box. The caller can
        # first verify a suspected seek on the small region, then do the full
        # refresh on the next stable frame (never indefinitely).
        return stamp - self.last_full >= _FULL_RELOCALIZE_MS * (2 if hard else 1)

    def try_digits(self, ink, stamp, *, remember=True, seek_only=False, strict=False, unclassified=False):
        if (self.position is None or stamp <= self.last_seen or self.fast_streak >= _MAX_FAST_STREAK
                or not compatible_grammar(ink, self.grammar)):
            return None
        answer = []
        for i, glyph in enumerate(ink.glyphs):
            allowed = "0123456789" if self.grammar[i] == "d" else self.grammar[i]
            scores = []
            for label in allowed:
                known = self.variants.get(label, ())
                confirmed = [distance(glyph, variant.glyph) for variant in known if variant.seen >= 2]
                if confirmed:
                    scores.append((min(confirmed), label))
            scores.sort()
            match_error = 4 if seek_only or strict else _MATCH_ERROR
            ambiguity_gap = 17 if seek_only or strict else _AMBIGUITY_GAP
            if not scores or scores[0][0] > match_error or (len(scores) > 1 and scores[1][0] - scores[0][0] < ambiguity_gap):
                return None
            # Also abstain for ambiguity with a still unconfirmed different label.
            if any(distance(glyph, v.glyph) - scores[0][0] < ambiguity_gap
                   for label in allowed if label != scores[0][1]
                   for v in self.variants.get(label, ()) if v.seen < 2):
                return None
            answer.append(scores[0][1])
        token = "".join(answer)
        expected = position_and_total(token)
        if expected is None:
            return None
        p, total = expected
        elapsed = stamp - self.last_seen
        allowance = math.ceil((elapsed + 175) / 1000) * 1000
        discontinuity = p < self.position or p - self.position > allowance
        if total != self.total or (not unclassified and seek_only != discontinuity):
            return None
        if remember and not seek_only and not unclassified:
            self.position, self.last_seen = p, stamp
            self.fast_streak += 1
        return token
