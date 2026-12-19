"""Offline regression/benchmark. Generated clocks, local Tesseract, no Windows capture.

Run with Python 3, Pillow, git and Tesseract English data:
    python tools/qa-fast-digit-ocr.py --out /tmp/fici-digit-qa
Reported timings cover local TIFF/BMP decode, preprocessing and recognition,
not GDI, WinRT latency, desktop repaint or phone/audio output.
"""
import argparse
import asyncio
import ctypes
import io
import json
import math
from pathlib import Path
import statistics
import subprocess
import sys
import time
from types import ModuleType, SimpleNamespace
from unittest.mock import Mock, patch

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parents[1]
BASE = "e0f064b61adfe3f64a79f99a3fa0a838806d6200"
FONT_DIR = Path("/usr/share/fonts/truetype/dejavu")
NORMAL = FONT_DIR / "DejaVuSansMono.ttf"
ALT = FONT_DIR / "DejaVuSans.ttf"
sys.path.insert(0, str(ROOT / "backend"))


class FakeDll:
    def __getattr__(self, name):
        fn = Mock(return_value=True)
        setattr(self, name, fn)
        return fn


def load(name, src):
    item = ModuleType(name)
    item.__file__ = str(ROOT / "backend" / "kugou_ui_ocr.py")
    with patch.object(ctypes, "WinDLL", lambda *_a, **_kw: FakeDll(), create=True), patch.object(
        ctypes, "WINFUNCTYPE", ctypes.CFUNCTYPE, create=True
    ):
        exec(compile(src, item.__file__, "exec"), item.__dict__)
    return item


def version(ref, rel):
    return subprocess.check_output(["git", "-C", str(ROOT), "show", ref + ":" + rel])


OLD = load("clock_legacy", version(BASE, "backend/kugou_ui_ocr.py"))
NEW = load("clock_candidate", (ROOT / "backend/kugou_ui_ocr.py").read_bytes())


def human(seconds):
    return f"{seconds//60:02}:{seconds%60:02}"


def frame(seconds, *, total=180, width=1920, y=65, theme="dark", size=27,
          x_fraction=.72, text=None, font=NORMAL):
    fg, bg = ("white", (21, 25, 30)) if theme == "dark" else ((17, 19, 26), (234, 235, 239))
    img = Image.new("RGB", (width, 170), bg)
    if text is not False:
        phrase = text if isinstance(text, str) else human(seconds) + " / " + human(total)
        ImageDraw.Draw(img).text((int(x_fraction*width), y), phrase, font=ImageFont.truetype(str(font), size), fill=fg)
    stream = io.BytesIO(); img.save(stream, format="BMP")
    return stream.getvalue()


class LocalOcr:
    def __init__(self, cap=10000):
        self.calls = []
        self.cap = cap
        self.fail_once = False

    async def __call__(self, encoded):
        with Image.open(io.BytesIO(encoded)) as im:
            width, height = im.size
        self.calls.append([width, height])
        if max(width, height) > self.cap:
            raise ValueError("test engine maximum")
        if self.fail_once:
            self.fail_once = False
            raise RuntimeError("injected first recognizer error")
        cmd = ["tesseract", "stdin", "stdout", "-l", "eng", "--psm", "7", "tsv"]
        proc = subprocess.run(cmd, input=encoded, check=True, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        grouped = {}
        for row in proc.stdout.decode("utf-8").splitlines()[1:]:
            fields = row.split("\t", 11)
            if len(fields) != 12 or fields[0] != "5" or not fields[-1].strip():
                continue
            x, y, w, h = map(int, fields[6:10])
            word = SimpleNamespace(text=fields[-1].strip(), bounding_rect=SimpleNamespace(x=x,y=y,width=w,height=h))
            grouped.setdefault(tuple(fields[1:5]), []).append(word)
        lines = [SimpleNamespace(words=words) for words in grouped.values()]
        text = "\n".join(" ".join(word.text for word in line.words) for line in lines)
        return SimpleNamespace(text=text, lines=lines)


def q95(xs):
    return sorted(xs)[max(0, math.ceil(.95*len(xs))-1)]


def stats(rows):
    xs = [r["ms"] for r in rows]
    return {"samples":len(xs), "correct":sum(r["correct"] for r in rows),
            "p50ms":round(statistics.median(xs),3), "p95ms":round(q95(xs),3),
            "modes":{r["mode"]:sum(x["mode"]==r["mode"] for x in rows) for r in rows}}


async def one(mod, ocr, raw, expect, at, geom=None):
    ocr.calls.clear()
    start = time.perf_counter_ns()
    try:
        read = await mod._read_ocr_bmp(raw, geom, at) if mod is NEW else await mod._read_ocr_bmp(raw)
        parsed = mod.parse_clock_text(read.text)
        got = (parsed["positionMs"], parsed["durationMs"]) if parsed else None
        mode = getattr(read,"recognizer","baseline")
        error = None
    except Exception as exc:
        got, mode, error = None, "raised", type(exc).__name__
    elapsed=(time.perf_counter_ns()-start)/1e6
    return {"ms":round(elapsed,4), "result":got,"expect":expect,"correct":got==expect, "mode":mode,
            "ocr_sizes":ocr.calls[:],"error":error}


async def main(out, n_regular):
    out.mkdir(parents=True,exist_ok=True)
    baseline, fast = LocalOcr(), LocalOcr()
    OLD._recognize_ocr_bytes = baseline
    NEW._recognize_ocr_bytes = fast
    NEW._ocr_limit = lambda: min(6000, fast.cap)
    geometry = ("synthetic-a",1920,1080,96,"printwindow")
    epoch = 1760000000000
    results={"scope":"Local Pillow and local Tesseract only; pre-generated 170px bottom bands, no capture, no live playback, network or WinRT",
             "base":BASE,"geometry_cases":{}}
    warm=[]
    # During calibration all values are normal plausible progression.
    # At least two independently OCR-confirmed examples are required for a digit.
    for i in range(45):
        s = math.floor(i*.8) + 2
        warm.append(await one(NEW,fast,frame(s),(s*1000,180000),epoch+i*800,geometry))
    results["warmup"]={"summary":stats(warm),"frames":warm}
    regular={"old":[],"new":[]}
    for j in range(n_regular):
        i=45+j
        s=math.floor(i*.8)+2
        bmp=frame(s)
        regular["old"].append(await one(OLD,baseline,bmp,(s*1000,180000),epoch+i*800))
        regular["new"].append(await one(NEW,fast,bmp,(s*1000,180000),epoch+i*800,geometry))
    results["regular"]={k:{"summary":stats(v),"frames":v} for k,v in regular.items()}
    results["regular"]["new_digits_only"] = stats([x for x in regular["new"] if x["mode"]=="digits-roi"])
    drags={"old":[],"new":[]}
    for j,s in enumerate((71,10,155,27,82,4,146,13,118,61,6,92)):
        i=45+n_regular+j
        bmp=frame(s)
        drags["old"].append(await one(OLD,baseline,bmp,(s*1000,180000),epoch+i*800))
        drags["new"].append(await one(NEW,fast,bmp,(s*1000,180000),epoch+i*800,geometry))
    results["jumps"]={k:{"summary":stats(v),"frames":v} for k,v in drags.items()}

    # These run on a newly identified window or a changed scene.
    n=45+n_regular+len(drags)
    previous=geometry
    cases=[
       ("light",94,{},{"theme":"light"},True),
       ("font_change",97,{},{"font":ALT},True),
       ("large_font",99,{},{"size":38},True),
       ("clock_shift",103,{},{"x_fraction":.32,"y":40},True),
       ("dpi_changed",107,{"dpi":144},{"x_fraction":.32,"y":40},True),
       ("black_frame",0,{},{"text":False},False),
       ("recover_after_blank",110,{},{"x_fraction":.32,"y":42},True),
       ("4k_right_side",115,{"width":3440},{"width":3440,"x_fraction":.80},True),
       ("low_cap_right_side",119,{"width":3440,"cap":2600,"dpi":168},{"width":3440,"x_fraction":.80},True),
       ("low_cap_1920",120,{"width":1920,"cap":2600,"dpi":120},{"width":1920,"x_fraction":.65},True),
       ("new_duration",123,{"width":3440},{"width":3440,"x_fraction":.80,"total":196},True),
       ("partial_clock",0,{"width":3440},{"width":3440,"x_fraction":.80,"text":"01:29   ???"},False),
       ("first_candidate_error",63,{"width":1920,"injected":True},{},True),
    ]
    for j,(name,s,adjust,attrs,has) in enumerate(cases):
        w=adjust.get("width",previous[1])
        geometry=(previous[0],w,previous[2],adjust.get("dpi",previous[3]),previous[4])
        fast.cap=adjust.get("cap",10000)
        fast.fail_once=adjust.get("injected",False)
        expected=(s*1000,attrs.get("total",180)*1000) if has else None
        results["geometry_cases"][name]=await one(NEW,fast,frame(s,**attrs),expected,epoch+(n+j)*800,geometry)
        previous=geometry

    NEW._clock_locator().clear()
    tested_short=[]
    for j in range(3):
        geometry=("single-digit",1920,1080,96,"printwindow")
        tested_short.append(await one(NEW,fast,frame(4,text="0:04 / 3:00"),(4000,180000),
                                      epoch+180000+j*800,geometry))
    assert all(row["correct"] for row in tested_short) and tested_short[-1]["mode"]=="digits-roi"
    results["single_digit_style"]=tested_short

    NEW._clock_locator().clear()
    fast.cap=10000
    drawing=frame(47,width=3440,x_fraction=.80)
    exhibition=await one(NEW,fast,drawing,(47000,180000),epoch+200000,("image",3440,1440,96,"printwindow"))
    actual_box=NEW._clock_locator().box
    assert exhibition["correct"] and actual_box
    with Image.open(io.BytesIO(drawing)) as img:
        view=img.resize((1376,68))
        roi=img.crop(actual_box)
        roi.thumbnail((1100,93))
        roi=roi.resize((roi.width*2,roi.height*2))
    card=Image.new("RGB",(1400,275),(245,244,241))
    draw=ImageDraw.Draw(card)
    ui_font=ImageFont.truetype(str(ALT),22)
    draw.text((17,13),"Synthetic 3440px bottom band (full capture still occurs)",font=ui_font,fill="#202020")
    card.paste(view,(12,51))
    l,t,r,b=actual_box
    draw.rectangle((12+round(l*.4),51+round(t*.4),12+round(r*.4),51+round(b*.4)),outline="#2fc0a9",width=3)
    draw.text((17,131),f"Detected region used after calibration: {r-l} × {b-t} source pixels",font=ui_font,fill="#202020")
    card.paste(roi,(16,162))
    results["exhibit"]={"input":[3440,170],"sourceRoi":actual_box,"read":exhibition}
    card.save(out/"synthetic-clock-roi.png")
    (out/"ocr-metrics.json").write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding="utf-8")
    abbreviated={k:results[k] for k in ("geometry_cases",)}
    abbreviated["regular"]={k:v.get("summary",v) for k,v in results["regular"].items()}
    abbreviated["jumps"]={k:v["summary"] for k,v in results["jumps"].items()}
    abbreviated["warmup"]=results["warmup"]["summary"]
    print(json.dumps(abbreviated,indent=2))
    assert all(row["correct"] for row in warm)
    assert all(row["correct"] for row in regular["new"]+drags["new"])
    assert all(row["correct"] for row in results["geometry_cases"].values())
    assert results["geometry_cases"]["black_frame"]["ocr_sizes"]==[]
    assert all(row["mode"] != "digits-roi" for row in drags["new"])
    assert sum(x["mode"]=="windows-roi" for x in drags["new"]) >= 8
    assert sum(x["mode"]=="digits-roi" for x in regular["new"]) >= min(10,n_regular//2)


if __name__=="__main__":
    cli=argparse.ArgumentParser()
    cli.add_argument("--out",type=Path,required=True)
    cli.add_argument("--regular",type=int,default=28)
    args=cli.parse_args()
    asyncio.run(main(args.out,args.regular))
