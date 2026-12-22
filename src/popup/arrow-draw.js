// Drawing a move as an arrow on the panel board: colour and opacity, the piece glyph at the tail, the rank
// badge and eval label at the head, and whose point of view the label takes. Split out of popup.js, which
// calls this with its `popup` object (the panel state it reads, live) and takes what it returns.
self.MephistoParts.arrowDraw = function (popup) {

const {our_side, pawns_text, IS_CONTENT_SCRIPT, arrow_badge_ink} = popup;

// See the config note: values under 1 are the pre-3.1.229 fraction, everything else is a percentage.
function read_arrow_opacity() {
    const raw = JSON.parse(MephistoConfig.get('arrow_opacity'));
    if (!Number.isFinite(raw) || raw <= 0) return 75;
    // < 1, not <= 1: the slider's stop 1 (1%) must not read as the old fraction 1.0, full strength
    return Math.max(1, Math.min(100, raw < 1 ? Math.round(raw * 100) : Math.round(raw)));
}

function arrow_alpha(base) {
    const pct = Number(popup.config.arrow_opacity);
    const frac = (Number.isFinite(pct) ? pct : 75) / 100;
    // Arrow Opacity scaled against this overlay's baseline, so 75 leaves every arrow as it was; floored
    // so the slider's bottom end cannot render an invisible arrow
    return Math.max(0.05, Math.min(1, base * (frac / 0.75))).toFixed(3);
}

// Arrow Evals From: 'white', 'mine' (the side you play) or 'mover' (whoever plays the arrow). One switch
// for the engine's arrows and yours, so a +1.2 never means different sides on two arrows. The list is
// inline: the config is read at boot, above this line, while a const would be in its dead zone.
function arrow_eval_side_of(v) { return ['white', 'mine', 'mover'].includes(v) ? v : 'white'; }
function arrow_pov_sign(stm) {
    const side = popup.config.arrow_eval_side;
    if (side === 'mine') return our_side() === 'black' ? -1 : 1;
    if (side === 'mover') return stm === 'b' ? -1 : 1;
    return 1;
}
// a White's-view {cp}|{mate} -> the same in the chosen view
function arrow_pov(white, stm) {
    if (!white) return white;
    const s = arrow_pov_sign(stm);
    return white.mate != null ? {mate: s * white.mate} : {cp: s * white.cp};
}

// An arrow's eval from the Arrow Evals From side; mate is #N (#3 for the side named, #-3 against it),
// as a mate is not a number of pawns.
function arrow_label(line) {
    // a human model's lines share one position eval, so its label is the move's probability, shown
    // under either numbering toggle; both off is a bare arrow
    if (line?.maiaprob != null) {
        if (!popup.config.arrow_rank && !popup.config.arrow_labels) return '';
        // maiaprob is in 1/10000: under 0.5% it rounded to '0%', which reads as 'never played'
        return line.maiaprob > 0 && line.maiaprob < 50 ? '<1%' : `${Math.round(line.maiaprob / 100)}%`;
    }
    if (!line || !popup.config.arrow_labels) return '';
    // line.score / line.mate are already White-relative (on_engine_response flips once); no flip by `turn`
    // here, and no Math.abs: a mate for you and against you must differ
    const sign = arrow_pov_sign(popup.turn);
    if (Number.isFinite(line.mate) && line.mate !== 0) return `#${sign * line.mate}`;
    if (!Number.isFinite(line.score)) return '';
    return pawns_text(sign * line.score);
}

// In the page a root-relative path resolves against the SITE (a request to chess.com or lichess for a
// file only we have), so arrows use the inlined data: URIs or no image; the toolbar popup is our own page.
function arrow_piece_src(id) {
    if (popup.PANEL_ASSETS?.pieces?.[id]) return popup.PANEL_ASSETS.pieces[id];
    if (IS_CONTENT_SCRIPT) return '';
    const [pieceSet, ext] = popup.config.pieces.split('.');
    return `/res/chesspieces/${pieceSet}/${id}.${ext}`;
}

// The side making THAT move: `turn` is right only for even plies; the threat, the human reply and odd
// plies are the opponent's (a white queen on d1 for Black's d2d1q).
function arrow_side(ply = 0) {
    if (ply % 2 === 0 || !popup.turn) return popup.turn;
    return popup.turn === 'w' ? 'b' : 'w';
}

function draw_move(move, color, overlay, stroke_width = 0.225, rank = 0, label = '', side = popup.turn, slot = 0) {
    if (!move || move === '(none)') {
        overlay.lastElementChild?.remove();
        return; // hide overlay on win/loss
    }
    if (stroke_width === 0) return; // a caller asking for no arrow gets none; strokeFunc's floor is MIN_STROKE

    function get_coord(square) {
        const x = square[0].charCodeAt(0) - 'a'.charCodeAt(0) + 1;
        const y = parseInt(square[1]);
        return (popup.board.orientation() === 'white') ? {x, y} : {x: 9 - x, y: 9 - y};
    }

    if (move.includes('@')) {
        const coord = get_coord(move.substring(2, 4));
        const x = 0.5 + (coord.x - 1);
        const y = 8 - (0.5 + (coord.y - 1));
        const imgX = 43 * (coord.x - 1);
        const imgY = 43 * (8 - coord.y);

        const MAX_STROKE = 0.25;
        stroke_width = 0.1 * stroke_width / MAX_STROKE;
        const stroke_diff = (MAX_STROKE - stroke_width) / 10;

        const pieceIdentifier = side + move[0];
        const piecePath = arrow_piece_src(pieceIdentifier);
        overlay.insertAdjacentHTML('beforeend', `
            ${piecePath ? `<img style='position: absolute; z-index: -1; left: ${imgX}px; top: ${imgY}px; opacity: 0.4;' width='43px'
                height='43px' src='${piecePath}' alt='${pieceIdentifier}'>` : ''}
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='344px' height='344px' viewBox='0, 0, 8, 8'>
                <circle cx='${x}' cy='${y}' r='${0.45 + stroke_diff}' fill='transparent' opacity='0.4' stroke='${color}' stroke-width='${stroke_width}' />
                ${arrow_badge_svg(x, y, color, rank, label, slot)}
            </svg>
        `);
    } else {
        const from = get_coord(move.substring(0, 2)), to = get_coord(move.substring(2, 4));
        const x0 = 0.5 + (from.x - 1);
        const y0 = 8 - (0.5 + (from.y - 1));
        const x1 = 0.5 + (to.x - 1);
        const y1 = 8 - (0.5 + (to.y - 1));

        const dx = x1 - x0;
        const dy = y1 - y0;
        const d = Math.sqrt(dx * dx + dy * dy);
        const ax0 = x0 + 0.1 * (dx / d);
        const ay0 = y0 + 0.1 * (dy / d);
        const ax1 = x1 - 0.4 * (dx / d);
        const ay1 = y1 - 0.4 * (dy / d);

        const marker_id = color.replace(/[ ,()]/g, '-');
        overlay.insertAdjacentHTML('beforeend', `
            <svg style='position: absolute; z-index: -1; left: 0; top: 0;' width='344px' height='344px' viewBox='0, 0, 8, 8'>
                <defs>
                    <marker id='arrow-${marker_id}' markerWidth='13' markerHeight='13' refX='1' refY='7' orient='auto'>
                        <path d='M1,5.75 L3,7 L1,8.25' fill='${color}' />
                    </marker>
                </defs>
                <line x1='${ax0}' y1='${ay0}' x2='${ax1}' y2='${ay1}' stroke='${color}' fill='${color}' opacity='${arrow_alpha(0.4)}'
                    stroke-width='${stroke_width}' marker-end='url(#arrow-${marker_id})'/>
                ${arrow_badge_svg(x1, y1, color, rank, label, slot, dy < 0)}
            </svg>
        `);

        if (move.length === 5) {
            const imgX = 43 * (to.x - 1);
            const imgY = 43 * (8 - to.y);
            const pieceIdentifier = side + move[4].toUpperCase();   // 'q' -> wQ, the file / asset name
            const piecePath = arrow_piece_src(pieceIdentifier);
            if (piecePath) overlay.insertAdjacentHTML('beforeend', `
                <img style='position: absolute; z-index: -1; left: ${imgX}px; top: ${imgY}px; opacity: 0.4;' width='43px'
                    height='43px' src='${piecePath}' alt='${pieceIdentifier}'>
            `);
        }
    }
}

// Rank badge and eval at the arrow's head, in board units (viewBox 0..8) so it scales with the board.
// The badge sits above the head and the label below it; `from_below` (the shaft climbs into the head
// square, every forward move of the side at the bottom) mirrors the two, because a label below was
// drawn on its own shaft: blue '70%' on the blue e2-e4 line. The label is a pill in the arrow colour
// with black or white text (arrow_badge_ink), as the badge is: arrow-coloured text with a thin outline
// read about 1.9:1 on a dark square.
// The pill is 0.28 tall at 0.36 from the centre, so a mirrored label and the one of the square next to
// it (or a badge and the label of the square above) only touch.
// `slot` k > 0 is the k-th labelled arrow on the same target: its badge moves sideways towards the
// board's centre and its label stacks on its side of the head (on the badge's side, past the badge,
// where that leaves the board).
function arrow_badge_svg(x1, y1, color, rank, label, slot = 0, from_below = false) {
    if (!rank && !label) return '';
    const parts = [];
    const side = from_below ? -1 : 1;   // +1: badge above the head, label below
    const PILL_H = 0.28, STEP = 0.3;   // a step taller than the pill, so stacked labels never touch
    const bx = x1 + (x1 < 4 ? 1 : -1) * 0.38 * slot;
    const by = y1 - side * 0.34;
    let ly = y1 + side * (0.36 + STEP * slot);
    if (slot && (ly - PILL_H / 2 < 0 || ly + PILL_H / 2 > 8)) ly = y1 - side * (0.66 + STEP * (slot - 1));
    ly = Math.min(8 - PILL_H / 2, Math.max(PILL_H / 2, ly));   // the edge rank's label stays on the board
    const ink = arrow_badge_ink(color);
    if (rank) {
        parts.push(`<circle cx='${bx}' cy='${by}' r='0.17' fill='${color}' opacity='0.92'/>` +
            `<text x='${bx}' y='${by}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.24' font-weight='700' fill='${ink}'>${rank}</text>`);
    }
    if (label) {
        const text = String(label);
        // escaped, not stripped: the label is interpolated into markup, and a Maia '<1%' must keep its '<'
        const safe = text.replace(/[<>&]/g, (c) => ({'<': '&lt;', '>': '&gt;', '&': '&amp;'})[c]);
        const w = 0.12 + 0.16 * text.length;   // ~0.6 em a character at 0.26 bold, plus a margin
        parts.push(`<rect x='${x1 - w / 2}' y='${ly - PILL_H / 2}' width='${w}' height='${PILL_H}' rx='${PILL_H / 2}'` +
            ` fill='${color}' opacity='0.92'/>` +
            `<text x='${x1}' y='${ly}' text-anchor='middle' dominant-baseline='central'` +
            ` font-size='0.26' font-weight='700' fill='${ink}'>${safe}</text>`);
    }
    return parts.join('');
}

// replaceChildren, not a remove-elements loop, which left template whitespace as text nodes: measured
// 4.9 ms of arrow drawing per search fresh, 584 ms after 500 searches; flat ~2 ms with this.
function clear_annotations() {
    popup.PANEL_ROOT.getElementById('move-annotations').replaceChildren();
    popup.PANEL_ROOT.getElementById('response-annotations').replaceChildren();
    popup.PANEL_ROOT.getElementById('net-annotations')?.replaceChildren();
}

return {read_arrow_opacity, arrow_eval_side_of, arrow_pov_sign, arrow_pov, arrow_label, arrow_side, draw_move,
    clear_annotations};
};
