// Reads titles, covers and chapter lists out of audiobook files without
// loading the audio itself: MP4 family (.m4b/.m4a) and MP3 (ID3v2).
(function () {
  const latin1 = new TextDecoder('latin1');
  const utf8 = new TextDecoder('utf-8');

  const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
  const u64 = (b, o) => u32(b, o) * 4294967296 + u32(b, o + 4);
  const tag = (b, o) => latin1.decode(b.subarray(o, o + 4));
  const bytes = async (blob, off, len) => new Uint8Array(await blob.slice(off, off + len).arrayBuffer());

  // ---------- MP4 ----------
  function* boxes(b, start, end) {
    let o = start;
    while (o + 8 <= end) {
      let size = u32(b, o), hdr = 8;
      if (size === 1) { size = u64(b, o + 8); hdr = 16; }
      else if (size === 0) size = end - o;
      if (size < hdr || o + size > end) return;
      yield { type: tag(b, o + 4), s: o + hdr, e: o + size };
      o += size;
    }
  }
  function find(b, box, path) {
    let cur = box;
    for (const name of path) {
      let next = null;
      const s = cur.type === 'meta' ? cur.s + 4 : cur.s; // meta is a full box
      for (const x of boxes(b, s, cur.e)) if (x.type === name) { next = x; break; }
      if (!next) return null;
      cur = next;
    }
    return cur;
  }
  function text(b) {
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
    if (b.length >= 2 && b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
    return utf8.decode(b);
  }

  async function parseMp4(file) {
    const out = {};
    // Walk top-level boxes to find 'moov' (it can sit at the very end of the file).
    let off = 0, moovAt = null;
    while (off + 8 <= file.size) {
      const h = await bytes(file, off, 16);
      if (h.length < 8) break;
      let size = u32(h, 0), hdr = 8;
      if (size === 1) { size = u64(h, 8); hdr = 16; }
      else if (size === 0) size = file.size - off;
      if (size < hdr) break;
      if (tag(h, 4) === 'moov') { moovAt = { s: off + hdr, e: off + size }; break; }
      off += size;
    }
    if (!moovAt || moovAt.e - moovAt.s > 300e6) return out;
    const b = await bytes(file, moovAt.s, moovAt.e - moovAt.s);
    const moov = { type: 'moov', s: 0, e: b.length };

    const mvhd = find(b, moov, ['mvhd']);
    if (mvhd) {
      const v = b[mvhd.s];
      const ts = v === 1 ? u32(b, mvhd.s + 20) : u32(b, mvhd.s + 12);
      const dur = v === 1 ? u64(b, mvhd.s + 24) : u32(b, mvhd.s + 16);
      if (ts) out.duration = dur / ts;
    }

    // iTunes-style tags
    const ilst = find(b, moov, ['udta', 'meta', 'ilst']);
    if (ilst) {
      for (const item of boxes(b, ilst.s, ilst.e)) {
        const data = find(b, item, ['data']);
        if (!data) continue;
        const payload = b.subarray(data.s + 8, data.e);
        if (item.type === '\u00a9nam') out.title = text(payload);
        else if (item.type === '\u00a9alb') out.album = text(payload);
        else if (item.type === '\u00a9ART') out.artist = text(payload);
        else if (item.type === 'aART' && !out.artist) out.artist = text(payload);
        else if (item.type === 'covr' && payload.length > 100) {
          const png = payload[0] === 0x89 && payload[1] === 0x50;
          out.cover = new Blob([payload.slice()], { type: png ? 'image/png' : 'image/jpeg' });
        }
      }
    }

    // Chapters, variant 1: QuickTime chapter text track
    const traks = [];
    for (const t of boxes(b, 0, b.length)) if (t.type === 'trak') traks.push(t);
    const chapIds = new Set();
    for (const t of traks) {
      const chap = find(b, t, ['tref', 'chap']);
      if (chap) for (let o = chap.s; o + 4 <= chap.e; o += 4) chapIds.add(u32(b, o));
    }
    let chapters = [];
    for (const t of traks) {
      const tkhd = find(b, t, ['tkhd']);
      if (!tkhd) continue;
      const id = b[tkhd.s] === 1 ? u32(b, tkhd.s + 20) : u32(b, tkhd.s + 12);
      if (!chapIds.has(id)) continue;
      const hdlr = find(b, t, ['mdia', 'hdlr']);
      if (hdlr && !['text', 'sbtl'].includes(tag(b, hdlr.s + 8))) continue; // skip image chapter tracks
      try { chapters = await readTextTrack(file, b, t); } catch (e) { chapters = []; }
      if (chapters.length) break;
    }

    // Chapters, variant 2: Nero 'chpl' list
    if (!chapters.length) {
      const chpl = find(b, moov, ['udta', 'chpl']);
      if (chpl) {
        let o = chpl.s + 4;
        if (b[chpl.s]) o += 4;
        const n = b[o++];
        for (let i = 0; i < n && o + 9 <= chpl.e; i++) {
          const start = u64(b, o) / 1e7; o += 8;
          const len = b[o++];
          chapters.push({ start, title: text(b.subarray(o, o + len)) });
          o += len;
        }
      }
    }
    if (chapters.length) out.chapters = chapters;
    return out;
  }

  async function readTextTrack(file, b, trak) {
    const mdhd = find(b, trak, ['mdia', 'mdhd']);
    const stbl = find(b, trak, ['mdia', 'minf', 'stbl']);
    if (!mdhd || !stbl) return [];
    const timescale = b[mdhd.s] === 1 ? u32(b, mdhd.s + 20) : u32(b, mdhd.s + 12);
    const stts = find(b, stbl, ['stts']), stsz = find(b, stbl, ['stsz']), stsc = find(b, stbl, ['stsc']);
    const stco = find(b, stbl, ['stco']), co64 = find(b, stbl, ['co64']);
    if (!stts || !stsz || !stsc || !(stco || co64) || !timescale) return [];

    const count = u32(b, stsz.s + 8);
    if (count > 5000) return [];
    const fixed = u32(b, stsz.s + 4);
    const sizes = [];
    for (let i = 0; i < count; i++) sizes.push(fixed || u32(b, stsz.s + 12 + i * 4));

    const starts = [];
    let t = 0;
    for (let i = 0, n = u32(b, stts.s + 4); i < n; i++) {
      const c = u32(b, stts.s + 8 + i * 8), d = u32(b, stts.s + 12 + i * 8);
      for (let k = 0; k < c && starts.length < count; k++) { starts.push(t / timescale); t += d; }
    }

    const chunkOffsets = [];
    const src = stco || co64;
    for (let i = 0, n = u32(b, src.s + 4); i < n; i++) {
      chunkOffsets.push(stco ? u32(b, src.s + 8 + i * 4) : u64(b, src.s + 8 + i * 8));
    }
    const runs = [];
    for (let i = 0, n = u32(b, stsc.s + 4); i < n; i++) {
      runs.push({ first: u32(b, stsc.s + 8 + i * 12), per: u32(b, stsc.s + 12 + i * 12) });
    }
    const offsets = [];
    let sample = 0;
    for (let c = 0; c < chunkOffsets.length && sample < count; c++) {
      let per = 1;
      for (const r of runs) if (r.first <= c + 1) per = r.per;
      let o = chunkOffsets[c];
      for (let k = 0; k < per && sample < count; k++) { offsets.push(o); o += sizes[sample++]; }
    }

    const out = [];
    for (let i = 0; i < offsets.length; i++) {
      const raw = await bytes(file, offsets[i], Math.min(sizes[i], 1024));
      if (raw.length < 2) continue;
      const len = Math.min((raw[0] << 8) | raw[1], raw.length - 2);
      out.push({ start: starts[i] || 0, title: text(raw.subarray(2, 2 + len)) });
    }
    return out;
  }

  // ---------- MP3 / ID3v2 ----------
  const syncsafe = (b, o) => (b[o] << 21) | (b[o + 1] << 14) | (b[o + 2] << 7) | b[o + 3];

  function id3Text(body) {
    const enc = body[0], data = body.subarray(1);
    let s;
    if (enc === 1) s = new TextDecoder('utf-16').decode(data);
    else if (enc === 2) s = new TextDecoder('utf-16be').decode(data);
    else if (enc === 3) s = utf8.decode(data);
    else s = latin1.decode(data);
    return s.replace(/\u0000+$/g, '').split('\u0000')[0].trim();
  }

  function id3Frames(buf, ver, each) {
    let p = 0;
    while (p + 10 <= buf.length) {
      const id = latin1.decode(buf.subarray(p, p + 4));
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const size = ver === 4 ? syncsafe(buf, p + 4) : u32(buf, p + 4);
      if (size <= 0 || p + 10 + size > buf.length) break;
      each(id, buf.subarray(p + 10, p + 10 + size));
      p += 10 + size;
    }
  }

  async function parseId3(file) {
    const out = {};
    const h = await bytes(file, 0, 10);
    if (h.length < 10 || h[0] !== 0x49 || h[1] !== 0x44 || h[2] !== 0x33) return out;
    const ver = h[3];
    if (ver !== 3 && ver !== 4) return out;
    const size = syncsafe(h, 6);
    let buf = await bytes(file, 10, Math.min(size, 16e6));
    if (h[5] & 0x40) buf = buf.subarray(ver === 4 ? syncsafe(buf, 0) : u32(buf, 0) + 4);

    const chapters = [];
    id3Frames(buf, ver, (id, body) => {
      if (id === 'TIT2') out.title = id3Text(body);
      else if (id === 'TALB') out.album = id3Text(body);
      else if (id === 'TPE1') out.artist = id3Text(body);
      else if (id === 'TPE2' && !out.artist) out.artist = id3Text(body);
      else if (id === 'APIC' && !out.cover) {
        const enc = body[0];
        let p = 1;
        while (p < body.length && body[p]) p++;
        const mime = latin1.decode(body.subarray(1, p)) || 'image/jpeg';
        p += 2; // terminator + picture type
        if (enc === 1 || enc === 2) { while (p + 1 < body.length && (body[p] || body[p + 1])) p += 2; p += 2; }
        else { while (p < body.length && body[p]) p++; p += 1; }
        if (p < body.length) out.cover = new Blob([body.slice(p)], { type: mime.includes('/') ? mime : 'image/jpeg' });
      } else if (id === 'CHAP') {
        let p = 0;
        while (p < body.length && body[p]) p++;
        p += 1;
        if (p + 16 > body.length) return;
        const ch = { start: u32(body, p) / 1000, title: '' };
        id3Frames(body.subarray(p + 16), ver, (sid, sbody) => { if (sid === 'TIT2') ch.title = id3Text(sbody); });
        chapters.push(ch);
      }
    });
    if (chapters.length > 1) out.chapters = chapters;
    return out;
  }

  // ---------- entry point ----------
  async function readMeta(file) {
    const name = (file.name || '').toLowerCase();
    try {
      if (/\.(m4b|m4a|mp4|aac)$/.test(name)) return await parseMp4(file);
      if (/\.mp3$/.test(name)) return await parseId3(file);
      const head = await bytes(file, 0, 12);
      if (tag(head, 4) === 'ftyp') return await parseMp4(file);
      if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return await parseId3(file);
    } catch (e) { console.warn('metadata read failed', e); }
    return {};
  }

  window.AudioMeta = { readMeta };
})();
