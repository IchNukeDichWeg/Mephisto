// Game Review: the strength estimate - the sweep over the human model's ratings, the arithmetic on it, and its cards.
import {tr, cfg, esc, phaseLabel, playerName, moveLabel, uciToSan} from "./review-util.js";

const Core = self.MephistoReviewCore;
const {MAIA_BANDS, makeEngine, takesRating, ratingSteps, ratingFor, humanLabel} = self.MephistoEngines;

// ---- strength estimate ------------------------------------------------------------------------
// Which rating best explains this game: a maximum-likelihood fit of the human model's move
// probabilities. Maia costs one forward pass whatever MultiPV is, so the bill is bands x positions.
// Not a fair-play measure: engine help reads as STRONGER.

const STRENGTH_MULTIPV = 64;   // every legal move, near enough; one forward pass either way

// A model with a rating dial sweeps itself; anything else (Elite Leela) sweeps Maia 1's bands.
function strengthModel(kind) { return takesRating(kind) ? kind : 'maia'; }

// The human card's sentence: the model that ran, with a rating only where the model has one.
function humanJudgedBy(kind, band) {
    const rated = kind === 'maia' || takesRating(kind);
    return `Judged against ${humanLabel(kind) || 'the human model'}${rated ? ` at ${band}` : ''}. This says nothing`
        + ` about whether a move was GOOD: it is how expected the move was from `
        + (rated ? 'a human at that rating.' : 'the human games it learned from.');
}

function strengthBands(kind) {
    // Maia 3 walks its dial in 100s (21 bands): the resolution people read the estimate at.
    return takesRating(kind) ? ratingSteps(kind) : MAIA_BANDS.slice();
}

// Book and forced moves are played the same by everyone: no strength signal.
function strengthUsable(m) { return !m.isBook && !m.onlyMove && m.uci; }
const STRENGTH_MIN_MOVES = 6;   // fewer usable decisions say nothing at all

// The human model the strength sweep will ask, or null when no sweep runs for this rig.
function strengthKind(rig) {
    // classifier mode has no human pass; this reads the setting, so it would start a Maia of its own
    if (rig?.forClassifier) return null;
    // Maia knows one game: no strength estimate for any other rules
    if ((rig?.opts?.variant || 'chess') !== 'chess') return null;
    // the model the RUN started: a dial move mid-run would send SelfElo to a borrowed Maia 1
    const kind = rig?.opts?.humanKind ?? cfg('rv_human');
    // the run's own switch too: toggled mid-run, the sweep the bar planned for would vanish or appear
    return ((rig?.opts?.strength ?? cfg('rv_strength')) && kind) ? kind : null;
}

// `early` is the sweep runReview started beside the engine pass: {picks, rec: a promise of its records}.
async function strengthPass(positions, moves, prog, rig, early = null) {
    const kind = strengthKind(rig);
    if (!kind) return null;
    const usable = moves.filter(m => strengthUsable(m));
    if (usable.length < STRENGTH_MIN_MOVES) return null;
    const bands = strengthBands(kind);
    prog.plan(bands.length * usable.length);   // so the bar keeps climbing instead of restarting
    // One record per usable move; every read-out below is arithmetic over it, no second pass.
    let rec = early ? await early.rec : [];
    // assemble() sets no flags on a move whose position came back unscored, so a book or forced one is usable
    // after all: the early sweep, which knew better, did not ask it.
    const left = early ? usable.filter(m => !early.picks.includes(m)) : usable;
    if (rec && left.length) {
        const more = await strengthSweep(positions, left, bands, prog, rig);
        rec = more && [...rec, ...more].sort((a, b) => a.ply - b.ply);
    }
    if (!rec) return null;

    const phases = Core.gamePhases(positions.map(p => p.fen));
    const w = strengthForSide(rec, 'w', bands, phases);
    const b = strengthForSide(rec, 'b', bands, phases);
    if (!w && !b) return null;
    // moves and bands ride along so any two ratings can be compared without the engine
    return {kind: strengthModel(kind), asked: kind, bands: bands.map(Number), phases, moves: rec, w, b};
}

// Every one of `usable` asked at every band: one record per move, or null when it was stopped or an engine
// failed. `prog.engine` is the engine at work, for a caller that has to end the sweep (`prog.dead`).
async function strengthSweep(positions, usable, bands, prog, rig) {
    const kind = strengthKind(rig);
    const rec = usable.map(m => ({
        ply: m.ply, color: m.color === 'w' ? 'w' : 'b', san: m.san, uci: m.uci,
        prob: {}, top: {}, rank: {},   // per band: played-move prob; its own {uci, prob}; played move's rank (null if unlisted)
    }));
    let shared = null;
    let borrowed = false;
    const sweepOpts = (maiaLevel) => ({variant: 'chess', multipv: STRENGTH_MULTIPV, maiaLevel,
                                       limitKind: 'depth', limitValue: 1, threads: 1, hash: 16});
    try {
        if (takesRating(kind)) {
            // Borrow the human pass's engine (finished by now) and sweep its dial: no second net load, which
            // was most of the wait and all of the extra memory.
            if (rig?.human) {
                shared = prog.engine = rig.human;
                borrowed = true;
                shared.send(`setoption name MultiPV value ${STRENGTH_MULTIPV}`);
            } else {
                shared = prog.engine = makeEngine(kind, sweepOpts(bands[0]), 'review-strength');
                await shared.start();
            }
        }
        for (const band of bands) {
            if (cancel || prog.dead) { prog.stopped = true; return null; }
            let e = shared;
            if (!e) {
                e = prog.engine = makeEngine('maia', sweepOpts(band), `review-strength-${band}`);
                // a failed start disposes here, or its 15 s lease ping outlives the run
                try { await e.start(); } catch (err) { try { e.dispose(); } catch (e2) { /* */ } throw err; }
            } else {
                e.send(`setoption name SelfElo value ${band}`);   // NOT UCI_Elo -- see maia3.js
                e.send(`setoption name OppoElo value ${band}`);
            }
            for (let k = 0; k < usable.length; k++) {
                if (cancel || prog.dead) { if (!shared) e.dispose?.(); prog.stopped = true; return null; }
                const m = usable[k];
                prog.tick(tr('rv.p_rating', 'rating {band}: move {i} of {n}', {band, i: k + 1, n: usable.length}));
                // The first failure ends the sweep: an analyse rejects only after its full silence timeout (30 s,
                // 180 s at a depth budget), which would be paid per band per move.
                let lines;
                try { lines = (await e.analyse(positions[m.ply].fen, positions[m.ply].turn)).lines || []; }
                catch (err) { if (!shared) { try { e.dispose?.(); } catch (e2) { /* */ } } throw err; }
                rec[k].prob[band] = lines.find(l => l.pv?.[0] === m.uci)?.prob ?? 0;
                const top = lines.reduce((a, l) => ((l.prob ?? 0) > (a?.prob ?? -1) ? l : a), null);
                rec[k].top[band] = top?.pv?.[0] ? {uci: top.pv[0], prob: top.prob ?? 0} : null;
                // MultiPV 64 = every legal move, so this rank is exact
                const at = lines.slice().sort((a, b) => (b.prob ?? 0) - (a.prob ?? 0)).findIndex(l => l.pv?.[0] === m.uci);
                rec[k].rank[band] = at >= 0 ? at + 1 : null;
            }
            if (!shared) e.dispose?.();
        }
    } catch (e) {
        return null;   // the estimate is an extra; it never costs the report
    } finally {
        if (borrowed && !prog.dead) {   // a dead one is disposed: nothing to hand back
            // hand the engine back as the human pass runs it: a batch reuses the rig
            shared.send('setoption name MultiPV value 5');
            // the run's own rating, not the dial now
            const back = rig?.opts?.humanLevel ?? ratingFor(cfg('rv_human'), cfg('rv_maia3_elo'));
            shared.send(`setoption name SelfElo value ${back}`);
            shared.send(`setoption name OppoElo value ${back}`);
        } else if (!borrowed) { shared?.dispose?.(); }
    }
    return rec;
}

// A maximum-likelihood rating over a SET of decisions: the band least surprised by the played moves.
function strengthEstimateOver(records, bands) {
    if (!records.length) return null;
    // floored, not -Infinity: "essentially never plays that" is information, not a disqualification
    const curve = bands.map(band => {
        let ll = 0;
        for (const r of records) ll += Math.log(Math.max(r.prob[band] ?? 0, 1e-6));
        return {band: +band, ll};
    });
    // Top-move match per band, from data already recorded. Likelihood uses the whole distribution,
    // match only the top move; they can disagree.
    const n = records.length;
    for (const r of curve) {
        const hits = (k) => records.filter(rec => rec.rank?.[r.band] != null && rec.rank[r.band] <= k).length;
        r.hit = hits(1);  r.match = r.hit / n;     // the band played the same move
        r.hit2 = hits(2); r.match2 = r.hit2 / n;   // ...or had it second
        r.hit3 = hits(3); r.match3 = r.hit3 / n;   // ...or third
    }
    const best = curve.reduce((a, c) => (c.ll > a.ll ? c : a));
    // within 2 log-likelihood units of the peak: the standard support interval
    const near = curve.filter(r => best.ll - r.ll <= 2).map(r => r.band);
    // the three closest bands by top-1, top-2 and top-3 match; ties break toward the better likelihood
    const rank = (key) => curve.slice().sort((a, b) => (b[key] - a[key]) || (b.ll - a.ll)).slice(0, 3);
    const top3 = rank('match');
    return {best: best.band, n: records.length, low: Math.min(...near), high: Math.max(...near),
            curve, top3, top3in2: rank('match2'), top3in3: rank('match3'),
            bestMatch: top3[0]?.band ?? best.band};
}

function strengthForSide(rec, side, bands, phases) {
    const mine = rec.filter(r => r.color === side);
    if (mine.length < 3) return null;
    const overall = strengthEstimateOver(mine, bands);
    if (!overall) return null;

    // (1) The same estimate per phase ("opens like 1800, finishes like 1300"); too few choices = null.
    const phase = {};
    for (const key of ['opening', 'middlegame', 'endgame']) {
        const set = mine.filter(r => Core.phaseOf(r.ply, phases) === key);
        phase[key] = set.length >= 3 ? strengthEstimateOver(set, bands) : null;
    }

    // (2) The evidence: the moves with the largest log P(move | winner) - log P(move | rival), the
    //     ones that moved the estimate past the nearest rival.
    const winner = overall.best;
    const others = overall.curve.filter(r => r.band !== winner);
    const rival = others.length ? others.reduce((a, c) => (c.ll > a.ll ? c : a)).band : winner;
    const evidence = mine.map(r => {
        const pW = r.prob[winner] ?? 0, pR = r.prob[rival] ?? 0;
        return {ply: r.ply, color: r.color, san: r.san, uci: r.uci,
                contrib: Math.log(Math.max(pW, 1e-6)) - Math.log(Math.max(pR, 1e-6)),
                pWin: pW, pRival: pR, top: r.top[winner]};
    }).filter(e => e.contrib > 0.05).sort((a, b) => b.contrib - a.contrib).slice(0, 6);

    return {...overall, phases: phase, winner, rival, evidence};
}

// The best-fitting rating with its support interval as the headline's equal: a peak alone claims
// a precision twenty-odd moves do not carry.
function renderStrength() {
    const sec = $('rv-strength');
    if (!sec) return;
    const st = report?.strength;
    const on = !!(st && (st.w || st.b));
    sec.classList.toggle('hidden', !on);
    if (!on) return;

    const model = humanLabel(st.kind);
    const swapped = st.asked && st.asked !== st.kind
        ? `${esc(humanLabel(st.asked))} has no rating dial, so this estimate uses ${esc(model)}. ` : '';
    $('rv_strength_note').innerHTML = swapped
      + `Each rating the ${esc(model)} model has was asked what it would play in every position where there `
      + `was a real choice - book moves and forced moves are left out, because everyone plays those the same `
      + `way. The rating shown is the one that was least surprised by what actually happened. `
      + `<b>This is a strength estimate, not a fair-play measurement</b>: a player using an engine reads as `
      + `STRONGER here, not as suspicious, and one game is a small sample however it is counted.`;

    const card = (color, s) => {
        if (!s) return '';
        const spread = s.low === s.high ? `${s.low}` : `${s.low}–${s.high}`;
        // the curve: a sharp peak and a flat line give the same headline
        const max = Math.max(...s.curve.map(r => r.ll));
        const min = Math.min(...s.curve.map(r => r.ll));
        const bars = s.curve.map(r => {
            const h = max === min ? 100 : Math.round(((r.ll - min) / (max - min)) * 100);
            // the per-move geometric mean, not the summed log-likelihood: "1500: -45.3" said nothing.
            // Same order as the bars (n is shared), and on the scale of the evidence rows below.
            const avg = Math.exp(r.ll / s.n) * 100;
            const title = tr('rv.str_bar_title', 'At {band}, a move played got {pct}% on average', {band: r.band, pct: avg.toFixed(avg < 10 ? 1 : 0)});
            return `<span class="rv-str-bar" title="${esc(title)}">`
                 + `<i style="height:${Math.max(3, h)}%"></i></span>`;
        }).join('');
        const ph = ['opening', 'middlegame', 'endgame']
            .filter(k => s.phases[k])
            .map(k => `<span><b>${esc(phaseLabel(k))}</b> ${s.phases[k].best}</span>`).join('');
        return `<div class="rv-card">
            <h3>${esc(playerName(color))}</h3>
            <div class="rv-big">${s.best}</div>
            <div class="rv-kv"><span>Ratings this game cannot tell apart</span><span>${spread}</span></div>
            <div class="rv-kv"><span>Decisions it is drawn from</span><span>${s.n}</span></div>
            ${[['top3', 'match', 'hit', 'played the same move'],
                ['top3in2', 'match2', 'hit2', 'had it in its top 2'],
                ['top3in3', 'match3', 'hit3', 'had it in its top 3']]
                .filter(([key]) => s[key]?.length)
                .map(([key, pct, cnt, what]) => `<div class="rv-str-top3">
                    <span class="rv-str-top3-h">Closest ratings &mdash; ${what}</span>${
                    s[key].map((r, i) => `<div class="rv-kv"><span>${i + 1}. ${r.band}</span>`
                        + `<span>${r[cnt]}/${s.n} &middot; ${(r[pct] * 100).toFixed(0)}%</span></div>`).join('')
                }</div>`).join('')}
            <div class="rv-str-curve">${bars}</div>
            <div class="rv-sub">${st.bands[0]} to ${st.bands[st.bands.length - 1]}, taller is a better fit</div>
            ${ph ? `<div class="rv-str-phase">${ph}</div>` : ''}
        </div>`;
    };
    $('rv_strength_cards').innerHTML = card('w', st.w) + card('b', st.b);

    // The rows rank by log ratio, so rare moves (0.4% vs 0.2%) lead the list: whole percents printed both
    // as "0%". Under 10% two significant digits keep the pair apart; under 0.01% it is "<0.01" (HTML-escaped).
    const pct = (p) => { const v = p * 100; return v >= 10 ? v.toFixed(0) : v < 0.01 ? '&lt;0.01' : String(Number(v.toPrecision(2))); };
    // the moves that pushed the winner past its nearest rival, so the estimate can be argued with
    const evidence = (color, s) => {
        if (!s || !s.evidence.length) return '';
        const rows = s.evidence.map(e => {
            const alt = e.top && e.top.uci !== e.uci
                ? ` <span class="rv-str-alt">${esc(s.winner)} would play ${esc(uciToSan(report.positions[e.ply].fen, e.top.uci))}</span>`
                : '';
            return `<li><a href="#" data-ply="${e.ply}">${esc(moveLabel(e))}</a> `
                 + `<span class="rv-str-pct">${s.winner}: ${pct(e.pWin)}%</span> `
                 + `<span class="rv-str-pct rv-str-dim">${s.rival}: ${pct(e.pRival)}%</span>`
                 + `${alt}</li>`;
        }).join('');
        return `<div class="rv-str-ev">
            <h3>${esc(playerName(color))} reads as ${s.best}, not ${s.rival} - because of these</h3>
            <ol>${rows}</ol></div>`;
    };
    $('rv_strength_evidence').innerHTML = evidence('w', st.w) + evidence('b', st.b);

    // compare two ratings: arithmetic over the stored sweep
    const opt = (sel) => st.bands.map(b => `<option value="${b}"${b === sel ? ' selected' : ''}>${b}</option>`).join('');
    const a0 = st.bands[0], b0 = st.bands[st.bands.length - 1];
    $('rv_strength_compare').innerHTML = `
        <h3>Compare two ratings</h3>
        <div class="rv-str-cmp-ctl">
            <select id="rv_cmp_a" class="browser-default" aria-label="${esc(tr('rv.cmp_first', 'First rating'))}">${opt(a0)}</select>
            <span>vs</span>
            <select id="rv_cmp_b" class="browser-default" aria-label="${esc(tr('rv.cmp_second', 'Second rating'))}">${opt(b0)}</select>
        </div>
        <div id="rv_cmp_out" class="rv-str-cmp-out"></div>`;
    const reRun = () => renderStrengthCompare(+$('rv_cmp_a').value, +$('rv_cmp_b').value);
    $('rv_cmp_a').addEventListener('change', reRun);
    $('rv_cmp_b').addEventListener('change', reRun);
    reRun();
}

// Two ratings side by side where they disagree most. No engine, so instant on every change.
function renderStrengthCompare(a, b) {
    const out = $('rv_cmp_out');
    const st = report?.strength;
    if (!out || !st) return;
    if (a === b) { out.innerHTML = `<p class="rv-sub">${esc(tr('rv.cmp_same', 'Pick two different ratings.'))}</p>`; return; }
    const pct = (t) => (t.prob * 100).toFixed(0);
    const known = st.moves.map(r => ({r, ta: r.top[a], tb: r.top[b]})).filter(x => x.ta && x.tb);
    // a row whose two cells would print the same says nothing. A different top move comes first (weighted
    // by confidence), then the gap on the played move
    const score = ({r, ta, tb}) => (ta.uci !== tb.uci ? 100 : 0) + ta.prob + tb.prob
        + Math.abs(Math.log(Math.max(r.prob[a] ?? 0, 1e-6)) - Math.log(Math.max(r.prob[b] ?? 0, 1e-6)));
    const rows = known.filter(({ta, tb}) => ta.uci !== tb.uci || pct(ta) !== pct(tb))
        .sort((x, y) => score(y) - score(x)).slice(0, 8);
    const pick = (fen, t) => `${esc(uciToSan(fen, t.uci))} <span class="rv-str-pct">${pct(t)}%</span>`;
    const body = rows.map(({r, ta, tb}) => {
        const fen = report.positions[r.ply].fen;
        return `<tr><td><a href="#" data-ply="${r.ply}">${esc(moveLabel(r))}</a></td>`
             + `<td>${pick(fen, ta)}</td><td>${pick(fen, tb)}</td></tr>`;
    }).join('');
    out.innerHTML = body
        ? `<table class="rv-str-cmp-tbl"><thead><tr><th>Position</th><th>${a} plays</th><th>${b} plays</th></tr></thead><tbody>${body}</tbody></table>`
        : `<p class="rv-sub">${esc(known.length ? tr('rv.cmp_alike', 'These two ratings played this game the same way.')
                                                : tr('rv.cmp_none', 'There is no data for one of these ratings.'))}</p>`;
}

export {STRENGTH_MIN_MOVES, strengthKind, strengthBands, strengthSweep, strengthPass, humanJudgedBy, renderStrength};
