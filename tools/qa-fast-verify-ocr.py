"""Actual Pillow/template and Tesseract paths on fully synthetic captured pixels.

In standalone mode measure data only; --wire writes through the real Python
bridge serializer to an isolated Linux Electron fixture. This replaces only
GDI/WinRT and is not a Windows KuGou performance test.
"""
from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import runpy
import statistics
import time

ROOT = Path(__file__).resolve().parents[1]
QA = runpy.run_path(str(ROOT / "tools/qa-fast-digit-ocr.py"))
new = QA["NEW"]
image = QA["frame"]
reader = QA["LocalOcr"]()


def ms():
    return time.time_ns() // 1_000_000


def tick():
    return time.perf_counter_ns() / 1e6


class Input:
    def __init__(self):
        self.pixels = None
        self.delay = 0
        self.stats = {}
        self.written = []
        self.context = (11, 21)
        new._clock_locator().clear()
        self.geometry = (1,1920,1080,96,1,1234)
        new.find_kugou_window = lambda: {
            "hwnd":1, "width":1920, "height":1080, "title":"Offline generated fixture",
            "geometry":self.geometry}
        new.get_window_geometry = lambda hwnd: self.geometry if hwnd == 1 else None
        new.capture_bottom_bmp = self.capture
        new._recognize_ocr_bytes = self.recognize
        new._ocr_limit = lambda: 2600

    def capture(self, _, info):
        now = ms()
        self.stats.update(captureAtWall=now,capturePerf=tick())
        info.update(captureStartAt=now,captureEndAt=now,captureMethod="fixture",captureGeometry=self.geometry)
        return self.pixels

    async def recognize(self, payload):
        self.stats.setdefault("verifyEnteredPerf",tick())
        if self.delay:
            await asyncio.sleep(self.delay)
        answer = await asyncio.to_thread(lambda: asyncio.run(reader(payload)))
        return answer

    def save(self, path, payload):
        before=tick()
        if str(path).endswith(".json"):
            if not new._write_json_atomic(path,payload):
                return False
        logged=dict(path=Path(path).name, packet=dict(payload), wall=ms(),perf=tick(),
                    encodeAndWriteMs=round(tick()-before,3))
        self.written.append(logged)
        return True

    async def learn(self):
        # Same known geometry and four distinct captures. Early reads go
        # through actual general OCR until the digit templates are trusted.
        self.pixels=image(1)
        for i in range(4):
            regular=await new.read_kugou_ui_sample(media_track=self.context[1])
            assert regular["ok"] and regular["positionMs"]==1000
            if i!=3:
                await asyncio.sleep(.035)

    async def case(self, pixels, *, pos, generation=1, run="fixture-only",
                   paths=("mock-fast","mock-verify"), delay=0):
        self.pixels=pixels
        self.stats.clear()
        self.written.clear()
        self.delay=delay
        await new._ocr_cycle(*paths,run,generation,lambda:self.context,write=self.save)
        self.delay=0
        out={"target":pos,"captureAtWall":self.stats["captureAtWall"],
             "packets":[{k:v for k,v in x.items() if k!="perf"} for x in self.written]}
        if len(self.written)==2:
            a,b=self.written
            assert a["packet"]["stage"]=="fast" and b["packet"]["stage"]=="verify"
            assert a["packet"]["generation"]==b["packet"]["generation"]==generation
            assert all(a["packet"][k]==b["packet"][k] for k in ("observedAt","captureStartAt","captureEndAt"))
            out["fastDecodeAndPublishMs"]=round(a["perf"]-self.stats["capturePerf"],3)
            out["genericEnteredAfterFirstPublishMs"]=round(self.stats["verifyEnteredPerf"]-a["perf"],3)
            out["verifyPublishedAfterFastMs"]=round(b["perf"]-a["perf"],3)
            out["fastTemplateCoreWithDecodeMs"]=round(a["perf"]-self.stats["capturePerf"]-a["encodeAndWriteMs"],3)
        return out


async def main(args):
    source=Input()
    await source.learn()
    if args.wire:
        source.context=(args.epoch,21)
        result=await source.case(image(61),pos=61000,run=args.run,generation=args.generation,
                                 paths=(args.fast_file,args.verify_file),delay=args.delay)
        assert len(result["packets"])==2 and result["packets"][0]["packet"]["positionMs"]==61000
        print(json.dumps(result))
        return
    results=[]
    for i in range(14):
        p=61 if i%2==0 else 1
        case=await source.case(image(p),pos=p*1000,generation=i+1)
        phases=case["packets"]
        assert len(phases)==2,(i,phases)
        assert phases[0]["packet"]["positionMs"]==p*1000
        assert phases[1]["packet"]["verifiedClock"] and phases[1]["packet"]["positionMs"]==p*1000
        assert case["genericEnteredAfterFirstPublishMs"]>=0
        results.append(case)
    blank=await source.case(image(0,text=False),pos=None,generation=15)
    assert len(blank["packets"])==1 and not blank["packets"][0]["packet"]["ok"]
    assert blank["packets"][0]["packet"]["stage"]=="normal"
    # Change the playback context while a positive recognizer is in flight.
    # The callback and final reply must not cross this episode boundary.
    async def changed(read, _):
        source.context=(12,22)
        assert not read({"ok":True,"positionMs":61000})
        return {"ok":True,"positionMs":61000}
    blocked=[]
    await new._ocr_cycle("fast","verify","fixture-run",16,lambda:source.context,
                         read=changed,write=lambda p,v:blocked.append(v))
    assert not blocked
    a=[r["fastTemplateCoreWithDecodeMs"] for r in results]
    b=[r["verifyPublishedAfterFastMs"] for r in results]
    metadata={"environment":"Linux synthetic bottom bars; actual Pillow and Tesseract; no WinRT or screen",
        "p50FastMs":round(statistics.median(a),3),"maxFastMs":max(a),
        "p50VerifyAfterFastMs":round(statistics.median(b),3),"maxVerifyAfterFastMs":max(b),
        "frames":results,"blank":blank,"epochChangeWasRejected":True}
    if args.out:
        Path(args.out).write_text(json.dumps(metadata,indent=2)+"\n",encoding="utf-8")
    print(json.dumps({k:v for k,v in metadata.items() if k not in ("frames","blank")}))


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("--wire",action="store_true")
    ap.add_argument("--out")
    ap.add_argument("--fast-file")
    ap.add_argument("--verify-file")
    ap.add_argument("--run")
    ap.add_argument("--epoch",type=int,default=11)
    ap.add_argument("--generation",type=int,default=1)
    ap.add_argument("--delay",type=float,default=0)
    asyncio.run(main(ap.parse_args()))
