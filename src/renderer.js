(() => {
  'use strict';

  const SANS = '"Noto Sans SC", "Microsoft YaHei UI", "Microsoft YaHei", "PingFang SC", "Segoe UI", sans-serif';
  const SERIF = 'Georgia, "Noto Serif CJK SC", "Songti SC", SimSun, serif';
  const DEFAULT_ACCENT = '#ffd66b';
  const DEFAULT_ACCENT_RGB = '255, 214, 107';
  const MAX_TOKENS = 7;
  // Start new line motion just before its cue. Word emphasis and paused
  // seeking still use the actual playback timestamp, not this visual lead.
  const LYRIC_ENTRANCE_LEAD_MS = 100;
  // Moving this far means a drag, not a click. There is no dwell timer.
  const COVER_DRAG_THRESHOLD = 4;
  const COVER_PAN_DEFAULT = 50;

  const $ = (id) => document.getElementById(id);
  const appEl = $('app');
  const lyricsLayer = $('lyricsLayer');
  const liner = Object.fromEntries(['Score','Imprint','Title','Artist','Flip','Footer','Index','Progress','Time']
    .map(key=>[key.toLowerCase(),$('liner'+key)]));
  let linerLine='',linerTime='',linerProgress=-1;
  const coverStage = document.querySelector('.cover-stage');
  const coverImgs = [$('coverA'), $('coverB')];
  const measureCanvas = document.createElement('canvas');
  measureCanvas.width = 8;
  measureCanvas.height = 8;
  const measureCtx = measureCanvas.getContext('2d');

  const ui = {
    player: null,
    lyrics: null,
    lyricsForSong: '',
    pendingLyrics: null,
    mode: 'boot', // boot | message | ready
    playing: false,
    playbackRate: 1,
    animationRate: 1,
    phaseBlend: false,
    lyricAdvanceMs: 0,
    localPos: 0,
    localPosAt: performance.now(),
    playerEvents: 0,
    lyricEvents: 0,
    lineIndex: -2,
    lineMode: '',
    waiting: false,
    lines: [],
    tokens: [],
    messageKey: '',
    messagePrimary: '',
    messageSecondary: '',
    coverUrl: '',
    coverKey: '',
    coverVersion: '',
    coverTrack: null,
    coverFallback: false,
    pendingCover: null,
    coverIndex: 0,
    coverToken: 0,
    coverPanX: COVER_PAN_DEFAULT,
    coverPanY: COVER_PAN_DEFAULT,
    coverPanTouched: false,
    coverPress: null,
    suppressCoverClick: false,
    paletteToken: 0,
    bootstrapped: false,
    reflowLocked: false,
    lyricLayout: 'center',
    artworkView: 'classic',
    keepSungHighlight: false,
    windowActive: true,
    ignoreLayoutClickUntil: 0,
    refreshSeq: 0,
  };

  // ---------------------------------------------------------------------------
  // Small utilities
  // ---------------------------------------------------------------------------
  const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
  const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);
  const pad2 = (n) => String(n).padStart(2, '0');

  function hashString(input) {
    let h = 2166136261 >>> 0;
    const s = String(input || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function detectLocale(text) {
    if (/[\u3040-\u30ff\u31f0-\u31ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    if (/[\u3400-\u9fff]/.test(text)) return 'zh';
    return 'en';
  }

  function isCjkChar(ch) {
    return /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/u.test(ch || '');
  }

  function isVisibleChar(ch) {
    return !!ch && !/\s/u.test(ch);
  }

  function visibleCountOf(text) {
    return Array.from(String(text || '')).filter(isVisibleChar).length;
  }

  function karaokeWeight(ch) {
    if (isCjkChar(ch)) return 1;
    if (/[A-Za-z0-9]/.test(ch)) return 0.58;
    if (/[，。！？、；：,.!?;:…—\-\"'“”‘’（）()《》<>]/.test(ch)) return 0.32;
    return 0.65;
  }

  function makeCues(chars) {
    return chars.map((c) => ({
      start: c.start,
      end: Math.max(c.start + 1, c.end),
      weight: karaokeWeight(c.c),
    }));
  }

  function validRange(start, end, length) {
    return Number.isInteger(start) && Number.isInteger(end) && start >= 0 && end <= length && end > start;
  }

  // ---------------------------------------------------------------------------
  // Timed character + token preparation
  // ---------------------------------------------------------------------------
  function trimCharRange(chars, start, end) {
    let s = start;
    let e = end;
    while (s < e && !isVisibleChar(chars[s].c)) s++;
    while (e > s && !isVisibleChar(chars[e - 1].c)) e--;
    return { start: s, end: e };
  }

  function buildCharTimeline(line) {
    const lineStart = Number(line.start) || 0;
    const lineEnd = Number(line.end) > lineStart ? Number(line.end) : lineStart + 6000;
    let chars = null;

    if (Array.isArray(line.words) && line.words.length) {
      const out = [];
      for (const word of line.words) {
        const cps = Array.from(String(word.text == null ? '' : word.text));
        if (!cps.length) continue;
        // Spaces carry the visible word separation, not a slice of the
        // sung cue. In real KRC the second word is often marked " word".
        const weights = cps.map((c) => (/\s/u.test(c) ? 0 : 1));
        const totalWeight = weights.reduce((a, b) => a + b, 0) || 1;
        const wStart = Number.isFinite(word.start) ? word.start : lineStart;
        const wEnd = Number.isFinite(word.end) ? Math.max(wStart + 1, word.end) : wStart + 1;
        const span = wEnd - wStart;
        let t = wStart;
        for (let i = 0; i < cps.length; i++) {
          const d = (span * weights[i]) / totalWeight;
          out.push({ c: cps[i], start: t, end: t + d });
          t += d;
        }
      }
      const trimmed = trimCharRange(out, 0, out.length);
      if (trimmed.end > trimmed.start) chars = out.slice(trimmed.start, trimmed.end);
    }

    if (!chars) {
      const raw = Array.from(String(line.text == null ? '' : line.text));
      const trimmed = trimCharRange(raw.map((c) => ({ c, start: 0, end: 0 })), 0, raw.length);
      chars = raw.slice(trimmed.start, trimmed.end).map((c) => ({ c, start: 0, end: 0 }));
      const weights = chars.map(({ c }) => {
        if (/\s/u.test(c)) return 0.22;
        if (/[，。！？、；：,.!?;:…—\-\"'“”‘’（）()《》<>]/.test(c)) return 0.28;
        if (/[A-Za-z0-9]/.test(c)) return 0.62;
        return 1;
      });
      const total = weights.reduce((a, b) => a + b, 0) || 1;
      const span = Math.max(450, lineEnd - lineStart);
      let acc = lineStart;
      for (let i = 0; i < chars.length; i++) {
        chars[i].start = acc;
        chars[i].end = acc + (span * weights[i]) / total;
        acc = chars[i].end;
      }
    }

    for (const ch of chars) {
      if (isVisibleChar(ch.c) && !(ch.end > ch.start)) ch.end = ch.start + 1;
    }
    return chars;
  }

  function segmentSpans(chars, text) {
    const spans = [];
    try {
      const Seg = Intl.Segmenter;
      if (!Seg) throw new Error('no segmenter');
      const seg = new Seg(detectLocale(text), { granularity: 'word' });
      let pos = 0;
      let pendingStart = -1;
      for (const part of seg.segment(text)) {
        const len = Array.from(part.segment).length;
        const start = pos;
        const end = pos + len;
        pos = end;
        if (part.isWordLike) {
          spans.push({ start: pendingStart >= 0 ? pendingStart : start, end });
          pendingStart = -1;
        } else if (spans.length) {
          spans[spans.length - 1].end = end;
        } else if (pendingStart < 0) {
          pendingStart = start;
        }
      }
      // Trailing punctuation/space is already attached to the final word.
    } catch {
      // Fallback: code-point sized chunks. This is only used if Intl.Segmenter
      // is unavailable (it is present in Electron's Chromium).
      let pos = 0;
      while (pos < chars.length) {
        const next = Math.min(chars.length, pos + (isCjkChar(chars[pos].c) ? 1 : 2));
        spans.push({ start: pos, end: next });
        pos = next;
      }
    }
    return spans;
  }

  function cleanSpans(spans, chars) {
    const out = [];
    for (const span of spans) {
      const trimmed = trimCharRange(chars, span.start, span.end);
      if (trimmed.end > trimmed.start) out.push(trimmed);
    }
    // De-duplicate any overlapping spans produced by unusual punctuation input.
    const merged = [];
    for (const span of out) {
      if (merged.length && span.start < merged[merged.length - 1].end) {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, span.end);
      } else {
        merged.push(span);
      }
    }
    return merged;
  }

  function cjkSplittable(chars, span) {
    const list = [];
    for (let i = span.start; i < span.end; i++) {
      const ch = chars[i].c;
      if (/\s/u.test(ch)) continue;
      if (!isCjkChar(ch)) return false;
      list.push(i);
    }
    return list.length >= 2 ? list : null;
  }

  function tokenizeChars(chars, maxTokens) {
    const text = chars.map((c) => c.c).join('');
    let spans = cleanSpans(segmentSpans(chars, text), chars);

    if (!spans.length) {
      // Pure punctuation / symbols. Show it, grouped into tiny chunks.
      let pos = 0;
      while (pos < chars.length) {
        const trim = trimCharRange(chars, pos, Math.min(chars.length, pos + 2));
        if (trim.end > trim.start) spans.push(trim);
        pos += 2;
      }
    }

    // Break long CJK words into more fragments. The reference effect is built
    // from short floating pieces rather than one unbroken sentence.
    const totalVisible = visibleCountOf(text);
    const targetMin = Math.min(4, Math.max(1, Math.ceil(totalVisible / 1.8)));
    let guard = 0;
    while (spans.length < targetMin && guard++ < 8) {
      let best = -1;
      let bestLen = 0;
      for (let i = 0; i < spans.length; i++) {
        const list = cjkSplittable(chars, spans[i]);
        if (list && list.length > bestLen) {
          best = i;
          bestLen = list.length;
        }
      }
      if (best < 0) break;
      const span = spans[best];
      const visiblePositions = [];
      for (let i = span.start; i < span.end; i++) {
        if (isVisibleChar(chars[i].c)) visiblePositions.push(i);
      }
      const cutAt = visiblePositions[Math.ceil(visiblePositions.length / 2)];
      // Split before cutAt; trailing whitespace/punctuation stays with the left.
      const left = { start: span.start, end: cutAt };
      const right = { start: cutAt, end: span.end };
      const a = trimCharRange(chars, left.start, left.end);
      const b = trimCharRange(chars, right.start, right.end);
      if (a.end > a.start && b.end > b.start) {
        spans.splice(best, 1, a, b);
      } else {
        break;
      }
    }

    // Adjacent spans share a slot, never disappear. The cap comes from the
    // seven physical positions in edge mode (five for status messages).
    const limit = Math.max(1, Math.min(MAX_TOKENS, Number(maxTokens) || MAX_TOKENS));
    spans = window.lyricLayoutTools.groupSpans(spans, limit);

    const tokens = [];
    for (const span of spans) {
      const slice = chars.slice(span.start, span.end);
      const textOfToken = slice.map((c) => c.c).join('').replace(/\s+/g, ' ').trim();
      if (!textOfToken) continue;
      const timed = slice.filter((c) => isVisibleChar(c.c));
      if (!timed.length) continue;
      tokens.push({
        start: Math.min(...timed.map((c) => c.start)),
        end: Math.max(...timed.map((c) => c.end)),
        text: textOfToken,
        visibleCount: visibleCountOf(textOfToken),
        cues: makeCues(timed),
      });
    }

    // Rare degenerate case: fall back to the whole line as one token.
    if (!tokens.length && text.trim()) {
      const slice = chars.slice();
      tokens.push({
        start: Math.min(...slice.map((c) => c.start)),
        end: Math.max(...slice.map((c) => c.end)),
        text: text.trim(),
        visibleCount: visibleCountOf(text),
        cues: makeCues(slice.filter((c) => isVisibleChar(c.c))),
      });
    }
    return tokens;
  }

  function prepareLineTokens(line, maxTokens) {
    const chars = buildCharTimeline(line);
    return { chars, tokens: tokenizeChars(chars, maxTokens) };
  }

  function assignRoles(tokens, rng) {
    for (const token of tokens) {
      token.isHero = false;
    }
    if (!tokens.length) return;
    let hero = 0;
    let heroScore = -1;
    for (let i = 0; i < tokens.length; i++) {
      const score = tokens[i].visibleCount * 10 + tokens[i].text.length + rng() * 0.5;
      if (score > heroScore) {
        heroScore = score;
        hero = i;
      }
    }
    tokens[hero].isHero = true;
  }

  // ---------------------------------------------------------------------------
  // Layout engine
  // ---------------------------------------------------------------------------
  function measureToken(text, fontPx, weight, font = SANS) {
    try {
      measureCtx.font = `${weight} ${fontPx}px ${font}`;
      return Math.max(1, measureCtx.measureText(text).width * 1.035 + 1.5);
    } catch {
      return Math.max(1, fontPx * Array.from(text).length * 1.05);
    }
  }

  function chooseSplit(tokens, widths, gapBase) {
    const n = tokens.length;
    if (n <= 1) return [[0, n - 1]];
    const total = (a, b) => {
      let sum = 0;
      for (let i = a; i <= b; i++) sum += widths[i];
      sum += gapBase * (b - a);
      return sum;
    };
    let bestK = Math.ceil(n / 2);
    let bestScore = Infinity;
    for (let k = 1; k < n; k++) {
      const left = total(0, k - 1);
      const right = total(k, n - 1);
      const score = Math.max(left, right);
      // Prefer a fairly balanced count when widths are close.
      const countPenalty = Math.abs(k - n / 2) * 3;
      if (score + countPenalty < bestScore) {
        bestScore = score + countPenalty;
        bestK = k;
      }
    }
    return [
      [0, bestK - 1],
      [bestK, n - 1],
    ];
  }

  function decorateToken(token, index, rng) {
    token.z = 1 + Math.floor(rng() * 8);
    token.dx = (rng() * 2 - 1) * Math.max(26, token.fontPx * 0.38);
    token.dy = (rng() * 2 - 1) * Math.max(18, token.fontPx * 0.32) + token.fontPx * 0.12;
    token.spin = (rng() * 2 - 1) * 11;
    token.inDur = 0.58 + rng() * 0.16;
    token.inDelay = 0.015 + index * 0.032 + rng() * 0.014;
    token.bob = -(3.5 + rng() * 5.5);
    token.wob = (rng() * 2 - 1) * 1.0;
    token.bobDur = 6.5 + rng() * 5.5;
    token.bobDelay = -(rng() * 8);
    return token;
  }

  function linerActive(){return ui.artworkView==='sleeve';}
  function linerLayout(tokens,text,seed,message){
    const b=liner.score.getBoundingClientRect(),rng=mulberry32(hashString(seed+'|liner'));
    if(!b.width||!b.height)return computeLayout(tokens,{seed,baseScale:1,message,lyricLayout:'center'});
    let base=clamp(Math.min(b.height*.26,b.width*.185),23,88)*(message?.67:1);
    const latin=detectLocale(text)==='en';if(latin)base*=1.07;
    for(const t of tokens){t.rel=t.isHero?1.055:.965;t.weight=t.isHero?700:500;}
    const widths=tokens.map(t=>measureToken(t.text,base*t.rel,t.weight,SERIF));
    const gap=Math.max(4,base*(latin?.17:.08)),n=tokens.length;
    const span=([a,z])=>widths.slice(a,z+1).reduce((v,w)=>v+w,0)+(z-a)*gap;
    let rows=[[0,n-1]];
    if(n>1&&span(rows[0])>b.width*.98){
      rows=chooseSplit(tokens,widths,gap);
      // A real written breath wins over a merely symmetric line break.
      let offset=0,breakAt=-1,best=Infinity;
      const pauses=new Set();
      for(const char of text){
        if(/\s/u.test(char)){if(offset)pauses.add(offset);}
        else{offset++;if(/[，、；：。！？]/u.test(char))pauses.add(offset);}
      }
      offset=0;
      const previous=Math.max(...rows.map(span));
      for(let i=0;i<n-1;i++){
        offset+=visibleCountOf(tokens[i].text);
        if(!pauses.has(offset))continue;
        const metric=Math.max(span([0,i]),span([i+1,n-1]));
        if(metric<=previous*1.32&&metric<best){best=metric;breakAt=i;}
      }
      if(breakAt>=0)rows=[[0,breakAt],[breakAt+1,n-1]];
    }
    const scale=Math.max(.07,Math.min(1,(b.width-12)/Math.max(...rows.map(span)),(b.height-16)/(base*(rows.length===1?1.25:2.65))));
    for(const [row,[a,z]] of rows.entries()){
      let x=b.left+5;
      const y=b.top+b.height*(message?.40:rows.length===1?.51:(row===0?.37:.64));
      for(let i=a;i<=z;i++){
        const t=tokens[i],w=widths[i]*scale;
        t.x=x+w/2;t.y=y;t.fontPx=Math.max(12,base*scale*t.rel);
        t.baseWidth=w;t.gap=gap*scale;t.rot=0;x+=w+t.gap;
        decorateToken(t,i,rng);
        t.dx*=.30;t.dy*=.72;t.spin*=.18;t.bob*=.40;t.wob*=.42;
      }
    }
    return tokens;
  }
  function linerCropCue(){
    const img=coverImgs[ui.coverIndex];
    const canCrop=linerActive() && !document.body.classList.contains('no-cover') && img?.naturalWidth && img.naturalWidth!==img.naturalHeight;
    document.body.dataset.linerCrop=canCrop?'yes':'no';
    coverStage.title=canCrop && document.body.dataset.linerFace==='a'?'拖动调整封面取景':'';
  }
  function linerSetFace(reverse){
    finishCoverPress();
    ui.suppressCoverClick=false;
    document.body.dataset.linerFace=reverse?'b':'a';
    liner.flip.setAttribute('aria-pressed',String(reverse));
    liner.flip.title=reverse?'翻回 A 面，只改变画面':'翻到 B 面，只改变画面';
    liner.flip.setAttribute('aria-label',liner.flip.title);
    liner.flip.querySelector('.liner-face-label').textContent=reverse?'B 面':'A 面';
    linerCropCue();
  }
  function updateLiner(){
    if(!linerActive())return;
    const p=ui.player,title=String(p?.title||'').trim()||'等待唱片',artist=String(p?.artist||'').trim();
    if(liner.title.textContent!==title)liner.title.textContent=title;
    if(liner.artist.textContent!==artist)liner.artist.textContent=artist;
    const cue=ui.mode==='ready'&&ui.lineIndex>=0?pad2(ui.lineIndex+1)+' / '+pad2(ui.lines.length):'— / —';
    if(cue!==linerLine){linerLine=cue;liner.index.textContent=cue;}
    const pos=Math.max(0,playerPosition()),duration=Number(p?.durationMs)||0;
    const progress=duration>0?clamp(pos/duration,0,1):0;
    if(Math.abs(progress-linerProgress)>.001||progress===0&&linerProgress!==0||progress===1&&linerProgress!==1){
      linerProgress=progress;liner.progress.style.transform='scaleX('+progress.toFixed(4)+')';
    }
    const stamp=ms=>Math.floor(ms/60000)+':'+pad2(Math.floor(ms/1000)%60);
    const time=duration>0?stamp(Math.min(pos,duration))+' / '+stamp(duration):'—:—';
    if(time!==linerTime){linerTime=time;liner.time.textContent=time;}
  }

  function edgeSlotIds(count, rng) {
    const corners = ['tl', 'tr', 'bl', 'br'];
    if (count <= 1) return ['tm'];
    if (count === 2) return ['tl', 'br'];
    if (count === 3) return ['tl', 'tr', 'bl'];
    if (count === 4) return corners.slice();
    if (count === 5) return [...corners, rng() < 0.5 ? 'l' : 'r'];
    if (count === 6) return [...corners, 'l', 'r'];
    return [...corners, 'l', 'r', rng() < 0.5 ? 'tm' : 'bm'];
  }

  /**
   * Edge mode: build a loose ring of lyric tokens around the window and leave
   * the middle clear for the album art. Tokens keep their original sentence
   * order and are placed in reading order: top band left-to-right, then the
   * middle side band, then the bottom band left-to-right. Slots are no longer
   * assigned by word width, so the line never reads back-to-front.
   */
  function layoutEdgeTokens(tokens, options) {
    if (!tokens.length) return [];
    const W = Math.max(1, lyricsLayer.clientWidth || window.innerWidth);
    const H = Math.max(1, lyricsLayer.clientHeight || window.innerHeight);
    const rng = options.rng;
    const base = clamp(Math.min(W * 0.075, H * 0.155), 26, 78) * (options.baseScale || 1);
    const topPad = Math.max(46, H * 0.095);
    const bottomPad = Math.max(52, H * 0.115);
    const sidePad = Math.max(34, W * 0.06);
    const ids = edgeSlotIds(tokens.length, rng);
    const present = new Set(ids);
    const topCount = ['tl', 'tm', 'tr'].filter((id) => present.has(id)).length;
    const bottomCount = ['bl', 'bm', 'br'].filter((id) => present.has(id)).length;

    const slots = ids.map((id) => {
      const side = id === 'l' || id === 'r';
      const middle = id === 'tm' || id === 'bm';
      const rowCount = id[0] === 't' ? topCount : bottomCount;
      let capW;
      if (side) capW = W * 0.20;
      else if (rowCount >= 3) capW = W * (middle ? 0.20 : 0.26);
      else if (rowCount === 2) capW = W * 0.34;
      else capW = W * (middle ? 0.55 : 0.40);
      const band = side ? 1 : id[0] === 't' ? 0 : 2;
      const readX = side
        ? id === 'l' ? 0 : 1
        : id.endsWith('l') ? 0.22 : id.endsWith('r') ? 0.78 : 0.5;
      return {
        id,
        capW,
        capH: H * (side ? 0.28 : 0.22),
        band,
        readX,
      };
    });
    slots.sort((a, b) => a.band - b.band || a.readX - b.readX);

    const entries = tokens.map((token, index) => {
      const naturalFont = base * token.rel;
      const rotRad = ((token.rot || 0) * Math.PI) / 180;
      return {
        token,
        index,
        naturalFont,
        rotRad,
        width: measureToken(token.text, naturalFont, token.weight),
        rotWidthFactor: 1 + 0.55 * Math.abs(Math.tan(rotRad)),
      };
    });

    const summary = [];
    for (let k = 0; k < tokens.length; k++) {
      const entry = entries[k];
      const slot = slots[k];
      const scale = Math.min(
        1,
        slot.capW / Math.max(1, entry.width * entry.rotWidthFactor),
        slot.capH / Math.max(1, entry.naturalFont * 1.12)
      );
      const fontPx = Math.max(12, entry.naturalFont * scale);
      const token = entry.token;
      const textW = measureToken(token.text, fontPx, token.weight);
      const textH = fontPx * 1.12;
      const cos = Math.abs(Math.cos(entry.rotRad));
      const sin = Math.abs(Math.sin(entry.rotRad));
      const halfW = (cos * textW + sin * textH) / 2;
      const halfH = (cos * textH + sin * textW) / 2;
      let x;
      let y;

      if (slot.id === 'l') {
        x = sidePad + halfW;
        y = H * 0.5 + (rng() * 2 - 1) * H * 0.028;
      } else if (slot.id === 'r') {
        x = W - sidePad - halfW;
        y = H * 0.5 + (rng() * 2 - 1) * H * 0.028;
      } else {
        if (slot.id === 'tm' || slot.id === 'bm') x = W * 0.5;
        else if (slot.id.endsWith('l')) x = W * 0.22;
        else x = W * 0.78;
        x = clamp(x, sidePad + halfW, Math.max(sidePad + halfW, W - sidePad - halfW));
        if (slot.id[0] === 't') {
          y = topPad + halfH + (rng() * 2 - 1) * H * 0.008;
        } else {
          y = H - bottomPad - halfH + (rng() * 2 - 1) * H * 0.008;
        }
      }

      token.x = x;
      token.y = y;
      token.fontPx = fontPx;
      token.baseWidth = textW;
      token.gap = 0;
      decorateToken(token, entry.index, rng);
      summary.push(token);
    }
    return summary;
  }

  function computeLayout(tokens, options) {
    if (!tokens.length) return [];
    const W = Math.max(1, lyricsLayer.clientWidth || window.innerWidth);
    const H = Math.max(1, lyricsLayer.clientHeight || window.innerHeight);
    const isMessage = !!options.message;
    const isEdge = !isMessage && options.lyricLayout === 'edge';
    const rng = mulberry32(
      hashString(
        `${options.seed || ''}|${W}x${H}|${options.baseScale || 1}|${
          isMessage ? 'm' : isEdge ? 'e' : 'l'
        }`
      ) >>> 0
    );

    const topPad = isMessage ? H * 0.14 : Math.max(44, H * 0.085);
    const bottomPad = isMessage ? H * 0.38 : Math.max(32, H * 0.075);
    const sidePad = Math.max(24, W * 0.065);
    const availW = Math.max(80, W - sidePad * 2);
    const availH = Math.max(80, H - topPad - bottomPad);
    const base = clamp(Math.min(W * 0.106, H * 0.205), 32, 108) * (options.baseScale || 1);

    const n = tokens.length;
    const rows = n <= 3 ? 1 : n === 4 ? 2 : 2;

    for (const token of tokens) {
      let rel;
      let weight;
      let rot;
      if (token.isHero) {
        rel = 1.22 + rng() * 0.20;
        weight = 840 + rng() * 60;
        rot = (rng() * 2 - 1) * 3.0;
      } else if (token.visibleCount <= 1) {
        rel = 0.66 + rng() * 0.16;
        weight = 600 + rng() * 100;
        rot = (rng() * 2 - 1) * 6.5;
      } else if (token.visibleCount === 2) {
        rel = 0.80 + rng() * 0.16;
        weight = 690 + rng() * 100;
        rot = (rng() * 2 - 1) * 6.0;
      } else {
        rel = 0.90 + rng() * 0.18;
        weight = 750 + rng() * 110;
        rot = (rng() * 2 - 1) * 5.0;
      }
      token.rel = rel;
      token.weight = Math.round(clamp(weight, 500, 900));
      token.rot = rot;
    }

    if (isEdge) {
      return layoutEdgeTokens(tokens, { rng, baseScale: options.baseScale || 1 });
    }

    const widths = tokens.map((token) => measureToken(token.text, base * token.rel, token.weight));
    const gapBase = base * 0.20;
    let groups;
    let rowCount;

    if (rows === 1) {
      rowCount = 1;
      groups = [[0, n - 1]];
    } else {
      // Four short pieces can look great in one generous row. Long lines use two.
      let oneRowFit = 1;
      if (n === 4) {
        const sum = widths.reduce((a, b) => a + b, 0) + gapBase * 3;
        oneRowFit = availW / Math.max(1, sum);
      }
      if (n === 4 && oneRowFit >= 0.97) {
        rowCount = 1;
        groups = [[0, n - 1]];
      } else {
        rowCount = 2;
        groups = chooseSplit(tokens, widths, gapBase);
      }
    }

    const groupWidth = (group) => {
      let sum = 0;
      for (let i = group[0]; i <= group[1]; i++) sum += widths[i];
      return sum + gapBase * (group[1] - group[0]);
    };

    let fit = 1;
    for (const group of groups) fit = Math.min(fit, availW / Math.max(1, groupWidth(group)));
    const maxRel = Math.max(...tokens.map((t) => t.rel));
    const heightBudget = availH * (rowCount === 1 ? 0.56 : 0.45);
    const heightFit = heightBudget / Math.max(1, base * maxRel * 1.12);
    fit = Math.min(fit, heightFit, 1);
    const scale = Math.max(0.18, fit * 0.985);

    const summary = [];
    for (let gi = 0; gi < groups.length; gi++) {
      const group = groups[gi];
      const gap = Math.max(4, base * scale * 0.20);
      const widthsActual = [];
      for (let i = group[0]; i <= group[1]; i++) widthsActual.push(widths[i] * scale);
      const sumWidths = widthsActual.reduce((a, b) => a + b, 0);
      const totalWidth = sumWidths + gap * (widthsActual.length - 1);
      const rawLeft = (W - totalWidth) / 2;
      let offset;
      if (rowCount === 1) {
        offset = (rng() * 2 - 1) * W * 0.018;
      } else {
        offset = (gi === 0 ? -1 : 1) * W * (0.014 + rng() * 0.022);
      }
      let left = clamp(rawLeft + offset, sidePad * 0.55, Math.max(sidePad * 0.55, W - sidePad * 0.55 - totalWidth));
      const rowBaseY =
        rowCount === 1
          ? topPad + availH * 0.5
          : topPad + availH * (gi === 0 ? 0.29 : 0.71);
      const jitterRange =
        rowCount === 1
          ? Math.min(availH * 0.075, base * scale * 0.16)
          : Math.min(availH * 0.034, base * scale * 0.08);
      let cursor = left;
      for (let i = group[0]; i <= group[1]; i++) {
        const token = tokens[i];
        const w = widths[i] * scale;
        const x = cursor + w / 2;
        cursor += w + gap;
        const y = rowBaseY + (rng() * 2 - 1) * jitterRange;
        const cy = clamp(y, topPad + base * scale * 0.18, H - bottomPad - base * scale * 0.18);
        token.x = x;
        token.y = cy;
        token.fontPx = Math.max(12, base * scale * token.rel);
        token.baseWidth = widths[i] * scale;
        token.gap = gap;
        decorateToken(token, i, rng);
        summary.push(token);
      }
    }
    return summary;
  }

  // ---------------------------------------------------------------------------
  // DOM token creation
  // ---------------------------------------------------------------------------
  function retireTokens() {
    const list = ui.tokens;
    if (ui.caption) { ui.caption.remove(); ui.caption = null; }
    ui.tokens = [];
    for (const tok of list) {
      if (!tok.el || !tok.el.isConnected) continue;
      // Line changes remove the old words immediately. Letting two lyrics lines
      // overlap for half a second creates ghost stems at the edges of the new
      // line (and makes line changes feel late).
      tok.el.remove();
    }
  }

  function removeMessageSub() {
    const old = lyricsLayer.querySelectorAll('.message-sub');
    old.forEach((el) => el.remove());
  }

  function makeTokenElement(token, instant, revealMs = null) {
    const el = document.createElement('span');
    el.className = 'token';
    if (token.isHero) el.classList.add('is-hero');
    if (instant) el.classList.add('is-instant');
    if (revealMs !== null) el.classList.add('is-following-line');

    const style = el.style;
    style.left = `${token.x.toFixed(2)}px`;
    style.top = `${token.y.toFixed(2)}px`;
    style.setProperty('--fs', `${token.fontPx.toFixed(2)}px`);
    style.setProperty('--fw', String(token.weight));
    style.setProperty('--rot', `${token.rot.toFixed(2)}deg`);
    style.setProperty('--z', String(token.z));
    style.setProperty('--dx', `${token.dx.toFixed(2)}px`);
    style.setProperty('--dy', `${token.dy.toFixed(2)}px`);
    style.setProperty('--spin', `${token.spin.toFixed(2)}deg`);
    // Only the opening/status retain their stagger. Later words start
    // landing on their first frame, with the original per-word range.
    style.setProperty('--in-dur', `${token.inDur.toFixed(3)}s`);
    style.setProperty('--in-delay', revealMs === null ? `${token.inDelay.toFixed(3)}s` : '0s');
    if (revealMs !== null) style.setProperty('--reveal-dur', `${revealMs.toFixed(1)}ms`);
    style.setProperty('--bob', `${token.bob.toFixed(2)}px`);
    style.setProperty('--wob', `${token.wob.toFixed(2)}deg`);
    style.setProperty('--bob-dur', `${token.bobDur.toFixed(2)}s`);
    style.setProperty('--bob-delay', `${token.bobDelay.toFixed(2)}s`);
    style.setProperty('--p', '0%');
    const sign = token.rot >= 0 ? 1 : -1;
    style.setProperty('--out-x', `${(sign * (14 + Math.abs(token.rot) * 4)).toFixed(1)}px`);
    style.setProperty('--out-y', `${(-18 - Math.abs(token.rot) * 1.8).toFixed(1)}px`);
    style.setProperty('--out-spin', `${(sign * 6).toFixed(1)}deg`);

    const floatEl = document.createElement('span');
    floatEl.className = 'token-float';

    const textEl = document.createElement('span');
    textEl.className = 'token-text';

    const plainEl = document.createElement('span');
    plainEl.className = 'token-plain';

    const baseEl = document.createElement('span');
    baseEl.className = 'txt base';
    baseEl.textContent = token.text;

    const fillEl = document.createElement('span');
    fillEl.className = 'txt fill';
    fillEl.setAttribute('aria-hidden', 'true');
    fillEl.textContent = token.text;

    plainEl.appendChild(baseEl);
    textEl.appendChild(plainEl);
    textEl.appendChild(fillEl);
    floatEl.appendChild(textEl);
    el.appendChild(floatEl);
    el.setAttribute('aria-label', token.text);

    return { ...token, el, floatEl, textEl, baseEl, fillEl, active: false };
  }

  function setWaiting(waiting) {
    ui.waiting = !!waiting;
    lyricsLayer.classList.toggle('is-waiting', !!waiting);
  }

  function applyWaitingToCurrentTokens() {
    if (ui.mode !== 'ready') return;
    setWaiting(ui.lineMode === 'waiting');
  }

  function needsReadableCaption(tokens) {
    // Normal lines keep the intended floating composition. For a dense line,
    // use a wrapping caption rather than overlapping neighbouring words or
    // shrinking it below a useful reading size. Use the final (clamped) font.
    if (tokens.reduce((sum, t) => sum + t.visibleCount, 0) < 52) return false;
    const width = lyricsLayer.clientWidth || window.innerWidth;
    const height = lyricsLayer.clientHeight || window.innerHeight;
    const boxes = [];
    for (const t of tokens) {
      if (t.fontPx < 14) return true;
      const w = measureToken(t.text, t.fontPx, t.weight), h = t.fontPx * 1.16;
      const angle = Math.abs(t.rot) * Math.PI / 180;
      const dx = (w * Math.cos(angle) + h * Math.sin(angle)) / 2;
      const dy = (h * Math.cos(angle) + w * Math.sin(angle)) / 2;
      const b = {l:t.x-dx,r:t.x+dx,t:t.y-dy,b:t.y+dy};
      if (b.l < 3 || b.r > width-3 || b.t < 3 || b.b > height-3) return true;
      if (boxes.some(a => Math.min(b.r,a.r)-Math.max(b.l,a.l)>4 &&
        Math.min(b.b,a.b)-Math.max(b.t,a.t)>Math.min(8,h*0.33))) return true;
      boxes.push(b);
    }
    return false;
  }

  function renderLine(lineIndex, line, lineMode, options = {}) {
    const position = lyricPosition();
    const following = lineIndex > 0;
    const joiningMidLine = following && ui.lineIndex < 0 && position > line.start;
    const instant = !!options.instant || joiningMidLine;
    retireTokens();
    removeMessageSub();
    ui.mode = 'ready';
    ui.messageKey = '';
    ui.messagePrimary = '';
    ui.messageSecondary = '';
    ui.lineIndex = lineIndex;
    ui.lineMode = lineMode;
    ui.lines = ui.lines || [];
    ui.tokens = [];
    setWaiting(lineMode === 'waiting');

    const prepared = prepareLineTokens(line, MAX_TOKENS);
    if (!prepared.tokens.length) {
      ui.tokens = [];
      return;
    }
    const rng = mulberry32(hashString(`${line.text}|roles|${line.start}`) >>> 0);
    assignRoles(prepared.tokens, rng);
    const seed=line.text+'|'+line.start;
    const laidOut=linerActive()?linerLayout(prepared.tokens,line.text,seed,false):computeLayout(prepared.tokens,{
      seed,baseScale:1,message:false,lyricLayout:ui.lyricLayout,
    });
    let container = lyricsLayer;
    if (needsReadableCaption(laidOut)||linerActive()&&laidOut.some(t=>t.fontPx<15)) {
      ui.caption = document.createElement('div');
      ui.caption.className = 'compact-lyric';
      lyricsLayer.appendChild(ui.caption);
      container = ui.caption;
    }
    const nextStart = ui.lines[lineIndex + 1]?.start;
    for (const token of laidOut) {
      const revealMs = following ? window.lyricLayoutTools.followingRevealMs(
        token.inDur * 1000, token, nextStart, position, ui.playbackRate) : null;
      const built = makeTokenElement(token, instant, revealMs);
      ui.tokens.push(built);
      container.appendChild(built.el);
    }
    updateKaraoke(lyricPosition(), true);
  }

  function renderMessage(primary, secondary, options = {}) {
    const instant = !!options.instant;
    retireTokens();
    removeMessageSub();
    ui.mode = 'message';
    ui.lineIndex = -2;
    ui.lineMode = 'message';
    ui.lines = [];
    ui.tokens = [];
    setWaiting(false);
    ui.messagePrimary = primary;
    ui.messageSecondary = secondary || '';

    const pseudo = { text: primary, start: 0, end: 1 };
    const prepared = prepareLineTokens(pseudo, 5);
    if (prepared.tokens.length) {
      const rng = mulberry32(hashString(`message|${primary}`) >>> 0);
      assignRoles(prepared.tokens, rng);
      const seed='message|'+primary;
      const laidOut=linerActive()?linerLayout(prepared.tokens,primary,seed,true):computeLayout(prepared.tokens,{
        seed,baseScale:.95,message:true,
      });
      for (const token of laidOut) {
        const built = makeTokenElement(token, instant);
        ui.tokens.push(built);
        lyricsLayer.appendChild(built.el);
      }
    }

    if (secondary) {
      const sub = document.createElement('div');
      sub.className = 'message-sub';
      if (instant) sub.classList.add('is-instant');
      sub.textContent = secondary;
      const W = lyricsLayer.clientWidth || window.innerWidth;
      const H = lyricsLayer.clientHeight || window.innerHeight;
      sub.style.setProperty('--sub-y', `${(H * 0.77).toFixed(1)}px`);
      sub.style.setProperty('--sub-fs', `${clamp(Math.min(W * 0.023, H * 0.034), 14, 24).toFixed(1)}px`);
      lyricsLayer.appendChild(sub);
    }
  }

  function showMessage(primary, secondary) {
    const key = `${primary}|${secondary || ''}`;
    if (ui.mode === 'message' && ui.messageKey === key) return;
    ui.messageKey = key;
    renderMessage(primary, secondary || '', { instant: false });
  }

  function activeLineIndexAt(position) {
    return window.lyricLayoutTools.activeIndex(ui.lines, position);
  }

  function playerPosition(now = performance.now()) {
    const elapsed = ui.playing ? Math.max(0, now - ui.localPosAt) * ui.animationRate : 0;
    return window.lyricLayoutTools.playbackPositionWithinTrack(ui.player, ui.localPos + elapsed);
  }

  function lyricPosition() {
    return playerPosition() + ui.lyricAdvanceMs;
  }

  function displayedLineAt(position, instant = false) {
    // A rest can still be used to reveal the next line early. Do not use its
    // entrance to cut off the preceding line's last sung word, or skip quick lines.
    const current = activeLineIndexAt(position);
    if (!ui.playing || instant) return current;
    const next = ui.lines[current + 1];
    if (!next || next.start > position + LYRIC_ENTRANCE_LEAD_MS * ui.playbackRate) return current;
    if (current < 0 || ui.lines[current].end <= position) return current + 1;
    return current;
  }

  function tokenProgressAt(token, position) {
    const cues = token.cues;
    if (!Array.isArray(cues) || !cues.length) {
      return clamp((position - token.start) / Math.max(1, token.end - token.start), 0, 1);
    }
    let total = 0;
    let done = 0;
    for (const cue of cues) {
      total += cue.weight;
      if (position >= cue.end) {
        done += cue.weight;
      } else if (position > cue.start) {
        done += cue.weight * clamp((position - cue.start) / Math.max(1, cue.end - cue.start), 0, 1);
      }
    }
    return total > 0 ? clamp(done / total, 0, 1) : 0;
  }

  function updateSungHighlight(tok, position) {
    // Recompute from the current clock, not from a history of seen words.
    // Retained colour never marks the word actively singing (scale/scroll).
    const sung = ui.keepSungHighlight && ui.lineMode === 'active' && position >= tok.end;
    if (sung === !!tok.sung) return;
    tok.sung = sung;
    tok.el.classList.toggle('is-sung', sung);
  }

  function setKaraokeClip(tok, progress) {
    if (progress === tok.lastProgress) return;
    tok.textEl.style.setProperty('--p', progress);
    tok.lastProgress = progress;
  }

  function updateKaraoke(position, force = false) {
    for (const tok of ui.tokens) {
      if (!tok.el) continue;
      if (ui.keepSungHighlight || tok.sung) updateSungHighlight(tok, position);
      // A small backwards clock correction can cross a word start without
      // replacing the DOM. Hide stale ink now, even if opacity is easing.
      if (position < tok.start && tok.lastProgress) setKaraokeClip(tok, '0%');
      if (ui.lineMode !== 'active') {
        if (tok.active || force) {
          tok.el.classList.remove('is-active');
          tok.active = false;
        }
        continue;
      }
      const isActive = position >= tok.start && position < tok.end;
      if (isActive) {
        if (!tok.active) {
          tok.active = true;
          tok.el.classList.add('is-active');
          if (ui.caption) {
            const box = ui.caption, top = tok.el.offsetTop, bottom = top + tok.el.offsetHeight;
            if (top < box.scrollTop || bottom > box.scrollTop + box.clientHeight)
              box.scrollTop = Math.max(0, top - box.clientHeight * 0.25);
          }
        }
        // KRC carries a separate timestamp for every word/character. Use those
        // cues instead of one linear sweep across the whole token, so the colour
        // arrives on the exact syllable (including pauses inside a token).
        const p = tokenProgressAt(tok, position);
        setKaraokeClip(tok, `${(p * 100).toFixed(2)}%`);
      } else {
        if (tok.active) {
          // The last animation frame can fall just before the word's end.
          // That completed word fades from a full clip; the new word does
          // not wait or borrow any of its time.
          if (position >= tok.end) setKaraokeClip(tok, '100%');
          tok.active = false;
          tok.el.classList.remove('is-active');
        }
      }
    }
    // With a stale/no active token, 'is-waiting' must not remain during play.
  }

  function syncLyricsToPosition(instant = false, reopen = false) {
    if (ui.mode !== 'ready' || !ui.lines.length) return;
    const position = lyricPosition();
    const active = displayedLineAt(position, instant);
    const display = active >= 0 ? active : 0;
    const mode = active >= 0 ? 'active' : 'waiting';
    if (instant || reopen || display !== ui.lineIndex) {
      const line = ui.lines[display];
      if (line) renderLine(display, line, mode, { instant });
      return;
    }
    if (mode !== ui.lineMode) {
      ui.lineMode = mode;
      setWaiting(mode === 'waiting');
    }
    updateKaraoke(position);
  }

  // ---------------------------------------------------------------------------
  // Status messages and player/lyrics event handling
  // ---------------------------------------------------------------------------
  function showIdleMessage(player) {
    if (player && player.connectionError) {
      showMessage('无法读取酷狗播放状态', '请确认酷狗音乐已经打开；仍然不行时请重新启动浮词');
    } else {
      showMessage('打开酷狗音乐', '播放后，歌词会在这里流动');
    }
  }

  function trackOrder(a, b) {
    return Number.isSafeInteger(a?.trackRevision) && Number.isSafeInteger(b?.trackRevision)
      ? Math.sign(a.trackRevision - b.trackRevision) : 0;
  }

  function sameTrack(a, b) {
    return !!a && !!b && a.songKey === b.songKey && trackOrder(a, b) === 0;
  }

  function handlePlayer(nextPlayer) {
    if (!nextPlayer) return;
    const prev = ui.player;
    if (trackOrder(nextPlayer, prev) < 0) return;
    const now = performance.now();
    const newSong = !sameTrack(prev, nextPlayer);
    if (!newSong && ((Number.isSafeInteger(nextPlayer.positionRevision) &&
        Number.isSafeInteger(prev.positionRevision) &&
        nextPlayer.positionRevision < prev.positionRevision) ||
        nextPlayer.positionSampledAt < prev.positionSampledAt)) return;
    const position = window.lyricLayoutTools.snapshotPosition(nextPlayer);
    const predicted = playerPosition(now);
    const drift = position - predicted;
    const playing = nextPlayer.status === 'playing';
    const baseRate = window.lyricLayoutTools.playbackRate(nextPlayer.playbackRate);
    const nextRate = window.lyricLayoutTools.phaseRateFor(nextPlayer,baseRate);
    const phaseBlend = !newSong && playing && prev.status==='playing' && baseRate===ui.playbackRate &&
      (nextPlayer.phaseAdjusting || prev.phaseAdjusting || (ui.phaseBlend && drift<-3));
    const hasRevision = !newSong && Number.isSafeInteger(nextPlayer.positionRevision) &&
      nextPlayer.positionRevision !== prev.positionRevision;
    const hardSeek = !newSong && (hasRevision || (!phaseBlend && Math.abs(drift)>280));

    if (newSong) {
      cancelCoverPress();
      saveCoverPanToMain();
    }
    applyCoverState(nextPlayer);
    const previousRate = ui.playbackRate;
    const previousAdvance = ui.lyricAdvanceMs;
    ui.player = nextPlayer;
    ui.playing = playing;
    ui.playbackRate = baseRate;
    ui.animationRate = nextRate;
    ui.phaseBlend = phaseBlend && !hardSeek;
    ui.lyricAdvanceMs = clamp(Number(nextPlayer.lyricAdvanceMs) || 0,-2000,2000);
    ui.localPosAt = now;

    if (newSong || hardSeek || prev.status !== nextPlayer.status || ui.playbackRate !== previousRate || !playing) {
      ui.localPos = position;
    } else {
      const shown=window.lyricLayoutTools.runningPresentation(predicted,position,baseRate,nextRate,phaseBlend);
      ui.localPos=shown.position;
      ui.animationRate=shown.rate;
    }
    if (newSong) {
      ui.lineIndex = -2;
      ui.lineMode = '';
      ui.lines = [];
      ui.lyricsForSong = '';
    }

    document.body.classList.toggle('is-idle', nextPlayer.status === 'idle');
    document.body.classList.toggle('is-playing', playing);
    document.body.classList.toggle('is-paused', nextPlayer.status === 'paused');

    if (nextPlayer.status === 'idle') {
      if (trackOrder(ui.pendingLyrics, nextPlayer) <= 0) ui.pendingLyrics = null;
      showIdleMessage(nextPlayer);
      return;
    }

    if (newSong) {
      if (sameTrack(ui.pendingLyrics, nextPlayer)) {
        applyLyricsEvent(ui.pendingLyrics);
      } else {
        if (trackOrder(ui.pendingLyrics, nextPlayer) < 0) ui.pendingLyrics = null;
        showMessage('正在寻找歌词', '');
      }
    }

    if (ui.mode === 'ready' && nextPlayer.songKey === ui.lyricsForSong) {
      // A confirmed loop back to the opening reuses the authored first-line
      // entrance, even on a one-line song. An ordinary seek, or a late
      // correction after the first line ended, still catches up instantly.
      const reopening = hardSeek && playing && hasRevision &&
        nextPlayer.restartPositionRevision === nextPlayer.positionRevision &&
        activeLineIndexAt(lyricPosition()) <= 0;
      syncLyricsToPosition(!reopening && (hardSeek || previousAdvance !== ui.lyricAdvanceMs), reopening);
    }
  }

  function applyLyricsEvent(lyrics) {
    if (!lyrics) return;
    const player = ui.player;
    ui.lyrics = lyrics;
    if (trackOrder(ui.pendingLyrics, lyrics) <= 0) ui.pendingLyrics = null;

    if (lyrics.status === 'ready' && lyrics.lines && lyrics.lines.length) {
      if (player && player.status === 'idle') return;
      if (player && player.songKey && lyrics.songKey !== player.songKey) return;
      ui.lyricsForSong = lyrics.songKey;
      ui.lines = lyrics.lines;
      ui.lineIndex = -2;
      retireTokens();
      removeMessageSub();
      ui.mode = 'ready';
      ui.messageKey = '';
      ui.messagePrimary = '';
      ui.messageSecondary = '';
      setWaiting(false);
      syncLyricsToPosition();
      return;
    }

    if (player && player.songKey && lyrics.songKey && lyrics.songKey !== player.songKey) return;

    if (lyrics.status === 'loading') {
      if (player && player.status === 'idle') return;
      ui.lines = [];
      ui.lineIndex = -2;
      showMessage('正在寻找歌词', '');
      return;
    }
    if (lyrics.status === 'none') {
      if (player && player.status === 'idle') return;
      ui.lines = [];
      ui.lineIndex = -2;
      showMessage('这首歌暂时没有同步歌词', '先听一会儿旋律吧');
      return;
    }
    if (lyrics.status === 'error') {
      if (player && player.status === 'idle') return;
      ui.lines = [];
      ui.lineIndex = -2;
      showMessage('歌词走丢了', '稍后会自动重试');
      return;
    }
    if (lyrics.status === 'idle') {
      ui.lines = [];
      ui.lineIndex = -2;
      if (player && player.status === 'idle') showIdleMessage(player);
    }
  }

  function handleLyrics(nextLyrics) {
    if (!nextLyrics) return;
    const player = ui.player;
    const order = trackOrder(nextLyrics, player);
    if (order < 0) return;
    if (!player || order > 0 || (nextLyrics.songKey && !sameTrack(nextLyrics, player))) {
      // The main process may have already started the next song's lyric fetch,
      // before publishing its player state. Keep that event, not an older one.
      if (nextLyrics.songKey && trackOrder(nextLyrics, ui.pendingLyrics) >= 0) {
        ui.pendingLyrics = nextLyrics;
      }
      return;
    }
    if (player.songKey && !nextLyrics.songKey) return;
    applyLyricsEvent(nextLyrics);
  }

  // ---------------------------------------------------------------------------
  // Artwork, cross-fade, and colour extraction
  // ---------------------------------------------------------------------------
  function applyCoverPan() {
    if (!coverStage) return;
    coverStage.style.setProperty('--cover-pan-x', `${ui.coverPanX}%`);
    coverStage.style.setProperty('--cover-pan-y', `${ui.coverPanY}%`);
  }

  function setCoverPan(x, y) {
    const nextX = Number(x);
    const nextY = Number(y);
    ui.coverPanX = clamp(Number.isFinite(nextX) ? nextX : COVER_PAN_DEFAULT, 0, 100);
    ui.coverPanY = clamp(Number.isFinite(nextY) ? nextY : COVER_PAN_DEFAULT, 0, 100);
    applyCoverPan();
  }

  function savedCoverPan(pan) {
    if (!pan || typeof pan !== 'object') return null;
    const x = Number(pan.x);
    const y = Number(pan.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x: clamp(x, 0, 100), y: clamp(y, 0, 100) };
  }

  function setCoverIdentity(key, x, y, touched) {
    ui.coverKey = String(key || '');
    ui.coverPanX = clamp(Number.isFinite(Number(x)) ? Number(x) : COVER_PAN_DEFAULT, 0, 100);
    ui.coverPanY = clamp(Number.isFinite(Number(y)) ? Number(y) : COVER_PAN_DEFAULT, 0, 100);
    ui.coverPanTouched = !!touched;
    applyCoverPan();
  }

  function saveCoverPanToMain() {
    if (!ui.coverKey || !ui.coverPanTouched) return false;
    const api = window.lyricWindow;
    if (!api || typeof api.setCoverPan !== 'function') return false;
    api.setCoverPan(ui.coverKey, ui.coverPanX, ui.coverPanY);
    ui.coverPanTouched = false;
    return true;
  }

  function coverPanOverflow(img) {
    if (!img || !img.naturalWidth || !img.naturalHeight) return { x: 0, y: 0 };
    const boxWidth = img.clientWidth;
    const boxHeight = img.clientHeight;
    if (!boxWidth || !boxHeight) return { x: 0, y: 0 };
    // Clamp object-position within the existing object-fit: cover crop. Use
    // the current visual scale too: the gently zoomed image should still
    // follow one pointer pixel by one image pixel without a change in zoom.
    const scale = Math.max(boxWidth / img.naturalWidth, boxHeight / img.naturalHeight);
    const visual = img.getBoundingClientRect();
    return {
      x: Math.max(0, img.naturalWidth * scale - boxWidth) * (visual.width / boxWidth || 1),
      y: Math.max(0, img.naturalHeight * scale - boxHeight) * (visual.height / boxHeight || 1),
    };
  }

  function flushCoverDrag(press = ui.coverPress) {
    if (!press?.panning || !press.dirty) return;
    press.dirty = false;
    const dx = press.lastX - press.startX;
    const dy = press.lastY - press.startY;
    const nextX = press.overflow.x > 0 ? clamp(press.startPanX - dx / press.overflow.x * 100, 0, 100) : press.startPanX;
    const nextY = press.overflow.y > 0 ? clamp(press.startPanY - dy / press.overflow.y * 100, 0, 100) : press.startPanY;
    if (Math.abs(nextX - ui.coverPanX) > 0.001 || Math.abs(nextY - ui.coverPanY) > 0.001) {
      ui.coverPanTouched = true;
      setCoverPan(nextX, nextY);
    }
  }

  function updateCoverDrag(press, x, y) {
    const dx = x - press.startX;
    const dy = y - press.startY;
    if (x === press.lastX && y === press.lastY) return press.panning;
    press.lastX = x;
    press.lastY = y;
    if (!press.panning) {
      if (Math.hypot(dx, dy) < COVER_DRAG_THRESHOLD) return false;
      press.moved = true;
      if (!press.overflow) press.overflow = coverPanOverflow(press.image);
      if (!press.overflow.x && !press.overflow.y) return false;
      press.panning = true;
      document.body.classList.add('is-cover-panning');
      // The threshold event is reflected at the first paint, not at the end
      // of a long press. Subsequent high-rate events only replace the target.
      press.dirty = true;
      flushCoverDrag(press);
    } else {
      press.dirty = true;
    }
    return true;
  }

  function cancelCoverPress() {
    const press = ui.coverPress;
    if (!press) return;
    flushCoverDrag(press);
    ui.coverPress = null;
    if (press.moved) ui.suppressCoverClick = true;
    document.body.classList.remove('is-cover-panning');
    try {
      if (appEl.hasPointerCapture(press.pointerId)) appEl.releasePointerCapture(press.pointerId);
    } catch { /* already released */ }
  }

  function resetCoverPan() {
    cancelCoverPress();
    ui.coverPanX = COVER_PAN_DEFAULT;
    ui.coverPanY = COVER_PAN_DEFAULT;
    applyCoverPan();
  }

  function onCoverPointerDown(event) {
    if (event.button !== 0 || event.isPrimary === false) return;
    if (event.pointerType && event.pointerType !== 'mouse') return;
    if (event.target?.closest?.('.window-drag, .liner-flip')) return;
    if (linerActive() && (document.body.dataset.linerFace!=='a' || !coverStage.contains(event.target))) return;
    if (ui.coverPress) finishCoverPress();
    ui.suppressCoverClick = false;
    const image = coverImgs[ui.coverIndex];
    if (!ui.coverUrl || !image?.naturalWidth || ui.pendingCover || (ui.coverFallback && ui.player?.songKey)) return;

    ui.coverPress = {
      image,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      lastX: event.clientX,
      lastY: event.clientY,
      moved: false,
      panning: false,
      overflow: null,
      startPanX: ui.coverPanX,
      startPanY: ui.coverPanY,
      dirty: false,
    };
    try { appEl.setPointerCapture(event.pointerId); } catch { /* ignore */ }
  }

  function onCoverPointerMove(event) {
    const press = ui.coverPress;
    if (!press || event.pointerId !== press.pointerId) return;
    if (!(event.buttons & 1)) {
      finishCoverPress(event);
      return;
    }
    if (updateCoverDrag(press, event.clientX, event.clientY)) event.preventDefault();
  }

  function finishCoverPress(event) {
    const press = ui.coverPress;
    if (!press || (event && event.pointerId !== press.pointerId)) return;
    // The final pointer-up may arrive before the next animation frame (or
    // farther than the last delivered move). Commit that exact final point.
    // Cancel/lost capture carry no trustworthy final coordinates.
    if (event?.type === 'pointerup' && event.button === 0) updateCoverDrag(press, event.clientX, event.clientY);
    cancelCoverPress();
    saveCoverPanToMain();
  }

  function applyCoverState(player) {
    if (player.hasCover === false) {
      if (ui.coverUrl || ui.pendingCover) hideCover();
      return;
    }
    const key = typeof player.coverKey === 'string' ? player.coverKey : '';
    const version = typeof player.coverVersion === 'string' ? player.coverVersion : '';
    const fallback = !!player.coverIsFallback;
    const imageTrack = fallback ? null : {songKey:player.songKey, trackRevision:player.trackRevision};
    const keep = sameTrack(imageTrack, ui.coverTrack) && !ui.coverFallback &&
      (!key || !ui.coverKey || key === ui.coverKey || !ui.coverKey.startsWith('art:'));
    const meta = {key, version, pan:player.coverPan, fallback, track:imageTrack, preserveCurrentPan:keep};
    const loading = ui.pendingCover;

    // A newer envelope can provide the canonical key before the image decodes.
    // It describes the pending bytes, not the older image still on screen.
    if (loading && version === loading.meta.version &&
        (!player.coverDataUrl || player.coverDataUrl === loading.url)) {
      loading.meta = meta;
      return;
    }
    if (player.coverDataUrl && player.coverDataUrl !== ui.coverUrl) {
      setCoverImage(player.coverDataUrl, meta);
      return;
    }
    if (player.coverDataUrl === ui.coverUrl || !version || version === ui.coverVersion) {
      if (loading) {
        ui.coverToken++;
        ui.pendingCover = null;
      }
      ui.coverVersion = version;
      ui.coverTrack = imageTrack;
      ui.coverFallback = fallback;
      if (key && key !== ui.coverKey) switchCoverIdentity(key, meta.pan, keep);
    }
  }

  function setCoverImage(dataUrl, meta) {
    if (!dataUrl || dataUrl === ui.coverUrl) return false;
    cancelCoverPress();
    saveCoverPanToMain();
    const nextIndex = 1 - ui.coverIndex;
    const next = coverImgs[nextIndex];
    const current = coverImgs[ui.coverIndex];
    const token = ++ui.coverToken;
    const pending = {url:dataUrl,meta};
    ui.pendingCover = pending;
    next.onload = () => {
      if (token !== ui.coverToken || pending !== ui.pendingCover) return;
      ui.pendingCover = null;
      const selected = pending.meta;
      const oldKey = ui.coverKey;
      const oldX = ui.coverPanX;
      const oldY = ui.coverPanY;
      const oldTouched = ui.coverPanTouched;
      // The previous artwork is being replaced; make sure its current crop is
      // stored under its own identity before switching to the new image.
      saveCoverPanToMain();
      const nextKey = String(selected.key || '');
      const sameKey = !!nextKey && nextKey === oldKey;
      const saved = savedCoverPan(selected.pan);
      let x = COVER_PAN_DEFAULT;
      let y = COVER_PAN_DEFAULT;
      let touched = false;
      if (sameKey) {
        // Refreshes carry a snapshot of disk state. The displayed, possibly
        // freshly dragged crop wins when the underlying artwork is the same.
        x = oldX;
        y = oldY;
      } else if (saved) {
        x = saved.x;
        y = saved.y;
      } else if (selected.preserveCurrentPan) {
        x = oldX;
        y = oldY;
        touched = oldTouched || x !== COVER_PAN_DEFAULT || y !== COVER_PAN_DEFAULT;
      }
      setCoverIdentity(nextKey, x, y, touched);
      ui.coverVersion = selected.version;
      ui.coverTrack = selected.track;
      ui.coverFallback = selected.fallback;
      if (touched) saveCoverPanToMain();
      next.classList.add('is-visible');
      current.classList.remove('is-visible');
      ui.coverIndex = nextIndex;
      ui.coverUrl = dataUrl;
      document.body.classList.remove('no-cover');
      linerCropCue();
      extractPalette(dataUrl, token);
    };
    next.onerror = () => {
      if (token === ui.coverToken) {
        ui.pendingCover = null;
        next.removeAttribute('src');
      }
    };
    next.src = dataUrl;
    return true;
  }

  function switchCoverIdentity(key, pan, preserveCurrentPan) {
    const oldKey = ui.coverKey;
    if (!key || key === oldKey) return;
    if (preserveCurrentPan && ui.coverPress?.panning) {
      // Same decoded image: a canonical key arrived from the player. Keep
      // the in-progress crop and persist once, under the final key, on drop.
      ui.coverKey = key;
      return;
    }
    cancelCoverPress();
    const oldX = ui.coverPanX;
    const oldY = ui.coverPanY;
    const oldTouched = ui.coverPanTouched;
    saveCoverPanToMain();
    const saved = savedCoverPan(pan);
    let x = COVER_PAN_DEFAULT;
    let y = COVER_PAN_DEFAULT;
    let touched = false;
    if (saved) {
      x = saved.x;
      y = saved.y;
    } else if (preserveCurrentPan) {
      x = oldX;
      y = oldY;
      touched =
        oldTouched || x !== COVER_PAN_DEFAULT || y !== COVER_PAN_DEFAULT;
    }
    setCoverIdentity(key, x, y, touched);
    if (touched) saveCoverPanToMain();
  }

  function hideCover() {
    cancelCoverPress();
    saveCoverPanToMain();
    ui.coverToken++;
    ui.pendingCover = null;
    ui.coverUrl = '';
    ui.coverKey = '';
    ui.coverVersion = '';
    ui.coverTrack = null;
    ui.coverFallback = false;
    ui.coverPanTouched = false;
    coverImgs.forEach((img) => img.classList.remove('is-visible'));
    resetCoverPan();
    document.body.classList.add('no-cover');
    linerCropCue();
  }

  function rgbToHsl(r, g, b) {
    r /= 255;
    g /= 255;
    b /= 255;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    let h = 0;
    let s = 0;
    const l = (max + min) / 2;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch (max) {
        case r:
          h = (g - b) / d + (g < b ? 6 : 0);
          break;
        case g:
          h = (b - r) / d + 2;
          break;
        default:
          h = (r - g) / d + 4;
      }
      h *= 60;
    }
    return { h, s, l };
  }

  function hslToHex(h, s, l) {
    h = ((h % 360) + 360) % 360;
    s = clamp(s, 0, 1);
    l = clamp(l, 0, 1);
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
    const m = l - c / 2;
    let r = 0;
    let g = 0;
    let b = 0;
    if (h < 60) [r, g, b] = [c, x, 0];
    else if (h < 120) [r, g, b] = [x, c, 0];
    else if (h < 180) [r, g, b] = [0, c, x];
    else if (h < 240) [r, g, b] = [0, x, c];
    else if (h < 300) [r, g, b] = [x, 0, c];
    else [r, g, b] = [c, 0, x];
    const to = (v) =>
      Math.round((v + m) * 255)
        .toString(16)
        .padStart(2, '0');
    return `#${to(r)}${to(g)}${to(b)}`;
  }

  function hexToRgb(hex) {
    const m = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    if (!m) return DEFAULT_ACCENT_RGB;
    return `${parseInt(m[1], 16)}, ${parseInt(m[2], 16)}, ${parseInt(m[3], 16)}`;
  }

  function setAccent(hex) {
    document.documentElement.style.setProperty('--accent', hex);
    document.documentElement.style.setProperty('--accent-rgb', hexToRgb(hex));
  }

  function extractPalette(dataUrl, token) {
    const myToken = ++ui.paletteToken;
    const img = new Image();
    img.onload = () => {
      if (myToken !== ui.paletteToken || token !== ui.coverToken) return;
      try {
        const size = 44;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, size, size);
        const pixels = ctx.getImageData(0, 0, size, size).data;
        const buckets = new Map();
        for (let i = 0; i < pixels.length; i += 4) {
          const a = pixels[i + 3];
          if (a < 140) continue;
          const r = pixels[i];
          const g = pixels[i + 1];
          const b = pixels[i + 2];
          const hsl = rgbToHsl(r, g, b);
          if (hsl.s < 0.22 || hsl.l < 0.12 || hsl.l > 0.88) continue;
          const score = hsl.s * 0.7 + (1 - Math.abs(hsl.l - 0.5) * 2) * 0.3;
          if (score <= 0.16) continue;
          const bucketIndex = Math.floor(hsl.h / 15) % 24;
          let bucket = buckets.get(bucketIndex);
          if (!bucket) {
            bucket = { score: 0, h: hsl.h, s: hsl.s, l: hsl.l, w: 0 };
            buckets.set(bucketIndex, bucket);
          }
          bucket.score += score;
          bucket.w += 1;
          bucket.h += (hsl.h - bucket.h) * 0.15;
          bucket.s += (hsl.s - bucket.s) * 0.15;
          bucket.l += (hsl.l - bucket.l) * 0.15;
        }
        let best = null;
        for (const bucket of buckets.values()) {
          if (!best || bucket.score > best.score) best = bucket;
        }
        if (!best) {
          setAccent(DEFAULT_ACCENT);
          return;
        }

        // Prefer a secondary colour that sits opposite the cover's dominant
        // hue: the accent then pops instead of melting into the background.
        // If the artwork is monochromatic, its own colour wins.
        const hueDistance = (a, b) => {
          const d = Math.abs(a - b) % 360;
          return d > 180 ? 360 - d : d;
        };
        let chosen = best;
        let alternative = null;
        for (const bucket of buckets.values()) {
          if (bucket === best) continue;
          if (hueDistance(bucket.h, best.h) < 62) continue;
          if (bucket.score < best.score * 0.20) continue;
          if (!alternative || bucket.score > alternative.score) alternative = bucket;
        }
        if (alternative) chosen = alternative;

        const accent = hslToHex(
          chosen.h,
          clamp(chosen.s * 1.22, 0.58, 0.88),
          clamp(0.67 + (chosen.l - 0.5) * 0.10, 0.62, 0.73)
        );
        setAccent(accent);
      } catch {
        setAccent(DEFAULT_ACCENT);
      }
    };
    img.onerror = () => {};
    img.src = dataUrl;
  }

  // ---------------------------------------------------------------------------
  // Animation loop and resizing
  // ---------------------------------------------------------------------------
  function frame() {
    flushCoverDrag();
    // Each frame projects from the latest anchor. The first frame after a
    // pause, background scheduling or seek must not replay the previous delta.
    if (ui.playing && ui.mode === 'ready') syncLyricsToPosition();
    updateLiner();
    requestAnimationFrame(frame);
  }

  let resizeTimer = null;
  let readyFonts = false;

  function reflow(instant) {
    if (!readyFonts) return;
    if (ui.mode === 'ready' && ui.lines && ui.lines.length) {
      const position = lyricPosition();
      const active = displayedLineAt(position);
      const display = active >= 0 ? active : 0;
      const mode = active >= 0 ? 'active' : 'waiting';
      const line = ui.lines[display];
      if (line) renderLine(display, line, mode, { instant: true });
    } else if (ui.mode === 'message' && ui.messagePrimary) {
      renderMessage(ui.messagePrimary, ui.messageSecondary, { instant: true });
    }
  }

  function onResize() {
    const press = ui.coverPress;
    if (press?.panning) {
      // Re-anchor after a resize at the current crop; the next pointer move
      // should not reinterpret past movement using the new overflow.
      flushCoverDrag(press);
      press.overflow = coverPanOverflow(press.image);
      press.startX = press.lastX;
      press.startY = press.lastY;
      press.startPanX = ui.coverPanX;
      press.startPanY = ui.coverPanY;
    }
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      reflow(true);
    }, 140);
  }

  const BACKDROP_PRESETS = new Set(['sharp', 'soft', 'hazy']);
  const LAYOUT_PRESETS = new Set(['center', 'edge']);

  function applySettings(settings) {
    if (!settings) return;
    if((settings.artworkView==='classic'||settings.artworkView==='sleeve')&&settings.artworkView!==ui.artworkView){
      cancelCoverPress();ui.artworkView=settings.artworkView;
      document.body.dataset.artworkView=ui.artworkView;
      for(const node of [liner.score,liner.imprint,liner.footer])node.hidden=!linerActive();
      if(linerActive()){linerSetFace(false);updateLiner();}
      if(readyFonts&&ui.mode!=='boot')reflow(true);
    }
    if (typeof settings.keepSungHighlight === 'boolean' && settings.keepSungHighlight !== ui.keepSungHighlight) {
      ui.keepSungHighlight = settings.keepSungHighlight;
      if (ui.mode === 'ready') updateKaraoke(lyricPosition());
    }
    if (BACKDROP_PRESETS.has(settings.backdrop)) {
      document.body.dataset.backdrop = settings.backdrop;
    }
    if (LAYOUT_PRESETS.has(settings.lyricLayout)) {
      const changed = settings.lyricLayout !== ui.lyricLayout;
      ui.lyricLayout = settings.lyricLayout;
      document.body.dataset.lyricLayout = settings.lyricLayout;
      if (changed && ui.mode !== 'boot' && readyFonts) reflow(true);
    }
  }

  function lyricsEquivalent(current, next) {
    if (current === next) return true;
    if (!current || !next) return false;
    if (!sameTrack(current, next) || current.status !== next.status || current.source !== next.source) return false;
    if ((current.message || '') !== (next.message || '')) return false;
    const a = current.lines || [];
    const b = next.lines || [];
    if (a.length !== b.length) return false;
    if (!a.length) return true;
    if (a[0].text !== b[0].text || a[0].start !== b[0].start) return false;
    return (
      a[a.length - 1].end === b[b.length - 1].end &&
      a[a.length - 1].text === b[b.length - 1].text
    );
  }

  function applyBootState(boot, from) {
    if (!boot) return;
    if (boot.settings) applySettings(boot.settings);
    if (boot.window) applyWindowState(boot.window);
    // Focus can request a snapshot just before the stream delivers new data.
    // A late reply may fill a gap, but must never rewind that stream.
    if (boot.player && from.player === ui.playerEvents) handlePlayer(boot.player);
    // Do not rebuild the same lyrics on every focus; that would replay the
    // line's entrance animation. Only apply them when they actually differ,
    // and never replace loaded lyrics for this song with a stale loading state.
    if (boot.lyrics && from.lyrics === ui.lyricEvents) {
      const sameSong = sameTrack(ui.lyrics, boot.lyrics);
      const staleLoading = sameSong && ui.lyrics.status === 'ready' && boot.lyrics.status !== 'ready';
      if (!staleLoading && !lyricsEquivalent(ui.lyrics, boot.lyrics)) {
        handleLyrics(boot.lyrics);
      }
    }
  }

  function requestCurrentState() {
    if (!window.lyricWindow) return;
    if (typeof window.lyricWindow.getInitialState !== 'function') return;
    const seq = ++ui.refreshSeq;
    const from = { player: ui.playerEvents, lyrics: ui.lyricEvents };
    window.lyricWindow
      .getInitialState()
      .then((boot) => {
        if (!boot || seq !== ui.refreshSeq) return;
        ui.bootstrapped = true;
        applyBootState(boot, from);
      })
      .catch(() => {});
  }

  function applyWindowState(state) {
    const maximized = !!(state && state.maximized);
    const fullscreen = !!(state && state.fullscreen);
    document.body.classList.toggle('is-maximized', maximized);
    document.body.classList.toggle('is-fullscreen', fullscreen);
  }

  function wireIpc() {
    if (!window.lyricWindow) return;
    window.lyricWindow.onPlayer((state) => { ui.playerEvents += 1; handlePlayer(state); });
    window.lyricWindow.onLyrics((state) => { ui.lyricEvents += 1; handleLyrics(state); });
    if (typeof window.lyricWindow.onPlaybackSnapshot === 'function') {
      window.lyricWindow.onPlaybackSnapshot((snapshot) => {
        const from = { player: ++ui.playerEvents, lyrics: ++ui.lyricEvents };
        ui.bootstrapped = true;
        applyBootState(snapshot, from);
      });
    }
    if (typeof window.lyricWindow.onSettings === 'function') {
      window.lyricWindow.onSettings(applySettings);
    }
    if (typeof window.lyricWindow.onWindowState === 'function') {
      window.lyricWindow.onWindowState(applyWindowState);
    }
    requestCurrentState();
  }

  function init() {
    document.body.classList.add('is-idle');
    document.body.dataset.lyricLayout = ui.lyricLayout;
    ui.windowActive = document.hasFocus();
    showMessage('打开酷狗音乐', '播放后，歌词会在这里流动');
    applyCoverPan();
    wireIpc();
    window.addEventListener('resize', onResize);
    window.addEventListener('focus', () => {
      // Clicking an inactive window is a focus gesture, not a layout toggle.
      if (!ui.windowActive) ui.ignoreLayoutClickUntil = performance.now() + 280;
      ui.windowActive = true;
      if (ui.bootstrapped) requestCurrentState();
    });
    window.addEventListener('blur', () => {
      ui.windowActive = false;
      cancelCoverPress();
      saveCoverPanToMain();
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) finishCoverPress();
      else if (ui.bootstrapped) requestCurrentState();
    });
    document.addEventListener('keydown', (event) => {
      if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey && event.code === 'KeyM') {
        event.preventDefault();
        if (!event.repeat) {
          finishCoverPress();
          window.lyricWindow?.showWindowMenu?.('keyboard');
        }
      }
    });
    liner.flip.addEventListener('click',event=>{
      event.stopPropagation();linerSetFace(document.body.dataset.linerFace!=='b');
    });
    appEl.addEventListener('pointerdown', onCoverPointerDown);

    appEl.addEventListener('lostpointercapture', finishCoverPress);
    window.addEventListener('pointermove', onCoverPointerMove, { passive: false });
    window.addEventListener('pointerup', finishCoverPress);
    window.addEventListener('pointercancel', finishCoverPress);
    appEl.addEventListener('click', (event) => {
      if (event.button !== 0) return;
      if (ui.suppressCoverClick) {
        ui.suppressCoverClick = false;
        return;
      }
      if (
        !document.body.classList.contains('is-maximized') &&
        !document.body.classList.contains('is-fullscreen')
      ) {
        return;
      }
      if (!ui.windowActive) return;
      if (performance.now() < ui.ignoreLayoutClickUntil) return;
      if (window.lyricWindow && typeof window.lyricWindow.toggleLayout === 'function') {
        window.lyricWindow.toggleLayout();
      }
    });
    document.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      finishCoverPress();
      if (window.lyricWindow && typeof window.lyricWindow.showWindowMenu === 'function') {
        window.lyricWindow.showWindowMenu();
      }
    });
    document.fonts.ready
      .then(() => {
        readyFonts = true;
        if (ui.mode !== 'boot') reflow(true);
      })
      .catch(() => {
        readyFonts = true;
      });
    ui.lastFramePerf = performance.now();
    requestAnimationFrame(frame);
  }

  init();
})();
