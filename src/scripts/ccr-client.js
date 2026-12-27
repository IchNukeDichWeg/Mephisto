// chess.com's game review v2 (wss://analysis.chess.com/v2/game-review) speaks PROTOBUF. The encoder
// reproduced a captured hello BYTE-FOR-BYTE (the capture stays out of the repo, the suite pins each field); promotion and castling were each
// mapped from captures. THE GAME LEAVES THIS MACHINE: it goes to chess.com, as on their own page.
// The strength tier is `.2.3.1` (1-4), the only field that moved across captures of their Strength
// select (depths 18/22/24/26). f3 is 10 in every capture and changed nothing. No player UUIDs.

// >>> CCR_PROTO_BEGIN  (pure; the suite slices this block and reads back what it encodes)
function ccrVarint(n) {
  const o = []; n = Math.trunc(n);
  while (n > 127) { o.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); }
  o.push(n); return o;
}
function ccrTag(f, w) { return ccrVarint((f << 3) | w); }
function ccrVf(f, n) { return [...ccrTag(f, 0), ...ccrVarint(n)]; }
function ccrBf(f, b) { return [...ccrTag(f, 2), ...ccrVarint(b.length), ...b]; }
function ccrSf(f, str) { return ccrBf(f, [...new TextEncoder().encode(str)]); }
function ccrMf(f, arr) { return ccrBf(f, arr); }

function ccrEncodeGameReview(g) {
  // A promotion adds f3 = n1 b2 r3 q4 (b bracketed, the rest captured); castling adds
  // f5 = {kingFrom, kingTo, rookFrom, rookTo}.
  const moveInner = (m) => {
    let parts = [].concat(ccrVf(1, m.from), ccrVf(2, m.to));
    if (m.promo) parts = parts.concat(ccrVf(3, m.promo));
    if (m.castle) parts = parts.concat(ccrMf(5, [].concat(
      ccrVf(1, m.from), ccrVf(2, m.to), ccrVf(3, m.castle.rookFrom), ccrVf(4, m.castle.rookTo))));
    return parts;
  };
  const move = (m) => [].concat(
    ccrMf(1, moveInner(m)),
    ccrMf(2, ccrVf(2, m.clockMs || 0)),
  );
  const player = (colour, pl) => [].concat(
    ccrVf(1, colour),
    ccrMf(2, ccrVf(1, pl.elo || 0)),
    pl.uuid ? ccrMf(3, ccrSf(1, pl.uuid)) : [],
    ccrSf(4, pl.name || ''),
  );
  const moves = g.moves.reduce((a, m) => a.concat(ccrMf(2, move(m))), []);
  const meta = ccrMf(3, [].concat(
    ccrMf(1, player(1, g.white)),
    ccrMf(1, player(2, g.black)),
    ccrMf(2, ccrMf(1, ccrVf(1, g.tcMs || 0))),
    ccrMf(6, [].concat(ccrSf(1, g.reqUuid), ccrVf(2, g.gameId || 0), ccrVf(4, g.winner || 0))),
    ccrVf(10, 0),
  ));
  const game = moves.concat(meta);
  // their current client also sends .1.1.3.14 = 1 (meaning unknown): left out, to keep the byte oracle
  const inner = [].concat(ccrMf(1, game), ccrMf(3, ccrVf(3, 1)));
  const tier = Math.min(4, Math.max(1, Math.trunc(g.tier || 2)));
  return [].concat(
    ccrMf(1, ccrMf(1, inner)),
    ccrMf(2, ccrMf(3, ccrVf(1, tier))),
    ccrVf(3, g.strength || 10),
    ccrMf(4, ccrVf(1, 1)),
    ccrMf(5, [].concat(ccrVf(1, 1), ccrVf(2, 2), ccrMf(3, [].concat(ccrVf(1, g.ts || 0), ccrVf(2, g.ns || 0))))),
    ccrMf(6, [].concat(ccrVf(4, 5), ccrVf(5, 1))),
    ccrMf(7, [].concat(ccrSf(1, g.coach || 'Generic_coach'), ccrSf(2, g.locale || 'en-US'))),
  );
}
// <<< CCR_PROTO_END

// >>> CCR_DECODE_BEGIN  (pure; the suite slices this and decodes an invented answer)
function ccrWalk(b) {
  const out = []; let i = 0;
  // A ten-byte varint is a sign-extended negative: re-read exactly as int64 (a double made -1 1.8e19).
  const varint = () => {
    const at = i; let v = 0, s = 0;
    for (;;) { const x = b[i++]; v += (x & 0x7f) * 2 ** s; if (!(x & 0x80)) break; s += 7; }
    if (s < 63) return v;
    let n = 0n; for (let k = i - 1; k >= at; k--) n = (n << 7n) | BigInt((b[k] | 0) & 0x7f);
    return Number(BigInt.asIntN(64, n));
  };
  while (i < b.length) {
    const t = varint(), f = t >>> 3, w = t & 7;
    if (w === 0) out.push({f, w, v: varint()});
    else if (w === 5) { out.push({f, w, v: new DataView(b.buffer, b.byteOffset + i, 4).getFloat32(0, true)}); i += 4; }
    else if (w === 1) { out.push({f, w, v: new DataView(b.buffer, b.byteOffset + i, 8).getFloat64(0, true)}); i += 8; }
    else if (w === 2) { const ln = varint(); out.push({f, w, v: b.subarray(i, i + ln)}); i += ln; }
    else break;
  }
  return out;
}
const ccrSub = (b, f) => { const e = b && ccrWalk(b).find(x => x.f === f && x.w === 2); return e ? e.v : null; };
const ccrSubs = (b, f) => (b ? ccrWalk(b).filter(x => x.f === f && x.w === 2).map(x => x.v) : []);
const ccrNum = (b, f) => { const e = b && ccrWalk(b).find(x => x.f === f && (x.w === 0 || x.w === 5)); return e ? e.v : null; };
const ccrStr = (b, f) => { const v = ccrSub(b, f); return v ? new TextDecoder().decode(v) : null; };
const ccrAlg = (n) => (n >= 1 && n <= 64) ? 'abcdefgh'[(n - 1) % 8] + (Math.floor((n - 1) / 8) + 1) : null;
// The score is zigzag (sint32): validated on the Immortal Game, 45 plies, mean |diff| 0.28 pawns vs
// our engine with every sign matching.
const ccrZig = (v) => (v == null) ? null : ((v >>> 1) ^ -(v & 1));
// Mate distance is a PLAIN varint (plies 39-44 decode to our M3..M1). Black mates are inferred, not
// captured; this branch covers a five-byte uint32-style form.
const ccrSigned = (v) => (v == null) ? null : (v > 0x7fffffff ? v - 0x100000000 : v);

function ccrIsMsg(b) {
  try {
    let i = 0, n = 0;
    const vi = () => { let v = 0, s = 0; for (;;) { const x = b[i++]; v += (x & 0x7f) * 2 ** s; if (!(x & 0x80)) return v; s += 7; } };
    while (i < b.length) {
      const t = vi(), f = t >>> 3, w = t & 7;
      if (f === 0 || w === 3 || w === 4 || w === 6 || w === 7) return false;
      if (w === 0) vi(); else if (w === 1) i += 8; else if (w === 5) i += 4;
      else { const ln = vi(); if (i + ln > b.length) return false; i += ln; }
      n++;
    }
    return i === b.length && n > 0;
  } catch { return false; }
}

function ccrText(b) {
  if (!b) return '';   // proto3 omits a ply's unset commentary
  const parts = [];
  const rec = (x) => {
    for (const {f, w, v} of ccrWalk(x)) {
      if (w !== 2 || f === 2) continue;
      let txt = null;
      try { txt = new TextDecoder('utf-8', {fatal: true}).decode(v); } catch { txt = null; }
      // Short text also parses as a message ("h6" is field 13 = varint 54) that holds no text, so the word
      // vanished. Recurse only when the bytes cannot be text or the parse has a length-delimited field.
      if (ccrIsMsg(v) && (txt == null || ccrWalk(v).some(x => x.w === 2))) { rec(v); continue; }
      if (txt != null && /[a-zA-Z]/.test(txt) && !/[\x00-\x08\x0e-\x1f]/.test(txt)) parts.push(txt);
    }
  };
  rec(b);
  return parts.join('').replace(/\s+/g, ' ').trim();
}

function ccrDecodeReview(outer) {
  const game = ccrSub(outer, 2);
  if (!game) return null;
  const summary = ccrSub(game, 2);
  const acc = ccrSub(summary, 3);
  const s5 = ccrSub(summary, 5);
  const op = ccrSub(game, 6);
  const md = ccrSub(game, 3);
  const moves = ccrSubs(md, 3).map((e) => {
    const a = ccrSub(e, 2);
    const ft = ccrSub(a, 1);
    // a.f4.f1: the played move's score, a oneof of 1 = cp (zigzag, white-relative), 2 = mate in N
    const score = ccrSub(ccrSub(a, 4), 1);
    return {
      from: ccrAlg(ccrNum(ft, 1)),
      to: ccrAlg(ccrNum(ft, 2)),
      classification: ccrNum(a, 3),
      commentary: ccrText(ccrSub(a, 5)),
      cp: ccrZig(ccrNum(score, 1)),
      mateIn: ccrSigned(ccrNum(score, 2)),
    };
  });
  return {
    accuracy: acc ? {white: ccrNum(acc, 1), black: ccrNum(acc, 2)} : null,
    ratings: s5 ? {white: ccrNum(ccrSub(s5, 1), 4), black: ccrNum(ccrSub(s5, 2), 4)} : null,
    summaryLine: ccrStr(s5, 3),
    opening: op ? {name: ccrStr(op, 1), eco: ccrStr(op, 3)} : null,
    headline: ccrStr(md, 1),
    moves,
  };
}

function ccrDecodeFrames(rawFrames) {
  let progress = null, review = null;
  for (const bytes of rawFrames) {
    for (const {f, w, v} of ccrWalk(bytes)) {
      if (w !== 2) continue;
      if (f === 1) { const pf = ccrWalk(v).find(x => x.f === 1 && x.w === 5); if (pf) progress = pf.v; }
      else if (f === 2) review = ccrDecodeReview(v);
    }
  }
  return {progress, review};
}
// <<< CCR_DECODE_END

function b64ToU8(b64) {
  const bin = atob(b64); const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

// The socket runs in the MAIN world of a chess.com tab: auth is the first-party session (Origin and
// cookies), which a worker socket cannot send (1008) and DNR cannot add (measured).
// Injected as a stringified function, so it must be SELF-CONTAINED.
function ccrPageSocket(b64) {
  return new Promise((resolve) => {
    let bytes;
    try { const bin = atob(b64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); }
    catch (e) { return resolve({error: 'bad payload'}); }
    let ws;
    try { ws = new WebSocket('wss://analysis.chess.com/v2/game-review'); }
    catch (e) { return resolve({error: 'websocket refused: ' + e.message}); }
    ws.binaryType = 'arraybuffer';
    const frames = [];
    let settled = false;
    const done = (extra) => { if (settled) return; settled = true; try { ws.close(); } catch {} resolve(Object.assign({frames}, extra)); };
    const timer = setTimeout(() => done({note: 'stopped after 90s (no known terminal frame yet)'}), 90000);
    ws.onopen = () => { try { ws.send(bytes); } catch (e) { clearTimeout(timer); done({error: 'send failed: ' + e.message}); } };
    ws.onmessage = (ev) => {
      const u = new Uint8Array(ev.data); let bin = '';
      for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]);
      if (frames.length >= 300) frames.shift();   // the review comes last, after the progress frames
      frames.push(btoa(bin));
    };
    ws.onerror = () => { /* the close event carries the code */ };
    ws.onclose = (ev) => { clearTimeout(timer); done({closeCode: ev.code, closeReason: ev.reason || ''}); };
  });
}

// Load complete, or the timeout: the socket only needs the tab's origin, live long before load ends.
function ccrWaitComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; try { chrome.tabs.onUpdated.removeListener(onUpd); } catch {} resolve(); };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish(); };
    try { chrome.tabs.onUpdated.addListener(onUpd); } catch { return resolve(); }
    setTimeout(finish, timeoutMs);
  });
}

// Borrow an open chess.com tab, or spawn one in the background (the caller closes it unless the user
// took it over). Never one with a game in it (page wrappers would see a socket the page never started),
// nor a discarded or frozen one.
const CCR_BUSY_PATH = /^\/(game|play|live|daily|variants|puzzles?)(\/|$)/;
function ccrCalmTab(t) {
  if (t.id == null || t.discarded || t.frozen) return false;
  try { return !CCR_BUSY_PATH.test(new URL(t.url || t.pendingUrl || '').pathname); } catch { return false; }
}

async function ccrEnsureTab() {
  let tabs = [];
  try { tabs = await chrome.tabs.query({url: ['*://www.chess.com/*', '*://chess.com/*']}); } catch { /* */ }
  const existing = tabs.find(ccrCalmTab);
  if (existing) return {tab: existing, spawned: false};
  let tab;
  try { tab = await chrome.tabs.create({url: 'https://www.chess.com/', active: false}); }
  catch (e) { return {error: `could not open a chess.com tab (${e.message})`}; }
  await ccrWaitComplete(tab.id, 15000);
  return {tab, spawned: true};
}

// ONE REVIEW AT A TIME: B could adopt A's spawned tab, which A then closed under B's socket.
let ccrChain = Promise.resolve();
function chesscomAnalyze(args) {
  const run = ccrChain.then(() => chesscomAnalyzeOne(args), () => chesscomAnalyzeOne(args));
  ccrChain = run.catch(() => {});
  return run;
}

async function chesscomAnalyzeOne({game}) {
  if (!game || !Array.isArray(game.moves) || !game.moves.length) return {error: 'no game to send'};
  let bytes;
  try { bytes = new Uint8Array(ccrEncodeGameReview(game)); }
  catch (e) { return {error: `encode failed: ${e.message}`}; }
  const b64 = toB64(bytes);

  const found = await ccrEnsureTab();
  if (found.error) return {sentBytes: bytes.length, error: `${found.error} - or open chess.com in a tab and log in, then retry`, needChesscomTab: true, code: 'MPH-R01'};
  const tab = found.tab;
  try {
    let res;
    try {
      const out = await chrome.scripting.executeScript({target: {tabId: tab.id}, world: 'MAIN', func: ccrPageSocket, args: [b64]});
      res = out && out[0] && out[0].result;
    } catch (e) { return {sentBytes: bytes.length, error: `could not run in the chess.com tab (${e.message}) - reload that tab and retry`, code: 'MPH-R04'}; }
    if (!res) return {sentBytes: bytes.length, error: 'the chess.com tab returned nothing', code: 'MPH-R04'};
    // `code` is what the Review page shows (i18n.js); `error` stays the technical text
    if (res.error) return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, error: res.error,
                           code: /^(websocket refused|send failed)/.test(res.error) ? 'MPH-R03' : undefined};

    const raw = (res.frames || []).map(b64ToU8);
    const frames = raw.map((u, i) => ({b64: res.frames[i], len: u.length}));
    let decoded = null;
    try { decoded = ccrDecodeFrames(raw); } catch (e) { decoded = {error: String(e.message || e)}; }
    return {sentBytes: bytes.length, sentB64: b64, viaTab: tab.url, spawnedTab: found.spawned, decoded, frames, closeCode: res.closeCode, closeReason: res.closeReason, note: res.note};
  } finally {
    // Close our spawned tab only while it is still in the background on a calm page: the review takes
    // 20-100 s, and a user who switched to it or started a game there must not lose it.
    if (found.spawned) {
      try {
        const now = await chrome.tabs.get(tab.id);
        if (!now.active && ccrCalmTab(now)) await chrome.tabs.remove(tab.id);
      } catch { /* already closed */ }
    }
  }
}
