'use strict';
/* Nightstand: personal audiobook player.
   Everything (audio files, position, bookmarks, log) is stored on this device in IndexedDB. */

// ---------- small helpers ----------
const $ = s => document.querySelector(s);
function h(tagName, attrs, ...kids) {
  const el = document.createElement(tagName);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (v !== false && v != null) el.setAttribute(k, v);
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid);
  return el;
}
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const pad = n => String(n).padStart(2, '0');
function clock(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const hh = Math.floor(sec / 3600), mm = Math.floor(sec % 3600 / 60), ss = sec % 60;
  return hh ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
}
function span(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const hh = Math.floor(sec / 3600), mm = Math.round(sec % 3600 / 60);
  if (hh) return `${hh}h ${mm}m`;
  return mm ? `${mm}m` : `${sec}s`;
}
const natural = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const baseName = name => name.replace(/\.[^.]+$/, '');
let toastTimer;
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  if (ms) toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

// ---------- storage ----------
const DB = (() => {
  let ready;
  function open() {
    return ready || (ready = new Promise((res, rej) => {
      const rq = indexedDB.open('nightstand', 1);
      rq.onupgradeneeded = () => {
        const db = rq.result;
        db.createObjectStore('books', { keyPath: 'id' });
        db.createObjectStore('blobs');
        db.createObjectStore('bookmarks', { keyPath: 'id' }).createIndex('book', 'bookId');
        db.createObjectStore('log', { keyPath: 'id' });
      };
      rq.onsuccess = () => res(rq.result);
      rq.onerror = () => rej(rq.error);
    }));
  }
  async function run(store, mode, fn) {
    const db = await open();
    return new Promise((res, rej) => {
      const tx = db.transaction(store, mode);
      const rq = fn(tx.objectStore(store));
      tx.oncomplete = () => res(rq && rq.result);
      tx.onerror = tx.onabort = () => rej(tx.error);
    });
  }
  return {
    get: (s, k) => run(s, 'readonly', o => o.get(k)),
    all: s => run(s, 'readonly', o => o.getAll()),
    byBook: id => run('bookmarks', 'readonly', o => o.index('book').getAll(id)),
    put: (s, v, k) => run(s, 'readwrite', o => (k === undefined ? o.put(v) : o.put(v, k))),
    del: (s, k) => run(s, 'readwrite', o => o.delete(k)),
  };
})();

// ---------- player state ----------
const audio = new Audio();
audio.preload = 'auto';
const P = {
  book: null,       // current book record
  starts: [],       // start time of each file on the whole-book timeline
  fileIdx: 0,
  pendingSeek: null, // offset to apply once the file's metadata is loaded
  url: null,
  loadToken: 0,
  next: null,       // prefetched blob of the following file
  timer: null,      // {type:'time', left(ms)} | {type:'chapter', ch}
  session: null,    // open listening-log entry
  lastTick: 0, wasPlaying: false, lastSave: 0, lastLogSave: 0,
  scrubbing: false,
  marks: 0,
};
const coverUrls = new Map();

function coverUrl(book) {
  if (!book.cover) return null;
  if (!coverUrls.has(book.id)) coverUrls.set(book.id, URL.createObjectURL(book.cover));
  return coverUrls.get(book.id);
}
function paintCover(el, book) {
  const url = coverUrl(book);
  if (url) { el.style.backgroundImage = `url("${url}")`; el.textContent = ''; return; }
  let hash = 0;
  for (const c of book.title) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  el.style.backgroundImage = `linear-gradient(140deg, hsl(${hash % 360} 38% 34%), hsl(${(hash + 50) % 360} 42% 18%))`;
  el.textContent = book.title.trim().slice(0, 1).toUpperCase();
}

function computeStarts(book) {
  const starts = []; let t = 0;
  for (const f of book.files) { starts.push(t); t += f.duration || 0; }
  book.duration = t;
  if (book.chapterMode === 'files') book.chapters.forEach((c, i) => { c.start = starts[i]; });
  return starts;
}
const playing = () => !audio.paused && !audio.ended;
function globalPos() {
  if (!P.book) return 0;
  const off = P.pendingSeek != null ? P.pendingSeek : (audio.currentTime || 0);
  return (P.starts[P.fileIdx] || 0) + off;
}
function chapterIndex(pos) {
  const ch = P.book.chapters; let i = 0;
  for (let k = 0; k < ch.length; k++) if (ch[k].start <= pos + 0.25) i = k;
  return i;
}
function chapterBounds(i) {
  const ch = P.book.chapters;
  return { start: ch[i].start, end: i + 1 < ch.length ? ch[i + 1].start : P.book.duration };
}
function locate(pos) {
  let idx = 0;
  for (let i = 0; i < P.starts.length; i++) if (P.starts[i] <= pos) idx = i;
  return { idx, off: Math.max(0, pos - P.starts[idx]) };
}

async function loadFile(idx, off, autoplay) {
  const token = ++P.loadToken;
  const f = P.book.files[idx];
  P.fileIdx = idx; P.pendingSeek = off;
  const blob = P.next && P.next.id === f.id ? P.next.blob : await DB.get('blobs', f.id);
  if (token !== P.loadToken) return;
  if (!blob) { toast('Audio file is missing. Re-import this book.'); return; }
  if (P.url) URL.revokeObjectURL(P.url);
  P.url = URL.createObjectURL(blob);
  audio.src = P.url;
  audio.defaultPlaybackRate = audio.playbackRate = P.book.speed || 1;
  if (autoplay) audio.play().catch(() => {});
  // Have the next part ready so the hand-over at the end of a file is instant (matters on a locked phone).
  P.next = null;
  const nf = P.book.files[idx + 1];
  if (nf) DB.get('blobs', nf.id).then(b => { if (token === P.loadToken && b) P.next = { id: nf.id, blob: b }; });
}

audio.addEventListener('loadedmetadata', () => {
  if (!P.book) return;
  const f = P.book.files[P.fileIdx];
  const d = audio.duration;
  if (isFinite(d) && d > 0 && Math.abs(d - (f.duration || 0)) > 1) {
    f.duration = d; P.starts = computeStarts(P.book); DB.put('books', P.book);
  }
  if (P.pendingSeek != null) {
    const target = Math.min(P.pendingSeek, Math.max(0, (isFinite(d) ? d : P.pendingSeek) - 0.3));
    if (target > 0) audio.currentTime = target;
    P.pendingSeek = null;
  }
  audio.playbackRate = P.book.speed || 1;
  tick();
});

async function openBook(id, autoplay) {
  if (P.book && P.book.id === id) { showTab('player'); if (autoplay && !playing()) audio.play().catch(() => {}); return; }
  if (P.book) { audio.pause(); await savePosition(true); await closeSession(); }
  const book = await DB.get('books', id);
  if (!book) return;
  P.book = book; P.timer = null; P.next = null;
  P.starts = computeStarts(book);
  let pos = book.position || 0;
  if (pos >= book.duration - 2) pos = 0; // finished: start over
  const { idx, off } = locate(pos);
  localStorage.setItem('lastBook', id);
  P.marks = (await DB.byBook(id)).length;
  setupMediaSession();
  renderPlayerStatic();
  await loadFile(idx, off, autoplay);
  tick();
  renderLibrary();
}

function seekGlobal(pos, keepPlaying = playing()) {
  if (!P.book) return;
  pos = Math.max(0, Math.min(pos, Math.max(0, P.book.duration - 0.5)));
  const { idx, off } = locate(pos);
  if (idx === P.fileIdx && P.pendingSeek == null && audio.readyState > 0) audio.currentTime = off;
  else if (idx === P.fileIdx && P.pendingSeek != null) P.pendingSeek = off;
  else loadFile(idx, off, keepPlaying);
  if (P.timer && P.timer.type === 'chapter') P.timer.ch = chapterIndex(pos);
  tick(); savePosition(true);
}
function skip(delta) { seekGlobal(globalPos() + delta); }
function gotoChapter(i) {
  const ch = P.book.chapters;
  if (i < 0) i = 0;
  if (i >= ch.length) return;
  seekGlobal(ch[i].start);
}
function prevChapter() {
  const pos = globalPos(), i = chapterIndex(pos);
  gotoChapter(pos - P.book.chapters[i].start > 3 ? i : i - 1);
}
function togglePlay() {
  if (!P.book) return;
  if (playing()) audio.pause();
  else audio.play().catch(() => toast('Could not start playback'));
}

audio.addEventListener('ended', () => {
  if (!P.book) return;
  const next = P.fileIdx + 1;
  if (next < P.book.files.length) {
    const stop = P.timer && P.timer.type === 'chapter' && chapterIndex(P.starts[next]) > P.timer.ch;
    if (stop) { P.timer = null; toast('Sleep timer: end of chapter'); }
    loadFile(next, 0, !stop);
    if (stop) closeSession();
  } else {
    P.book.finished = Date.now();
    P.timer = null;
    savePosition(true); closeSession();
  }
});
audio.addEventListener('play', () => { openSession(); tick(); });
audio.addEventListener('pause', () => { tick(); savePosition(true); persistSession(); });
audio.addEventListener('timeupdate', tick);
audio.addEventListener('error', () => { if (audio.src) toast('This file could not be played'); });
setInterval(tick, 1000);
document.addEventListener('visibilitychange', () => { if (document.hidden) { savePosition(true); persistSession(); } else tick(); });
addEventListener('pagehide', () => { savePosition(true); persistSession(); });

// ---------- the heartbeat: timer, log, position, UI ----------
function tick() {
  if (!P.book) return;
  const now = Date.now();
  const isPlaying = playing();
  const dt = P.lastTick ? now - P.lastTick : 0;
  P.lastTick = now;
  const pos = globalPos();
  const counted = isPlaying && P.wasPlaying ? dt : 0; // wall-clock time spent playing since last tick
  P.wasPlaying = isPlaying;

  if (P.session && counted) {
    P.session.listened += counted / 1000;
    P.session.end = now; P.session.to = pos;
    if (now - P.lastLogSave > 10000) persistSession();
  }
  if (P.timer) {
    if (P.timer.type === 'time') {
      P.timer.left -= counted;
      if (P.timer.left <= 0) fireTimer('Sleep timer: playback stopped');
    } else if (P.pendingSeek == null && chapterIndex(pos - 0.3) > P.timer.ch) { // just past the boundary
      fireTimer('Sleep timer: end of chapter');
    }
  }
  if (isPlaying && now - P.lastSave > 5000) savePosition(false);
  renderPlayerLive(pos);
}
function fireTimer(msg) {
  P.timer = null;
  audio.pause();
  toast(msg, 4000);
}
function savePosition(force) {
  if (!P.book || P.pendingSeek != null && !force) return Promise.resolve();
  P.lastSave = Date.now();
  P.book.position = globalPos();
  P.book.lastPlayed = Date.now();
  return DB.put('books', P.book).catch(() => {});
}

// ---------- listening log ----------
function openSession() {
  if (!P.book) return;
  const now = Date.now(), pos = globalPos();
  const s = P.session;
  if (s && s.bookId === P.book.id && now - s.end < 120000) { s.end = now; return; } // short pause: same sitting
  closeSession();
  P.session = { id: uid(), bookId: P.book.id, title: P.book.title, start: now, end: now, from: pos, to: pos, listened: 0 };
}
function persistSession() {
  const s = P.session;
  if (!s || s.listened < 5) return Promise.resolve();
  P.lastLogSave = Date.now();
  return DB.put('log', s).catch(() => {});
}
function closeSession() {
  const saved = persistSession(); // reads P.session synchronously
  P.session = null;
  return saved;
}

// ---------- lock screen / headphone controls ----------
function setupMediaSession() {
  if (!('mediaSession' in navigator) || !P.book) return;
  const art = coverUrl(P.book);
  navigator.mediaSession.metadata = new MediaMetadata({
    title: P.book.title, artist: P.book.author || '', album: 'Nightstand',
    artwork: art ? [{ src: art, sizes: '512x512', type: P.book.cover.type || 'image/jpeg' }] : [],
  });
  const set = (name, fn) => { try { navigator.mediaSession.setActionHandler(name, fn); } catch (e) {} };
  set('play', () => audio.play().catch(() => {}));
  set('pause', () => audio.pause());
  set('seekbackward', () => skip(-15));
  set('seekforward', () => skip(30));
  set('seekto', e => { if (e.seekTime != null) seekGlobal(e.seekTime); });
}
function updatePositionState(pos) {
  if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState || !P.book.duration) return;
  try {
    navigator.mediaSession.setPositionState({
      duration: P.book.duration, position: Math.min(pos, P.book.duration), playbackRate: audio.playbackRate || 1,
    });
  } catch (e) {}
}

// ---------- rendering: player ----------
function renderPlayerStatic() {
  $('#player-empty').hidden = !!P.book;
  $('#player-body').hidden = !P.book;
  if (!P.book) return;
  paintCover($('#p-cover'), P.book);
  $('#p-title').textContent = P.book.title;
  $('#p-author').textContent = P.book.author || '';
  $('#t-speed-val').textContent = (P.book.speed || 1) + '×';
  $('#t-marks-val').textContent = P.marks;
}
let lastStateSent = 0;
function renderPlayerLive(pos) {
  const b = P.book, i = chapterIndex(pos), { start, end } = chapterBounds(i);
  const len = Math.max(1, end - start), inCh = Math.min(len, Math.max(0, pos - start));
  const rate = b.speed || 1;
  $('#p-chapter').textContent = b.chapters.length > 1 ? `${b.chapters[i].title}  ·  ${i + 1}/${b.chapters.length}` : b.chapters[i].title;
  const scrub = $('#p-scrub');
  if (!P.scrubbing) {
    scrub.max = Math.round(len); scrub.value = Math.round(inCh);
    scrub.style.setProperty('--p', (inCh / len * 100) + '%');
    $('#p-elapsed').textContent = clock(inCh);
    $('#p-remain').textContent = '-' + clock(len - inCh);
  }
  $('#p-bookleft').textContent = span((b.duration - pos) / rate) + ' left';
  const on = playing();
  // SVG elements have no .hidden property, so set the attribute
  $('#ico-play').toggleAttribute('hidden', on); $('#ico-pause').toggleAttribute('hidden', !on);
  $('#b-play').setAttribute('aria-label', on ? 'Pause' : 'Play');

  const tb = $('#t-timer'), tv = $('#t-timer-val'), ti = $('#t-timer-ico');
  tb.classList.toggle('active', !!P.timer);
  tv.hidden = !P.timer; ti.toggleAttribute('hidden', !!P.timer);
  if (P.timer) tv.textContent = P.timer.type === 'time' ? clock(P.timer.left / 1000) : 'Ch. end';

  if (Date.now() - lastStateSent > 4000) { lastStateSent = Date.now(); updatePositionState(pos); }
}

$('#p-scrub').addEventListener('input', e => {
  P.scrubbing = true;
  const v = +e.target.value, max = +e.target.max || 1;
  e.target.style.setProperty('--p', (v / max * 100) + '%');
  $('#p-elapsed').textContent = clock(v);
  $('#p-remain').textContent = '-' + clock(max - v);
});
$('#p-scrub').addEventListener('change', e => {
  P.scrubbing = false;
  if (!P.book) return;
  const i = chapterIndex(globalPos());
  seekGlobal(chapterBounds(i).start + +e.target.value);
});
$('#b-play').onclick = togglePlay;
$('#b-back').onclick = () => skip(-15);
$('#b-fwd').onclick = () => skip(30);
$('#b-prev').onclick = prevChapter;
$('#b-next').onclick = () => gotoChapter(chapterIndex(globalPos()) + 1);
$('#p-chapter').onclick = chaptersSheet;
$('#t-chapters').onclick = chaptersSheet;
$('#t-speed').onclick = speedSheet;
$('#t-timer').onclick = timerSheet;
$('#t-mark').onclick = addBookmark;
$('#t-marks').onclick = bookmarksSheet;

// ---------- sheets ----------
function sheet(title, build) {
  const body = h('div', { class: 'sheet-body' });
  const close = () => bg.remove();
  const bg = h('div', { class: 'sheet-bg', onclick: e => { if (e.target === bg) close(); } },
    h('div', { class: 'sheet' },
      h('div', { class: 'sheet-head' }, h('h3', {}, title), h('button', { onclick: close }, 'Close')),
      body));
  build(body, close);
  document.body.append(bg);
  return close;
}

function chaptersSheet() {
  if (!P.book) return;
  const cur = chapterIndex(globalPos());
  sheet('Chapters', (body, close) => {
    P.book.chapters.forEach((c, i) => {
      const { start, end } = chapterBounds(i);
      const row = h('button', { class: 'row' + (i === cur ? ' on' : ''), onclick: () => { gotoChapter(i); close(); } },
        h('div', { class: 'grow' }, h('div', {}, c.title)),
        h('small', {}, clock(end - start)));
      body.append(row);
      if (i === cur) setTimeout(() => row.scrollIntoView({ block: 'center' }), 0);
    });
  });
}

function timerSheet() {
  if (!P.book) return;
  sheet('Sleep timer', (body, close) => {
    const set = t => {
      P.timer = t;
      close(); tick();
      if (t) toast(t.type === 'time' ? `Stopping in ${Math.round(t.left / 60000)} min` : 'Stopping at the end of this chapter');
      else toast('Sleep timer off');
      if (t && !playing()) audio.play().catch(() => {});
    };
    body.append(
      h('p', {}, P.timer
        ? (P.timer.type === 'time' ? `Stops in ${clock(P.timer.left / 1000)}. The countdown only runs while the book is playing.` : 'Stops at the end of the current chapter.')
        : 'Playback stops by itself, and your place is saved.'),
      h('div', { class: 'grid' },
        [5, 10, 15, 30, 45, 60].map(m => h('button', { onclick: () => set({ type: 'time', left: m * 60000 }) }, m + ' min')),
        h('button', { class: 'wide' + (P.timer && P.timer.type === 'chapter' ? ' on' : ''), onclick: () => set({ type: 'chapter', ch: chapterIndex(globalPos()) }) }, 'End of chapter')),
      P.timer ? h('div', { class: 'actions' }, h('button', { class: 'pill ghost', onclick: () => set(null) }, 'Turn timer off')) : '');
  });
}

function speedSheet() {
  if (!P.book) return;
  sheet('Narration speed', body => {
    const label = h('b', {});
    const presets = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
    const grid = h('div', { class: 'grid' });
    const apply = v => {
      v = Math.round(Math.min(3.5, Math.max(0.5, v)) * 20) / 20;
      P.book.speed = v;
      audio.defaultPlaybackRate = audio.playbackRate = v;
      label.textContent = v.toFixed(2) + '×';
      $('#t-speed-val').textContent = v + '×';
      [...grid.children].forEach((btn, i) => btn.classList.toggle('on', presets[i] === v));
      DB.put('books', P.book); tick();
    };
    presets.forEach(v => grid.append(h('button', { onclick: () => apply(v) }, v + '×')));
    body.append(
      h('div', { class: 'stepper' },
        h('button', { onclick: () => apply(P.book.speed - 0.05), 'aria-label': 'Slower' }, '−'),
        label,
        h('button', { onclick: () => apply(P.book.speed + 0.05), 'aria-label': 'Faster' }, '+')),
      grid);
    apply(P.book.speed || 1);
  });
}

async function addBookmark() {
  if (!P.book) return;
  const pos = globalPos();
  await DB.put('bookmarks', { id: uid(), bookId: P.book.id, pos, created: Date.now(), chapter: P.book.chapters[chapterIndex(pos)].title });
  P.marks++;
  $('#t-marks-val').textContent = P.marks;
  toast('Bookmark saved at ' + clock(pos));
}
async function bookmarksSheet() {
  if (!P.book) return;
  const marks = (await DB.byBook(P.book.id)).sort((a, b) => a.pos - b.pos);
  sheet('Bookmarks', (body, close) => {
    if (!marks.length) body.append(h('p', {}, 'No bookmarks yet. Tap Bookmark while listening to save your spot.'));
    for (const m of marks) {
      const row = h('div', { class: 'row' },
        h('button', { class: 'grow', style: 'text-align:left', onclick: () => { seekGlobal(m.pos); close(); } },
          h('div', {}, m.chapter),
          h('small', {}, `${clock(m.pos)}  ·  saved ${new Date(m.created).toLocaleDateString([], { month: 'short', day: 'numeric' })} ${new Date(m.created).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`)),
        h('button', { class: 'x', 'aria-label': 'Delete bookmark', onclick: async () => {
          await DB.del('bookmarks', m.id); row.remove();
          P.marks = Math.max(0, P.marks - 1); $('#t-marks-val').textContent = P.marks;
        } }, '×'));
      body.append(row);
    }
  });
}

// ---------- library ----------
async function renderLibrary() {
  const books = (await DB.all('books')).sort((a, b) => (b.lastPlayed || b.added) - (a.lastPlayed || a.added));
  const list = $('#book-list');
  list.replaceChildren();
  if (!books.length) {
    list.append(h('div', { class: 'empty' },
      h('p', { class: 'empty-title' }, 'No books yet'),
      h('ol', {},
        h('li', {}, 'Put your audiobook files (M4B or MP3) in Files, iCloud Drive or Dropbox.'),
        h('li', {}, 'Tap Add book and pick the file, or all the parts of one book.'),
        h('li', {}, 'The book is copied onto this phone and plays offline.')),
      h('div', {}, h('button', { class: 'pill', onclick: () => $('#file-input').click() }, 'Add your first book'))));
  }
  for (const b of books) {
    const live = P.book && P.book.id === b.id;
    const pos = live ? globalPos() : (b.position || 0);
    const cover = h('div', { class: 'cover sm' });
    paintCover(cover, b);
    const left = b.duration - pos;
    list.append(h('div', { class: 'book' + (live ? ' now' : '') },
      h('button', { style: 'display:contents', onclick: () => { openBook(b.id, false).then(() => showTab('player')); } },
        cover,
        h('div', { class: 'info', style: 'text-align:left' },
          h('div', { class: 't' }, b.title),
          h('div', { class: 'a' }, b.author || (b.chapters.length > 1 ? `${b.chapters.length} chapters` : 'Audiobook')),
          h('div', { class: 'bar' }, h('i', { style: `width:${b.duration ? Math.min(100, pos / b.duration * 100) : 0}%` })),
          h('div', { class: 'left' }, pos < 5 ? span(b.duration) : left < 5 ? 'Finished' : span(left) + ' left'))),
      h('button', { class: 'more', 'aria-label': 'Book options', onclick: () => bookMenu(b) }, '⋯')));
  }
  if (navigator.storage && navigator.storage.estimate) {
    navigator.storage.estimate().then(e => {
      $('#storage-note').textContent = books.length ? `Books use ${(e.usage / 1e6).toFixed(0)} MB on this device` : '';
    }).catch(() => {});
  }
}

function bookMenu(b) {
  sheet(b.title, (body, close) => {
    const title = h('input', { type: 'text', value: b.title, 'aria-label': 'Title' });
    const author = h('input', { type: 'text', value: b.author || '', placeholder: 'Author', 'aria-label': 'Author' });
    body.append(title, author,
      h('div', { class: 'actions' },
        h('button', { class: 'pill', onclick: async () => {
          const rec = P.book && P.book.id === b.id ? P.book : b;
          rec.title = title.value.trim() || b.title; rec.author = author.value.trim();
          await DB.put('books', rec);
          if (rec === P.book) { renderPlayerStatic(); setupMediaSession(); }
          close(); renderLibrary();
        } }, 'Save')),
      h('div', { class: 'actions' },
        h('button', { class: 'pill ghost', onclick: async () => {
          const rec = P.book && P.book.id === b.id ? P.book : b;
          if (rec === P.book) seekGlobal(0, false); else { rec.position = 0; await DB.put('books', rec); }
          close(); renderLibrary(); toast('Back to the beginning');
        } }, 'Start over'),
        h('button', { class: 'pill danger', onclick: () => { close(); confirmDelete(b); } }, 'Delete book')));
  });
}
function confirmDelete(b) {
  sheet('Delete this book?', (body, close) => {
    body.append(
      h('p', {}, `"${b.title}" and its bookmarks are removed from this phone. Your listening log is kept.`),
      h('div', { class: 'actions' },
        h('button', { class: 'pill ghost', onclick: close }, 'Keep'),
        h('button', { class: 'pill danger', onclick: async () => {
          if (P.book && P.book.id === b.id) {
            audio.pause(); await closeSession();
            audio.removeAttribute('src'); audio.load();
            P.book = null; P.timer = null; localStorage.removeItem('lastBook'); renderPlayerStatic();
          }
          for (const f of b.files) await DB.del('blobs', f.id);
          for (const m of await DB.byBook(b.id)) await DB.del('bookmarks', m.id);
          await DB.del('books', b.id);
          close(); renderLibrary(); toast('Book deleted');
        } }, 'Delete')));
  });
}

// ---------- import ----------
$('#btn-import').onclick = () => $('#file-input').click();
$('#file-input').addEventListener('change', e => {
  // No accept filter on the input: the iPhone file picker greys out .m4b when one is set.
  const picked = [...e.target.files];
  const files = picked
    .filter(f => /\.(m4b|m4a|mp4|mp3|aac|ogg|opus|flac|wav)$/i.test(f.name) || (f.type || '').startsWith('audio/'))
    .sort((a, b) => natural.compare(a.name, b.name));
  e.target.value = '';
  if (!files.length) { if (picked.length) toast('That is not an audio file (M4B, M4A or MP3)', 4000); return; }
  if (files.length === 1) return importBooks([files]);
  sheet(`${files.length} files selected`, (body, close) => {
    body.append(
      h('p', {}, 'Are these the parts of one book, or separate books?'),
      h('div', { class: 'actions' },
        h('button', { class: 'pill', onclick: () => { close(); importBooks([files]); } }, 'One book'),
        h('button', { class: 'pill ghost', onclick: () => { close(); importBooks(files.map(f => [f])); } }, 'Separate books')));
  });
});

function probeDuration(blob) {
  return new Promise(res => {
    const a = new Audio(), url = URL.createObjectURL(blob);
    const done = d => { URL.revokeObjectURL(url); res(isFinite(d) && d > 0 ? d : 0); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    setTimeout(() => done(0), 15000);
    a.src = url;
  });
}
function mimeFor(file) {
  const n = file.name.toLowerCase();
  if (/\.(m4b|m4a|mp4)$/.test(n)) return 'audio/mp4';
  if (/\.mp3$/.test(n)) return 'audio/mpeg';
  return file.type || 'audio/mpeg';
}

async function importBooks(groups) {
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  let lastId = null, failed = 0;
  for (let g = 0; g < groups.length; g++) {
    try { lastId = await importBook(groups[g], groups.length > 1 ? `Book ${g + 1}/${groups.length}: ` : ''); }
    catch (err) { console.error(err); failed++; }
  }
  await renderLibrary();
  if (failed) toast(failed === groups.length ? 'Import failed. The phone may be out of space.' : `${failed} book(s) could not be imported`, 5000);
  else toast(groups.length > 1 ? `${groups.length} books added` : 'Book added');
  if (lastId && groups.length === 1 && !failed) { await openBook(lastId, false); showTab('player'); }
}

async function importBook(files, prefix) {
  const book = { id: uid(), title: '', author: '', cover: null, files: [], chapters: [], chapterMode: 'files',
    duration: 0, position: 0, speed: 1, added: Date.now(), lastPlayed: 0 };
  const metas = [];
  for (let i = 0; i < files.length; i++) {
    toast(`${prefix}Importing ${i + 1} of ${files.length}…`, 0);
    const file = files[i];
    const blob = new Blob([file], { type: mimeFor(file) });
    const meta = await AudioMeta.readMeta(file);
    const duration = meta.duration || await probeDuration(blob);
    const id = uid();
    await DB.put('blobs', blob, id);
    book.files.push({ id, name: file.name, size: file.size, duration });
    metas.push(meta);
  }
  const m0 = metas[0];
  book.author = m0.artist || '';
  book.cover = (metas.find(m => m.cover) || {}).cover || null;
  if (files.length === 1) {
    book.title = m0.album || m0.title || baseName(files[0].name);
    const chs = (m0.chapters || []).filter(c => c.start < book.files[0].duration || !book.files[0].duration).sort((a, b) => a.start - b.start);
    if (chs.length > 1) {
      if (chs[0].start > 1) chs.unshift({ start: 0, title: 'Opening' });
      book.chapterMode = 'embedded';
      book.chapters = chs.map((c, i) => ({ start: i === 0 ? 0 : c.start, title: c.title || `Chapter ${i + 1}` }));
    } else book.chapters = [{ start: 0, title: m0.title && m0.title !== book.title ? m0.title : 'Full book' }];
  } else {
    book.title = m0.album || commonPrefix(files.map(f => baseName(f.name))) || baseName(files[0].name);
    const titles = metas.map((m, i) => m.title || baseName(files[i].name));
    const distinct = new Set(titles).size === titles.length;
    book.chapters = files.map((f, i) => ({ start: 0, title: distinct ? titles[i] : baseName(f.name) }));
  }
  computeStarts(book);
  await DB.put('books', book);
  return book.id;
}
function commonPrefix(names) {
  let p = names[0] || '';
  for (const n of names) while (p && !n.startsWith(p)) p = p.slice(0, -1);
  p = p.replace(/[\s\-_.,(\[#]*(part|pt|chapter|ch|disc|cd|track)?[\s\-_.,(\[#]*\d*$/i, '').trim();
  return p.length >= 3 ? p : '';
}

// ---------- log view ----------
async function renderLog() {
  const items = (await DB.all('log')).filter(s => s.listened >= 5);
  if (P.session && P.session.listened >= 5 && !items.some(s => s.id === P.session.id)) items.push(P.session);
  items.sort((a, b) => b.start - a.start);
  const now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const sum = from => items.filter(s => s.start >= from).reduce((t, s) => t + s.listened, 0);
  $('#log-stats').replaceChildren(
    h('div', {}, h('b', {}, span(sum(today))), h('span', {}, 'Today')),
    h('div', {}, h('b', {}, span(sum(today - 6 * 864e5))), h('span', {}, 'Last 7 days')),
    h('div', {}, h('b', {}, span(sum(0))), h('span', {}, 'All time')));
  const list = $('#log-list');
  list.replaceChildren();
  if (!items.length) { list.append(h('div', { class: 'empty' }, h('p', {}, 'Your listening sessions will show up here: what you listened to, when, and for how long.'))); return; }
  const time = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  let dayKey = '';
  for (const s of items) {
    const d = new Date(s.start), key = d.toDateString();
    if (key !== dayKey) {
      dayKey = key;
      const total = items.filter(x => new Date(x.start).toDateString() === key).reduce((t, x) => t + x.listened, 0);
      const name = d.getTime() >= today ? 'Today' : d.getTime() >= today - 864e5 ? 'Yesterday'
        : d.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
      list.append(h('div', { class: 'day' }, h('span', {}, name), h('span', {}, span(total))));
    }
    list.append(h('div', { class: 'entry' },
      h('div', { class: 't' }, s.title),
      h('div', { class: 'd' }, `${time(s.start)} – ${time(s.end)}  ·  ${span(s.listened)}  ·  ${clock(s.from)} → ${clock(s.to)}`)));
  }
}

// ---------- tabs & startup ----------
function showTab(name) {
  for (const v of ['library', 'player', 'log']) $('#view-' + v).hidden = v !== name;
  document.querySelectorAll('.tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === name));
  if (name === 'library') renderLibrary();
  if (name === 'log') renderLog();
  scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach(b => { b.onclick = () => showTab(b.dataset.tab); });

(async function start() {
  renderPlayerStatic();
  try {
    await renderLibrary();
    const last = localStorage.getItem('lastBook');
    if (last && await DB.get('books', last)) await openBook(last, false); // ready to resume, paused
  } catch (err) {
    console.error(err);
    toast('Storage is not available in this browser mode', 6000);
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
})();
