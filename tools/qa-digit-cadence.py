"""Replay measured cloud recognition times under theoretical display scheduling.

No capture or Windows timings. A latest-frame model, not the shipping 800ms loop.
"""
import argparse
from bisect import bisect_right
import json
import math
from pathlib import Path
import statistics


def table(values):
    return {"events":len(values),"p50ms":round(statistics.median(values),3) if values else None,
            "p95ms":round(sorted(values)[math.ceil(.95*len(values))-1],3) if values else None}


def simulate(cadence, refresh, costs):
    span = 90000.0
    repaint = 1000/refresh
    # The screen shows only whole seconds. Scrubs may expose other values.
    events = [(k*1000+37.2,"steady") for k in range(1,90)]
    for base in (8000,20000,37000,53500,70500):
        events += [(base+93.1+i*103.7,"scrub") for i in range(4)]
    events.sort()
    painted = [math.ceil(t/repaint)*repaint for t,_ in events]
    finish = 0
    last_frame = last_label = -1
    work_ms = busy_drops = duplicate_paints = obsolete = 0
    audit_at, full_at = 2100, 12200
    seen = {}
    inds = {k:0 for k in costs}
    mode_count = {k:0 for k in costs}
    for tick in range(0, int(span), cadence):
        frame = math.floor((tick+1e-6)/repaint)
        if frame == last_frame:
            duplicate_paints += 1
            continue
        last_frame = frame
        if tick < finish:
            busy_drops += 1
            continue
        i = bisect_right(painted,tick)-1
        new_scrub=i!=last_label and i>=0 and events[i][1]=="scrub"
        mode="digits"
        if tick>=full_at and not new_scrub:
            mode="full";full_at+=12000;audit_at=tick+4800
        elif new_scrub or tick>=audit_at:
            mode="roi";audit_at=tick+4800
        last_label=i
        d=costs[mode][inds[mode] % len(costs[mode])]
        inds[mode]+=1;mode_count[mode]+=1;work_ms+=d;finish=tick+d
        if i>=0:
            if bisect_right(painted,finish)-1 != i:
                obsolete+=1
            elif i not in seen:
                seen[i]=round(finish-painted[i],3)
    ordinary=[delay for i,delay in seen.items() if events[i][1]=="steady"]
    drag=[delay for i,delay in seen.items() if events[i][1]=="scrub"]
    return {
        "pollTargetMs":cadence,"displayHzAssumed":refresh,"displayFrameMs":round(repaint,3),
        "requestedPolls":math.ceil(span/cadence),"processedPolls":sum(mode_count.values()),
        "samePaintSkipped":duplicate_paints,"droppedWhileBusy":busy_drops,"obsoleteResultsDropped":obsolete,
        "workerOccupiedPct":round(work_ms/span*100,2),"modes":mode_count,
        "newVisibleClockToRecognition":table(ordinary),
        "newVisibleScrubToRecognition":table(drag),
        "reachedOrdinary":len(ordinary),"allOrdinary":sum(k=="steady" for _,k in events),
        "reachedScrubs":len(drag),"allScrubFrames":sum(k=="scrub" for _,k in events),
    }


if __name__=="__main__":
    run=argparse.ArgumentParser();run.add_argument("metric",type=Path);args=run.parse_args()
    source=json.loads(args.metric.read_text())
    digits=[v["ms"] for v in source["regular"]["new"]["frames"] if v["mode"]=="digits-roi"]
    roi=[v["ms"] for v in source["jumps"]["new"]["frames"] if v["mode"]=="windows-roi"]
    full=[v["ms"] for v in source["regular"]["new"]["frames"] if v["mode"]=="windows-full"] or [v["ms"] for v in source["regular"]["old"]["frames"]]
    results=[simulate(target,refresh,dict(digits=digits,roi=roi,full=full)) for refresh in (60,120) for target in (10,30,50)]
    print(json.dumps({"scope":"90s deterministic idealized repaint replay of measured Linux/Tesseract times. No GDI/WinRT/Windows CPU. Production remains 800ms.",
                      "assumptions":"Whole-second digits, five scrub bursts, serial latest-frame worker; no queue; 4.8s local audit/12s full. All measurements exclude capture and UI rendering; occupancy is simulated time busy, not CPU%.",
                      "cases":results},indent=2))
