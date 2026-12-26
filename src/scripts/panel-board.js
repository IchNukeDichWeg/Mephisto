// The board of the panel and the options pages. It works in a shadow root, which chessboard.js could not, and
// emits that library's class names (.board-b72b1, .square-55d63, ...), so its style sheet still fits.
// MephistoBoard(elOrId, {position, orientation, pieceTheme, pieceMap, showNotation, root, onMove,
// needsPromotion, legalTargets, onRender}); onMove returns false to reject.
(function () {
    const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
    const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR';

    function fenToObj(fen) {
        if (fen == null) return {};
        if (fen === 'start') fen = START;
        if (typeof fen === 'object') return fen;
        fen = String(fen).split(' ')[0];
        const obj = {};
        const rows = fen.split('/');
        for (let r = 0; r < 8 && r < rows.length; r++) {
            const rank = 8 - r;
            let file = 0;
            for (const ch of rows[r]) {
                if (ch >= '1' && ch <= '8') { file += +ch; }
                else { obj[FILES[file] + rank] = (ch === ch.toUpperCase() ? 'w' : 'b') + ch.toUpperCase(); file++; }
            }
        }
        return obj;
    }

    function MephistoBoard(elOrId, cfg) {
        cfg = cfg || {};
        const host = (typeof elOrId === 'string')
            ? (cfg.root || document).getElementById(elOrId)
            : elOrId;
        let orientation = cfg.orientation || 'white';
        let pos = fenToObj(cfg.position);
        const theme = cfg.pieceTheme || '';
        const pieceMap = cfg.pieceMap || null; // in-page panel: inlined data: URIs
        const showNotation = cfg.showNotation;
        const onMove = cfg.onMove || null; // onMove(from, to, promotion) -- promotion set only when asked
        const needsPromotion = cfg.needsPromotion || null; // (from,to) -> 'w'|'b'|null: ask before moving
        // (square) -> ['e4', ...]: the board holds no rules, so the panel supplies legal targets
        const legalTargets = cfg.legalTargets || null;
        // (pos, boardEl) after every render; `pos` is a new object only when the position changed
        const onRender = cfg.onRender || null;
        let selected = null;              // the square currently picked up, if any
        let targets = [];                  // legal destinations for `selected`, drawn as dots
        // the open underpromotion picker {from, to, colour, done}, redrawn by every render()
        let promo = null;
        // what the last render drew, for position(): the same position comes again with every push of the page
        let drawn = {};
        // the inlined map lacks any piece whose fetch failed: fall back to the theme path
        const pieceUrl = (p) => (pieceMap && pieceMap[p]) || (theme ? theme.replace('{piece}', p) : '');
        const deselect = () => { selected = null; targets = []; };

        // Click-to-move plus pointer-event drag: HTML5 drag events are unreliable in a closed shadow
        // root on an arbitrary page. elementFromPoint runs on the ROOT, or it returns the host.
        let dragFrom = null, dragX = 0, dragY = 0, dragGhost = null;
        // A dragged release still gets a click on its own square; set by the release, eaten by that
        // click (or cleared by the next press), so it cannot pick up a piece under the promotion picker.
        let swallowClick = false;
        // One drag at a time, owned by the pointer that pressed: a second finger mid-drag is ignored.
        // A press by the same pointer, or a PRIMARY one (a touch gets a new pointerId per contact),
        // means the old release was lost, so that stale drag is dropped.
        let dragPointer = null, dragEnd = null;

        function dragStart(ev, alg) {
            if (dragFrom && ev.pointerId !== dragPointer && !ev.isPrimary) return;
            if (dragEnd) dragEnd();
            swallowClick = false;
            if (!pos[alg] || ev.button !== 0) return; // only a real piece, only the left button
            dragFrom = alg; dragX = ev.clientX; dragY = ev.clientY; dragPointer = ev.pointerId;
            const selectedBefore = selected; // a press on a capture target is a click that may wobble
            // the pressed square's ON-SCREEN size: clientWidth ignores the in-page frame's transform: scale()
            const squarePx = ev.currentTarget?.getBoundingClientRect?.().width || 0;
            ev.preventDefault();
            const root = cfg.root || document;
            const move = (e) => {
                if (!dragFrom || e.pointerId !== dragPointer) return;
                if (!dragGhost && Math.hypot(e.clientX - dragX, e.clientY - dragY) > 4) {
                    dragGhost = document.createElement('img');
                    // src can be '' in-page; alt='' keeps the broken-image glyph away
                    dragGhost.alt = '';
                    dragGhost.src = pieceUrl(pos[dragFrom]);
                    dragGhost.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;opacity:0.85';
                    (root.body || root).appendChild(dragGhost);
                    // Sized and placed in screen px, as the squares and the pointer are. In-page the ghost sits
                    // outside the scaled frame (layout size, a 43 px piece over 34 px squares at the default 0.8
                    // scale); the toolbar popup's zoom 0.7 scaled its left/top too, so it trailed the pointer at
                    // 0.7x its position. Undo any inherited zoom, as the panel tooltip does.
                    const z = dragGhost.currentCSSZoom || 1;
                    if (z !== 1) dragGhost.style.zoom = String(1 / z);
                    const sz = squarePx || (host.clientWidth ? Math.floor(host.clientWidth / 8) : 40);
                    dragGhost.style.width = dragGhost.style.height = sz + 'px';
                }
                if (dragGhost) {
                    const sz = dragGhost.offsetWidth || 40;
                    dragGhost.style.left = (e.clientX - sz / 2) + 'px';
                    dragGhost.style.top = (e.clientY - sz / 2) + 'px';
                }
            };
            // A touch drag taken as a pan ends in pointercancel: put the piece back, submit nothing.
            // end() unhooks the drag and reports whether the piece was actually dragged.
            const end = () => {
                for (const [type, fn] of hooks) window.removeEventListener(type, fn, true);
                dragFrom = null; dragEnd = null;
                if (!dragGhost) return false;
                dragGhost.remove(); dragGhost = null;
                return true;
            };
            const cancel = (e) => { if (e.pointerId === dragPointer && end()) { deselect(); render(); } };
            const up = (e) => {
                if (e.pointerId !== dragPointer) return;
                const from = dragFrom;
                if (!end()) return; // barely moved -> it was a click; let the click handler run
                swallowClick = true;
                const el = (root.elementFromPoint ? root : document).elementFromPoint(e.clientX, e.clientY);
                const sqEl = el?.closest?.('.square-55d63');
                const to = sqEl && [...sqEl.classList].map(c => c.match(/^square-([a-h][1-8])$/))
                    .find(Boolean)?.[1];
                deselect();
                if (to && to !== from) { if (submitMove(from, to) === false) render(); }
                // released where pressed with another piece picked up: a wobbly click on a capture target
                else if (to && selectedBefore && selectedBefore !== from) {
                    if (submitMove(selectedBefore, from) === false) render();
                }
                else render();
            };
            const hooks = [['pointermove', move], ['pointerup', up], ['pointercancel', cancel]];
            for (const [type, fn] of hooks) window.addEventListener(type, fn, true);
            dragEnd = end;
        }

        // Underpromotion picker over the destination square; the caller decides whether a move promotes.
        function promptPromotion(from, to, colour, done) {
            const board = host.firstChild;
            const sqEl = host.querySelector(`.square-${to}`);
            if (!board || !sqEl) { promo = null; return done('q'); } // nowhere to put the picker -> queen, never a dead end
            promo = {from, to, colour, done};
            const sq = sqEl.offsetWidth || Math.floor((host.clientWidth || 350) / 8);
            const menu = document.createElement('div');
            const below = sqEl.offsetTop + sq * 4 <= board.offsetHeight; // hang down unless it would overflow
            menu.style.cssText = `position:absolute;left:${sqEl.offsetLeft}px;` +
                `top:${below ? sqEl.offsetTop : sqEl.offsetTop + sq - sq * 4}px;` +
                `width:${sq}px;z-index:60;background:#f0f0f0;` +
                'box-shadow:0 2px 8px rgba(0,0,0,0.45);border-radius:3px';
            for (const t of (below ? ['q','r','b','n'] : ['n','b','r','q'])) {
                const cell = document.createElement('div');
                cell.style.cssText = `width:${sq}px;height:${sq}px;cursor:pointer`;
                const url = pieceUrl(colour + t.toUpperCase());
                if (url) {
                    const im = document.createElement('img');
                    im.src = url; im.alt = '';
                    im.style.cssText = `width:${sq}px;height:${sq}px`;
                    cell.appendChild(im);
                } else { // no artwork available -> still selectable, just lettered
                    cell.textContent = t.toUpperCase();
                    cell.style.cssText += ';text-align:center;font:bold 18px sans-serif;color:#000';
                }
                cell.addEventListener('click', (e) => { e.stopPropagation(); close(); done(t); });
                menu.appendChild(cell);
            }
            const veil = document.createElement('div'); // click anywhere else = cancel
            veil.style.cssText = 'position:absolute;inset:0;z-index:59';
            veil.addEventListener('click', (e) => { e.stopPropagation(); close(); done(null); });
            function close() { promo = null; menu.remove(); veil.remove(); }
            board.appendChild(veil);
            board.appendChild(menu);
        }

        function submitMove(from, to) {
            const colour = needsPromotion?.(from, to);
            if (!colour) return onMove(from, to);
            promptPromotion(from, to, colour, (piece) => {
                // cancelled or rejected -> put the piece back
                if (!piece || onMove(from, to, piece) === false) render();
            });
            return true;
        }

        function squareClicked(alg) {
            if (!onMove) return;
            if (swallowClick) { swallowClick = false; return; }
            if (selected === alg) { deselect(); render(); return; }
            if (selected) {
                const from = selected;
                deselect();
                if (submitMove(from, alg) === false) render(); // rejected -> just drop the selection
                return;
            }
            if (!pos[alg]) return;   // nothing there to pick up
            selected = alg;
            // a piece with no legal moves still selects, so the click visibly landed
            try { targets = legalTargets ? (legalTargets(alg) || []) : []; } catch (e) { targets = []; }
            render();
        }

        function render() {
            if (!host) return;
            const size = host.clientWidth || 350;
            const sq = Math.floor(size / 8);
            const board = document.createElement('div');
            board.className = 'board-b72b1';
            board.style.width = (sq * 8) + 'px';
            board.style.height = (sq * 8) + 'px';
            const ranks = (orientation === 'white') ? [8, 7, 6, 5, 4, 3, 2, 1] : [1, 2, 3, 4, 5, 6, 7, 8];
            const files = (orientation === 'white') ? FILES : [...FILES].reverse();
            for (let ri = 0; ri < 8; ri++) {
                const row = document.createElement('div');
                row.style.cssText = 'clear:both';
                for (let fi = 0; fi < 8; fi++) {
                    const f = files[fi], rk = ranks[ri], alg = f + rk;
                    const light = (FILES.indexOf(f) + rk) % 2 === 0; // a1 dark, h1 light
                    const p = pos[alg];
                    const s = document.createElement('div');
                    s.className = `square-55d63 ${light ? 'white-1e1d7' : 'black-3c85d'} square-${alg}`;
                    s.style.cssText = `width:${sq}px;height:${sq}px;float:left;position:relative`;
                    if (onMove) {
                        s.style.cursor = 'pointer';
                        if (alg === selected) s.style.boxShadow = 'inset 0 0 0 3px rgba(20,184,166,0.9)';
                        else if (targets.includes(alg)) {
                            // a dot for an empty square, a ring for a capture
                            const dot = document.createElement('div');
                            dot.style.cssText = p
                                ? `position:absolute;inset:0;border-radius:50%;box-sizing:border-box;` +
                                  `border:${Math.max(3, Math.round(sq * 0.08))}px solid rgba(20,184,166,0.85);pointer-events:none`
                                : `position:absolute;left:50%;top:50%;width:${Math.round(sq * 0.28)}px;` +
                                  `height:${Math.round(sq * 0.28)}px;margin:-${Math.round(sq * 0.14)}px 0 0 ` +
                                  `-${Math.round(sq * 0.14)}px;border-radius:50%;` +
                                  `background:rgba(20,184,166,0.55);pointer-events:none`;
                            s.appendChild(dot);
                        }
                        s.addEventListener('click', () => squareClicked(alg));
                        s.addEventListener('pointerdown', (ev) => dragStart(ev, alg));
                        // a finger on a piece drags it instead of panning; empty squares still pan
                        if (p) s.style.touchAction = 'none';
                    }
                    const pUrl = p ? pieceUrl(p) : '';
                    if (p && pUrl) {
                        const img = document.createElement('img');
                        img.className = 'piece-417db';
                        img.alt = '';
                        img.src = pUrl;
                        img.style.cssText = `width:${sq}px;height:${sq}px`;
                        s.appendChild(img);
                    }
                    if (showNotation) {
                        if (fi === 0) { const n = document.createElement('div'); n.className = 'notation-322f9 numeric-fc462'; n.textContent = rk; s.appendChild(n); }
                        if (ri === 7) { const n = document.createElement('div'); n.className = 'notation-322f9 alpha-d2270'; n.textContent = f; s.appendChild(n); }
                    }
                    row.appendChild(s);
                }
                board.appendChild(row);
            }
            drawn = {pos, size, selected, promo};
            host.innerHTML = '';
            host.appendChild(board);
            if (onRender) { try { onRender(pos, board); } catch (e) { /* a decoration never breaks the board */ } }
            if (promo) promptPromotion(promo.from, promo.to, promo.colour, promo.done); // last, so it sits on top
        }

        render();
        // the first render can run before the injected <style> is laid out: re-render next frame
        requestAnimationFrame(() => render());
        return {
            position(arg) {
                if (arg === undefined) return {...pos};
                const next = fenToObj(arg);
                // A NEW placement drops the selection, the dots and an open picker (all made for the old
                // one); an identical one keeps them and the old object, so a memo on `pos` still hits.
                const key = (o) => Object.keys(o).sort().map(k => k + o[k]).join();
                if (key(next) !== key(pos)) { deselect(); promo = null; pos = next; }
                if (pos !== drawn.pos || selected !== drawn.selected || promo !== drawn.promo || (host?.clientWidth || 350) !== drawn.size) render();
            },
            orientation(o) { if (o === undefined) return orientation; orientation = o; render(); },
            resize() { render(); },
        };
    }

    self.MephistoBoard = MephistoBoard;

    // 14x14 four-player board, DISPLAY ONLY, kept separate so 4PC positions never reach the 8x8 path.
    // Pieces are text glyphs: the bundled piece sets have two colours and this needs four.
    const F4 = 'abcdefghijklmn'.split('');
    const SEAT_FILL = {r: '#d24b4b', b: '#4b7fd2', y: '#d9b036', g: '#43a35f'};
    const GLYPH = {K: '\u265A', Q: '\u265B', R: '\u265C', B: '\u265D', N: '\u265E', P: '\u265F'};
    // the cut 3x3 corners (FEN4 writes them as ordinary empty squares)
    const isCorner = (row, col) => (row < 3 || row > 10) && (col < 3 || col > 10);

    // Which board square each screen cell shows, per seat at the bottom (Red: row 0 = rank 14).
    const VIEW = {
        r: (r, c) => [c, 13 - r],            // [fileIndex, rankIndex] (rankIndex 0 == rank 1)
        y: (r, c) => [13 - c, r],
        b: (r, c) => [13 - r, 13 - c],
        g: (r, c) => [r, c],
    };

    function fen4ToObj(fen4) {
        const obj = {};
        if (!fen4) return obj;
        // the board is the LAST dash-separated field
        const rows = String(fen4).slice(String(fen4).lastIndexOf('-') + 1).split('/');
        for (let i = 0; i < rows.length && i < 14; i++) {
            const rank = 14 - i;                       // rank 14 is written first
            let file = 0;
            for (const cell of rows[i].split(',')) {
                if (/^\d+$/.test(cell)) { file += parseInt(cell, 10); continue; }   // a run of empties
                if (cell.length >= 2 && file < 14) obj[F4[file] + rank] = {seat: cell[0], type: cell[1]};
                file++;
            }
        }
        return obj;
    }

    function MephistoBoard4PC(elOrId, cfg) {
        cfg = cfg || {};
        const host = (typeof elOrId === 'string') ? (cfg.root || document).getElementById(elOrId) : elOrId;
        let pos = {}, seat = 'r';                      // `seat` is whoever sits at the BOTTOM
        let hl = [];   // [{from, to, color, width}] -- one per engine line, best first
        let last = null;                               // the FEN4 on screen, so a re-scrape is a no-op
        const SQ4 = /^([a-n](?:1[0-4]|[1-9]))([a-n](?:1[0-4]|[1-9]))/;

        function render() {
            if (!host) return;
            const sq = Math.max(8, Math.floor((host.clientWidth || 350) / 14));
            const board = document.createElement('div');
            board.className = 'board-b72b1';
            board.style.cssText = `width:${sq * 14}px;height:${sq * 14}px;position:relative`;
            const view = VIEW[seat] || VIEW.r;
            const centre = {};                         // algebraic -> pixel centre, for the arrow
            for (let r = 0; r < 14; r++) {
                const row = document.createElement('div');
                row.style.cssText = 'clear:both';
                for (let c = 0; c < 14; c++) {
                    const s = document.createElement('div');
                    s.style.cssText = `width:${sq}px;height:${sq}px;float:left;position:relative`;
                    const [fi, ri] = view(r, c);
                    if (isCorner(13 - ri, fi)) {       // outside the cross: no square at all
                        s.style.background = 'transparent';
                        row.appendChild(s);
                        continue;
                    }
                    const alg = F4[fi] + (ri + 1);
                    centre[alg] = {x: c * sq + sq / 2, y: r * sq + sq / 2};
                    const p = pos[alg];
                    s.style.background = (fi + ri) % 2 === 0 ? '#8f8f8f' : '#d9d9d9';
                    if (p && GLYPH[p.type]) {
                        const g = document.createElement('div');
                        g.textContent = GLYPH[p.type];
                        g.style.cssText = `position:absolute;inset:0;line-height:${sq}px;text-align:center;` +
                            `font-size:${Math.round(sq * 1.04)}px;color:${SEAT_FILL[p.seat] || '#888'};` +
                            `-webkit-text-stroke:${Math.max(1, Math.round(sq * 0.05))}px #1a1a1a;`;
                        s.appendChild(g);
                    }
                    row.appendChild(s);
                }
                board.appendChild(row);
            }
            // the engine lines as arrows, back to front so the best one sits on top
            const drawable = hl.map(h => ({h, a: centre[h.from], b: centre[h.to]}))
                               .filter(x => x.a && x.b);
            if (drawable.length) {
                const svgEl = (tag, attrs) => {
                    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
                    for (const k in attrs) el.setAttribute(k, attrs[k]);
                    return el;
                };
                const svg = svgEl('svg', {width: sq * 14, height: sq * 14});
                svg.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none';
                for (const {h, a, b: b2} of drawable.slice().reverse()) {
                    const ang = Math.atan2(b2.y - a.y, b2.x - a.x);
                    const head = Math.max(6, sq * 0.42);
                    // stop the shaft short of the head so the two do not overlap into a blob
                    const tx = b2.x - Math.cos(ang) * head, ty = b2.y - Math.sin(ang) * head;
                    const wing = (k) => `${b2.x - Math.cos(ang - k) * head},${b2.y - Math.sin(ang - k) * head}`;
                    svg.appendChild(svgEl('line', {x1: a.x, y1: a.y, x2: tx, y2: ty, stroke: h.color,
                        'stroke-width': Math.max(2, sq * h.width), 'stroke-linecap': 'round', opacity: '0.9'}));
                    svg.appendChild(svgEl('polygon', {points: `${b2.x},${b2.y} ${wing(0.5)} ${wing(-0.5)}`,
                        fill: h.color, opacity: '0.9'}));
                }
                board.appendChild(svg);
            }
            host.innerHTML = '';
            host.appendChild(board);
        }

        render();
        requestAnimationFrame(() => render());   // same settle as the 8x8 board: CSS may not be applied yet
        return {
            // only a CHANGED position clears the arrows: the fallback poll re-sends the same one every second
            position(fen4) {
                if (fen4 === last) return;
                last = fen4; pos = fen4ToObj(fen4); hl = []; render();
            },
            orientation(s) {
                const next = (s || 'r').toLowerCase();
                if (next === seat) return;
                seat = next; render();
            },
            // a move, or a list [{move, color, width}], one per engine line
            highlight(moves) {
                const list = Array.isArray(moves) ? moves : (moves ? [{move: moves}] : []);
                hl = list.map(x => {
                    const m = SQ4.exec((typeof x === 'string' ? x : x?.move) || '');
                    return m ? {from: m[1], to: m[2],
                                color: x?.color || '#14b8a6', width: x?.width || 0.2} : null;
                }).filter(Boolean);
                render();
            },
            resize() { render(); },
        };
    }

    self.MephistoBoard4PC = MephistoBoard4PC;

})();
