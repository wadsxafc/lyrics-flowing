"""Isolated Electron child fixture: real Python stdout transport; no real player."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import sys
import time

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"backend"))
from ocr_pipe_push import OcrPipePush, HEADER

def ms():
    return time.time_ns()//1_000_000

def write(path,obj):
    target=Path(path)
    tmp=target.with_suffix(".tmp")
    tmp.write_text(json.dumps(obj,separators=(",",":")),encoding="utf-8")
    os.replace(tmp,target)

def wait(path):
    end=time.monotonic()+12
    while not path.exists() and time.monotonic()<end:
        time.sleep(.01)
    if not path.exists():
        raise RuntimeError("fixture start timeout")

def frame(run,gen,pos,stamp,stage="fast"):
    return dict(stage=stage,ok=True,recognizer="digits-roi" if stage=="fast" else "windows-roi",
                uiRun=run,uiEpoch=1,uiSurface=1,generation=gen,positionMs=pos,durationMs=180000,
                observedAt=stamp,captureStartAt=stamp-2,captureEndAt=stamp+2,verifiedClock=stage=="verify")

def bare_frame(run,seq,sample=None):
    envelope={"type":"hello" if sample is None else "evidence","run":run,"seq":seq}
    if sample:
        envelope["sample"]={k:v for k,v in sample.items() if k not in ("ok","uiRun","verifiedClock")}
    raw=json.dumps(envelope,separators=(",",":")).encode("ascii")
    return HEADER+str(len(raw)).encode()+b":"+raw+b"\n"

def hold():
    time.sleep(150)

def bench(args,profile,route):
    plan=profile/"pipe-start.json"
    times={}
    def measured(fd,view):
        chunk=bytes(view)
        start=ms()
        sent=os.write(fd,view)
        if chunk.startswith(HEADER) and chunk.endswith(b"\n"):
            sample=json.loads(chunk.split(b":",2)[-1]).get("sample",{})
            if sample.get("stage")=="fast":
                times[sample["generation"]]=start
        return sent
    push=OcrPipePush(args.ui_run,1,measured) if route=="push" else None
    wait(plan)
    n=json.loads(plan.read_text())["count"]
    rows=[]
    for i in range(n):
        time.sleep((47+(i*101)%134)/1000)
        gen=i+1; p=61000 if i%2==0 else 1000
        fast=frame(args.ui_run,gen,p,ms()-12)
        if push:
            assert push.offer(fast)
        # One jump is deliberately push-only. The visible lyric in that case
        # cannot be accounted for by fallback polling.
        if not push or i!=3:
            write(args.ui_fast_file,fast)
        done=ms()
        time.sleep(.12)
        reply=frame(args.ui_run,gen,p,fast["observedAt"],"verify")
        if push:
            assert push.offer(reply)
        write(args.ui_verify_file,reply)
        rows.append({"generation":gen,"target":p+500,"fileAt":done if not push or i!=3 else None,
                     "wireAt":times.get(gen),"verifyAvailableAt":ms()})
    write(profile/"pipe-results.json",rows)
    hold()

def fault(args,profile,turn):
    plan=profile/"pipe-start.json"
    wait(plan)
    os.write(1,bare_frame(args.ui_run,1))
    if turn>1:
        stale="11111111-2222-3333-4444-555555555555"
        os.write(1,bare_frame(stale,2,frame(stale,1,99000,ms()-12)))
        os.write(1,bare_frame(args.ui_run,2,frame(args.ui_run,1,109000,ms()-12)))
        write(profile/"pipe-reconnected.json",True)
        hold()
        return
    os.write(1,HEADER+b"5000:"+b"x"*5000+b"\n")
    sample=frame(args.ui_run,1,61000,ms()-8)
    left=bare_frame(args.ui_run,2,sample)
    os.write(1,left[:len(left)//2])
    opened=ms()
    time.sleep(.11)
    complete=ms()
    os.write(1,left[len(left)//2:])
    time.sleep(.24)
    os.close(1)  # process remains alive and will still publish a file backup
    time.sleep(.09)
    write(args.ui_fast_file,frame(args.ui_run,2,1000,ms()-12))
    write(profile/"pipe-break-state.json",{"halfFrom":opened,"completedAt":complete,"fallbackWrittenAt":ms()})
    time.sleep(.7)

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--interval")
    for name in ("state-file","ui-state-file","ui-fast-file","ui-verify-file","ui-run","ui-interval"):
        ap.add_argument("--"+name,required=True)
    ap.add_argument("--ui-push",action="store_true")
    args=ap.parse_args()
    profile=Path(args.state_file).parent.parent
    turnfile=profile/"pipe-turn.json"
    turn=(json.loads(turnfile.read_text()) if turnfile.exists() else 0)+1
    write(turnfile,turn)
    write(args.state_file,dict(type="state",sourceAppId="KuGou-fixture",title="Night Ferry",artist="Offline Fixture",
          album="Fixture",status="paused",uiEpoch=1,bridgeSequence=1,positionMs=1500,
          durationMs=180000,timelineUpdatedAt=ms()-8000))
    route=os.environ["FICI_QA_TRANSPORT"]
    if route=="fault":
        fault(args,profile,turn)
    else:
        bench(args,profile,route)

if __name__=="__main__":
    main()
