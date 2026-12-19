"""The Python background sender never waits on a blocked pipe during offer()."""
import json
from pathlib import Path
import sys
import threading
import time

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"backend"))
from ocr_pipe_push import OcrPipePush, MAX_PENDING

run="11111111-2222-3333-4444-555555555555"
incoming=[]
gate=threading.Event()
began=threading.Event()

def write(_, buf):
    began.set()
    gate.wait(1)
    data=bytes(buf[:13])
    incoming.append(data)
    return len(data)

push=OcrPipePush(run,1,write)
assert began.wait(1)
payload=dict(ok=True,stage="fast",uiEpoch=1,uiSurface=1,generation=1,observedAt=10006,captureStartAt=10004,
             captureEndAt=10008,positionMs=61000,durationMs=180000,recognizer="digits-roi")
before=time.monotonic()
for i in range(25):
    assert push.offer(dict(payload,generation=i+1, never_sent=("x"*5000)))
assert time.monotonic()-before<.1
assert len(push.pending)<=MAX_PENDING
assert not push.offer(dict(payload,stage="digits"))
assert not push.offer(dict(payload,stage="verify",verifiedClock=False))
gate.set()
deadline=time.monotonic()+2
while time.monotonic()<deadline:
    data=b"".join(incoming)
    if data.endswith(b"\n") and data.count(b"\n")==MAX_PENDING+1:
        break
    time.sleep(.003)
push.close()
push.thread.join(1)
assert not push.thread.is_alive()
messages=[]
for row in data.splitlines():
    prefix,size,payload=row.split(b":",2)
    assert prefix==b"FICI-OCR/1" and int(size)==len(payload)
    messages.append(json.loads(payload))
assert messages[0]["type"]=="hello" and messages[-1]["sample"]["generation"]==25
assert "never_sent" not in messages[-1]["sample"]
assert [m["seq"] for m in messages]==sorted(m["seq"] for m in messages)
assert not push.offer(dict(stage="fast",ok=True))
print(f"split writes reconstructed, queue bounded at {MAX_PENDING}; no data sent after stop")
