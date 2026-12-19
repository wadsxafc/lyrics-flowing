'use strict';

// Private, bounded transport on the exact Python child spawned by the app.
// Length-prefixed NDJSON makes split/oversized/truncated records unambiguous.
const HEADER='FICI-OCR/1:';
const MAX_PAYLOAD=1024;
const MAX_LINE=HEADER.length+6+MAX_PAYLOAD;
const exact=(x,properties)=>Object.getPrototypeOf(x || {})===Object.prototype &&
  Object.keys(x || {}).length===properties.length && properties.every(key=>Object.hasOwn(x,key));
const positive=x=>Number.isSafeInteger(x)&&x>0;
const timestamp=x=>Number.isFinite(x)&&x>=0&&x<1e14;
const sampleKeys=['stage','uiEpoch','uiSurface','generation','observedAt','captureStartAt',
  'captureEndAt','positionMs','durationMs','recognizer'];
const phaseKeys=['previousPositionMs','previousStartMonoMs','previousEndMonoMs','startMonoMs','endMonoMs'];

function readFrame(raw) {
  if (!raw.every(v=>v>=32&&v<=126)) return null;
  const line=raw.toString('ascii');
  if (!line.startsWith(HEADER)) return null;
  const separator=line.indexOf(':',HEADER.length);
  const len=line.slice(HEADER.length,separator);
  if (!/^[1-9][0-9]{0,3}$/.test(len) || Number(len)>MAX_PAYLOAD ||
      Number(len)!==line.length-separator-1) return null;
  let message;
  try { message=JSON.parse(line.slice(separator+1)); } catch {return null;}
  if (!message || !positive(message.seq) || typeof message.run!=='string' ||
      !/^[a-f0-9-]{32,45}$/.test(message.run)) return null;
  if (message.type==='hello') return exact(message,['type','run','seq']) ? message : null;
  if (message.type!=='evidence' || !exact(message,['type','run','seq','sample'])) return null;
  const s=message.sample;
  const kind=s?.stage;
  if (!['fast','digits','verify'].includes(kind) ||
      !exact(s,kind==='digits'?[...sampleKeys,'phaseEdge']:sampleKeys) ||
      !positive(s.uiEpoch) || !positive(s.uiSurface) || !positive(s.generation) ||
      ![s.observedAt,s.captureStartAt,s.captureEndAt].every(timestamp) ||
      !Number.isSafeInteger(s.observedAt) || !Number.isSafeInteger(s.captureStartAt) ||
      !Number.isSafeInteger(s.captureEndAt) || s.captureStartAt>s.observedAt ||
      s.observedAt>s.captureEndAt || s.captureEndAt-s.captureStartAt>600 ||
      !Number.isSafeInteger(s.positionMs) || s.positionMs<0 || s.positionMs%1000 ||
      !positive(s.durationMs) || s.durationMs%1000 || s.durationMs>6_000_000 ||
      s.positionMs>s.durationMs+1000) return null;
  if (kind==='verify'?!['windows-roi','windows-full'].includes(s.recognizer):s.recognizer!=='digits-roi') return null;
  if (kind==='digits' &&
      (!exact(s.phaseEdge,phaseKeys) || !phaseKeys.every(k=>timestamp(s.phaseEdge[k])) ||
       !Number.isSafeInteger(s.phaseEdge.previousPositionMs) ||
       s.phaseEdge.previousPositionMs+1000!==s.positionMs)) return null;
  return {type:message.type,run:message.run,seq:message.seq,
    sample:{...s,ok:true,uiRun:message.run,source:'kugou-window-ocr',verifiedClock:kind==='verify'}};
}

function frameReader(onFrame,onBad) {
  const bytes=Buffer.allocUnsafe(MAX_LINE);
  let used=0,dropping=false;
  return {
    write(chunk) {
      if (!Buffer.isBuffer(chunk)) return;
      for (let at=0;at<chunk.length;) {
        const ix=chunk.indexOf(10,at), end=ix<0?chunk.length:ix;
        if (!dropping) {
          if (used+end-at>MAX_LINE) {
            dropping=true;used=0;onBad();
          } else {chunk.copy(bytes,used,at,end);used+=end-at;}
        }
        if (ix<0) break;
        if (!dropping && used) {
          const length=used && bytes[used-1]===13 ? used-1 : used;
          const ready=readFrame(bytes.subarray(0,length));
          if (ready) onFrame(ready);
          else onBad();
        }
        used=0; dropping=false; at=end+1;
      }
    },
    close() { used=0;dropping=false; }, // incomplete suffix must never publish
  };
}

module.exports={frameReader,MAX_PAYLOAD,HEADER};
