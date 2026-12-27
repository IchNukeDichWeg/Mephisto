// Game Review: the evaluation graph, the strip of think times under it and the clock cards. The HTML page draws the same
// graph again at its own size (review-export.js). A click steps the board, which is review.js's: it loads this file, so
// showPly is only there once the page runs.
import {esc} from "../../util/page.js";
import {tr, CLASS_COLOUR, classLabel, shownClass, phaseLabel, playerName, moveLabel} from "./review-util.js";
import {showPly} from "./review.js";

const Core = self.MephistoReviewCore;

// How the clock was spent per player: steady, spiky or flat say different things, and the median
// cannot. Ten roughly logarithmic buckets (five piled blitz into the first two): think time is many
// moves under a second and a long tail past a minute. Minutes are "min": "m" is the metre.
// One spelling for a think time wherever the report shows one: the strip read a 90 s move "1.5 min"
// beside "Longest think 90s", and a decimal minute is easily read as 1:50.
function fmtThink(sec, digits = 0) {
    if (sec < 59.5) return sec.toFixed(digits) + 's';
    const r = Math.round(sec);
    return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')} min`;
}

const TIME_BUCKETS = [[1, '≤1s'], [2, '1–2s'], [3, '2–3s'], [5, '3–5s'], [8, '5–8s'],
                      [15, '8–15s'], [30, '15–30s'], [60, '30–60s'], [120, '1–2 min'], [Infinity, '>2 min']];
function renderTimeCards() {
    const wrap = $('rv_time_wrap'), host = $('rv_time_cards');
    if (!wrap || !host) return;
    const timed = report.moves.filter(m => m.seconds != null);
    wrap.classList.toggle('hidden', timed.length < 6);   // a handful of clocks is not a shape
    if (timed.length < 6) return;
    const card = (color) => {
        const secs = timed.filter(m => m.color === color).map(m => m.seconds);
        if (!secs.length) return '';
        const counts = TIME_BUCKETS.map(() => 0);
        for (const sec of secs) counts[TIME_BUCKETS.findIndex(([cap]) => sec <= cap)]++;
        const top = Math.max(...counts) || 1;
        const tip = (n, phase) => n === 1 ? tr('rv.phase_move_one', '{phase}: 1 move', {phase}) : tr('rv.phase_moves', '{phase}: {n} moves', {phase, n});
        const bars = counts.map((n, i) => `<span class="rv-str-bar" title="${esc(tip(n, TIME_BUCKETS[i][1]))}">`
            + `<i style="height:${Math.max(3, Math.round(n / top * 100))}%"></i></span>`).join('');
        // ten labels do not fit: label alternate buckets, the hover title carries the rest
        const labels = TIME_BUCKETS.map(([, lab], i) =>
            `<span>${i % 2 === 0 ? lab : ''}</span>`).join('');
        return `<div class="rv-card">
            <h3>${esc(tr('rv.time_card', '{name} - clock', {name: playerName(color)}))}</h3>
            <div class="rv-str-curve">${bars}</div>
            <div class="rv-time-labels">${labels}</div>
            <div class="rv-kv" style="margin-top:8px"><span>${esc(tr('rv.time_longest', 'Longest think'))}</span><span>${fmtThink(Math.max(...secs))}</span></div>
        </div>`;
    };
    host.innerHTML = card('w') + card('b');
}

// The eval graph, clamped so one mate cannot flatten the rest; a click jumps the board there.
function renderGraph() {
    const host = $('rv_graph');
    const r = host.getBoundingClientRect();
    const svg = buildGraphSvg(true, {w: r.width, h: r.height});
    if (!svg) return;
    host.innerHTML = svg;
    const el = host.querySelector('svg');
    if (!renderGraph.onResize) {
        let t;
        // only while the review page is shown: bound once on `window`, it threw on other routes
        renderGraph.onResize = () => { clearTimeout(t); t = setTimeout(() => { if (report && $('rv_graph')) { renderGraph(); setGraphCursor(); } }, 150); };
        addEventListener('resize', renderGraph.onResize);
    }
    el.addEventListener('click', (e) => showPly(plyAtClick(el, e)));
    renderClock();
}

function plyAtClick(el, e) {
    const r = el.getBoundingClientRect();
    return Math.round(((e.clientX - r.left) / r.width) * (report.positions.length - 1));
}

// The seconds each move took (fillThinkTime), on the eval graph's x axis: White's bars rise, Black's
// hang, square-root scaled so one long think does not flatten the rest. Inaccuracy or worse wears its
// colour, so time trouble lines up with the errors. No clocks, no strip.
const clockMoves = () => report.ccr ? [] : report.moves.filter(m => Number.isFinite(m.seconds));
function renderClock() {
    const host = $('rv_clock');
    if (!host) return;
    const timed = clockMoves();
    host.classList.toggle('hidden', !timed.length);
    if (!timed.length) { host.innerHTML = ''; return; }
    const r = host.getBoundingClientRect();
    host.innerHTML = buildClockSvg({w: r.width, h: r.height});
    const el = host.querySelector('svg');
    el?.addEventListener('click', (e) => showPly(plyAtClick(el, e)));
}

function buildClockSvg(box) {
    const W = Math.round(box?.w) || 1000, H = Math.round(box?.h) || 56, MID = H / 2;
    const n = report.positions.length;
    const x = (i) => (n <= 1) ? 0 : (i / (n - 1)) * W;
    const timed = report.moves.filter(m => Number.isFinite(m.seconds));
    const top = Math.max(1, ...timed.map(m => m.seconds));
    const bw = Math.max(1.5, Math.min(8, W / Math.max(1, n - 1) * 0.7));
    const bars = timed.map(m => {
        const h = Math.max(1, Math.sqrt(m.seconds / top) * (MID - 3));
        const k = shownClass(m);
        return `<rect x="${(x(m.ply + 1) - bw / 2).toFixed(1)}" y="${(m.color === 'w' ? MID - h : MID).toFixed(1)}" `
            + `width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="1" `
            + (Core.STOP_CLASSES.includes(k) ? `class="rv-c-${k}" fill="var(--rv-c)"` : `fill="var(--mp-mute)" opacity="0.55"`)
            + `><title>${esc(moveLabel(m))} ${fmtThink(m.seconds, 1)}</title></rect>`;
    }).join('');
    const font = 'font-family="-apple-system, system-ui, sans-serif" font-size="10.5" fill="var(--mp-mute)"';
    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <rect x="0" y="0" width="${W}" height="${H}" fill="var(--mp-raised)"/>
        <line x1="0" y1="${MID}" x2="${W}" y2="${MID}" stroke="var(--mp-line)" stroke-width="1"/>
        ${bars}
        <text x="4" y="11" ${font}>${esc(tr('rv.time_per_move', 'Time per move'))}</text>
        <text x="${W - 4}" y="11" text-anchor="end" ${font}>${fmtThink(top)}</text>
        <line id="rv_clock_cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--mp-on)" stroke-width="2"/>
    </svg>`;
}

// Phase labels are translated, so their width is measured, not assumed ("middlegame" is ~62 px at
// 11 px, its Japanese name about half). Off the DOM a per-character estimate stands in.
let phaseLabelCtx = null;
function svgTextWidth(s, px) {
    try {
        phaseLabelCtx ??= document.createElement('canvas').getContext('2d');
        phaseLabelCtx.font = `${px}px -apple-system, system-ui, sans-serif`;
        return phaseLabelCtx.measureText(s).width;
    } catch { return [...s].reduce((w, ch) => w + (ch.charCodeAt(0) >= 0x2e80 ? px : px * 0.6), 0); }
}

// White's score per position; one without a score keeps the last known (a 0 would dip a won game to equal).
function graphCps() {
    let last = 0;
    return report.positions.map(p => last = p.lines?.[0]?.cp ?? last);
}

// `live` uses the page's CSS variables and a cursor (the export takes it too: it inlines the page's CSS
// and drops the cursor); otherwise literal light-theme colours.
function buildGraphSvg(live, box) {
    // 1:1 with its panel: with preserveAspectRatio="none" any viewBox mismatch IS a distortion (1000x150
    // in the 510x210 panel halved x and stretched y 1.4). The export draws on EXPORT_GRAPH and scales it evenly.
    const W = Math.round(box?.w) || 1000, H = Math.round(box?.h) || 150, MID = H / 2;
    const pts = graphCps();
    if (!pts.length) return '';
    const col = live
        ? {up: 'var(--mp-hair)', down: 'var(--mp-line)', ink: 'var(--mp-text)', mid: 'var(--mp-mute)', bg: 'var(--mp-bg)'}
        : {up: '#eceef0', down: '#dcdfe3', ink: '#14171a', mid: '#8b9198', bg: '#ffffff'};
    // logistic: +1 vs +2 pawns matters, +8 vs +9 does not
    const y = (cp) => MID - MID * 0.94 * Math.tanh(Core.clamp(cp, -2500, 2500) / 400);
    const x = (i) => (pts.length === 1) ? 0 : (i / (pts.length - 1)) * W;
    const line = pts.map((cp, i) => `${x(i).toFixed(1)},${y(cp).toFixed(1)}`).join(' ');
    // Tricky too: like the errors, a move worth finding on the curve
    const blunderMarks = report.moves
        .filter(m => m.klass === 'blunder' || m.klass === 'mistake' || m.klass === 'tricky')
        .map(m => `<circle cx="${x(m.ply + 1).toFixed(1)}" cy="${y(pts[m.ply + 1]).toFixed(1)}"
                    r="5" fill="${live ? 'var(--rv-c)' : CLASS_COLOUR[m.klass]}" stroke="${col.bg}" stroke-width="1.5"
                    ${live ? `class="rv-c-${m.klass}"` : ''}><title>${esc(moveLabel(m))} ${esc(classLabel(m.klass))}</title></circle>`)
        .join('');
    // phases on lichess's own divider, as lines: fill already means "who is better"
    const ph = report.phases || {};
    const marks = [[ph.mid, phaseLabel('middlegame')], [ph.end, phaseLabel('endgame')]].filter(([ply]) => ply != null).map(([ply, label]) => {
        const px = x(Math.min(ply, pts.length - 1)), w = svgTextWidth(label, 11);
        // right of its divider, slid back inside near the right edge: an endgame in the last ~50 px was cut off
        return {px, label, tx: Math.max(2, Math.min(px + 6, W - 4 - w)), w};
    });
    // A middlegame label that would run into the endgame's is left out (its divider stays): ten plies
    // apart in an 80-ply game on the ~480 px graph printed one word over the other.
    const phaseSvg = marks.map((m, i) => `<line x1="${m.px.toFixed(1)}" y1="0" x2="${m.px.toFixed(1)}" y2="${H}" `
            + `stroke="${col.mid}" stroke-width="1" stroke-dasharray="4 4" opacity="0.85"/>`
            + (marks[i + 1] && m.tx + m.w + 6 > marks[i + 1].tx ? ''
                // a halo in the page colour: over the advantage fill of a decided game grey on near-black
                // was ~1.3:1 (light theme), ~1.8:1 on near-white (dark); against the halo it is the 5:1 of the page
                : `<text x="${m.tx.toFixed(1)}" y="13" fill="${col.mid}" font-size="11" `
                + `stroke="${col.bg}" stroke-width="3" stroke-linejoin="round" paint-order="stroke" `
                + `font-family="-apple-system, system-ui, sans-serif">${esc(m.label)}</text>`)).join('');

    return `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        <rect x="0" y="0" width="${W}" height="${MID}" fill="${col.up}"/>
        <rect x="0" y="${MID}" width="${W}" height="${MID}" fill="${col.down}"/>
        <polygon points="0,${MID} ${line} ${W},${MID}" fill="${col.ink}" opacity="0.72"/>
        <polyline points="${line}" fill="none" stroke="${col.ink}" stroke-width="1.5" opacity="0.9"/>
        <line x1="0" y1="${MID}" x2="${W}" y2="${MID}" stroke="${col.mid}" stroke-width="1" opacity="0.5"/>
        ${phaseSvg}
        ${live ? `<line id="rv_graph_cursor" x1="0" y1="0" x2="0" y2="${H}" stroke="var(--mp-on)" stroke-width="2"/>` : ''}
        ${blunderMarks}
    </svg>`;
}

// The width comes off the viewBox: the panel's pixel width, not a fixed 1000.
function setGraphCursor() {
    if (!report) return;
    for (const id of ['rv_graph_cursor', 'rv_clock_cursor']) {
        const line = $(id);
        if (!line) continue;
        const W = +(line.ownerSVGElement?.getAttribute('viewBox') || '0 0 1000 150').split(' ')[2];
        const x = (cursor / Math.max(1, report.positions.length - 1)) * W;
        line.setAttribute('x1', x); line.setAttribute('x2', x);
    }
}

export {fmtThink, renderTimeCards, renderGraph, setGraphCursor, buildGraphSvg, buildClockSvg, clockMoves, graphCps};
