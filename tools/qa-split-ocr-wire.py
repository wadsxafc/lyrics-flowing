"""Wire the actual dual Python worker to a private Electron smoke profile.

The fixture replaces only Win32 capture with generated images and WinRT OCR
with actual Tesseract locally. Neither a real music player nor login is read.
"""
from __future__ import annotations

import argparse
import asyncio
import json
from pathlib import Path
import runpy
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
DATA = runpy.run_path(str(ROOT / "tools/qa-fast-verify-ocr.py"))
Input, image = DATA["Input"], DATA["image"]
from kugou_fast_pipeline import Pipeline  # test setup above loads repo backend


def ms():
    return time.time_ns() // 1_000_000


def main(options):
    fixture=Input()
    api=Input.capture.__globals__["new"]
    api._ocr_limit=lambda:2600
    api._window_ready=lambda hwnd:hwnd==1
    frames={value:image(value) for value in (1,11,61)}
    scene={"value":1,"first":None,"latest":None,"slowStarted":False,"moveAt":0,"finished":False}
    records=[]
    captures=[]
    stop=threading.Event()
    signal=threading.Timer(9,stop.set)
    signal.daemon=True
    signal.start()
    old_capture=api.capture_bottom_bmp
    old_save=api._write_json_atomic
    old_recheck=api._recheck_fast_frame

    def capture(hwnd,info):
        fixture.delay=0
        if scene["moveAt"] and time.monotonic()>=scene["moveAt"]:
            scene["value"]=11
            scene["moveAt"]=0
        value=scene["value"]
        fixture.pixels=frames[value]
        data=old_capture(hwnd,info)
        captures.append((info["captureStartAt"],value,scene["slowStarted"]))
        return data

    async def recheck(img,locator,geometry,seen,token):
        if token=="01:01/03:00":
            scene["slowStarted"]=True
            if options.scenario=="rapid":
                scene["moveAt"]=time.monotonic()+.12
            await asyncio.sleep(max(options.delay,.32 if options.scenario=="rapid" else 0))
        return await old_recheck(img,locator,geometry,seen,token)

    def save(dest, payload, **kwargs):
        ok=old_save(dest,payload,**kwargs)
        if not ok:
            return False
        stage=payload.get("stage")
        value=payload.get("positionMs")
        records.append({"lane":Path(dest).name,"packet":dict(payload),"wall":ms()})
        if payload.get("ok") and stage=="normal" and scene["first"] is None:
            if value==1000 and scene["value"]==1: scene["value"]=11
            elif value==11000 and scene["value"]==11: scene["value"]=61
        elif stage=="fast":
            if value==61000: scene["first"]=payload["generation"]
            if value==11000 and scene["first"]: scene["latest"]=payload["generation"]
        elif stage=="verify" and payload.get("ok"):
            if ((options.scenario=="stable" and value==61000) or
                (options.scenario=="rapid" and value==11000 and scene["latest"])):
                scene["finished"]=True
                stop.set()
        return True

    api.capture_bottom_bmp=capture
    api._write_json_atomic=save
    api._recheck_fast_frame=recheck
    try:
        worker=Pipeline(api,options.state_file,options.fast_file,options.verify_file,
                        options.run,.8,lambda:(options.epoch,21),stop)
        worker.loop()
    finally:
        signal.cancel()
    assert scene["finished"],[(a["packet"].get("stage"),a["packet"].get("positionMs"),a["packet"].get("error")) for a in records]
    jumps=[r for r in records if r["packet"].get("stage") in ("fast","verify")]
    first=next(r for r in jumps if r["packet"]["stage"]=="fast" and r["packet"]["positionMs"]==61000)
    if options.scenario=="stable":
        verify=next(r for r in jumps if r["packet"]["stage"]=="verify" and r["packet"]["positionMs"]==61000)
        return {"target":61000,"captureAtWall":first["packet"]["captureStartAt"],
                "packets":[first,verify],"twoRealWorkers":True,
                "fastTemplateCoreWithDecodeMs":None,"genericEnteredAfterFirstPublishMs":None,
                "verifyPublishedAfterFastMs":verify["wall"]-first["wall"]}
    assert any(p==11 and old_active for _,p,old_active in captures)
    assert not [r for r in jumps if r["packet"]["stage"]=="verify" and
                r["packet"]["generation"]==scene["first"]]
    return {"twoRealWorkers":True,"scenario":"rapid","oldVerifyWasSuppressed":True,
            "captureDuringOldVerification":sum(p==11 and old_active for _,p,old_active in captures),
            "captureAtWall":first["packet"]["captureStartAt"],"packets":jumps}


if __name__=="__main__":
    ap=argparse.ArgumentParser()
    ap.add_argument("--wire",action="store_true")
    ap.add_argument("--run",required=True)
    ap.add_argument("--state-file",required=True)
    ap.add_argument("--fast-file",required=True)
    ap.add_argument("--verify-file",required=True)
    ap.add_argument("--epoch",type=int,default=11)
    ap.add_argument("--delay",type=float,default=0)
    ap.add_argument("--scenario",choices=["stable","rapid"],default="stable")
    print(json.dumps(main(ap.parse_args())))
