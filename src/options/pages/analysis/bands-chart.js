// The "Moves by rating" chart of the Analysis page: one line per move over the ratings, and the readout under the pointer.
// analysis.js runs the nets and hands over `steps` (the ratings) and `series` (one per move, its worth at each rating).
import {esc} from "../../util/page.js";
import {tr, numText} from "./lines.js";

const Core = self.MephistoReviewCore;

// One HUE per move, the best in the brand green. The old ramp was eight greens: its pale end was 1.2-1.8:1
// on the light page, and two neighbours could not be told apart. These are the light theme's (each 4.8:1
// or more on white, also the export's fallback); analysis.css swaps in the dark theme's set by class an-sN.
const BAND_COLOURS = ['#2f7d41', '#1f6fb5', '#b35900', '#7b4fb0', '#b8333a', '#0f7a7a', '#6b4f1a', '#b03a7d'];
// The width follows the column at about 1.5 px a unit: a fixed 340-unit box stretched to an 830 px
// column drew its 8.5-unit text at 21 px. 270 is the floor: a phone's 356 px column still draws it at 11 px.
const BAND_PX_PER_UNIT = 1.5;
// `sans`: the moves drawn. The right margin holds the end labels (at X1 + 5): 40 units clipped a long SAN
// ('exd8=Q+' is 43.9 units), so it grows to fit the widest one, up to 70.
function bandGeo(hostWidth, sans = []) {
    const W = Core.clamp(Math.round((hostWidth || 0) / BAND_PX_PER_UNIT), 270, 960);
    const right = Core.clamp(Math.ceil(Math.max(0, ...sans.map(bandSanWidth)) + 9), 40, 70);
    return {X0: 46, X1: W - right, Y0: 26, Y1: 152, W, H: 178};
}
// A SAN's width at the chart's 9.5-unit semibold, from its length: measured in Chrome (system-ui) a glyph
// is 3.9 (f) to 7.6 (O, Q) units, and 0.72 em a glyph came out at or above every SAN tried
// ('Nbxd7' 30.5 -> 34.2, 'exd8=Q' 37.5 -> 41.0). An estimate, so the chart's string needs no DOM.
const BAND_GLYPH = 9.5 * 0.72;
function bandSanWidth(san) { return String(san || '').length * BAND_GLYPH; }
// x BY RATING, not by index: Maia 1's bands are 1100..1900 in 100s and then 2200, and index spacing drew
// that 300-point jump as wide as one 100-point step (a slope three times too steep). Steps that are not
// all numbers fall back to even spacing.
function bandX(steps, X0, X1) {
    const v = steps.map(Number), lo = v[0], hi = v[v.length - 1];
    const even = !(hi > lo) || v.some(x => !Number.isFinite(x));
    return (i) => X0 + (even ? i / Math.max(1, steps.length - 1) : (v[i] - lo) / (hi - lo)) * (X1 - X0);
}
// end labels: 12 units apart (at 11 the 9.5-unit glyph boxes still touched), never past the box's bottom
const BAND_LABEL_GAP = 12;

function bandsChart(steps, series, geo) {
    const {X0, X1, Y0, Y1, W, H} = geo;
    const xOf = bandX(steps, X0, X1);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    // END LABELS, best move first, each within one slot of its own line's end. A label with no free slot
    // there is left off: a stack pushed clear of the pile named the wrong line (Nf3 sat at d4's end).
    // Every move is still named in the key above and in the hover readout.
    const labelY = new Map();
    series.forEach((s, i) => {
        const want = Core.clamp(yOf(s.ys[s.ys.length - 1]), Y0, H - 6);
        const free = (y) => y >= Y0 && y <= H - 6
            && [...labelY.values()].every(o => Math.abs(o - y) >= BAND_LABEL_GAP - 1e-6);
        // the 1e-6: (o + 12) - o comes out a hair under 12 for ~5% of float o, which dropped tied labels
        const near = [want, ...[...labelY.values()].flatMap(o => [o + BAND_LABEL_GAP, o - BAND_LABEL_GAP])]
            .filter(y => Math.abs(y - want) <= BAND_LABEL_GAP + 1e-6 && free(y))
            .sort((p, q) => Math.abs(p - want) - Math.abs(q - want));
        if (near.length) labelY.set(i, near[0]);
    });

    const rows = [0, 0.25, 0.5, 0.75, 1].map(p =>
        `<line x1="${X0}" y1="${yOf(p)}" x2="${X1}" y2="${yOf(p)}" stroke="currentColor" stroke-opacity=".14"
               stroke-width="1" stroke-dasharray="3 3"/>`
      + `<text x="${X0 - 6}" y="${yOf(p) + 3}" font-size="8.5" text-anchor="end" fill="currentColor"
              fill-opacity=".65">${p * 100}%</text>`).join('');

    // at most six band labels, whatever the model's step count is (10 for Maia 1, 21 for Maia 3)
    const every = Math.max(1, Math.round((steps.length - 1) / 5));
    // a tick closer than one interval (measured on the axis) to the last is dropped, so it never sits
    // against the end-anchored last label. Maia 1's 1900 is 300 points from 2200 and keeps its tick.
    const last = steps.length - 1;
    const gap = xOf(every) - xOf(0) - 1e-6;
    const cols = steps.map((b, i) => (i === last || (i % every === 0 && xOf(last) - xOf(i) >= gap)) ? i : -1).filter(i => i >= 0)
        .map(i => `<line x1="${xOf(i)}" y1="${Y0}" x2="${xOf(i)}" y2="${Y1}" stroke="currentColor"
                         stroke-opacity=".10" stroke-width="1" stroke-dasharray="3 3"/>`
                // the last one ends AT the plot's edge: centred, it ran into the end labels
                + `<text x="${xOf(i)}" y="${Y1 + 13}" font-size="8.5" fill="currentColor" fill-opacity=".65"
                        text-anchor="${i === last ? 'end' : 'middle'}">${steps[i]}</text>`).join('');

    // the leader's area, as a haze that does not hide the lines
    const lead = series[0];
    const area = lead
        ? `<path d="M ${xOf(0)},${Y1} ` + lead.ys.map((p, i) => `L ${xOf(i)},${yOf(p)}`).join(' ')
          + ` L ${xOf(lead.ys.length - 1)},${Y1} Z" fill="url(#anBandFade)"/>`
        : '';

    const lines = series.map((s, i) =>
        `<polyline points="${s.ys.map((p, xi) => `${xOf(xi)},${yOf(p)}`).join(' ')}" fill="none"
                   class="${s.cls}" stroke="${s.colour}" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"
                   vector-effect="non-scaling-stroke"/>`
      + s.ys.map((p, xi) => `<circle cx="${xOf(xi)}" cy="${yOf(p)}" r="1.9" class="${s.cls}" fill="${s.colour}"/>`).join('')
      + (labelY.has(i) ? `<text x="${X1 + 5}" y="${labelY.get(i) + 3}" font-size="9.5" font-weight="600"
              class="${s.cls}" fill="${s.colour}">${esc(s.san)}</text>` : '')).join('');

    // the key sits above the plot, in reading order, ending at X1. A fixed 30-unit step ran 'O-O-O' (32.1)
    // and 'Nbxd7' (30.5) into their left neighbour: each label now steps by its own width plus a gap, 30
    // at least where the box has the room. A key that would run off the left edge moves right, into the
    // margin above the end labels. Eight long SANs (about 300 units) do not fit a narrow chart at all: only
    // then the key's text shrinks to fit the box's width.
    const ws = series.map(s => bandSanWidth(s.san));
    const tight = ws.reduce((a, w) => a + w + 6, -6);
    const fit = tight > W - 8 ? (W - 8 - 6 * (series.length - 1)) / (tight - 6 * (series.length - 1)) : 1;
    const step = ws.reduce((a, w) => a + Math.max(30, w + 6), -6) <= W - 8 ? 30 : 0;
    const ends = [];
    for (let i = series.length - 1, e = X1; i >= 0; i--) {
        ends[i] = e;
        e -= fit < 1 ? ws[i] * fit + 6 : Math.max(step, ws[i] + 6);
    }
    const start = series.length ? ends[0] - ws[0] * fit : 4;
    const nudge = Core.clamp(4 - start, 0, Math.max(0, W - 4 - X1));
    const key = series.map((s, i) =>
        `<text x="${ends[i] + nudge}" y="${Y0 - 9}" font-size="${+(9.5 * fit).toFixed(2)}" font-weight="600"
               text-anchor="end" class="${s.cls}" fill="${s.colour}">${esc(s.san)}</text>`).join('');

    return `<svg class="an-band-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" role="img" tabindex="0"
                 aria-label="${esc(tr('an.chart_aria', 'How likely a human of each rating is to play each move'))}">
        <defs><linearGradient id="anBandFade" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" class="${lead ? lead.cls : 'an-ser an-s0'}" stop-color="${lead ? lead.colour : BAND_COLOURS[0]}" stop-opacity=".22"/>
            <stop offset="100%" class="${lead ? lead.cls : 'an-ser an-s0'}" stop-color="${lead ? lead.colour : BAND_COLOURS[0]}" stop-opacity="0"/>
        </linearGradient></defs>
        <text x="13" y="${(Y0 + Y1) / 2}" font-size="9.5" font-weight="600" class="an-axis-t" fill="#a84a3a" text-anchor="middle"
              transform="rotate(-90 13 ${(Y0 + Y1) / 2})">${esc(tr('an.axis_prob', 'Maia probability'))}</text>
        ${rows}${cols}${key}${area}${lines}
        <g class="an-band-cursor" style="display:none">
            <line y1="${Y0}" y2="${Y1}" stroke="currentColor" stroke-opacity=".45" stroke-width="1"/>
        </g>
        <rect class="an-hit" x="${X0}" y="${Y0}" width="${X1 - X0}" height="${Y1 - Y0}"/>
    </svg><div class="an-band-tip" aria-live="polite"></div>`;
}

// The readout follows the pointer: the band under it and every move's worth there. The keyboard gets
// the same readout: Tab onto the chart, then the arrows (Home, End) step the rating.
function wireBandsHover(host, steps, series, geo) {
    const svg = host.querySelector('.an-band-svg'), tip = host.querySelector('.an-band-tip');
    const hit = host.querySelector('.an-hit'), cursor = host.querySelector('.an-band-cursor');
    if (!svg || !tip || !hit) return;
    const {X0, X1, Y0, Y1} = geo;
    const xOf = bandX(steps, X0, X1);
    const yOf = (p) => Y1 - Core.clamp(p, 0, 1) * (Y1 - Y0);

    const last = steps.length - 1;
    const show = (i) => {
        host.__bandAt = i;                                                // where the arrow keys step from
        cursor.style.display = '';
        cursor.querySelector('line').setAttribute('x1', xOf(i));
        cursor.querySelector('line').setAttribute('x2', xOf(i));
        // the colour is a DOT: the palette's pale end is unreadable as text
        tip.innerHTML = `<h6>${esc(steps[i])}</h6>` + series.map(s =>
            `<div><span><i class="${s.cls}"></i>${esc(s.san)}</span>`
          + `<b>${numText(s.ys[i] * 100, 1)}%</b></div>`).join('');
        tip.classList.add('on');
        // kept inside the chart: past the middle it flips to the other side of the cursor
        const px = (xOf(i) - X0) / (X1 - X0);
        tip.style.left = px > 0.55 ? '' : `${(xOf(i) / svg.viewBox.baseVal.width) * 100}%`;
        tip.style.right = px > 0.55 ? `${100 - (xOf(i) / svg.viewBox.baseVal.width) * 100}%` : '';
        tip.style.top = `${(yOf(1) / svg.viewBox.baseVal.height) * 100}%`;
    };
    const hide = () => { tip.classList.remove('on'); cursor.style.display = 'none'; };
    hit.addEventListener('mousemove', (ev) => {
        const box = svg.getBoundingClientRect();
        const scale = box.width / svg.viewBox.baseVal.width;
        const ux = (ev.clientX - box.left) / scale;                       // pointer in SVG units
        // the nearest band: the bands are spaced by rating, so not every slot is the same width
        let near = 0;
        for (let i = 1; i <= last; i++) if (Math.abs(xOf(i) - ux) < Math.abs(xOf(near) - ux)) near = i;
        show(near);
    });
    hit.addEventListener('mouseleave', hide);
    svg.addEventListener('focus', () => show(Core.clamp(host.__bandAt ?? 0, 0, last)));
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', (e) => {
        const from = Core.clamp(host.__bandAt ?? 0, 0, last);
        const to = {ArrowLeft: from - 1, ArrowRight: from + 1, Home: 0, End: last}[e.key];
        if (to === undefined) return;
        // stopped here: the page's own arrow keys step through the game, and must not while the chart has focus
        e.preventDefault();
        e.stopPropagation();
        show(Core.clamp(to, 0, last));
    });
}

// Draws at the host's width. A resize redraws the chart on screen (__bands): scaled instead, a
// window widened after the draw brought the oversized text back.
function drawBands(host, steps, series) {
    // NO LINE TO DRAW (mate, stalemate, or every band's analyse failed): the bare grid with its axes and
    // rating range read as a chart still loading, beside a human column that already said Checkmate
    if (!series.length) {
        host.innerHTML = `<div class="an-note">${esc(tr('an.bands_none', 'No human moves to show here.'))}</div>`;
        return;
    }
    const geo = bandGeo(host.clientWidth, series.map(s => s.san));
    // a redraw replaces the focused chart: the keyboard keeps its place on it (show() reads __bandAt)
    const focused = host.contains?.(globalThis.document?.activeElement);
    host.innerHTML = bandsChart(steps, series, geo);
    wireBandsHover(host, steps, series, geo);
    if (focused) host.querySelector('.an-band-svg')?.focus();
    host.__bandW = geo.W;
    host.__bands = [steps, series];
    if (!host.__bandRO && typeof ResizeObserver === 'function') {
        host.__bandRO = new ResizeObserver(() => {
            if (host.querySelector('.an-band-svg') && bandGeo(host.clientWidth).W !== host.__bandW) drawBands(host, ...host.__bands);
        });
        host.__bandRO.observe(host);
    }
}

export {BAND_COLOURS, drawBands, bandsChart, bandGeo};
