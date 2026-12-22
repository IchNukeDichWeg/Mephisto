// Logic checks: the options pages, config store and locales.
// Run alone with: node test/logic/settings.test.js
const {fs, vm, ROOT, eq, suiteSource, declSrc, panelFiles, panelSource} = require('./harness');

// ---- EVERY setting carries a hover description (user call 2026-08-15) ------------------------
// A setting whose control has no tooltip in its row fails here, so a new row cannot ship mute.
// The control is matched by its FULL suffix (_select/_input/_checkbox/_range/_picker) -- matching
// the bare id also hit wrapper divs like id="compute_time_row" and produced false alarms.
{
    // the predicate itself, so it can be proven to FAIL on a muted row (a scan that only ever
    // reports "all good" is worth nothing -- this is the RED half, run every time)
    const rowHasTip = (html, key) => {
        const ctl = new RegExp(`id="${key}_(?:select|input|checkbox|range|picker)"`).exec(html);
        if (!ctl) return null;
        const start = Math.max(...['<div class="set-row', '<div class="section',
                                   '<div class="input-field', '<div class="row']
            .map(tok => html.lastIndexOf(tok, ctl.index)));
        return /data-tooltip|info-tooltip/.test(html.slice(start < 0 ? 0 : start, ctl.index));
    };
    const WITH = '<div class="set-row"><div class="set-lbl"><span class="tooltipped" data-tooltip="x">L</span></div><input id="demo_checkbox">';
    const WITHOUT = '<div class="set-row"><div class="set-lbl"><span>L</span></div><input id="demo_checkbox">';
    const OLD_SHAPE = '<div class="section"><label><span class="tooltipped" data-tooltip="x">L</span><input id="demo_input">';
    if (rowHasTip(WITH, 'demo') === true && rowHasTip(WITHOUT, 'demo') === false
        && rowHasTip(OLD_SHAPE, 'demo') === true && rowHasTip(WITH, 'nosuch') === null)
        console.log('ok   the tooltip check itself passes a tipped row, FAILS a mute one, reads both markups');
    else { fails++; console.log('FAIL the tooltip check does not discriminate -- the scan below proves nothing'); }

    let checked = 0, mute = [];
    // the Analysis page has settings of its own now, and they are held to the same rule
    for (const [page, dir] of [['general', `${ROOT}/src/options/pages/settings/general/`],
                               ['appearance', `${ROOT}/src/options/pages/settings/appearance/`],
                               ['analysis', `${ROOT}/src/options/pages/analysis/`]]) {
        const html = fs.readFileSync(dir + page + '.html', 'utf8');
        const js = fs.readFileSync(dir + page + '.js', 'utf8');
        const keys = [...js.matchAll(/registerFormElement\('([a-z0-9_]+)'/g)].map(m => m[1]);
        for (const k of keys) {
            // The window is the control's own ROW: nearest enclosing container start -> control.
            // Two shapes exist: the .set-row grid on both trees, and an older Materialize
            // .section/label form the fork still carries for a couple of rows.
            const tip = rowHasTip(html, k);
            if (tip === null) continue;               // registered but not on this page: FormElement warns
            checked++;
            if (!tip) mute.push(page + '/' + k);
        }
    }
    if (checked >= 55 && !mute.length) console.log(`ok   every setting control (${checked}) has a hover description`);
    else { fails++; console.log(`FAIL settings without a tooltip (${checked} checked): ${mute.join(', ')}`); }
}

// ---- the Analysis page is registered and self-contained ---------------------------------------
{
    const html = fs.readFileSync(ROOT + '/src/options/options.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.html', 'utf8');
    const pins = [
        ['the nav offers Analysis', /id="analysis" href="#analysis"/.test(html)],
        ['the shared engine module is loaded before the pages', /util\/engines\.js/.test(html)],
        ['the page shows BOTH engines, not one', /an_human_lines/.test(ah) && /an_engine_lines/.test(ah)],
        // 3.1.255: ONE eval bar, with the number inside it, plus a win/draw/loss readout
        ['the eval bar shows its number, and wdl has a home', /an_evalfill/.test(ah) && /an_evallabel/.test(ah) && /an_wdl_line/.test(ah)],
        ['the rating bands have a home', /an_bands/.test(ah)],
        ['it reuses the shared drivers rather than copying them', /self\.MephistoEngines/.test(aj)],
        ['leaving the page disposes its engines', /location\.hash\.startsWith\('#analysis'\)/.test(aj)],
        // CONTRACT CHANGE 3.1.290: the budget has two units. Time keeps the 3.1.254 shape (page-side
        // stopwatch, last notch infinite); Depth caps the go command itself and stops there.
        ['the budget offers both units', /an_limit_kind_select/.test(ah) && /an_depth_range/.test(ah)],
        ['depth reaches the go command, not a stopwatch', /\{depth: wantDepth[,}]/.test(aj)],
    ];
    for (const [name, ok] of pins) {
        if (ok) console.log('ok   analysis page: ' + name);
        else { fails++; console.log('FAIL analysis page: ' + name); }
    }
    // Maia must be told how many lines to answer with, or the human column shows one move at 100%
    const eng = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    // MultiPV is sent outside (after) the non-Maia block, so every engine, Maia included, gets it
    const maiaMulti = /if \(!this\.isMaia\(\)\) \{\n(?:[^\n]*\n){0,4}?\s*\}\n(?:\s*\/\/[^\n]*\n)*\s*this\.send\(`setoption name MultiPV value \$\{this\.opts\.multipv\}`\);/.test(eng);
    if (maiaMulti) console.log('ok   the human model is told how many lines to answer with');
    else { fails++; console.log('FAIL Maia never receives MultiPV -- the human column will show one move'); }
}

// ---- every human model is offered wherever human models are offered --------------------------------
{
    console.log('\nhuman models:');
    const eng = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const rv = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    const an = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Maia-2 was wired everywhere EXCEPT the two dropdowns -- KNOWN_HUMAN already accepted it and the
    // offscreen adapter already took its ratings, so the only thing missing was being offerable.
    ok('the review page offers Maia 2', /<option value="maia2"[ >]/.test(rv));
    ok('...and so does the analysis page', /\['maia', 'maia2', 'maia3'\]\.map\(k => `<option value="\$\{k\}">/.test(an));
    for (const kind of ['maia', 'maia2', 'maia3']) {
        ok(`${kind} is a known human model`, new RegExp(`KNOWN_HUMAN = \\[[^\\]]*'${kind}'`).test(eng));
    }
    const ctx = {console};
    ctx.self = ctx;
    vm.createContext(ctx);
    vm.runInContext(['MAIA_RATING_KINDS', 'takesRating', 'ratingSteps', 'ratingFor', 'HUMAN_LABELS'].map(n => declSrc(eng, n)).join('\n'), ctx);
    // top-level `const` lives in the context's lexical scope, not on the global object -- read it by
    // evaluating the name, the same way premove_certified's accessors are read above
    const takesRating = vm.runInContext('takesRating', ctx);
    eq('Maia 1 ships bands, not a dial', takesRating('maia'), false);
    eq('Maia 2 takes a rating', takesRating('maia2'), true);
    eq('...and so does Maia 3', takesRating('maia3'), true);
    // Maia-2 buckets: <1100 is one bucket and >=2000 is another (offscreen/maia2.js eloBucket), so a
    // dial that offered 600 or 2600 would report a rating the net cannot actually tell apart.
    eq('Maia 2 is asked only where its buckets differ', [ctx.ratingSteps('maia2')[0], ctx.ratingSteps('maia2').at(-1), ctx.ratingSteps('maia2').length], ['1000', '2000', 11]);
    eq('Maia 3 is asked across its whole range', [ctx.ratingSteps('maia3')[0], ctx.ratingSteps('maia3').at(-1)], ['600', '2600']);
    eq('a stored rating is clamped to what the net can tell apart', ctx.ratingFor('maia2', 2600), '2000');
    eq('...and kept when it is in range', ctx.ratingFor('maia3', 1700), '1700');
    // The proxy that caused it: `kind === 'maia3'` meant "takes a rating" in ~20 places.
    const proxies = [...an.matchAll(/=== 'maia3'/g)].length
                  + [...fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8').matchAll(/=== 'maia3'/g)].length;
    ok('no page still spells "takes a rating" as "is Maia 3"', proxies === 0, proxies);
}
// A macro step starts UNCHOSEN (lead's fix after headless testing): it used to default to ORDER[0],
// "Play move (Manual Mode)", so a half-configured macro played a move. An empty step must be dropped
// by the sanitizer, so it can never fire.
{
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ok2 = (n, c) => { if (c) console.log('ok   ' + n); else { fails++; console.log('FAIL ' + n); } };
    ok2('new macro starts with an unchosen step', /macros\.push\(\{key: '', steps: \[''\]\}\)/.test(gj));
    ok2('"+ Step" adds an unchosen step', /m\.steps\.push\(''\)/.test(gj));
    ok2('no step defaults to ORDER[0] any more', !/steps: \[ORDER\[0\]\]|m\.steps\.push\(ORDER\[0\]\)/.test(gj));
    // same stubbed context the hotkey block above uses for the real config-store.js
    const sctx = {console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({}), set() {}, remove() {}}, onChanged: {addListener() {}}}}};
    sctx.self = sctx;
    vm.createContext(sctx);
    try {
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), sctx);
        const MC = sctx.MephistoConfig;
        MC.set('hotkey_macros', JSON.stringify([{key: 'j', steps: ['', 'eval_bar', '']}]));
        const got = MC.hotkeyMacros();
        ok2('sanitizer drops unchosen steps, keeps the chosen one', got.length === 1 && got[0].steps.length === 1 && got[0].steps[0] === 'eval_bar');
    } catch (e) { fails++; console.log('FAIL sanitizer check could not run: ' + String(e).slice(0, 80)); }
}

{
    // Settings Import vs the hotkey / macro editor: initHotkeys read `bindings` and `macros` once,
    // Import refreshed the form elements only, so the next rebind saved the pre-import objects back
    // over the import. The REAL initHotkeys + pullConfigValues run here against a stub DOM and store.
    console.log('\nhotkey editor after a settings import:');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const g0 = gj.indexOf('    initHotkeys() {'), g1 = gj.indexOf('    initUiMode() {');
    const el = () => ({kids: [], on: {}, className: '', textContent: '', set innerHTML(v) { this.kids = []; },
        classList: {add() {}}, value: '', dataset: {},
        appendChild(c) { this.kids.push(c); }, append(...c) { this.kids.push(...c); },
        addEventListener(t, f) { this.on[t] = f; }, add() {}});
    const store = {hotkeys: JSON.stringify({autoplay: 'a'}), hotkey_macros: JSON.stringify([{key: 'x', steps: ['autoplay']}])};
    const els = {};
    const hc = vm.createContext({store, keydown: [], queueMicrotask,
        Option: function () {},
        MephistoI18n: {t: (k, d) => d},
        MephistoConfig: {HOTKEY_LABELS: {}, HOTKEY_MACRO_MAX_STEPS: 8, HOTKEY_CUSTOM: ['custom_1', 'custom_2'],
            hotkeyCustom: () => JSON.parse(store.hotkey_custom || '[{"setting":""},{"setting":""}]'),
            get: (k) => store[k], set: (k, v) => { store[k] = v; }, remove: (k) => { delete store[k]; },
            hotkeys: () => JSON.parse(store.hotkeys || '{}'), hotkeyMacros: () => JSON.parse(store.hotkey_macros || '[]'),
            hotkeyString: (e) => e.key, hotkeyOwner: () => null,
            hotkeyPretty: (k, t, sep = '+') => k.split(/\+(?=.)/).map(p => p === ' ' ? t('key.space', 'Space') : (p.length === 1 ? p.toUpperCase() : p)).join(sep)},
        document: {getElementById: (id) => els[id] || (els[id] = el()), createElement: el,
                   addEventListener(t, f) { if (t === 'keydown') hc.keydown.push(f); }}});
    vm.runInContext('class Base { formElements = [{name: "background_play", desc: "Background Play:", type: "checkbox", default: false, elem: {}},'
                    + ' {name: "humanize_guards", desc: "Guards:", type: "checkbox", default: true, elem: {}},'
                    + ' {name: "move_time", desc: "Move Time:", type: "input", default: 400, elem: {}}]; pullConfigValues() {} }\n'
                    + 'class Page extends Base {\n' + gj.slice(g0, g1) + '}\n'
                    + 'var page = new Page(); page.initHotkeys();', hc);
    // Import: the file's hotkeys land in storage, then the page re-reads the form
    store.hotkeys = JSON.stringify({autoplay: 'z', copy_fen: 'q'});
    store.hotkey_macros = JSON.stringify([{key: 'y', steps: ['copy_fen']}]);
    vm.runInContext('page.pullConfigValues()', hc);
    // then rebind the first action (manual_play) to "m"
    els.hotkey_rows.kids[0].kids[1].on.click();
    hc.keydown[0]({key: 'm', preventDefault() {}, stopPropagation() {}});
    const saved = JSON.parse(store.hotkeys);
    const okH = g0 > 0 && g1 > g0 && saved.autoplay === 'z' && saved.copy_fen === 'q' && saved.manual_play === 'm'
        && JSON.parse(store.hotkey_macros)[0].key === 'y';
    if (!okH) fails++;
    console.log(`${okH ? 'ok  ' : 'FAIL'} a rebind after Import keeps the imported hotkeys and macros (got ${store.hotkeys})`);
    // the custom toggles: their rows carry a setting picker (last child) that saves {setting, label, key, def}
    const rows = els.hotkey_rows.kids;
    const pickers = rows.map(r => r.kids[2]).filter(Boolean);
    let okC = pickers.length === 2;
    if (okC) {
        pickers[1].value = 'humanize_guards'; pickers[1].on.change();
        const sv = JSON.parse(store.hotkey_custom || '[]');
        okC = sv[1] && sv[1].setting === 'humanize_guards' && sv[1].label === 'Guards' && sv[1].def === true && sv[0].setting === '';
        pickers[0].value = 'move_time'; pickers[0].on.change();     // not a checkbox setting: never offered, so it clears
        okC = okC && JSON.parse(store.hotkey_custom)[0].setting === '';
    }
    if (!okC) fails++;
    console.log(`${okC ? 'ok  ' : 'FAIL'} Custom 1/2 rows pick an on/off setting and save it with its label and default, never an input setting (got ${store.hotkey_custom})`);
}
{
    // FormElement.setValue on a select writes ONLY Materialize's own display input, never a neighbour
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/FormElement.js', 'utf8').replace(/^export /m, '');
    const mk = (wrapper) => {
        const neighbour = {value: '61'}, shown = {value: ''};
        const parent = {classList: {contains: (k) => wrapper && k === 'select-wrapper'},
                        querySelector: (q) => q === 'input.select-dropdown' ? (wrapper ? shown : null) : neighbour};
        const sel = {options: [{value: 'time', innerText: 'Time per move'}], value: '', parentElement: parent, dispatchEvent() {}};
        const c = vm.createContext({console, Event: class {}, document: {getElementById: () => sel}});
        vm.runInContext(src + '; var fe = new FormElement("an_limit_kind", "", "select", "time"); fe.setValue("time");', c);
        return {neighbour: neighbour.value, shown: shown.value};
    };
    const bare = mk(false), styled = mk(true);
    ok('a browser-default select leaves the slider beside it alone; a styled one shows its option text',
       bare.neighbour === '61' && styled.shown === 'Time per move' && styled.neighbour === '61', {bare, styled});
}
{
    const ok = (name, cond) => { if (cond) console.log('ok   ' + name); else { fails++; console.log('FAIL ' + name); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('Settings: the tablebase mini selects are browser-default, so Materialize does not draw a second dropdown over them',
       /id="tb_download_men" class="set-mini-select browser-default"/.test(gh) && /id="tb_download_kind" class="set-mini-select browser-default"/.test(gh));
}
{
    // 3.1.320: found by the fresh-install audit of the published zip
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const ids = (gh.match(/\bid="[^"]+"/g) || []), dup = ids.filter((v, i) => ids.indexOf(v) !== i);
    ok('Settings > General: no id appears twice (the page once shipped its last six sections two times)', dup.length === 0, dup.slice(0, 5));
    ok('Settings > General: each section heading appears once', (gh.match(/class="set-h"[^>]*>Puzzles</g) || gh.match(/>Puzzles<\/h3>/g) || []).length === 1);
    const psrc = panelSource();
    const fn = declSrc(psrc, 'request_remote_analysis');
    ok('the native analyse call declares everything it uses (nodes is a parameter; ourTurn is declared or absent)',
       /request_remote_analysis\(fen, time, moves = null, depth = null, nodes = null\)/.test(fn) && (!/\bourTurn\b/.test(fn) || /const ourTurn\b/.test(fn)));
    const css = fs.readFileSync(ROOT + '/src/popup/popup.css', 'utf8');
    ok('the panel palette is declared on :host too, so it exists inside the shadow root', /:root, :host \{\s*--mp-bg:/.test(css));
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('Humanize Guards: a settings row, registered ON by default, label and tip in all 14 locales',
       /id="humanize_guards_checkbox"/.test(gh) && /registerFormElement\('humanize_guards', 'Humanize Guards:', 'checkbox', true\)/.test(gj)
       && locs.length === 14 && locs.every(l => l['set.humanize_guards'] && l['set.tip.humanize_guards'])); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // ONE MAIA ENTRY: the one-time move of an old Maia-1 / Maia-2 selection onto the Play-like rating
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const migrate = async (stored) => {
        const writes = {};
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set: (o) => Object.assign(writes, o), remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        return {engine: c.MephistoConfig.get('engine'), elo: c.MephistoConfig.get('maia3_elo'), marked: c.MephistoConfig.get('__maia_merged')};
    };
    Promise.all([migrate({engine: '"maia"', maia_level: '"1300"'}), migrate({engine: '"maia2"', maia2_self_elo: '1700', maia3_elo: '1500'}),
                 migrate({engine: '"maia"', maia_level: '"1300"', __maia_merged: '1'}), migrate({engine: '"stockfish-19-nnue"'})]).then(([m1, m2, done, sf]) => {
        ok('an old Maia-1 pick becomes the Maia entry at its band; a Maia-2 pick keeps its own rating as the shared one; once only',
           m1.engine === '"maia3"' && m1.elo === '1300' && m2.engine === '"maia2"' && m2.elo === '1700'
           && done.engine === '"maia"' && sf.engine === '"stockfish-19-nnue"' && sf.marked === '1', {m1, m2, done, sf}); });
    // ERR LIKE YOUR RATING BECAME THE DEFAULT: a tuned move mix keeps it off, once, never over a choice made
    const mm = async (stored) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        return {match: c.MephistoConfig.get('humanize_match') ?? null, marked: c.MephistoConfig.get('__match_default')};
    };
    Promise.all([mm({}), mm({humanize_blunder: '3'}), mm({humanize_blunder: '3', humanize_match: 'true'}),
                 mm({humanize_top: '60', __match_default: '1'}), mm({humanize_cp_blunder: '500'})]).then(([fresh, tuned, chose, done, cpOnly]) => {
        ok('a tuned move mix keeps Err Like Your Rating off; a fresh install, a choice already made, a second run and tuned thresholds alone do not',
           fresh.match === null && fresh.marked === '1' && tuned.match === 'false' && chose.match === 'true'
           && done.match === null && cpOnly.match === null, {fresh, tuned, chose, done, cpOnly}); });
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    // the translation key is not what this pins
    const opts = (h) => (h.match(/<option value="maia[23]?"[^>]*>/g) || []).join(' ').replace(/ data-i18n="[^"]*"/g, '');
    ok('panel and settings list one pickable Maia entry; Maia-2 stays as a hidden option so a ticked box still shows its name',
       [ph, gh].every(h => opts(h) === '<option value="maia3"> <option value="maia2" hidden>'), [opts(ph), opts(gh)]);
    ok('...the panel has Play like, Use opponent\'s rating and the opponent box, and no Maia-1 level or Maia-2 your-Elo row',
       /id="qs_maia3_row"/.test(ph) && /id="qs_maia_opp_row"/.test(ph) && /id="qs_maia2_oppo_row"/.test(ph)
       && !/id="qs_maia_row"/.test(ph) && !/id="qs_maia2_row"/.test(ph));
    const psrc = panelSource();
    ok('Opponent\'s rating Same/Theirs switches the entry between Maia-3 and Maia-2 with an engine reload; Maia-2\'s own side is the Play-like rating',
       /const want = b\.dataset\.v === '1' \? 'maia2' : 'maia3';\s*if \(want === config\.engine\) return;\s*stop_current_engine\(\);[^\n]*\n\s*save_setting\('engine', want\);\s*panel_reload\(\);/.test(psrc)
       && /maia2_self_elo: stored\('maia3_elo'\) \|\| 1500,/.test(psrc));
    // the opponent's rating: read off the page only for Maia-2, rounded into the net's range
    const sent = [], saved = {}, c = vm.createContext({config: {engine: 'maia2', maia2_oppo_elo: 1500}, PANEL_ROOT: null, last_eval: {fen: 'x'},
        MephistoConfig: {set: (k, v) => { saved[k] = v; }}, send_engine_uci: (l) => sent.push(l), abandon_search() {}, push_config() {},
        maia2_oppo_from_page: false, show_maia2_oppo_source() {}});
    vm.runInContext(declSrc(psrc, 'set_maia2_oppo'), c);
    vm.runInContext('set_maia2_oppo(1523)', c); vm.runInContext('set_maia2_oppo(1510)', c); vm.runInContext('set_maia2_oppo(3200)', c);
    ok('the opponent rating is rounded to 50 and clamped to 600-2800, and an unchanged one sends nothing',
       JSON.stringify(sent) === JSON.stringify(['setoption name OppoElo value 1500', 'setoption name OppoElo value 2800']) || JSON.stringify(sent) === JSON.stringify(['setoption name OppoElo value 2800']), sent);
    ok('...and the new rating is stored through MephistoConfig, not the out-of-scope save (OPT-1)', saved.maia2_oppo_elo === '2800', saved);
    const csrc = fs.readFileSync(ROOT + '/src/scripts/content-script.js', 'utf8');
    const dc = vm.createContext({oppBox: (s) => s, document: {querySelector: (sel) => sel === '.ruser-top rating' ? {textContent: '2893'} : null}});
    vm.runInContext(['OPP_RATING_SELECTORS', 'opponentRating'].map(n => declSrc(csrc, n)).join('\n'), dc);
    ok('...the page reads lichess\'s <rating> off the top player row, and only sends it while Maia-2 is the engine',
       vm.runInContext('opponentRating()', dc) === 2893
       && (csrc.match(/oppRating: config\??\.engine === 'maia2' \? opponentRating\(\) : null/g) || []).length === 2
       && /if \(config\.engine === 'maia2' && response\.oppRating > 0\) set_maia2_oppo\(response\.oppRating, false\);/.test(psrc));
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('Play Like Rating is a settings row on the maia3_elo key, live in an open panel, worded in all 14 locales',
       /id="maia3_elo_input"/.test(gh) && /registerFormElement\('maia3_elo', 'Play Like Rating:', 'input', 1500\)/.test(gj)
       && /'maia2_self_elo', 'maia2_oppo_elo', 'maia3_elo',/.test(psrc)
       && locs.every(l => l['set.play_like_rating'] && ['panel.maia_opp', 'panel.maia_opp_same', 'panel.maia_opp_theirs', 'panel.maia_opp_from_page', 'panel.maia_opp_fallback', 'panel.tip.maia_use_opp'].every(k => l[k]))); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // ---- ERROR CODES: the registry in i18n.js, its 14 locales, the README, and where each code is wired ----
    const i18nSrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const load = () => { const c = vm.createContext({TypeError, Error, Object, String, RegExp}); c.self = c; vm.runInContext(i18nSrc, c); return c; };
    const I = load().MephistoI18n, reg = Object.values(I.ERRORS);
    const locDir = ROOT + '/src/i18n/locales/', langs = fs.readdirSync(locDir).map(f => f.replace(/\.json$/, '')).sort();
    const loc = Object.fromEntries(langs.map(l => [l, JSON.parse(fs.readFileSync(locDir + l + '.json', 'utf8'))]));
    const ph = (t) => (String(t).match(/\{\w+\}/g) || []).sort().join(',');
    // a code written twice in the registry would silently collapse in Object.fromEntries, so count the source
    const regSrc = declSrc(i18nSrc, 'ERRORS');
    const literals = regSrc.match(/\['MPH-[A-Z]\d{2}'/g) || [];
    ok('error codes: every registry entry is written once, is MPH-<letter><2 digits>, and the registry and its entries are frozen',
       literals.length === reg.length && new Set(literals).size === literals.length && reg.length >= 50
       && reg.every(e => /^MPH-[A-Z]\d{2}$/.test(e.code) && Object.isFrozen(e)) && Object.isFrozen(I.ERRORS), {literals: literals.length, reg: reg.length});
    ok('...no two codes share a message key (two codes with one text tell the user nothing apart)', new Set(reg.map(e => e.key)).size === reg.length);
    const missing = [], phBad = [], same = [];
    for (const e of reg) for (const l of langs) {
        const t = loc[l][e.key];
        if (typeof t !== 'string' || !t) { missing.push(l + ' ' + e.key); continue; }
        if (ph(t) !== ph(e.en)) phBad.push(l + ' ' + e.key);
        if (l !== 'en' && t === loc.en[e.key]) same.push(l + ' ' + e.key);
    }
    ok('...every message key exists in all 14 locales with the same {placeholders} as the English default', langs.length === 14 && missing.length === 0 && phBad.length === 0, {missing: missing.slice(0, 5), phBad: phBad.slice(0, 5)});
    ok('...the English default in the registry is the text in en.json (one source, no drift), and no locale left the English in place', reg.every(e => loc.en[e.key] === e.en) && same.length === 0, same.slice(0, 5));
    ok('...the helper keys are in all 14 locales too (Nothing was changed, the README pointer)', langs.every(l => loc[l]['err.nothing_changed'] && /<a href="https:\/\/github\.com\/IchNukeDichWeg\/Mephisto#error-codes" target="_blank" rel="noopener">/.test(loc[l]['err.see_readme'])));
    // every code token anywhere in the shipped source is a registered one, and every registered one is used outside the registry
    const walk = (d) => fs.readdirSync(d, {withFileTypes: true}).flatMap(f => f.isDirectory() ? walk(d + '/' + f.name) : [d + '/' + f.name]);
    const srcFiles = walk(ROOT + '/src').filter(f => /\.(js|html)$/.test(f) && !/i18n\.js$/.test(f));
    const used = new Set(), unknown = [];
    for (const f of srcFiles) for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bMPH-[A-Z]\d{2}\b/g)) { used.add(m[0]); if (!I.ERRORS[m[0]]) unknown.push(f.slice(ROOT.length) + ' ' + m[0]); }
    ok('...every MPH code written in src/ is registered, and every registered code is wired to a failure path', unknown.length === 0 && reg.every(e => used.has(e.code)), {unknown, unwired: reg.filter(e => !used.has(e.code)).map(e => e.code)});
    const readme = fs.readFileSync(ROOT + '/README.md', 'utf8');
    ok('...the README lists every code with its own table row', reg.every(e => new RegExp('^\\| `' + e.code + '` \\|', 'm').test(readme)) && /^## Error codes$/m.test(readme));
    // the lookup itself: the code leads, the translation follows, a missing language falls back to English
    const c2 = load(); c2.MephistoI18n.setFallback(loc.en); c2.MephistoI18n.setStrings('de', loc.de);
    const de = c2.MephistoI18n.errText('MPH-U08', {status: 503});
    ok('...errText is "<code>: <translation>" with the placeholders filled, and an unknown code comes back bare', de === 'MPH-U08: ' + loc.de['err.U08'].replace('{status}', '503') && /503/.test(de) && I.errText('MPH-X99') === 'MPH-X99', de);
    ok('...fail() makes a throwable carrying code, vars and detail; errMsg shows the translation WITHOUT the detail, and also finds a code at the front of plain text',
       (() => { const e = c2.MephistoI18n.fail('MPH-U08', {status: 404}, 'secret-detail.zip'); const shown = c2.MephistoI18n.errMsg(e);
           return e.code === 'MPH-U08' && e.detail === 'secret-detail.zip' && /secret-detail\.zip/.test(e.message) && !/secret-detail/.test(shown) && shown.startsWith('MPH-U08: ')
               && c2.MephistoI18n.errMsg('Error: MPH-N03: maia3.onnx failed its SHA-256 check').startsWith('MPH-N03: ' + loc.de['err.N03'].slice(0, 10))
               && c2.MephistoI18n.errMsg(new Error('plain')) === 'plain'; })());
}
// ---- OPT-2: a settings export imports ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    ok('the raw keys leave the export, are skipped on import and are kept on this machine',
       /const MACHINE_KEYS = \[[^\]]*\.\.\.RAW_KEYS\];/.test(s) && /for \(const k of MACHINE_KEYS\) delete all\[k\];/.test(s) && /for \(const k of MACHINE_KEYS\) delete obj\[k\];/.test(s) && /\.\.\.RAW_KEYS\];/.test(s));
    ok('...skipped before the JSON check that refused them', s.indexOf('delete obj[k]') < s.indexOf('const broken = Object.entries(obj)'));
}
// ---- SYS-15: the tablebase path stays on this machine ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const s = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    ok('not exported, not cleared by an import', /for \(const k of MACHINE_KEYS\) delete all\[k\];/.test(s) && /'player_book_cache', 'tb_path', \.\.\.RAW_KEYS\]/.test(s));
}
// ---- SYS-7: a lapsed folder grant asks for a click ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('the autostart checks the grant without prompting', /if \(await MephistoUpdater\.folder\(\)\) runInstall\(\);\s*else say\(t\('set\.upd_one_click', 'One click needed/.test(g));
}
// ---- OPT-6: a revisited page starts with no form elements ----
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    ok('onInit resets the list before init() registers the page again',
       /async onInit\(.*\) \{[\s\S]*?this\.formElements = \[\];[\s\S]*?this\.init\(\);/.test(src));
}
// ---- SIMP-UPDBTN: each updater button shows only in the state that needs it; the three notes are one ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const fnsrc = declSrc(gj, 'updater_buttons');
    const c = vm.createContext({}); vm.runInContext(fnsrc + ';this.f = updater_buttons;', c);
    const show = (s) => { const w = c.f(s); return ['check', 'folder', 'install', 'rollback', 'resume'].filter(k => w[k]).join('+') || 'none'; };
    const dir = {name: 'Mephisto'};
    const got = {
        off: show({on: false, granted: false}), noPermission: show({on: true, granted: false}),
        noFolder: show({on: true, granted: true, dir: null, newer: true, asset: true}),
        upToDate: show({on: true, granted: true, dir}), newer: show({on: true, granted: true, dir, newer: true, asset: true}),
        newerNoArchive: show({on: true, granted: true, dir, newer: true, asset: false}),
        afterFailure: show({on: true, granted: true, dir, newer: true, asset: true, forceFolder: true}),
        rollBackOnly: show({on: true, granted: true, dir, back: {version: '1'}}),
        interrupted: show({on: true, granted: true, dir, newer: true, asset: true, pending: {version: '2'}, back: {version: '1'}}),
    };
    ok('SIMP-UPDBTN: nothing with updates off; Check + Choose Folder with no folder; Check alone when current; Install only for a newer release with an archive',
       JSON.stringify(got) === JSON.stringify({off: 'none', noPermission: 'none', noFolder: 'check+folder', upToDate: 'check', newer: 'check+install', newerNoArchive: 'check',
           afterFailure: 'check+folder+install', rollBackOnly: 'check+rollback', interrupted: 'check+rollback+resume'}), got);
    ok('SIMP-UPDBTN: Check, Choose Folder and Install start hidden in the markup, so the page never flashes buttons the state does not call for',
       ['update_check_btn', 'update_folder_btn', 'update_install_btn'].every(id => new RegExp(`id="${id}" type="button" class="set-btn hidden"`).test(gh)));
    ok('SIMP-UPDBTN: the three notes are one line, in all 14 locales',
       (gh.match(/<p data-i18n(?:-html)?="set\.note\.(?:updates|updates_permission_scope|every_update_is_undoable|updates_are_applied_in_place)"/g) || []).join() === '<p data-i18n-html="set.note.updates"'
       && fs.readdirSync(ROOT + '/src/i18n/locales').every(f => { const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')); return d['set.note.updates'] && !('set.note.updates_permission_scope' in d) && !('set.note.every_update_is_undoable' in d) && !('set.note.updates_are_applied_in_place' in d); }));
}
// ---- SIMP-ADV4: Hotkeys, Verbose Logging and the per-site puzzle database buttons sit behind their section's Advanced ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const sec = (id) => { const i = gh.indexOf(`<section id="${id}"`); return gh.slice(i, gh.indexOf('</section>', i)); };
    const inAdv = (id, needle) => { const s = sec(id), a = s.indexOf(`<div class="set-adv-body" id="${id}_adv" hidden>`); return a >= 0 && s.indexOf(needle) > a; };
    ok('SIMP-ADV4: the Hotkeys rows, macros and reset are inside its Advanced body',
       ['hotkey_rows', 'hotkey_macro_add_btn', 'hotkey_reset_btn', 'hotkey_macros'].every(n => inAdv('hotkeys', `id="${n}"`)) && sec('hotkeys').indexOf('<div class="set-adv"') < sec('hotkeys').indexOf('id="hotkey_rows"'));
    ok('SIMP-ADV4: Verbose Logging is inside Diagnostics\' Advanced; Copy Diagnostics stays outside it', inAdv('diagnostics', 'id="verbose_log_checkbox"') && !inAdv('diagnostics', 'id="copy_diag_btn"'));
    ok('SIMP-ADV4: Remove Lichess and Remove Chess.com are inside Puzzles\' Advanced; Load and Remove all stay outside, every id still present once',
       inAdv('puzzles', 'id="puzzle_db_clear_li_btn"') && inAdv('puzzles', 'id="puzzle_db_clear_cc_btn"') && !inAdv('puzzles', 'id="puzzle_db_btn"') && !inAdv('puzzles', 'id="puzzle_db_clear_btn"')
       && ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn'].every(n => (gh.match(new RegExp(`id="${n}"`, 'g')) || []).length === 1));
}
// ---- SIMP-PUZZLENEXT: the Auto-Next row shows only while Puzzle Mode is on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const a = gj.indexOf("        follow([puzzle_mode], () => hideRow('puzzle_auto_next_row'"), wiring = a < 0 ? '' : ['$', 'hideRow', 'follow'].map(n => declSrc(gj, n)).join('\n') + '\n' + gj.slice(a, gj.indexOf('\n', a) + 1);
    const ls = []; const puzzle_mode = {v: false, getValue: () => puzzle_mode.v, registerChangeListener: (f) => ls.push(f)};
    let hidden = null;
    vm.runInContext(wiring, vm.createContext({document: {getElementById: (id) => id === 'puzzle_auto_next_row' ? {classList: {toggle: (cl, on) => { if (cl === 'hidden') hidden = on; }}} : null}, puzzle_mode}));
    const seq = [hidden]; puzzle_mode.v = true; ls.forEach(f => f()); seq.push(hidden); puzzle_mode.v = false; ls.forEach(f => f()); seq.push(hidden);
    ok('SIMP-PUZZLENEXT: hidden with Puzzle Mode off, shown with it on, hidden again when it goes off', seq.join() === 'true,false,true', seq);
    ok('SIMP-PUZZLENEXT: the row carries the id the wiring toggles, and its switch is still bound', /<div class="set-row set-toggle" id="puzzle_auto_next_row">[\s\S]*?id="puzzle_auto_next_checkbox"/.test(gh)
       && /registerFormElement\('puzzle_auto_next'/.test(gj));
}
// ---- SIMP-PUZZLESRC: Read Solutions From The Page + Use The Debugger are one Solution source select ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindPairSelect(viewId, a, b, values) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', gj.indexOf('    bindViewSelect(viewId', i)) + 7).replace('\n    }\n', '\n    },\n');
    const a = gj.indexOf("        this.bindPairSelect('puzzle_source_view',"), wiring = a < 0 ? '' : gj.slice(a, gj.indexOf('});\n', a) + 4);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, steps = []) => {
        const puzzle_capture = fe(st[0]), puzzle_capture_cdp = fe(st[1]);
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: () => sel}, puzzle_capture, puzzle_capture_cdp});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, puzzle_capture.v, puzzle_capture_cdp.v];
        const out = [snap()];
        for (const p of steps) { sel.value = p; sel.ev.change(); out.push(snap()); }
        return out;
    };
    const T = true, F = false;
    const shown = [[F, F], [T, F], [T, T], [F, T]].map(s => run(s)[0][0]);
    ok('SIMP-PUZZLESRC: off, page, page + debugger; a stored debugger without the page read shows as off (it was inert already)', shown.join() === 'off,page,cdp,off', shown);
    const st = run([F, T], ['page', 'cdp', 'off', 'cdp']);
    ok('SIMP-PUZZLESRC: picking writes both legacy keys (page clears the debugger, off clears both)',
       JSON.stringify(st) === JSON.stringify([['off', F, T], ['page', T, F], ['cdp', T, T], ['off', F, F], ['cdp', T, T]]), st);
    ok('SIMP-PUZZLESRC: one row holds both hidden switches and the select; the worker keeps reading the two keys raw',
       /<div class="set-row" id="puzzle_source_row">[\s\S]*?<input id="puzzle_capture_checkbox" type="checkbox" hidden[^>]*>\s*<input id="puzzle_capture_cdp_checkbox" type="checkbox" hidden[^>]*>\s*<select id="puzzle_source_view">/.test(gh)
       && ['puzzle_capture', 'puzzle_capture_cdp'].every(k => (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1)
       && /on\('puzzle_mode'\) && on\('puzzle_capture'\) && on\('puzzle_capture_cdp'\)/.test(fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8')));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-PUZZLESRC: label and three options in all 14 locales',
       locs.length === 14 && locs.every(l => ['set.puzzle_solution_source', 'set.puzzle_source.off', 'set.puzzle_source.page', 'set.puzzle_source.cdp'].every(k => l[k])));
}
// ---- audit 3.1.328 SYS-5: finishing a stopped update names the version it installed ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = g.indexOf('const res = await MephistoUpdater.finishStaged(say);'), b = g.indexOf('return true;', a);
    const block = g.slice(a, b);
    ok('resume reads res.installed and leaves the whats-new and installed-version notes',
       /\{version: res\.installed, files: res\.files\}/.test(block) && !/res\.version/.test(block) && /mephisto_whats_new/.test(block) && /mephisto_installed_version: res\.installed/.test(block));
}
// ---- audit 3.1.328 REVIEW-2: a native depth review is not capped at 8 s a position ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const en = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const cap = Number(/const NATIVE_DEPTH_CAP_MS = (\d+);/.exec(en)?.[1]);
    ok('the time sent beside a native depth is a backstop of minutes, not 8 s', cap >= 300000, cap);
    ok('the request backstop outlives that cap instead of multiplying it',
       /limitKind === 'depth' \? NATIVE_DEPTH_CAP_MS \+ 30000/.test(en));
}
// ---- audit 3.1.328 REVIEW-3: the WASM review backstop measures silence ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const en = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const a = en.indexOf('    once(pred, timeoutMs, alive = null) {'), b = en.indexOf('\n    }\n', a) + 7;
    const timers = [];
    const c = vm.createContext({Number, Error, Promise, setTimeout: (f, ms) => { timers.push({f, ms, live: true}); return timers.length; }, clearTimeout: (id) => { timers[id - 1].live = false; }});
    vm.runInContext('class E { constructor() { this.waiters = new Set(); this.listeners = []; }\n' + en.slice(a, b) + '\n}; e = new E();', c);
    let state = 'pending';
    vm.runInContext("p = e.once(m => /^bestmove/.test(m.line), 180000, m => /^info/.test(m.line))", c).then(() => { state = 'done'; }, () => { state = 'failed'; });
    for (let i = 0; i < 5; i++) c.e.listeners.forEach(f => f({kind: 'line', line: 'info depth ' + (20 + i)}));
    ok('each info line re-arms the timer, so only the newest one is live', timers.length === 6 && timers.filter(t => t.live).length === 1, timers.map(t => t.live));
    c.e.listeners.forEach(f => f({kind: 'line', line: 'bestmove e2e4'}));
    ok('...and the bestmove ends the wait with no timer left', timers.every(t => !t.live) && c.e.listeners.length === 0, [timers.map(t => t.live), c.e.listeners.length]);
    const src = en.slice(en.indexOf('this.listeners.push(collect);'), en.indexOf('this.send(`position fen ${fen}`);'));
    ok('analyse passes an info-line alive predicate to its bestmove wait', /searchTimeout\(\),\s*m => m\.kind === 'line' && \/\^info\\b\/\.test\(m\.line\)\)/.test(src), src);
}
// ---- audit 3.1.328 OPT-9: Restore Defaults on General keeps the lichess token and the tablebase folder ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = sp.indexOf('    clearConfigValues(keep = []) {'), b = sp.indexOf('\n    }\n', a) + 6;
    const removed = [];
    const c = vm.createContext({MephistoConfig: {remove: k => removed.push(k)}});
    vm.runInContext('page = {formElements: [{name: "autoplay"}, {name: "lichess_token"}, {name: "tb_path"}, {name: "threads"}],\n' + sp.slice(a, b).trim() + '\n};', c);
    c.page.clearConfigValues(['lichess_token', 'tb_path']);
    ok('the kept names survive, the rest are cleared', removed.join() === 'autoplay,threads', removed);
    ok('General\'s reset keeps exactly the two names Import keeps', /onResetConfigValues\(\) \{[\s\S]{0,500}?this\.clearConfigValues\(\['lichess_token', 'tb_path'\]\);/.test(g));
}
// ---- OPT-10: settings rows show their own tooltip ----
// OPT-10: every settings row's tooltip key exists in every locale and matches its row (the Threads,
// Memory and Line 1-3 Arrow rows showed another setting's tip), and no tag carries two class
// attributes (the browser keeps the first, so the second class="tooltipped" never applied).
{
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const locDir = path.join(ROOT, 'src/i18n/locales');
    const locs = fs.readdirSync(locDir).filter(f => f.endsWith('.json')).map(f => [f, JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'))]);
    const htmls = ['src/popup/popup.html', ...fs.readdirSync(path.join(ROOT, 'src/options/pages/settings')).map(d => `src/options/pages/settings/${d}/${d}.html`)]
        .filter(p => fs.existsSync(path.join(ROOT, p)));
    const missing = [];
    for (const p of htmls) {
        const src = fs.readFileSync(path.join(ROOT, p), 'utf8');
        for (const m of src.matchAll(/data-i18n-tip="([^"]+)"/g))
            for (const [f, d] of locs) if (!(m[1] in d)) missing.push(`${p}:${m[1]}:${f}`);
    }
    ok('OPT-10: every data-i18n-tip key exists in every locale', missing.length === 0, missing.slice(0, 5));
    const ap = fs.readFileSync(path.join(ROOT, 'src/options/pages/settings/appearance/appearance.html'), 'utf8');
    const gen = fs.readFileSync(path.join(ROOT, 'src/options/pages/settings/general/general.html'), 'utf8');
    const tipFor = (src, label) => (src.match(new RegExp(`data-i18n-tip="([^"]+)"[^>]*><span data-i18n="${label.replace(/\./g, '\\.')}"`)) || [])[1];
    ok('OPT-10: Line 1-3 Arrow rows use their own tips',
        [1, 2, 3].every(i => tipFor(ap, `set.arrow_color_line${i}`) === `set.tip.arrow_color_line${i}`),
        [1, 2, 3].map(i => tipFor(ap, `set.arrow_color_line${i}`)));
    ok('OPT-10: Threads and Memory rows use the threads and memory tips',
        tipFor(gen, 'panel.threads') === 'panel.tip.threads' && tipFor(gen, 'panel.memory') === 'panel.tip.memory',
        [tipFor(gen, 'panel.threads'), tipFor(gen, 'panel.memory')]);
    const dup = [];
    for (const p of htmls) {
        const src = fs.readFileSync(path.join(ROOT, p), 'utf8');
        for (const m of src.matchAll(/<[a-zA-Z][^>]*>/g)) if ((m[0].match(/\sclass=/g) || []).length > 1) dup.push(`${p}: ${m[0].slice(0, 60)}`);
    }
    ok('OPT-10: no tag carries two class attributes', dup.length === 0, dup);
}
// ---- audit 3.1.329 SYS-5: an extension page never reads back a key chrome.storage no longer has ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const mk = (getImpl) => {
        const ls = new Map([['search_mode_before_depth_only', '"time"'], ['search_mode', '"time"']]);
        const listeners = [];
        const c = {console, location: {protocol: 'chrome-extension:'}, navigator: {},
            localStorage: {getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
                get length() { return ls.size; }, key: i => [...ls.keys()][i]},
            chrome: {storage: {local: {get: getImpl, set: async () => {}, remove: async () => {}},
                onChanged: {addListener: f => listeners.push(f)}}}};
        c.self = c;
        vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
        return {c, listeners};
    };
    (async () => {
        // The memo was in chrome.storage when this page loaded (and mirrored to localStorage); the
        // panel then removed it from chrome.storage only, and the user set Budget to Nodes.
        const {c, listeners} = mk(async () => ({__cfg_migrated: '1', search_mode: '"time"', search_mode_before_depth_only: '"time"'}));
        await c.MephistoConfig.ready;
        for (const f of listeners) f({search_mode_before_depth_only: {oldValue: '"time"'}, search_mode: {oldValue: '"time"', newValue: '"nodes"'}}, 'local');
        ok('SYS-5: a memo removed elsewhere is gone in the options page too', c.MephistoConfig.get('search_mode_before_depth_only') === null,
           c.MephistoConfig.get('search_mode_before_depth_only'));
        ok('SYS-5: an engine switch in Settings keeps Budget at Nodes', c.MephistoConfig.applyEngineBudgetRule('stockfish-19-nnue') === 'nodes'
           && c.MephistoConfig.get('search_mode') === '"nodes"');
        // chrome.storage unreadable: the old localStorage backend is still the fallback
        const bad = mk(async () => { throw new Error('no storage'); });
        await bad.c.MephistoConfig.ready;
        ok('SYS-5: with chrome.storage unreadable the localStorage fallback still answers', bad.c.MephistoConfig.get('search_mode') === '"time"');
    })();
}
// ---- audit 3.1.347 GAP-21: a failed settings read or write is never taken for the truth ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const csrc = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const spsrc = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const idle = async () => { for (let i = 0; i < 12; i++) await new Promise(r => setImmediate(r)); };
    const DONE = Object.fromEntries(['__cfg_migrated', '__maia_merged', '__match_default', '__pv_keys_hotkeys', '__clock_pace_retired',
        '__variance_folded', '__arrow_palette', '__arrow_palette2', '__contempt_fighter', '__theme', '__tricky_badge'].map(k => [k, '1']));
    // one profile's storage and the pages open on it: every call is answered in its own later task, in order,
    // and each write is reported to all pages. A page's reads fail while badReads > 0, its writes while badWrites
    // ('set': a full disk, which still takes a removal)
    const profile = (disk) => {
        const heard = [];
        const page = ({badReads = 0, badWrites = false, mirror = {}, protocol = 'chrome-extension:'} = {}) => {
            const st = {badReads, badWrites, reads: 0, written: [], told: []}, ls = new Map(Object.entries(mirror));
            const later = (f) => new Promise((res, rej) => setImmediate(() => { try { res(f()); } catch (e) { rej(e); } }));
            const change = (o, gone) => { if (st.badWrites && !(st.badWrites === 'set' && gone.length)) throw new Error('No space left'); const ch = {};
                for (const k in o) { ch[k] = {oldValue: disk[k], newValue: o[k]}; disk[k] = o[k]; }
                for (const k of gone) { ch[k] = {oldValue: disk[k]}; delete disk[k]; }
                setImmediate(() => heard.forEach(f => f(ch, 'local'))); };
            const c = {console: {log() {}, warn() {}, error() {}}, location: {protocol, reload: () => st.reloads = (st.reloads || 0) + 1}, navigator: {},
                localStorage: {getItem: k => ls.get(k) ?? null, setItem: (k, v) => ls.set(k, String(v)), removeItem: k => ls.delete(k),
                    get length() { return ls.size; }, key: i => [...ls.keys()][i]},
                chrome: {storage: {onChanged: {addListener: f => heard.push(f)}, local: {
                    get: () => { st.reads++; return later(() => { if (st.badReads > 0) { st.badReads--; throw new Error('IO error'); } return {...disk}; }); },
                    set: (o) => { st.written.push(...Object.keys(o)); return later(() => change(o, [])); },
                    remove: (k) => { st.written.push('-' + k); return later(() => change({}, [k])); }}}}};
            c.self = c; vm.createContext(c); vm.runInContext(csrc, c);
            c.MephistoConfig.onUnsaved = (code) => st.told.push(code);
            return {c, C: c.MephistoConfig, st, ls};
        };
        return {disk, page, heard};
    };
    const REAL = {...DONE, engine: '"maia3"', elo: '2100', autoplay: 'false', hotkeys: '{"panic":"q"}'};
    const STALE = {engine: '"stockfish-11-hce"', elo: '1500', autoplay: 'true', theme: '"dark"'};
    const escaped = [], note = (e) => { if (/No space left/.test(e)) escaped.push(String(e)); else { fails++; console.log('FAIL an unhandled rejection: ' + (e?.stack || e)); } };
    process.on('unhandledRejection', note);
    (async () => {
        // (a) the report's case: the options page's first read fails, its localStorage mirror is old
        let P = profile({...REAL}), a = P.page({badReads: 1, mirror: STALE});
        const first = await a.C.init();
        ok('GAP-21: a failed read does not hold the page up, and writes nothing over the real settings', first === false && a.C.unread === true
           && a.st.written.length === 0 && JSON.stringify(P.disk) === JSON.stringify(REAL), [first, a.st.written]);
        a.C.get('elo'); await idle();
        ok('GAP-21: the next get() reads storage again, and the real settings are back', a.C.unread === false && a.C.get('elo') === '2100'
           && a.C.get('engine') === '"maia3"' && a.C.get('theme') === null && a.st.reads === 2 && JSON.stringify(P.disk) === JSON.stringify(REAL), [a.C.get('elo'), a.st]);
        // (b) an old install: no migration may be marked done on a read that failed; they run once it works
        P = profile({__cfg_migrated: '1', engine: '"maia"', maia_level: '"1300"'}); a = P.page({badReads: 1, protocol: 'https:'});
        await a.C.ready;
        const early = a.st.written.slice();
        await a.C.init(); await idle();
        ok('GAP-21: no one-time migration is spent on a failed read; each runs on the read that works', early.length === 0
           && P.disk.engine === '"maia3"' && P.disk.maia3_elo === '1300' && P.disk.__maia_merged === '1', [early, P.disk]);
        // (c) what a page writes from values it could not read is refused, a whole map (the hotkeys) included
        P = profile({...REAL}); a = P.page({badReads: 1, mirror: STALE});
        await a.C.ready;
        const took = await Promise.all([a.C.set('rv_limit_value', '1000'), a.C.set('hotkeys', '{"panic":"x"}'), a.C.remove('elo')]);
        await idle();
        ok('GAP-21: while unread no set() or remove() reaches storage, each says so (MPH-S05) and starts the next read', took.every(x => x === false)
           && a.st.written.length === 0 && a.st.told.join() === 'MPH-S05,MPH-S05,MPH-S05' && a.C.get('hotkeys') === '{"panic":"q"}' && a.C.get('elo') === '2100', [took, a.st]);
        // (d) two pages: the other one's changes and removals reach a page whose read failed, older answers lose
        P = profile({...REAL}); a = P.page({badReads: 1, mirror: STALE}); const b = P.page();
        await a.C.ready; await b.C.ready;
        b.C.set('elo', '2200'); b.C.remove('autoplay');
        await idle();
        ok('GAP-21: a change made in another page starts the next read, and both pages agree', a.C.unread === false && a.st.reads === 2
           && a.C.get('elo') === '2200' && a.C.get('autoplay') === null && b.C.get('elo') === '2200' && P.disk.elo === '2200' && !('autoplay' in P.disk), [a.C.get('elo'), a.st]);
        // a change reported while a read is under way is newer than what that read brings
        const heard = []; let answer;
        const c = vm.createContext({console, location: {protocol: 'https:'}, navigator: {}, chrome: {storage: {onChanged: {addListener: f => heard.push(f)},
            local: {get: () => new Promise(r => { answer = r; }), set: async () => {}, remove: async () => {}}}}});
        c.self = c; vm.runInContext(csrc, c);
        heard[0]({elo: {newValue: '9'}, autoplay: {oldValue: 'true'}}, 'local');
        answer({...DONE, elo: '1', autoplay: 'true', theme: '"dark"'}); await c.MephistoConfig.ready;
        ok('GAP-21: ...a value set or removed during a read is not put back by its older answer', c.MephistoConfig.get('elo') === '9'
           && c.MephistoConfig.get('autoplay') === null && c.MephistoConfig.get('theme') === '"dark"', [c.MephistoConfig.get('elo'), c.MephistoConfig.get('autoplay')]);
        // (e) a first run after the update that moved the settings: only the copied keys are written
        P = profile({elo: '2100'}); a = P.page({mirror: {...STALE, 'mephisto.cache': 'x'}});
        await a.C.ready; await idle();
        ok('GAP-21: the localStorage migration writes the keys storage lacks, and no other', P.disk.elo === '2100' && P.disk.engine === STALE.engine
           && !a.st.written.includes('elo') && !('mephisto.cache' in P.disk), a.st.written);
        // chrome reports the changes of every storage area here; only `local` holds settings
        for (const area of ['session', 'sync', 'managed']) for (const f of P.heard) f({elo: {newValue: '1'}, engine: {oldValue: '"x"'}}, area);
        ok('GAP-11: a change in another storage area is not taken for a setting', a.C.get('elo') === '2100' && a.C.get('engine') === STALE.engine, [a.C.get('elo'), a.C.get('engine')]);
        // (f) a full disk
        P = profile({...REAL}); a = P.page();
        await a.C.ready; a.st.badWrites = true;
        const kept = [await a.C.set('elo', '900'), await a.C.remove('autoplay')];
        await idle();
        ok('GAP-21: a write or removal the disk refuses is told (MPH-S04) and never escapes as an unhandled rejection', kept.join() === 'false,false'
           && a.st.told.join() === 'MPH-S04,MPH-S04' && escaped.length === 0 && P.disk.elo === '2100', [kept, a.st.told, escaped]);
        a.st.badWrites = false;
        ok('GAP-21: ...and once there is room the same change goes through', await a.C.set('elo', '900') === true && P.disk.elo === '900');
        // an update that folds old settings into new ones, on a full disk: the old value goes only once the new one is in
        const {__theme, __contempt_fighter, __variance_folded, ...UNFOLDED} = DONE, OLD = {...UNFOLDED, dark_mode: 'true', contempt: 'true', think_time: '1000', think_variance: '1000'};
        P = profile({...OLD}); a = P.page({badWrites: 'set'});
        await a.C.ready; await idle();
        ok('GAP-21: a migration the disk refuses leaves the old settings in storage, and this session still follows them', JSON.stringify(P.disk) === JSON.stringify(OLD)
           && a.C.theme() === 'dark' && a.C.get('playstyle') === '"fighter"', P.disk);
        a = P.page(); await a.C.ready; await idle();
        ok('GAP-21: ...and the next load with room migrates them and drops the old keys', P.disk.theme === '"dark"' && P.disk.playstyle === '"fighter"' && P.disk.think_time === '1000'
           && !['dark_mode', 'contempt', 'think_variance'].some(k => k in P.disk), P.disk);

        // ---- the real SettingsPage on the real store ----
        const form = (pg, over = {}) => {
            const c = pg.c, alerts = [], els = {};
            Object.assign(c, {alert: m => alerts.push(m), confirm: () => true, MephistoI18n: {errText: k => k, t: (k, d) => d, apply() {}}, window: c,
                Blob: function (p) { this.text = p.join(''); }, URL: {createObjectURL: (b) => { c.exported = b.text; return 'u'; }, revokeObjectURL() {}},
                document: {activeElement: null, createElement: () => ({click() {}}), getElementById: id => els[id] ||= {on: {}, addEventListener(t, f) { this.on[t] = f; }}},
                FormElement: class { constructor(name, d, type, dflt) { Object.assign(this, {name, default: dflt, valueType: 'number', elem: {type: 'text'}}); }
                    registerChangeListener(f) { this.changed = f; } getValue() { return this.v; } setValue(v) { this.v = v; }}, ...over});
            vm.runInContext(spsrc + `; class P extends SettingsPage { init() { this.elo = this.registerFormElement('elo', '', 'input', 0); } decorateTooltips() {} wireAdvanced() {} wireFilter() {} }; var page = new P();`, c);
            return {page: vm.runInContext('page', c), alerts, els};
        };
        // the race: the read failed, and the user changes a setting before anything else asked storage again
        P = profile({...REAL}); a = P.page({badReads: 1, mirror: STALE});
        let f = form(a);
        await a.C.ready; f.page.init();
        f.page.elo.v = '1750'; f.page.elo.changed(); await idle();
        ok('GAP-21: a setting the user changes after a failed read is saved once storage answers, alone', P.disk.elo === '1750' && a.C.get('elo') === '1750'
           && a.st.written.join() === 'elo' && P.disk.engine === '"maia3"' && P.disk.hotkeys === REAL.hotkeys && !a.st.told.length, [P.disk.elo, a.st]);
        a = P.page({badReads: 9}); f = form(a); await a.C.ready; f.page.init();
        f.page.elo.v = '1'; f.page.elo.changed(); await idle();
        ok('GAP-21: ...and when storage still does not answer the change is refused aloud, not lost in silence', P.disk.elo === '1750' && a.st.told.includes('MPH-S05'), a.st);
        // Export and Import after a failed read
        a = P.page({badReads: 2, mirror: STALE}); f = form(a); await a.C.ready;
        await f.page.onExportConfigValues();
        const none = [a.c.exported, f.alerts.join()];
        await f.page.onExportConfigValues();
        ok('GAP-21: Export after a failed read saves no file; the next one holds the real settings, not the mirror', none[0] === undefined && none[1] === 'MPH-S05'
           && JSON.parse(a.c.exported).engine === '"maia3"' && JSON.parse(a.c.exported).elo === '1750', [none, a.c.exported]);
        a = P.page({badReads: 1, mirror: STALE}); f = form(a); await a.C.ready; f.page.init();
        await f.page.onImportConfigValues({text: async () => JSON.stringify({elo: '1111', hotkeys: '{"panic":"p"}'})}); await idle();
        ok('GAP-21: Import after a failed read reads first, then restores in full', P.disk.elo === '1111' && P.disk.hotkeys === '{"panic":"p"}' && !('engine' in P.disk) && a.st.reloads === 1, P.disk);
        a = P.page(); f = form(a); await a.C.ready; f.page.init(); a.st.badWrites = true;
        await f.page.onImportConfigValues({text: async () => JSON.stringify({elo: '3'})}); await idle();
        ok('GAP-21: an Import the disk refuses says so, and neither reports success nor reloads', f.alerts.join() === 'MPH-S04' && !a.st.reloads && P.disk.elo === '1111', f.alerts);
        P = profile({...REAL}); a = P.page({badWrites: 'set'}); f = form(a); await a.C.ready; f.page.init();
        await f.page.onImportConfigValues({text: async () => JSON.stringify({elo: '3'})}); await idle();
        ok('GAP-21: ...and what the file does not name is still there, not set back to its default', f.alerts.join() === 'MPH-S04' && JSON.stringify(P.disk) === JSON.stringify(REAL), P.disk);
        // Restore Defaults
        for (const bad of [9, 1]) {
            P = profile({...REAL}); a = P.page({badReads: bad}); f = form(a); await a.C.ready;
            a.c.mephistoApplyLanguage = null; f.page.init();
            const click = await (async () => { const pending = f.page.onInit(); await pending; a.st.badReads = bad === 9 ? 9 : 0; return f.els.reset_btn.on.click; })();
            await click(); await idle();
            ok(`GAP-21: Restore Defaults ${bad === 9 ? 'with storage unreadable is refused as MPH-S05 and removes nothing' : 'after a failed read reads first, then resets'}`,
               bad === 9 ? P.disk.elo === '2100' && f.alerts.join() === 'MPH-S05' : !('elo' in P.disk) && !f.alerts.length, [P.disk.elo, f.alerts]);
        }

        // ---- the real options.js shell on the real store ----
        const shell = async (hash, pg, load) => {
            const c = pg.c, on = {}, calls = [], cls = {add() {}, remove() {}, toggle() {}}, li = {tagName: 'LI', classList: cls, parentElement: {id: 'nav-mobile'}};
            const navs = Object.fromEntries(['settings/general', 'review'].map(p => [p, {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, addEventListener(t, f) { this.click = () => f({target: this}); }}]));
            const content = {appendChild() {}, replaceChildren(p) { content.shown = p; }};
            const span = {textContent: ''}, x = {addEventListener(t, f) { this.click = f; }}, notice = {hidden: true, querySelector: q => q === 'span' ? span : x};
            Object.assign(c, {setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, history: {replaceState() {}}, M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
                MephistoI18n: {use: async () => {}, apply() {}, lang: 'en', t: (k, d) => d, errText: k => k}, addEventListener() {},
                document: {addEventListener: (t, f) => (on[t] ||= []).push(f), documentElement: {classList: cls}, querySelectorAll: q => q === '#nav-mobile a.menu-item' ? Object.values(navs) : [], getElementsByClassName: () => [],
                    createElement: () => ({dataset: {}, style: {}, setAttribute(k, v) { this[k] = v; }}), querySelector: () => content, getElementById: id => navs[id] || {options_notice: notice, title: {}, header: {scrollIntoView() {}}}[id] || null},
                require: async (path, type = 'js') => type !== 'js' ? {innerHTML: ''} : {title: path, page: {onInit() { calls.push([path.split('/')[1], c.MephistoConfig.get('elo')]); }}}});
            c.location.hash = hash; c.window = c; if (load) c.require = load(c.require);
            vm.runInContext(osrc, c);
            on.DOMContentLoaded.forEach(f => f()); await idle();
            return {calls, notice, span, x, content, navs};
        };
        P = profile({...REAL}); a = P.page({badReads: 1, mirror: STALE});
        let S = await shell('#settings/general', a);
        ok('GAP-21: the options page asks storage once more before it builds a page: one failed read is never seen', JSON.stringify(S.calls) === '[["settings","2100"]]' && S.notice.hidden, S.calls);
        a = P.page({badReads: 2, mirror: STALE}); S = await shell('#settings/general', a);
        ok('GAP-21: a page opened on defaults is built again with the real settings as soon as they can be read, and the notice goes',
           JSON.stringify(S.calls) === '[["settings","1500"],["settings","2100"]]' && S.notice.hidden, S.calls);
        a = P.page({badReads: 9, mirror: STALE}); S = await shell('#settings/general', a);
        ok('GAP-21: with storage down the page still opens, under MPH-S05', S.calls.length === 1 && !S.notice.hidden && S.span.textContent === 'MPH-S05', [S.calls, S.span]);
        a = P.page({badReads: 2, mirror: STALE}); S = await shell('#review', a);
        ok('GAP-21: a Game Review on screen is not thrown away for it: the notice stays and asks for the reload', S.calls.length === 1 && a.C.unread === false && !S.notice.hidden, S.calls);
        a = P.page(); S = await shell('#settings/general', a); a.st.badWrites = true;
        const quiet = S.notice.hidden; a.C.set('elo', '5'); await idle();
        const said = [S.notice.hidden, S.span.textContent]; S.x.click();
        ok('GAP-21: a full disk is said on the options page until dismissed', quiet && said.join() === 'false,MPH-S04' && S.notice.hidden, said);
        // audit 3.1.347 GAP-24: a page file that does not load
        for (const type of ['html', 'js']) {
            let down = true;
            S = await shell('#settings/general', P.page(), (real) => async (path, t = 'js') => { if (down && t === type) throw new Error('gone'); return real(path, t); });
            const p = S.content.shown;
            ok(`GAP-24 (3.1.347): a page whose .${type} does not load says so in its place`, S.calls.length === 0 && p?.role === 'alert' && /did not load/.test(p.textContent) && p.dataset.i18n === 'nav.load_failed', p);
            down = false; S.navs['settings/general'].click(); await idle();
            ok('GAP-24 (3.1.347): ...and a click on its nav entry tries again', S.calls.length === 1, S.calls);
            // the failure of a page already left must not replace the one on screen
            let fail; S = await shell('#review', P.page(), (real) => async (path, t = 'js') => { if (/review/.test(path)) await new Promise((r, j) => { fail = j; }); return real(path, t); });
            S.navs['settings/general'].click(); await idle(); fail(new Error('late')); await idle();
            ok('GAP-24 (3.1.347): ...a late failure of a page already left touches nothing', S.calls.length === 1 && !S.content.shown, S.calls);
        }
    })().catch(e => { fails++; console.log('FAIL GAP-21 threw: ' + (e && e.stack || e)); }).finally(() => process.off('unhandledRejection', note));
}
// ---- X1-3: disposing a native engine settles the analyse in flight (rejects, as the WASM engine does) ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // a port that, like Chrome's, does NOT fire its own onDisconnect when this end disconnects
    const port = {posted: [], onMessage: {addListener() {}}, onDisconnect: {addListener() {}},
                  postMessage(m) { this.posted.push(m); }, disconnect() {}};
    const c = {console, self: {MephistoReviewCore: {MATE_CP: 100000}}, chrome: {runtime: {connect: () => port}},
               setTimeout: (f, ms) => setTimeout(f, Math.min(ms, 50)), clearTimeout, setInterval, clearInterval, Promise};
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const eng = new c.self.MephistoEngines.NativeEngine('stockfish18-native#options', {multipv: 1, threads: 1, hash: 16, limitKind: 'time', limitValue: 300});
    eng.port = port;   // connected; start()'s configure is not under test
    const verdict = eng.analyse('rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1', 'w')
        .then(() => 'resolved', (e) => 'rejected: ' + e.message);
    eng.dispose();
    const got = await Promise.race([verdict, new Promise(r => setTimeout(() => r('still pending'), 300))]);
    ok('X1-3: NativeEngine.dispose rejects the analyse it was waiting on ("engine disposed"), instead of leaving it pending forever',
       got === 'rejected: engine disposed', got);
})().catch(e => { fails++; console.log('FAIL X1-3 check threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.347 GAP-14: a WASM Stockfish on an options page is switched to Chess960 for a Chess960 game, and only then ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sentTo = async (name, variant) => {
        const sent = []; let hear;
        const c = vm.createContext({console, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
            chrome: {runtime: {connect: () => ({postMessage() {}, disconnect() {}}), onMessage: {addListener: f => { hear = f; }, removeListener() {}},
                sendMessage: async (m) => {
                    if (m.cmd === 'uci') sent.push(m.line);
                    const back = m.cmd === 'init' ? {kind: 'ready'} : m.line === 'isready' ? {kind: 'line', line: 'readyok'} : null;
                    if (back) setImmediate(() => hear({fromOffscreen: true, clientId: m.clientId, ...back}));
                }}}});
        c.self = c; c.MephistoReviewCore = {MATE_CP: 100000};
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
        const e = new c.MephistoEngines.WasmEngine(name, {variant, threads: 1, hash: 16, multipv: 1});
        await e.start(); e.dispose();
        return sent;
    };
    const on = 'setoption name UCI_Chess960 value true', at = async (...a) => (await sentTo(...a)).includes(on);
    const s = await sentTo('stockfish-19-nnue', 'fischerandom');
    ok('GAP-14: a Chess960 game switches UCI_Chess960 on, before the engine is asked anything', s.includes(on) && s.indexOf(on) < s.indexOf('isready'), s);
    ok('GAP-14: ...a standard game does not, nor does Fairy, which gets the variant itself',
       !await at('stockfish-19-nnue', 'chess') && !await at('fairy-stockfish-14-nnue', 'fischerandom'));
})().catch(e => { fails++; console.log('FAIL GAP-14 Chess960 check threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 REVIEWA-3 / REGRESS-3: Stop on a native-engine review stops, it does not re-search ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The real NativeEngine over a fake host that behaves like uci-native-host.py: a newer analyse
    // bumps the request counter and the running one answers `superseded` with the lines it had.
    const posted = [];
    let held = null, listener = null;
    const answer = (f) => Promise.resolve().then(() => listener(f));
    const port = {
        onMessage: {addListener: (f) => { listener = f; }}, onDisconnect: {addListener() {}},
        postMessage: (m) => {
            posted.push(m);
            if (m.cmd !== 'analyse') return answer({id: m.id, ok: true});
            if (m.time === 1) {   // the kill switch: supersede the running search
                if (held != null) answer({id: held, superseded: true, lines: [{score: 31, pv: ['e2e4'], depth: 9}]});
                held = null;
                return answer({id: m.id, lines: []});
            }
            if (port.holdNext) { held = m.id; port.holdNext = false; return; }
            if (port.supersedeNext) { port.supersedeNext = false; return answer({id: m.id, superseded: true, lines: []}); }
            answer({id: m.id, lines: [{score: 20, pv: ['d2d4'], depth: 30}]});
        },
    };
    const c = vm.createContext({console, Promise, Map, Error, Math, Array, Object, JSON, String, Number,
        // the 1 s retry pause runs at once; the long backstops never fire in this test
        setTimeout: (f, ms) => (ms <= 1000 ? setTimeout(f, 1) : 0), clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        chrome: {runtime: {connect: () => port}}});
    c.self = c; c.MephistoReviewCore = {MATE_CP: 100000};
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const e = new c.MephistoEngines.NativeEngine('sf19-native', {limitKind: 'time', limitValue: 300000, multipv: 1, threads: 1, hash: 16});
    await e.start();
    const full = () => posted.filter(m => m.cmd === 'analyse' && m.time !== 1).length;
    port.holdNext = true;
    const run = e.analyse('8/8/8/8/8/8/8/K6k w - - 0 1', 'w');
    await new Promise(r => setTimeout(r, 5));
    e.stopSearch();
    const res = await Promise.race([run, new Promise(r => setTimeout(() => r('hung'), 200))]);
    ok('REVIEWA-3: Stop resolves the running analyse with the lines it had', res !== 'hung' && res.lines?.[0]?.pv?.[0] === 'e2e4', res);
    ok('REVIEWA-3: ...and the stopped position is not searched again at full budget', full() === 1, full());
    // a supersede that is not this engine's Stop (a configure cut) is still asked again
    port.supersedeNext = true;
    const again = await e.analyse('8/8/8/8/8/8/8/K6k w - - 0 1', 'w');
    ok('REVIEWA-3: a supersede that was not a Stop still re-asks the position', again.lines?.[0]?.pv?.[0] === 'd2d4' && full() === 3, [again, full()]);
    const src = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    ok('REGRESS-3: the error no longer blames another tab, which per-port hosts ruled out', !/another tab is using this native engine/.test(src));
})().catch(e => { fails++; console.log('FAIL REVIEWA-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.330 follow-up L31: Settings' "DTZ only" download says it needs WDL (a DTZ-only folder never answers) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales';
    const bad = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
        .filter(f => !/WDL/.test(JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))['set.tb_kind_dtz'] || ''));
    ok('L31: every locale\'s "DTZ only" label names WDL as needed', bad.length === 0, bad);
    const html = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const opt = (/<option data-i18n="set\.tb_kind_dtz"[^>]*>([^<]*)</.exec(html) || [])[1];
    ok('L31: ...and so does the page\'s own fallback text', /WDL/.test(opt || ''), opt);
    ok('L31: the Settings tooltip no longer says either half works alone', !/Either alone works/.test(html));
}
// ---- audit 3.1.330 follow-up L42: native-host setup text fits the OS (Windows has no installer script) and names no script ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const load = (navigator) => { const c = vm.createContext({TypeError, Error, Object, String, RegExp, navigator}); c.self = c;
        try { vm.runInContext(src, c); c.MephistoI18n.setFallback(en); } catch (e) { return null; } return c.MephistoI18n; };
    const run = (I, f) => { try { return f(I); } catch (e) { return 'threw ' + e.message; } };
    const win = load({userAgentData: {platform: 'Windows'}, platform: 'Win32'}), winOld = load({platform: 'Win32'}), mac = load({userAgentData: {platform: 'macOS'}, platform: 'MacIntel'}), none = load(undefined);
    const e01 = (I) => run(I, I => I.errText('MPH-E01'));
    ok('L42: on Windows MPH-E01 says to follow the README\'s Windows steps (there is no installer script there)',
       /Windows steps/.test(e01(win)) && e01(win) === e01(winOld) && !/installer|\.sh/.test(e01(win)), e01(win));
    ok('L42: ...on macOS/Linux it says to run the installer, without naming the script', /native-host installer/.test(e01(mac)) && !/\.sh/.test(e01(mac)) && e01(none) === e01(mac), e01(mac));
    ok('L42: ...each OS\'s registry English is en.json\'s text', win && mac && en[win.ERRORS['MPH-E01'].key] === win.ERRORS['MPH-E01'].en && en[mac.ERRORS['MPH-E01'].key] === mac.ERRORS['MPH-E01'].en
       && win.ERRORS['MPH-E01'].key !== mac.ERRORS['MPH-E01'].key);
    ok('L42: nativeSetup/nativeUpdate give the per-OS step', run(win, I => I.nativeSetup()) === en['native.setup_win'] && run(mac, I => I.nativeSetup()) === en['native.setup']
       && run(win, I => I.nativeUpdate()) === en['native.update_win'] && run(mac, I => I.nativeUpdate()) === en['native.update'], [run(win, I => I.nativeSetup()), run(mac, I => I.nativeUpdate())]);
    const dir = ROOT + '/src/i18n/locales', keys = ['err.E01', 'err.E01_win', 'native.setup', 'native.setup_win', 'native.update', 'native.update_win', 'panel.native_host_down', 'set.tip.tb_path'];
    const bad = fs.readdirSync(dir).flatMap(f => { const l = JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8')); return keys.filter(k => !l[k] || /install\.sh/.test(l[k]) || (k === 'panel.native_host_down' && !/\{hint\}/.test(l[k]))).map(k => f + ' ' + k); });
    ok('L42: every locale has the new keys, and none of the setup texts names install.sh', bad.length === 0, bad);
    const code = [...panelFiles().map(f => '/' + f), '/src/scripts/background-script.js', '/src/options/util/engines.js', '/src/options/pages/settings/general/general.html']
        .flatMap(f => fs.readFileSync(ROOT + f, 'utf8').split('\n').filter(l => !/^\s*\/\//.test(l) && /run native-host\/install\.sh|re-run native-host\/install\.sh|needs native-host\/install\.sh|run its installer once/.test(l)).map(l => f + ': ' + l.trim().slice(0, 80)));
    ok('L42: no panel, worker or options message names the script any more (they go through the per-OS step)', code.length === 0, code);
}
// ---- audit 3.1.331 REVIEW4PC-4: a PGN4 the host refuses names the move that broke, not only its token ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    // the REAL review-4pc.js; the fake host answers the pgn4 the way tetrarch-host.py do_pgn4 does
    const shown = async (reply, lang) => {
        const c = vm.createContext({console, setTimeout, Promise, Error, Map, Math, Array, Object, String, Number, JSON});
        c.self = c;
        c.chrome = {runtime: {connect() {
            const L = [];
            return {onMessage: {addListener: (f) => L.push(f)}, onDisconnect: {addListener() {}}, disconnect() {},
                postMessage(m) { setTimeout(() => L.forEach(f => f({...reply, id: m.id, done: true})), 0); }};
        }}};
        if (lang) {
            vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
            c.MephistoI18n.setFallback(locs.en); c.MephistoI18n.setStrings(lang, locs[lang]);
        }
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8'), c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/options/pages/review/review-4pc.js', 'utf8'), c);
        try { await c.Mephisto4PC.runReview('x'); return 'no error'; } catch (e) { return e.message; }
    };
    const exp = (lang) => locs[lang]['rv.4pc_error_at_ply'] ? locs[lang]['rv.4pc_error_at_ply'].replace('{error}', 'Qn8-m3 is not legal for G here').replace('{n}', '8') : 'no key';
    const bad = {error: 'Qn8-m3 is not legal for G here', ply: 7};
    let m = await shown(bad);
    ok('REVIEW4PC-4: the host\'s error keeps its words and gains the move it broke at (the 8th written, 0-based ply 7)',
       m.startsWith('Qn8-m3 is not legal for G here') && /\bmove 8\b/.test(m), m);
    m = await shown(bad, 'en');
    ok('REVIEW4PC-4: ...through i18n, English', m === exp('en'), m);
    m = await shown(bad, 'de');
    ok('REVIEW4PC-4: ...and in the page language', m === exp('de') && m !== exp('en'), m);
    m = await shown({error: 'Tetrarch package unavailable (x): y', ply: null});
    ok('REVIEW4PC-4: an error with no ply is passed through as it was', m === 'Tetrarch package unavailable (x): y', m);
    const miss = Object.entries(locs).filter(([k, l]) => !/\{error\}/.test(l['rv.4pc_error_at_ply'] || '') || !/\{n\}/.test(l['rv.4pc_error_at_ply'])
        || (k !== 'en' && l['rv.4pc_error_at_ply'] === locs.en['rv.4pc_error_at_ply'])).map(([k]) => k);
    ok('REVIEW4PC-4: the message is translated in all 14 locales, each keeping {error} and {n}', Object.keys(locs).length === 14 && miss.length === 0, miss);
})();
// ---- audit 3.1.331 GENERAL-1: every settings -/+ stepper moves by exactly the input's own step ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    initSteppers() {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const attr = (tag, a) => (new RegExp(`\\b${a}="([^"]*)"`).exec(tag) || [])[1];
    // every <span class="set-step"> on the page: its two buttons and the number input between them
    const rows = [...gh.matchAll(/<span class="set-step">([\s\S]*?)<\/span>/g)].map(m => {
        const inTag = (/<input[^>]*>/.exec(m[1]) || [''])[0];
        const input = {id: attr(inTag, 'id'), min: attr(inTag, 'min') ?? '', max: attr(inTag, 'max') ?? '', step: attr(inTag, 'step') ?? '', value: '', dispatchEvent() {}};
        const btns = [...m[1].matchAll(/<button[^>]*class="set-step-btn"[^>]*>/g)].map(b => {
            const btn = {dataset: {step: attr(b[0], 'data-step')}, parentElement: {querySelector: () => input}, addEventListener: (t, f) => { btn.click = f; }};
            return btn;
        });
        return {input, btns};
    });
    const c = vm.createContext({Event: class { constructor(t) { this.type = t; } }, Math});
    c.document = {querySelectorAll: () => rows.flatMap(r => r.btns)};
    let bad = ['initSteppers not found'];
    try {
        vm.runInContext(`({${body}}).initSteppers()`, c);
        bad = [];
        for (const {input, btns} of rows) {
            const step = +input.step || 1;
            // start one step inside the range so the clamp cannot hide a wrong size
            const start = (input.min !== '' ? +input.min : 0) + step;
            for (const btn of btns) {
                input.value = String(start);
                btn.click();
                const want = start + Math.sign(+btn.dataset.step) * step;
                const lim = Math.min(input.max !== '' ? +input.max : Infinity, Math.max(input.min !== '' ? +input.min : -Infinity, want));
                if (+input.value !== lim) bad.push(`${input.id} ${btn.dataset.step}: ${start} -> ${input.value}, want ${lim}`);
            }
        }
    } catch (e) { bad = ['threw ' + e.message]; }
    ok('GENERAL-1: every -/+ button on the settings page moves its field by one input step (not step*step)', rows.length >= 12 && bad.length === 0, bad.length ? bad : rows.length);
    // Auto Resign's stepper is the "0 = off" view over auto_resign_cp now (SIMP-OFF), same step
    const resign = rows.find(r => r.input.id === 'auto_resign_view');
    if (resign) { resign.input.value = '900'; resign.btns[0].click(); }
    ok('GENERAL-1: ...Auto Resign 900 with "-" gives 800, not 100', resign && +resign.input.value === 800, resign && resign.input.value);
}
// ---- audit 3.1.331 GENERAL-2: one tablebase download at a time (Stop then Download, double-click) ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // the download's helpers and run, and its wiring in initTablebaseFolder
    const wire = (gj.match(/^ {8}\$\('tb_download'\)\?\.addEventListener\('click', \(\) => downloadTablebases\(say, notifyWorker\)\);\n {8}if \(tbDownload\.run\?\.started\)[^\n]*$/m) || [''])[0]
    const body = wire && ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n') + '\n' + wire;
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // the real download handler over a 12-file 3-4-5 WDL listing, a folder in memory and a fetch that
    // honours its abort signal; `live` counts the file fetches in flight at once
    const env = () => {
        const log = [], els = {}, files = {}, st = {fetches: 0, live: 0, maxLive: 0};
        const mk = (id) => (els[id] = els[id] || {id, textContent: '', value: '', disabled: false, handlers: {}, addEventListener(ev, fn) { this.handlers[ev] = fn; }});
        mk('tb_download_men').value = '345'; mk('tb_download_kind').value = 'wdl';
        const handle = {
            requestPermission: async () => 'granted', removeEntry: async () => {},
            getFileHandle: async (name, o) => {
                if (!files[name] && !(o && o.create)) throw new Error('NotFoundError');
                files[name] = files[name] || {size: 0};
                return {getFile: async () => ({size: files[name].size}),
                    createWritable: async () => ({write: async (buf) => { await sleep(2); files[name].size = buf.byteLength; }, close: async () => {}}),
                    move: async (to) => { files[to] = {size: files[name].size}; delete files[name]; }};
            },
        };
        const listing = Array.from({length: 12}, (_, i) => `<a href="K${i}vK.rtbw">K${i}vK.rtbw</a>   07-Dec-2013 02:14   100`).join('\n');
        const fetchFn = async (url, opt = {}) => {
            if (url.endsWith('/')) return {ok: true, text: async () => listing};
            st.fetches++; st.live++; st.maxLive = Math.max(st.maxLive, st.live);
            try {
                await new Promise((res, rej) => {
                    const t = setTimeout(res, 30);
                    opt.signal?.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
                });
            } finally { st.live--; }
            return new Response(new Uint8Array(100));
        };
        const ctx = {$: mk, say: (t, bad) => log.push((bad ? '[BAD] ' : '') + t), notifyWorker() {}, fetch: fetchFn, confirm: () => true,
            console: {warn() {}, log() {}}, AbortController, self: {MephistoTbStore: {getHandle: async () => handle}},
            t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m)), chrome: {permissions: {request: async () => true}}, MephistoI18n: {errText: (c) => `ERR ${c}`, num: (x, d = 0) => x.toFixed(d)}, tbDownload: {run: null}};
        ctx.MephistoI18n.t = ctx.t;   // downloadTablebases translates through MephistoI18n.t
        new Function(...Object.keys(ctx), body)(...Object.values(ctx));
        const btn = els.tb_download;
        return {log, st, files, btn, click: () => (btn.disabled ? Promise.resolve() : btn.handlers.click())};
    };
    const done = (e) => Object.keys(e.files).filter(k => !k.endsWith('.part') && e.files[k].size === 100).length;
    const last = (e) => e.log[e.log.length - 1] || '';
    if (!body) { ok('GENERAL-2: the download handler slices out of general.js', false); return; }
    // (a) Stop mid-run, press Download at once, then again once the button is back
    {
        const e = env();
        const r1 = e.click();
        await sleep(45);                  // first run is fetching
        e.click();                        // Stop
        const afterStop = {disabled: e.btn.disabled, text: e.btn.textContent};
        const r2 = e.click();             // Download again straight away
        await Promise.all([r1, r2]);
        await sleep(10);
        const stoppedLine = last(e);
        await e.click();                  // Download again once that run has settled: the resume
        await sleep(10);
        ok('GENERAL-2: right after Stop the button is disabled until the stopped run has settled', afterStop.disabled === true, afterStop);
        ok('GENERAL-2: ...a Download pressed then does not start a second run beside the stopped one (never more than 4 fetches in flight)', e.st.maxLive <= 4, e.st.maxLive);
        ok('GENERAL-2: ...the stopped run ends as "Stopped." with nothing failed (an aborted fetch is not a failed file)', /^Stopped\. /.test(stoppedLine) && !/failed/.test(stoppedLine), stoppedLine);
        ok('GENERAL-2: ...the resume then finishes the set: "Done.", all 12 files whole, button usable', /^Done\. /.test(last(e)) && done(e) === 12 && !e.btn.disabled && e.btn.textContent === 'Download tables',
           [last(e), done(e), e.btn.disabled, e.btn.textContent]);
        ok('GENERAL-2: ...and fetched each file at most twice over both runs (no doubled run)', e.st.fetches <= 12 + 4, e.st.fetches);
    }
    // (b) a double-click: the second click lands while the first is still in its permission checks
    {
        const e = env();
        await Promise.all([e.click(), e.click()]);
        await sleep(10);
        ok('GENERAL-2: a double-click downloads the set once (12 fetches for 12 files) and ends "Done."', e.st.fetches === 12 && /^Done\. 12 downloaded/.test(last(e)), [e.st.fetches, last(e)]);
    }
})();
// ---- the six-man download says, before it starts, that the browser cannot read that set ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const body = ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'groupDigits', 'fmtNum', 'tbParseIndex', 'tbBtn', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n');
    const asked = async (men, kind) => {
        const said = [], els = {tb_download_men: {value: men}, tb_download_kind: {value: kind}, tb_download: {}};
        const t = (k, d, v) => `[${k}] ` + d.replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m));
        const ctx = {$: (id) => els[id], AbortController, console: {warn() {}, log() {}}, chrome: {permissions: {request: async () => true}},
            confirm: (q) => { said.push(q); return false; }, tbDownload: {run: null},
            self: {MephistoTbStore: {getHandle: async () => ({requestPermission: async () => 'granted'})}},
            fetch: async () => ({ok: true, text: async () => '<a href="KQvK.rtbw">KQvK.rtbw</a>   07-Dec-2013 02:14   20000000000'}),
            MephistoI18n: {t, errText: (c) => c, num: (x, d = 0) => x.toFixed(d)}};
        await new Function(...Object.keys(ctx), body + '\nreturn downloadTablebases(() => {}, () => {});')(...Object.values(ctx));
        return said;
    };
    const six = await asked('6', 'wdl'), both = await asked('both', 'dtz'), small = await asked('345', 'both');
    const note = (q) => q.length === 1 && q[0].startsWith('[set.tb_big_online] ') && q[0].includes('[set.tb_confirm_big] ');
    ok('TB-SIX: the question before a download with six-man tables starts with the browser\'s limit', note(six) && note(both), [six, both]);
    ok('TB-SIX: ...a 3-4-5 download asks about the size alone', small.length === 1 && small[0].startsWith('[set.tb_confirm_big] '), small);
})();
// ---- audit 3.1.331 GENERAL-3: a tablebase download that runs out of space ends on MPH-T06, not a plain "Stopped." ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // the download's helpers and run, and its wiring in initTablebaseFolder
    const wire = (gj.match(/^ {8}\$\('tb_download'\)\?\.addEventListener\('click', \(\) => downloadTablebases\(say, notifyWorker\)\);\n {8}if \(tbDownload\.run\?\.started\)[^\n]*$/m) || [''])[0]
    const body = wire && ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n') + '\n' + wire;
    if (!body) { ok('GENERAL-3: the download handler slices out of general.js', false); return; }
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // the real download handler over 12 files; the folder fills up on the 3rd write
    const log = [], els = {}, files = {};
    let writes = 0;
    const mk = (id) => (els[id] = els[id] || {id, textContent: '', value: '', disabled: false, handlers: {}, addEventListener(ev, fn) { this.handlers[ev] = fn; }});
    mk('tb_download_men').value = '345'; mk('tb_download_kind').value = 'wdl';
    const handle = {
        requestPermission: async () => 'granted', removeEntry: async () => {},
        getFileHandle: async (name, o) => {
            if (!files[name] && !(o && o.create)) throw new Error('NotFoundError');
            files[name] = files[name] || {size: 0};
            return {getFile: async () => ({size: files[name].size}),
                createWritable: async () => ({write: async (buf) => {
                    await sleep(2);
                    if (++writes >= 3) { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; }
                    files[name].size = buf.byteLength;
                }, close: async () => {}}),
                move: async (to) => { files[to] = {size: files[name].size}; delete files[name]; }};
        },
    };
    const listing = Array.from({length: 12}, (_, i) => `<a href="K${i}vK.rtbw">K${i}vK.rtbw</a>   07-Dec-2013 02:14   100`).join('\n');
    const fetchFn = async (url) => {
        if (url.endsWith('/')) return {ok: true, text: async () => listing};
        await sleep(10);
        return new Response(new Uint8Array(100));
    };
    const ctx = {$: mk, say: (t, bad) => log.push((bad ? '[BAD] ' : '') + t), notifyWorker() {}, fetch: fetchFn, confirm: () => true,
        console: {warn() {}, log() {}}, AbortController, self: {MephistoTbStore: {getHandle: async () => handle}},
        t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m)), chrome: {permissions: {request: async () => true}}, MephistoI18n: {errText: (c) => `ERR ${c}`, num: (x, d = 0) => x.toFixed(d)}, tbDownload: {run: null}};
    ctx.MephistoI18n.t = ctx.t;   // downloadTablebases translates through MephistoI18n.t
    new Function(...Object.keys(ctx), body)(...Object.values(ctx));
    await els.tb_download.handlers.click();
    await sleep(10);
    const last = log[log.length - 1] || '';
    ok('GENERAL-3: out of space, the line left on screen is MPH-T06 (marked bad), with the counts after it', /^\[BAD\] ERR MPH-T06 \d+ downloaded/.test(last) && /failed\. Press Check to verify\.$/.test(last), last);
    ok('GENERAL-3: ...not the "Stopped." summary a pressed Stop gives', !/Stopped\./.test(last), last);
})();
// ---- audit 3.1.347 GAP-03: a tablebase download outlives a dropped connection ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const {fakeClock} = require('../fake-world');
    // what the source may not have yet is left out, so these checks also run against an older one
    const NAMES = ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'];
    const body = NAMES.map(n => { try { return declSrc(gj, n); } catch (e) { return ''; } }).join('\n') + '\nreturn () => downloadTablebases(say, () => {});';
    const named = (name) => Object.assign(new Error(name), {name});
    // the real download over 40 files of 100 bytes on a clock of its own. A request takes 100 ms; serve(name, at, n)
    // may answer it otherwise: a status, 'drop', 'silent' (nothing after the first byte), 'slow', or a body size
    const run = ({serve = () => 200, write = () => {}, files = 40, retryAfter, list} = {}) => {
        const clock = fakeClock(), log = [], disk = {}, reqs = {}, sent = [], els = {tb_download_men: {value: '345'}, tb_download_kind: {value: 'wdl'}};
        const wait = (ms, signal) => new Promise((res, rej) => { const cut = () => rej(named('AbortError')); if (signal?.aborted) return cut();
            clock.setTimeout(res, ms); signal?.addEventListener('abort', cut); });
        const fetch = async (url, {signal} = {}) => {
            if (url.endsWith('/')) { await wait(list || 1, signal); return {ok: true, text: async () => Array.from({length: files}, (_, i) => `<a href="K${i}vK.rtbw">K${i}vK.rtbw</a>   07-Dec-2013 02:14   100`).join('\n')}; }
            const name = url.split('/').pop(), n = reqs[name] = (reqs[name] || 0) + 1; sent.push(clock.at());
            const how = serve(name, clock.at(), n);
            if (how === 'drop') throw new TypeError('Failed to fetch');
            await wait(100, signal);
            const status = how >= 400 ? how : 200, size = typeof how === 'number' && how < 200 ? how : 100, left = how === 'slow' || how === 'silent' ? Array(5).fill(20) : [size];
            return {ok: status === 200, status, headers: {get: k => k === 'retry-after' && retryAfter ? String(retryAfter) : null}, arrayBuffer: async () => new ArrayBuffer(size),
                body: {getReader: () => ({read: async () => { if (how === 'silent' && left.length < 5) await wait(1e12, signal); if (how === 'slow') await wait(20000, signal);
                    return left.length ? {done: false, value: new Uint8Array(left.pop())} : {done: true}; }})}};
        };
        const handle = {requestPermission: async () => 'granted', getFileHandle: async (name, o) => {
            if (!(name in disk) && !o?.create) throw named('NotFoundError');
            return {getFile: async () => ({size: disk[name]}), createWritable: async () => ({write: async (b) => { write(name, clock.at()); disk[name] = b.byteLength; }, close: async () => {}}),
                move: async (to) => { disk[to] = disk[name]; delete disk[name]; }}; }};
        const env = {$: id => els[id] ||= {}, say: (x, bad) => log.push((bad ? '[BAD] ' : '') + x), fetch, confirm: () => true, console: {warn() {}}, AbortController, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
            Date: {now: clock.now}, self: {MephistoTbStore: {getHandle: async () => handle}}, chrome: {permissions: {request: async () => true}}, tbDownload: {run: null},
            MephistoI18n: {errText: c => `ERR ${c}`, num: (x, d = 0) => x.toFixed(d), t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m)}};
        const click = new Function(...Object.keys(env), body)(...Object.values(env));
        const whole = () => Object.entries(disk).filter(([k, v]) => k.endsWith('.rtbw') && v === 100).length, wrong = () => Object.entries(disk).filter(([k, v]) => k.endsWith('.rtbw') && v !== 100).length;
        return {clock, log, disk, reqs, sent, click, whole, wrong, last: () => log.at(-1), tally: () => (/(\d+) downloaded.*?(\d+) already there(?:, (\d+) failed)?/.exec(log.at(-1)) || []).slice(1).map(x => +x || 0)};
    };
    const all = async (o) => { const r = run(o); const p = r.click(); await r.clock.run(); await p; return r; };

    // the connection is away for a minute, half a second into the run
    let r = await all({serve: (n, at) => at > 500 && at < 60500 ? 'drop' : 200});
    ok('GAP-03: a minute without a connection fails no file: the run waits and brings them all', r.whole() === 40 && /^Done\. 40 downloaded/.test(r.last()) && r.tally().join() === '40,0,0', [r.whole(), r.last()]);
    ok('GAP-03: ...it says what it waits for, and asks a handful of times, not once per file', r.log.some(l => /next try in 5 s$/.test(l)) && r.sent.filter(at => at > 500 && at < 60500).length <= 16, r.sent.filter(at => at > 500 && at < 60500));
    r = await all({serve: (n, at) => at > 500 && at < 2000 ? 429 : 200, retryAfter: 40});
    ok('GAP-03: a 429 is waited out for as long as the server asks (Retry-After)', r.whole() === 40 && r.sent.every(at => at < 700 || at > 40000), r.sent);
    // a server that stays away
    r = await all({serve: (n, at) => at > 500 ? 503 : 200});
    const asked = r.sent.filter(at => at > 500).length, [got, there, lost] = r.tally();
    ok('GAP-03: a server that stays down ends the run after a bounded number of tries, on MPH-T08, and every file is counted once', /^\[BAD\] ERR MPH-T08 /.test(r.last()) && asked <= 40
       && got === r.whole() && got + there + lost === 40 && r.clock.at() < 15 * 60000, [r.last(), asked, r.clock.at()]);
    // one bad file among good ones
    r = await all({serve: (n) => n === 'K7vK.rtbw' ? 404 : 200});
    ok('GAP-03: a 404 fails at once and holds nobody up', r.reqs['K7vK.rtbw'] === 1 && r.tally().join() === '39,0,1' && r.clock.at() < 60000, [r.last(), r.reqs['K7vK.rtbw']]);
    r = await all({serve: (n) => n === 'K7vK.rtbw' ? 500 : 200});
    ok('GAP-03: a file the server always fails on is given up after a bounded number of tries, the others are in', r.reqs['K7vK.rtbw'] === 10 && r.whole() === 39 && r.tally().join() === '39,0,1', [r.last(), r.reqs['K7vK.rtbw']]);
    r = await all({serve: (n) => n === 'K7vK.rtbw' ? 60 : n === 'K8vK.rtbw' ? 120 : 200});
    ok('GAP-03: a whole answer of the wrong size never gets a table\'s name, and is asked for three times', r.wrong() === 0 && r.reqs['K7vK.rtbw'] === 3 && r.reqs['K8vK.rtbw'] === 3 && r.tally().join() === '38,0,2', [r.wrong(), r.reqs, r.last()]);
    r = await all({serve: (n, at, k) => n === 'K7vK.rtbw' && k === 1 ? 'silent' : n === 'K8vK.rtbw' ? 'slow' : 200});
    ok('GAP-03: a connection that goes quiet is given up after 30 s and tried again; a slow one is not cut', r.whole() === 40 && r.reqs['K7vK.rtbw'] === 2 && r.reqs['K8vK.rtbw'] === 1, [r.last(), r.reqs['K7vK.rtbw'], r.reqs['K8vK.rtbw']]);
    // Stop
    r = run({serve: (n, at) => at > 500 ? 'drop' : 200});
    let p = r.click(); await r.clock.run(3000);
    let at = r.clock.at(), left = r.clock.left().length; r.click(); await p;
    ok('GAP-03: Stop ends workers that wait at once, with no timer left and nothing counted as failed', left > 0 && r.clock.at() === at && r.clock.left().length === 0 && /^Stopped\. /.test(r.last()) && r.tally()[2] === 0, [r.last(), left, r.clock.left()]);
    r = run({list: 60000}); p = r.click(); await r.clock.run(1000); r.click();
    await Promise.race([p, new Promise(x => setTimeout(x, 200))]);
    ok('GAP-03: Stop works while the file list is being read, and is not reported as a failed list', /^Stopped\. /.test(r.last()) && !r.sent.length, r.last());
    // the folder's own refusals are not the network's
    r = await all({write: (n, t) => { if (t > 500) throw named('QuotaExceededError'); }, serve: (n) => n === 'K13vK.rtbw' ? 503 : 200});
    ok('GAP-03: a full disk ends the run at once, with other workers waiting, and is not tried again', /^\[BAD\] ERR MPH-T06 /.test(r.last()) && r.clock.at() < 7000 && r.sent.length < 40, [r.last(), r.clock.at(), r.sent.length]);
    r = await all({write: () => { throw named('NotAllowedError'); }});
    ok('GAP-03: withdrawn write access ends the run on MPH-T03 instead of downloading every file for nothing', /^\[BAD\] ERR MPH-T03 /.test(r.last()) && r.sent.length <= 4 && r.whole() === 0, [r.last(), r.sent.length]);
    r = await all({write: (n) => { if (n.startsWith('K7vK')) throw named('InvalidStateError'); }});
    ok('GAP-03: any other failed write costs that one file and no second download', r.reqs['K7vK.rtbw'] === 1 && r.tally().join() === '39,0,1' && r.clock.at() < 60000, [r.last(), r.reqs['K7vK.rtbw']]);
})().catch(e => { fails++; console.log('FAIL GAP-03 threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 APPEARANCE-1: the colour-blind palette gives every arrow family its own colour ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    // the table moved to config-store.js when the button became the Arrow Palette select (SIMP-PAL)
    const csrc = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const CB = vm.runInNewContext('(' + /ARROW_COLORBLIND: (\{[\s\S]*?\}),/.exec(csrc)[1] + ')');
    const fams = [...aj.matchAll(/\['(arrow_color_\w+)', '#[0-9a-f]{6}'\]/g)].map(m => m[1]);
    ok('APPEARANCE-1: the palette sets exactly the families the page has', fams.length === 15
       && Object.keys(CB).sort().join() === fams.sort().join(), Object.keys(CB));
    const by = {};
    for (const [k, v] of Object.entries(CB)) (by[v.toLowerCase()] ||= []).push(k);
    const dup = Object.values(by).filter(ks => ks.length > 1);
    ok('APPEARANCE-1: no two families share a colour (tablebase was line 3, refutation was the threat)', !dup.length, dup);
    const rgb = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
    const dist = (a, b) => Math.hypot(...rgb(CB[a]).map((x, n) => x - rgb(CB[b])[n]));
    ok('APPEARANCE-1: ...and the greys sit well apart (forced-theirs vs human reply was 22.5 RGB units)',
       dist('arrow_color_forced_theirs', 'arrow_color_human_reply') > 60 && dist('arrow_color_pv_walk', 'arrow_color_human_reply') > 60,
       [dist('arrow_color_forced_theirs', 'arrow_color_human_reply'), dist('arrow_color_pv_walk', 'arrow_color_human_reply')]);
}
// ---- audit 3.1.331 APPEARANCE-2 / OPTIONSFRAMEWORK-3: a language (re)apply keeps the 250 ms tooltip delay ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    const ssrc = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const delays = [];
    const c = vm.createContext({
        MephistoI18n: {lang: 'de', use: async () => {}, apply: () => {}},
        MephistoConfig: {get: () => '"de"'},
        document: {documentElement: {}, querySelectorAll: () => [], getElementById: () => null},
        M: {Tooltip: {init: (els, opts) => delays.push(opts && opts.enterDelay)}},
    });
    vm.runInContext(declSrc(osrc, 'applyLanguage') + '\n' + declSrc(osrc, 'syncTabTitle') + '\nthis.applyLanguage = applyLanguage;', c);
    const page = /decorateTooltips\(\) \{[\s\S]*?M\.Tooltip\.init\([^,]+, \{enterDelay: (\d+)\}\)/.exec(ssrc);
    (async () => {
        await c.applyLanguage('de');
        ok('APPEARANCE-2: re-applying the language (which the Appearance page does while filling its form) rebuilds tooltips at the settings pages\' own delay',
           page && delays.length === 1 && delays[0] === Number(page[1]) && delays[0] <= 250, [delays, page && page[1]]);
    })();
}
// ---- audit 3.1.331 OPTIONSFRAMEWORK-1: an options-page load superseded by a newer one touches nothing ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // every pending step is a microtask or a 0 ms timer (the hashchange event), so a few 5 ms waits
    // drain it whatever else the suite has running
    const settle = async () => { for (let i = 0; i < 6; i++) await sleep(5); };
    // the real options.js shell on a stub DOM; require() answers at once, except for the pages in
    // `hold`, which wait for release()
    const shell = (hash, hold) => {
        const doc = {}, win = {}, calls = [], held = new Set(hold), waiting = [];
        const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
        const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
        const navUl = {id: 'nav-mobile', tagName: 'UL', classList: cls};
        const anchors = {};
        for (const p of ['settings/general', 'analysis', 'about']) {
            const li = {id: '', tagName: 'LI', classList: cls, parentElement: navUl};
            anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, addEventListener(t, f) { this.onclick = f; }};
        }
        const content = {innerHTML: ''}, title = {innerText: ''};
        const loc = {h: hash, get hash() { return this.h; }, set hash(v) {
            v = v.startsWith('#') ? v : '#' + v; if (v === this.h) return; this.h = v;
            setTimeout(() => (win.hashchange || []).forEach(f => f({})), 0); }};
        const titles = {'settings/general': 'General Settings', analysis: 'Analysis', about: 'About'};
        const c = vm.createContext({console, setTimeout, Promise, JSON, Array, location: loc,
            M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
            MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
            chrome: {storage: {onChanged: {addListener() {}}}},   // UPDATER-5's focus listener
            MephistoI18n: {use: async () => {}, apply() {}, lang: 'en'},
            document: {addEventListener: on(doc), documentElement: {classList: cls},
                getElementById: (id) => anchors[id] || ({title, header: {scrollIntoView() {}}})[id] || null,
                querySelector: (s) => s === 'head' ? {appendChild() {}} : content,
                querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
                getElementsByClassName: () => []},
            require: async (path, type = 'js') => {
                const p = path.replace(/^pages\//, '').replace(/\/[^/]+$/, '');
                if (held.has(p)) await new Promise(r => waiting.push(r));
                if (type === 'html') return {innerHTML: 'html:' + p};
                if (type === 'css') return {};
                return {title: titles[p], page: {onInit() { calls.push(p + ' on ' + content.innerHTML); }}};
            }});
        c.window = c; c.addEventListener = on(win);
        vm.runInContext(osrc, c);
        doc.DOMContentLoaded.forEach(f => f());
        const click = (p) => { const a = anchors[p]; a.onclick({target: a}); loc.hash = a.hash; };  // handler, then the link's own navigation
        const release = () => { held.clear(); waiting.splice(0).forEach(r => r()); };
        return {calls, click, release, title, content};
    };
    (async () => {
        const a = shell('#about', []);
        await settle();
        a.click('settings/general'); a.click('settings/general');
        await settle();
        ok('OPTIONSFRAMEWORK-1: a double-click on Settings initialises the page once, not once per click (two exports per Export click)',
           JSON.stringify(a.calls) === JSON.stringify(['about on html:about', 'settings/general on html:settings/general']), a.calls);
        const b = shell('#analysis', ['analysis']);
        b.click('settings/general');
        await settle();
        b.release();
        await settle();
        ok('...a click on Settings while Analysis is still loading: Analysis never initialises on the General markup, and the title is General\'s',
           JSON.stringify(b.calls) === JSON.stringify(['settings/general on html:settings/general']) && b.title.innerText === 'General Settings'
           && b.content.innerHTML === 'html:settings/general', {calls: b.calls, title: b.title.innerText, html: b.content.innerHTML});
    })();
    // SettingsPage.onInit: a load superseded during its awaits wires no listener and builds nothing
    const spsrc = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    (async () => {
        const wired = [];
        const el = (id) => ({addEventListener: (t) => wired.push(id + ':' + t)});
        const c = vm.createContext({console, Promise, MephistoConfig: {ready: Promise.resolve(), get: () => null}, MephistoI18n: {apply() {}},
            M: {Tooltip: {init() {}}},
            document: {getElementById: (id) => ['reset_btn', 'export_btn', 'import_btn', 'import_file'].includes(id) ? el(id) : null,
                querySelectorAll: () => []}});
        c.window = c;
        vm.runInContext(spsrc + '; class P extends SettingsPage { init() { this.built = (this.built || 0) + 1; } pullConfigValues() {} }; var page = new P();', c);
        await c.page.onInit(() => false);
        const stale = {wired: wired.length, built: c.page.built || 0};
        await c.page.onInit(() => true);
        ok('OPTIONSFRAMEWORK-1: SettingsPage.onInit superseded while it waited wires no Reset/Export/Import listener and runs no init()',
           stale.wired === 0 && stale.built === 0, stale);
        ok('...the current load still wires all four and builds the page once', wired.length === 4 && c.page.built === 1, {wired, built: c.page.built});
    })();
}
// ---- audit 3.1.331 OPTIONSFRAMEWORK-2: browser Back/Forward on the options page loads the page the URL names ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const settle = async () => { for (let i = 0; i < 6; i++) await sleep(5); };   // microtasks and 0 ms hashchange timers only
    // the real options.js shell on a stub DOM: `pushes` counts history entries a hash write added,
    // traverse() is the browser's Back/Forward (the URL changes, then hashchange fires)
    const doc = {}, win = {}, calls = [];
    const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
    const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
    const navUl = {id: 'nav-mobile', tagName: 'UL', classList: cls};
    const anchors = {};
    for (const p of ['settings/general', 'analysis', 'about']) {
        const li = {id: '', tagName: 'LI', classList: cls, parentElement: navUl};
        anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, addEventListener(t, f) { this.onclick = f; }};
    }
    const content = {innerHTML: ''}, title = {innerText: ''};
    const fire = () => setTimeout(() => (win.hashchange || []).forEach(f => f({})), 0);
    const loc = {h: '#settings/general', pushes: 0, get hash() { return this.h; }, set hash(v) {
        v = v.startsWith('#') ? v : '#' + v; if (v === this.h) return; this.h = v; this.pushes++; fire(); }};
    const titles = {'settings/general': 'General Settings', analysis: 'Analysis', about: 'About'};
    const c = vm.createContext({console, setTimeout, Promise, JSON, Array, location: loc,
        history: {replaceState: (s, t, u) => { loc.h = u; }},
        M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
        MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
        chrome: {storage: {onChanged: {addListener() {}}}},   // UPDATER-5's focus listener
        MephistoI18n: {use: async () => {}, apply() {}, lang: 'en'},
        document: {addEventListener: on(doc), documentElement: {classList: cls},
            getElementById: (id) => anchors[id] || ({title, header: {scrollIntoView() {}}})[id] || null,
            querySelector: (s) => s === 'head' ? {appendChild() {}} : content,
            querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
            getElementsByClassName: () => []},
        require: async (path, type = 'js') => {
            const p = path.replace(/^pages\//, '').replace(/\/[^/]+$/, '');
            if (type === 'html') return {innerHTML: 'html:' + p};
            if (type === 'css') return {};
            return {title: titles[p], page: {onInit() { calls.push(p); }}};
        }});
    c.window = c; c.addEventListener = on(win);
    vm.runInContext(osrc, c);
    const click = (p) => { const a = anchors[p]; a.onclick({target: a}); loc.hash = a.hash; };  // handler, then the link's own navigation
    const traverse = (h) => { loc.h = h; fire(); };
    (async () => {
        doc.DOMContentLoaded.forEach(f => f());
        await settle();
        click('analysis');
        await settle();
        const clicked = calls.join();
        traverse('#settings/general');
        await settle();
        const back = {calls: calls.join(), title: title.innerText, html: content.innerHTML};
        traverse('#analysis');
        await settle();
        ok('OPTIONSFRAMEWORK-2: a nav click still loads its page exactly once', clicked === 'settings/general,analysis', clicked);
        ok('...Back from Analysis puts General on screen under its own title, Forward brings Analysis back',
           back.calls === 'settings/general,analysis,settings/general' && back.title === 'General Settings' && back.html === 'html:settings/general'
           && calls.join() === 'settings/general,analysis,settings/general,analysis' && title.innerText === 'Analysis', {back, now: calls.join()});
        const pushes = loc.pushes;
        traverse('#no-such-page');
        await settle();
        ok('...Back onto a hash no page has shows the default and REPLACES that entry, so the next Back is not bounced forward',
           calls[calls.length - 1] === 'settings/general' && loc.h === '#settings/general' && loc.pushes === pushes, {last: calls[calls.length - 1], hash: loc.h, pushed: loc.pushes - pushes});
    })();
}
// ---- audit 3.1.331 ENGINES-1: a native engine is configured for the variant it analyses, or refuses it ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ports = [];
    const mkPort = () => {
        let listener = null;
        const p = {posted: [], onMessage: {addListener: (f) => { listener = f; }}, onDisconnect: {addListener() {}}, disconnect() {},
            postMessage: (m) => { p.posted.push(m); Promise.resolve().then(() => listener({id: m.id, ok: true, lines: []})); }};
        ports.push(p);
        return p;
    };
    const c = vm.createContext({console, Promise, Map, Error, Math, Array, Object, JSON, String, Number,
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        chrome: {runtime: {connect: mkPort}}});
    c.self = c; c.MephistoReviewCore = {MATE_CP: 100000};
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const opts = (variant) => ({variant, limitKind: 'depth', limitValue: 22, multipv: 3, threads: 1, hash: 16});
    const zh = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR[] w KQkq - 0 1';
    const fairy = c.MephistoEngines.makeEngine('fairy-native', opts('crazyhouse'));
    await fairy.start();
    const conf = ports[0].posted[0];
    ok('ENGINES-1: Fairy-Stockfish (native) under Crazyhouse is configured with UCI_Variant crazyhouse, not chess',
       conf.cmd === 'configure' && conf.options.UCI_Variant === 'crazyhouse', conf);
    await fairy.analyse(zh, 'w');
    fairy.stopSearch();
    const kill = ports[0].posted[ports[0].posted.length - 1];
    ok('ENGINES-1: ...and its Stop kill switch asks the position it was analysing, which the variant\'s board accepts',
       kill.time === 1 && kill.fen === zh, kill);
    const std = c.MephistoEngines.makeEngine('sf-native', opts('chess'));
    await std.start();
    ok('ENGINES-1: standard chess still configures UCI_Variant chess', ports[1].posted[0].options.UCI_Variant === 'chess', ports[1].posted[0]);
    const before = ports.length;
    let err = null;
    try { await c.MephistoEngines.makeEngine('sf-native', opts('antichess')).start(); } catch (e) { err = e; }
    ok('ENGINES-1: a native engine that is not Fairy refuses a variant at start, with the reason, and opens no host',
       err && /standard chess only/.test(err.message) && /antichess/.test(err.message) && ports.length === before, err && err.message);
    const dir = ROOT + '/src/i18n/locales', locs = Object.fromEntries(fs.readdirSync(dir).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(dir + '/' + f, 'utf8'))]));
    const bad = Object.entries(locs).filter(([k, l]) => !/\{engine\}/.test(l['native.chess_only'] || '') || !/\{variant\}/.test(l['native.chess_only'])
        || (k !== 'en' && l['native.chess_only'] === locs.en['native.chess_only'])).map(([k]) => k);
    ok('ENGINES-1: ...the refusal is translated in all 14 locales with both placeholders', Object.keys(locs).length === 14 && bad.length === 0, bad);
})().catch(e => { fails++; console.log('FAIL ENGINES-1 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 ENGINES-2: a failed native infinite search reaches the Analysis column instead of "thinking..." for ever ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    let listener = null, mode = 'error';
    const port = {onMessage: {addListener: (f) => { listener = f; }}, onDisconnect: {addListener() {}}, disconnect() {},
        postMessage: (m) => Promise.resolve().then(() => {
            if (m.cmd !== 'analyse') return listener({id: m.id, ok: true});
            if (mode === 'error') return listener({id: m.id, error: "invalid character in position part of fen: 'x'"});
            if (mode === 'fatal') return listener({fatal: 'Stockfish 19 (native) native host unavailable'});
            /* 'hold': the search runs until the kill switch, then answers superseded */
            if (m.time === 1) listener({id: m.id - 1, superseded: true, lines: []});
        })};
    const c = vm.createContext({console, Promise, Map, Error, Math, Array, Object, JSON, String, Number,
        setTimeout: (f, ms) => (ms <= 8000 ? setTimeout(f, 1) : 0), clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        chrome: {runtime: {connect: () => port}}});
    c.self = c; c.MephistoReviewCore = {MATE_CP: 100000};
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const e = new c.MephistoEngines.NativeEngine('sf19-native', {variant: 'chess', limitKind: 'depth', limitValue: 22, multipv: 1, threads: 1, hash: 16});
    await e.start();
    const run = async () => {
        const got = {errors: [], updates: 0};
        const s = e.startInfinite('8/8/8/8/8/8/8/K6k w - - 0 1', 'w', () => { got.updates++; }, {onError: (err) => got.errors.push(err.message)});
        await new Promise(r => setTimeout(r, 20));
        return [got, s];
    };
    const [err] = await run();
    ok('ENGINES-2: a host {error} frame reaches the caller\'s onError with its message', err.errors.length === 1 && /invalid character/.test(err.errors[0]), err);
    mode = 'fatal';
    const [fat] = await run();
    ok('ENGINES-2: ...so does a {fatal} (host gone)', fat.errors.length === 1 && /native host unavailable/.test(fat.errors[0]), fat);
    mode = 'hold';
    const [held, s] = await run();
    await s.stop();
    e.dispose();
    await new Promise(r => setTimeout(r, 20));
    ok('ENGINES-2: our own Stop (and a dispose after it) reports nothing', held.errors.length === 0, held);
    // the page half: analyseNow shows the failure the way a failed start does
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    const body = ['tr', 'setMeta', 'engine2Unavailable', 'analyseNow'].map(n => declSrc(aj, n)).join('\n') + '\nconst esc = String;';
    const els = {}, $ = (id) => (els[id] = els[id] || {id, textContent: '', innerHTML: '', dataset: {}, classList: {toggle() {}}});
    const st = [];
    const fake = (msg) => ({startInfinite: (fen, turn, onUpdate, o) => { Promise.resolve().then(() => o.onError?.(new Error(msg))); return {stop: () => Promise.resolve()}; }});
    const store = {an_time: 999, an_limit_kind: 'time', an_depth: 20, an_engine2: 'sf18-native'};
    const pc = vm.createContext({Math, String, Promise, Error, console, $, cfg: (k) => store[k], CFG: {an_depth: 20}, AN_DEPTH_MAX: 99, AN_INFINITE: 999,
        pageGen: 1, match: null, largeGame: () => false, cursor: 0, positions: [{fen: 'f', turn: 'w'}], stopSearch: () => Promise.resolve(),
        ensureEngine: async () => fake('engine event loop dead'), ensureEngine2: async () => fake('second host gone'),
        status: (t, k) => st.push([t, k]), engineFen: (p) => p.fen, evalCache: new Map(), evalCache2: new Map(), humanCache: new Map(),
        humanCacheKey: (f) => f, renderEval() {}, renderEngineLines() {}, renderEngine2Lines() {}, renderArrows() {},
        humanFor: () => Promise.resolve(), render() {}, renderBands() {}, renderBook() {}, liveSearch: null, liveSearch2: null, searchTimer: null});
    vm.runInContext(body, pc);
    await vm.runInContext('analyseNow(1)', pc);
    await new Promise(r => setTimeout(r, 20));
    ok('ENGINES-2: the Analysis column says "not running" and the status line gives the host\'s reason',
       els.an_engine_meta.textContent === 'not running' && /not running/.test(els.an_engine_lines?.innerHTML || '')
       && st.some(([t, k]) => /engine event loop dead/.test(t) && k === 'err'), [els.an_engine_meta?.textContent, st]);
    ok('ENGINES-2: ...and the second column says it too', els.an_engine2_meta?.textContent === 'not running'
       && st.some(([t]) => /Second engine unavailable \(second host gone\)/.test(t)), [els.an_engine2_meta?.textContent, st]);
})().catch(e => { fails++; console.log('FAIL ENGINES-2 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 ENGINES-3: after a {fatal} the relaunched host is configured again before it searches ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the relay as ensureNative runs it: the page port stays, the next message after a host exit
    // starts a fresh process that knows none of the options
    let listener = null, host = null, down = false;
    const hosts = [];
    const port = {onMessage: {addListener: (f) => { listener = f; }}, onDisconnect: {addListener() {}}, disconnect() {},
        postMessage: (m) => {
            if (!host) { host = {got: [], answered: []}; hosts.push(host); }
            const h = host;
            h.got.push(m);
            Promise.resolve().then(() => {
                if (down) { host = null; return listener({fatal: 'Stockfish 19 (native) native host unavailable'}); }
                h.answered.push(m.cmd);
                listener(m.cmd === 'configure' ? {id: m.id, ok: true} : {id: m.id, lines: [{score: 20, pv: ['d2d4'], depth: 12, multipv: 1}]});
            });
        }};
    const c = vm.createContext({console, Promise, Map, Error, Math, Array, Object, JSON, String, Number,
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        chrome: {runtime: {connect: () => port}}});
    c.self = c; c.MephistoReviewCore = {MATE_CP: 100000};
    vm.runInContext(fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8'), c);
    const e = new c.MephistoEngines.NativeEngine('sf19-native', {variant: 'chess', limitKind: 'depth', limitValue: 22, multipv: 3, threads: 2, hash: 64});
    await e.start();
    const fen = '8/8/8/8/8/8/8/K6k w - - 0 1';
    await e.analyse(fen, 'w');
    // the host process exits: the relay broadcasts {fatal} and forgets it
    host = null; listener({fatal: 'Stockfish 19 (native) native host unavailable'});
    await e.analyse(fen, 'w');
    const fresh = hosts[1] || {got: []};
    const conf = fresh.got[0] || {};
    ok('ENGINES-3: the relaunched host gets the configure again (MultiPV, Threads, Hash, full strength) before the analyse',
       hosts.length === 2 && conf.cmd === 'configure' && JSON.stringify(conf.options) === JSON.stringify(hosts[0].got[0].options)
       && conf.options.MultiPV === 3 && conf.options.UCI_LimitStrength === false && fresh.got[1]?.cmd === 'analyse', fresh.got.map(m => m.cmd));
    ok('ENGINES-3: ...and the analyse is sent only after the configure was answered (the host runs messages on threads)',
       fresh.answered[0] === 'configure', fresh.answered);
    await e.analyse(fen, 'w');
    ok('ENGINES-3: one configure per relaunch, not one per request', fresh.got.filter(m => m.cmd === 'configure').length === 1, fresh.got.map(m => m.cmd));
    // a relaunch that fails again: the request fails with the reason, and the next one configures again
    host = null; listener({fatal: 'Stockfish 19 (native) native host unavailable'});
    down = true;
    let err = null;
    try { await e.analyse(fen, 'w'); } catch (x) { err = x; }
    down = false;
    await e.analyse(fen, 'w');
    const last = hosts[hosts.length - 1];
    ok('ENGINES-3: a configure the dead host never answered fails the request, and the next request configures again',
       err && /native host unavailable/.test(err.message) && last.got[0]?.cmd === 'configure' && last.got[1]?.cmd === 'analyse', [err && err.message, last.got.map(m => m.cmd)]);
})().catch(e => { fails++; console.log('FAIL ENGINES-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-5: the panel's click to install reaches an options tab already open, and a stale flag never installs ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ga = g.indexOf('const AUTOSTART_MS'), gb = g.indexOf('render().then(autostart);', ga);
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    ok('UPDATER-5: the worker arms the autostart with the click\'s time', /if \(msg\.openUpdates \|\| msg\.startUpdate\) \{[\s\S]{0,200}: \{mephisto_autostart_update: Date\.now\(\)\}/.test(bg));
    if (ga < 0 || gb < 0) return ok('UPDATER-5: Settings > General has a time-bounded autostart', false);
    // the page's autostart over a shared chrome.storage.local and a Web Locks stand-in that serialises
    const store = {};
    let chain = Promise.resolve();
    const locks = {request: (name, fn) => { const p = chain.then(() => fn()); chain = p.catch(() => {}); return p; }};
    const mk = () => {
        const c = vm.createContext({Date, Object, Promise, navigator: {locks}, installs: 0,
            chrome: {storage: {local: {get: async (keys) => { await null; return Object.fromEntries(keys.filter(k => k in store).map(k => [k, store[k]])); },
                                       remove: async (keys) => { await null; for (const k of [].concat(keys)) delete store[k]; }}}},
            document: {getElementById: () => ({scrollIntoView() {}})},
            MephistoUpdater: {isReady: async () => true, folder: async () => ({})}, say() {}});
        vm.runInContext('var render = () => Promise.resolve(); var runInstall = () => { installs++; };\n' + ['AUTOSTART_MS', 'autostart'].map(n => declSrc(g, n)).join('\n') + '\nvar run = autostart;', c);
        return c;
    };
    const run = async (flag) => { store.mephisto_autostart_update = flag; const c = mk(); await c.run(); return c.installs; };
    const fresh = await run(Date.now()), stale = await run(Date.now() - 10 * 60 * 1000), bare = await run(true);
    ok('UPDATER-5: a fresh flag installs, one left from ten minutes ago (or a bare true) does not, and every one is cleared',
       fresh === 1 && stale === 0 && bare === 0 && !('mephisto_autostart_update' in store), [fresh, stale, bare, store]);
    store.mephisto_autostart_update = Date.now();
    const a = mk(), b = mk();
    await Promise.all([a.run(), b.run()]);
    ok('UPDATER-5: two open options tabs taking the same flag start one install between them', a.installs + b.installs === 1, [a.installs, b.installs]);
    // options.js: the tab that comes to the front goes to Settings > General
    const o = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    const oa = o.indexOf('chrome.storage.onChanged.addListener((ch, area) => {'), ob = o.indexOf('\n    });\n', oa);
    if (oa < 0 || ob < 0) return ok('UPDATER-5: options.js reacts to the flag', false);
    const tab = (vis, shown = 'settings/appearance') => {
        const ls = {}, c = vm.createContext({DEFAULT_PAGE: 'settings/general', loadingPath: shown, pages: [], timers: [],
            setTimeout: (f) => c.timers.push(f),
            document: {visibilityState: vis, addEventListener: (e, f) => { ls[e] = f; }, removeEventListener: (e, f) => { if (ls[e] === f) delete ls[e]; }},
            chrome: {storage: {onChanged: {addListener: (f) => { c.fire = f; }}}}});
        c.ls = ls;
        vm.runInContext('var openPage = (p) => pages.push(p);\n' + declSrc(o, 'KEEP_PAGES') + '\n' + o.slice(oa, ob + 8), c);
        return c;
    };
    const front = tab('visible'); front.fire({mephisto_autostart_update: {newValue: 1}}, 'local');
    front.fire({mephisto_autostart_update: {oldValue: 1}}, 'local'); front.fire({mephisto_focus_updates: {newValue: true}}, 'sync');
    const late = tab('hidden'); late.fire({mephisto_autostart_update: {newValue: 1}}, 'local');
    late.document.visibilityState = 'visible'; late.ls.visibilitychange && late.ls.visibilitychange();
    const behind = tab('hidden'); behind.fire({mephisto_focus_updates: {newValue: true}}, 'local'); behind.timers.forEach(f => f());
    behind.document.visibilityState = 'visible'; behind.ls.visibilitychange && behind.ls.visibilitychange();
    ok('UPDATER-5: an open options tab in front, or brought to the front at once, goes to Settings > General; one left behind does not, nor does a cleared flag',
       front.pages.join() === 'settings/general' && late.pages.join() === 'settings/general' && behind.pages.length === 0,
       [front.pages, late.pages, behind.pages]);
    // BACKGROUND1-RARE-1: the switch threw away a review on screen; the worker opens Settings elsewhere
    const kept = ['review', 'analysis'].map(p => { const t = tab('visible', p); t.fire({mephisto_focus_updates: {newValue: true}}, 'local'); return t.pages.length; });
    ok('BACKGROUND1-RARE-1: a Review or Analysis tab in front keeps its page when the update flag arrives', kept.join() === '0,0', kept);
})().catch(e => { fails++; console.log('FAIL UPDATER-5 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 UPDATER-7: Roll Back rewrites the record of what is on disk, so the panel offers the release again ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = g.indexOf("rollbackBtn?.addEventListener('click', () => act(async () => {"), b = g.indexOf('\n        }, ', a);
    let noteDone = ''; try { noteDone = declSrc(g, 'noteDone') + '\n'; } catch (e) { /* the disk-full check below reports it */ }
    if (a < 0 || b < 0) return ok('UPDATER-7: the Roll Back handler is where the check expects it', false);
    const store = {mephisto_installed_version: '3.1.332'}, reloads = [];
    const c = vm.createContext({store, reloads, buttons: [], say() {}, oops: () => '', failed: async () => {}, t: (k, d) => d, reloading: () => '',
        setTimeout: (f) => f(), MephistoUpdater: {rollback: async () => ({version: '3.1.331', files: 5, removed: 0})},
        chrome: {runtime: {reload: () => reloads.push(Object.assign({}, store))}, storage: {local: {set: async (o) => { Object.assign(store, o); }}}}});
    vm.runInContext('var running = false, navigator = {}; var rollbackBtn = {addEventListener: (ev, f) => { rollbackBtn.click = f; }};\n' + declSrc(g, 'act') + '\n' + noteDone + g.slice(a, g.indexOf('\n', b + 1)), c);
    // not awaited: an action that reloads holds act() (and its update lock) until the page goes away
    c.rollbackBtn.click();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    ok('UPDATER-7: after Roll Back to v3.1.331 the installed-version record says v3.1.331, written before the reload',
       store.mephisto_installed_version === '3.1.331' && reloads.length === 1 && reloads[0].mephisto_installed_version === '3.1.331', [store, reloads]);
    // audit 3.1.347 GAP-04: the files are written, then the note is not (a full disk): still done, still reloaded
    const btn = (id) => { const o = {addEventListener: (ev, f) => { o.click = f; }}; return o; };
    for (const [what, name, head] of [['Install', 'install', 'const runInstall = () => act('], ['Roll Back', 'rollback', "rollbackBtn?.addEventListener('click', () => act("],
                                      ['Finish Interrupted Update', 'finishStaged', "resumeBtn?.addEventListener('click', () => act("]]) {
        const said = [], went = [], i = g.indexOf(head), j = g.indexOf('\n', g.indexOf('\n        }, ', i) + 1);
        const d = vm.createContext({console: {warn() {}}, buttons: [], say: (x) => said.push(x), oops: (e, f) => f, failed: async (l) => said.push('FAILED ' + l), t: (k, x) => x, reloading: () => '',
            setTimeout: (f) => f(), Date, rollbackBtn: btn(), resumeBtn: btn(), MephistoUpdater: {[name]: async () => ({version: '3.1.348', installed: '3.1.348', from: '3.1.347', files: 5})},
            chrome: {runtime: {reload: () => went.push(1)}, storage: {local: {set: async () => { throw new Error('No space left on device'); }}}}});
        vm.runInContext('var running = false, navigator = {};\n' + declSrc(g, 'act') + '\n' + noteDone + g.slice(i, j).replace(/^const /, 'var '), d);
        (name === 'install' ? d.runInstall : name === 'rollback' ? d.rollbackBtn.click : d.resumeBtn.click)();
        for (let k = 0; k < 30; k++) await Promise.resolve();
        ok(`GAP-04 (3.1.347): ${what} is reported as done and reloads when only the note about it cannot be saved`,
           went.length === 1 && said.length >= 1 && !said.some(x => /^FAILED/.test(x)), [went.length, said]);
    }
    // the panel suppresses its update notice only on equality with the release: with the record rewritten it offers v3.1.332 again
    const p = panelSource();
    ok('UPDATER-7: ...which is the record the panel compares with the newest release', /got\?\.mephisto_installed_version === res\.latest\) return;/.test(p));
})().catch(e => { fails++; console.log('FAIL UPDATER-7 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.331 CONFIGSTORE-1: a hotkey added in a later version never takes a key the user already bound ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({}), set() {}, remove() {}}, onChanged: {addListener() {}}}}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
    const C = c.MephistoConfig;
    // what the rebind UI stored before Bot Tricks existed: every action of that version, Panic moved to W
    const old = Object.fromEntries(Object.entries(C.HOTKEY_DEFAULTS).filter(([a]) => !['bot_trick', 'shortcuts', 'custom_1', 'custom_2'].includes(a)));
    const press = (b, k) => { for (const a in b) if (b[a] && b[a] === k) return a; return null; };   // the listener's first-match rule
    C.set('hotkeys', JSON.stringify({...old, panic: 'w'}));
    let b = C.hotkeys();
    ok('CONFIGSTORE-1: Panic rebound to W before Bot Tricks existed still fires on W; Bot Tricks starts unbound',
       press(b, 'w') === 'panic' && b.bot_trick === '' && C.hotkeyOwner('w') === 'panic', [press(b, 'w'), b.bot_trick]);
    ok('CONFIGSTORE-1: ...a new action whose letter nobody uses still gets its default', b.shortcuts === '?', b.shortcuts);
    C.set('hotkeys', JSON.stringify({...old, autoplay: 'Shift+w'}));
    ok('CONFIGSTORE-1: ...a saved key that only looks alike (Shift+W) does not unbind it', C.hotkeys().bot_trick === 'w');
    // an action the user saved on purpose keeps its key even when it equals a default (no clash with itself)
    C.set('hotkeys', JSON.stringify({...old, bot_trick: 'w', panic: 'x'}));
    ok('CONFIGSTORE-1: ...a saved action is never unbound by the rule', C.hotkeys().bot_trick === 'w' && C.hotkeys().panic === 'x');
    // a macro on W made before Bot Tricks existed, nothing rebound
    C.remove('hotkeys');
    C.set('hotkey_macros', JSON.stringify([{key: 'w', steps: ['autoplay']}]));
    b = C.hotkeys();
    ok('CONFIGSTORE-1: a macro key made before Bot Tricks existed stays the macro\'s', b.bot_trick === '' && C.hotkeyOwner('w') === 'macro:0', b.bot_trick);
    // Settings > Hotkeys > Reset still restores every default and clears the clashing macro key (the real handler)
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const i = gj.indexOf("resetBtn.addEventListener('click', () => {"), body = gj.slice(gj.indexOf('{', i + 30) + 1, gj.indexOf('\n        });', i));
    C.set('hotkey_macros', JSON.stringify([{key: 'a', steps: ['humanize']}, {key: 'j', steps: ['premove']}]));
    const rc = vm.createContext({MephistoConfig: C, macros: C.hotkeyMacros(), bindings: null, capturing: 'x', said: []});
    vm.runInContext(`var saveMacros = () => MephistoConfig.set('hotkey_macros', JSON.stringify(macros)), say = (s) => said.push(s),
        t = (k, d) => d, render = () => {}; (() => {${body}})();`, rc);
    const after = C.hotkeys();
    ok('CONFIGSTORE-1: Reset gives a macro-held default letter back to its action and clears only that macro key',
       rc.bindings && rc.bindings.autoplay === 'a' && after.autoplay === 'a' && C.hotkeyMacros()[0].key === '' && C.hotkeyMacros()[1].key === 'j'
       && Object.keys(C.HOTKEY_DEFAULTS).every(a => after[a] === C.canonHotkey(C.HOTKEY_DEFAULTS[a])), [rc.bindings && rc.bindings.autoplay, C.hotkeyMacros()]);
    C.remove('hotkeys'); C.remove('hotkey_macros');
}
// ---- audit 3.1.331 CONFIGSTORE-2: the stockfish.online Budget memo never brings an old Budget back ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const c = {console, location: {protocol: 'https:'}, navigator: {},
        chrome: {storage: {local: {get: async () => ({__cfg_migrated: '1', __maia_merged: '1', __match_default: '1'}), set: async () => {}, remove: async () => {}},
            onChanged: {addListener() {}}}}};
    c.self = c;
    vm.createContext(c);
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
    const C = c.MephistoConfig, SO = 'cloud-stockfish-online', mode = () => C.get('search_mode');
    (async () => {
        await C.ready;
        // the round trip still works: Nodes -> stockfish.online (Depth) -> another engine (Nodes back)
        C.set('search_mode', '"nodes"');
        const r1 = [C.applyEngineBudgetRule(SO), C.applyEngineBudgetRule('stockfish-19-nnue'), mode(), C.get(C.BUDGET_MEMO_KEY)];
        ok('CONFIGSTORE-2: picking stockfish.online and leaving it again puts Nodes back', JSON.stringify(r1) === '["depth","nodes","\\"nodes\\"",null]', r1);
        // Settings Reset while on stockfish.online (search_mode removed, the memo not), then an engine switch
        C.set('search_mode', '"nodes"'); C.applyEngineBudgetRule(SO); C.remove('search_mode');
        const r2 = C.applyEngineBudgetRule('stockfish-19-nnue');
        ok('CONFIGSTORE-2: after a reset Budget, the next engine switch keeps the default, not the old Nodes',
           r2 !== 'nodes' && mode() !== '"nodes"' && C.get(C.BUDGET_MEMO_KEY) === null, [r2, mode()]);
        // a Budget picked by hand on stockfish.online is the user's latest choice
        C.set('search_mode', '"nodes"'); C.applyEngineBudgetRule(SO); C.set('search_mode', '"time"');
        ok('CONFIGSTORE-2: Time chosen by hand on stockfish.online stays Time when switching away',
           C.applyEngineBudgetRule('stockfish-19-nnue') === 'time' && mode() === '"time"');
        // a stale memo left over never wins over the Budget in force when stockfish.online is picked again
        C.set(C.BUDGET_MEMO_KEY, '"nodes"'); C.set('search_mode', '"time"');
        const r3 = [C.applyEngineBudgetRule(SO), C.applyEngineBudgetRule('stockfish-19-nnue')];
        ok('CONFIGSTORE-2: an old memo is replaced by the Budget in force when stockfish.online is picked', r3[1] === 'time', r3);
        C.remove('search_mode'); C.remove(C.BUDGET_MEMO_KEY);
        // Settings > General > Reset removes the memo along with the Budget it stood for
        const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
        const i = gj.indexOf('onResetConfigValues() {'), body = gj.slice(i, gj.indexOf('\n    }\n', i));
        const removed = [];
        const rc = vm.createContext({MephistoConfig: {remove: (k) => removed.push(k), BUDGET_MEMO_KEY: C.BUDGET_MEMO_KEY},
            chrome: {storage: {local: {remove() {}}}}, location: {}});
        vm.runInContext(`(${body.replace('onResetConfigValues() {', 'function () {')}\n}).call({clearConfigValues() {}})`, rc);
        ok('CONFIGSTORE-2: Settings Reset removes the Budget memo', removed.includes(C.BUDGET_MEMO_KEY), removed.slice(-3));
    })();
}
// ---- audit 3.1.331 CONFIGSTORE-3: a second init() during the first read shares it, so the panel boots on the migrated engine ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // chrome.storage.local as Chrome orders it: each call answered in its own later task, in issue
    // order, and onChanged for a write delivered in a task after that
    const boot = async (lateSecond) => {
        const store = {engine: '"maia"', maia_level: '"1100"', maia3_elo: '2000', __cfg_migrated: '1', __match_default: '1'};
        const listeners = [], q = [], gets = [];
        const enqueue = (fn) => { q.push(fn); setImmediate(() => q.shift()()); };
        const c = {console, location: {protocol: 'https:'}, navigator: {}, chrome: {storage: {
            onChanged: {addListener: (f) => listeners.push(f)},
            local: {
                get: () => { gets.push(1); return new Promise(r => enqueue(() => r(JSON.parse(JSON.stringify(store))))); },
                set: (o) => new Promise(r => enqueue(() => { const ch = {}; for (const k in o) { ch[k] = {oldValue: store[k], newValue: o[k]}; store[k] = o[k]; }
                    r(); setImmediate(() => listeners.forEach(l => l(ch, 'local'))); })),
                remove: (k) => new Promise(r => enqueue(() => { const ch = {[k]: {oldValue: store[k]}}; delete store[k]; r();
                    setImmediate(() => listeners.forEach(l => l(ch, 'local'))); })),
            }}}};
        c.self = c;
        vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
        if (lateSecond) await c.MephistoConfig.ready;
        else await Promise.resolve();          // popup.js initPanel: one round trip, then init() again
        await c.MephistoConfig.init();
        return {engine: c.MephistoConfig.get('engine'), elo: c.MephistoConfig.get('maia3_elo'), gets: gets.length};
    };
    try {
        const early = await boot(false), late = await boot(true);
        ok('CONFIGSTORE-3: init() called while the first read is in flight returns the migrated engine (Maia-1 -> Maia-3 at its band)',
           early.engine === '"maia3"' && early.elo === '1100', early);
        ok('CONFIGSTORE-3: ...storage is read once however many callers init(), early or late', early.gets === 1 && late.gets === 1 && late.engine === '"maia3"',
           [early.gets, late]);
    } catch (e) { ok('CONFIGSTORE-3: the overlapping init() runs', false, String(e)); }
})();
// ---- audit 3.1.331 I18N-1: with no locale table loaded, apply() keeps the markup's English instead of writing raw keys ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const isrc = fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8');
    // a minimal DOM: <label data-i18n="set.autoplay">Autoplay <i>info</i></label> plus a tooltip, a placeholder, a title and an html block
    const mk = () => {
        const attrNode = (ds, attrs) => ({dataset: ds, attrs, setAttribute(k, v) { this.attrs[k] = v; }});
        const n = {
            label: {dataset: {i18n: 'set.autoplay'}, childNodes: [{nodeType: 3, textContent: 'Autoplay '}, {nodeType: 1, textContent: 'info'}], firstElementChild: {}},
            ph: attrNode({i18nPh: 'k.ph'}, {placeholder: 'Type here'}),
            tip: attrNode({i18nTip: 'set.tip.autoplay'}, {'data-tooltip': 'Plays the best move for you.'}),
            title: attrNode({i18nTitle: 'k.title'}, {title: 'Close'}),
            html: {dataset: {i18nHtml: 'k.html'}, innerHTML: 'Read <b>this</b>.'},
        };
        const sel = {'[data-i18n]': n.label, '[data-i18n-ph]': n.ph, '[data-i18n-tip]': n.tip, '[data-i18n-title]': n.title, '[data-i18n-html]': n.html};
        n.doc = {querySelectorAll: (s) => sel[s] ? [sel[s]] : []};
        return n;
    };
    const ctxOf = (fetchImpl) => { const c = vm.createContext({navigator: {platform: 'MacIntel'}, fetch: fetchImpl}); c.self = c; vm.runInContext(isrc, c); return c.MephistoI18n; };
    const english = (n) => [n.label.childNodes[0].textContent, n.ph.attrs.placeholder, n.tip.attrs['data-tooltip'], n.title.attrs.title, n.html.innerHTML];
    const EN = ['Autoplay ', 'Type here', 'Plays the best move for you.', 'Close', 'Read <b>this</b>.'];
    (async () => {
        // every locale fetch fails (options page during an in-place update)
        const I = ctxOf(async () => { throw new TypeError('Failed to fetch'); });
        await I.use('de');
        ok('I18N-1: a use() that loaded nothing does not report the failed language', I.lang === 'en', I.lang);
        const a = mk(); I.apply(a.doc);
        ok('I18N-1: ...and apply() then leaves every label, placeholder, tooltip, title and html block in English', JSON.stringify(english(a)) === JSON.stringify(EN), english(a));
        // the panel of an English user never loads a table; a lost worker reply leaves both empty
        const P = ctxOf(async () => { throw new Error('unused'); });
        const b = mk(); P.apply(b.doc);
        ok('I18N-1: empty tables in the panel keep the markup English too', JSON.stringify(english(b)) === JSON.stringify(EN), english(b));
        // a key that is loaded still replaces the text, and t() keeps its key fallback for code call sites
        P.setStrings('de', {'set.autoplay': 'Autom. Zug', 'set.tip.autoplay': 'Spielt den besten Zug.'});
        const c = mk(); P.apply(c.doc);
        ok('I18N-1: a loaded key still translates the label and the tooltip', c.label.childNodes[0].textContent === 'Autom. Zug' && c.tip.attrs['data-tooltip'] === 'Spielt den besten Zug.' && c.ph.attrs.placeholder === 'Type here',
           [c.label.childNodes[0].textContent, c.tip.attrs['data-tooltip'], c.ph.attrs.placeholder]);
        ok('I18N-1: t() unchanged: dflt first, then the key', P.t('nope', 'Fallback') === 'Fallback' && P.t('nope') === 'nope');
        // a locale that loads with English failing still switches, as before
        const D = ctxOf(async (url) => url.endsWith('de.json') ? {ok: true, json: async () => ({'set.autoplay': 'Autom. Zug'})} : {ok: false});
        await D.use('de');
        ok('I18N-1: use() still switches when only the requested locale loads', D.lang === 'de' && D.t('set.autoplay', 'Autoplay') === 'Autom. Zug', D.lang);
        // English loads, the requested locale does not: report English, which is what is shown
        const E = ctxOf(async (url) => url.endsWith('en.json') ? {ok: true, json: async () => ({'set.autoplay': 'Autoplay'})} : {ok: false});
        await E.use('fr');
        ok('I18N-1: a failed locale with English loaded reports en, not the failed code', E.lang === 'en' && E.t('set.autoplay', null) === 'Autoplay', E.lang);
    })();
}
// ---- dependent settings rows hide with their parent ----
{
    const gjs = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ghtml = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    // pv_walk_limit_row left this list when PV Arrows and its length became one "0 = off" stepper (SIMP-OFF)
    for (const id of ['grind_delay_row', 'user_arrow_replies_row', 'mirror_ratio_row', 'arrow_eval_side_row']) {
        const row = new RegExp(`<div class="set-row" id="${id}">`).test(ghtml);
        const synced = new RegExp(`getElementById\\('${id}'\\)\\?\\.classList\\.toggle\\('hidden'|hideRow\\('${id}'`).test(gjs);
        if (row && synced) console.log('ok   ROWS-1: ' + id + ' has an id and is hidden with its parent');
        else { fails++; console.log(`FAIL ROWS-1: ${id} (row id ${row}, sync ${synced})`); }
    }
}
// ---- SIMP-ADV: the per-section Advanced disclosure (SettingsPage.wireAdvanced) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const fn = sp.slice(sp.indexOf('    wireAdvanced() {'), sp.indexOf('    wireFilter() {'));
    ok('SIMP-ADV: onInit wires the Advanced blocks before the filter', /this\.wireAdvanced\(\);\s*this\.wireFilter\(\);/.test(sp));
    ok('SIMP-ADV: open state is per section in localStorage, every access guarded',
       /try \{ open = localStorage\.getItem\(key\) === '1'; \} catch/.test(fn) && /try \{ localStorage\.setItem\(key, open \? '1' : '0'\); \} catch/.test(fn));
    ok('SIMP-ADV: the button carries aria-expanded and the body is hidden while closed',
       /btn\.setAttribute\('aria-expanded', String\(shown\)\)/.test(fn) && /body\.hidden = !shown/.test(fn));
    ok('SIMP-ADV: the filter opens a block that holds a match and folds one that holds none',
       /adv\.classList\.toggle\('set-adv-match', hit\)/.test(sp) && /adv\.classList\.toggle\('filter-hidden', !!q && !hit\)/.test(sp));
    // every block in the markup: a closed button that names its body, translated label
    const blocks = [...gh.matchAll(/<div class="set-adv" data-adv="(\w+)">\s*<button type="button" class="set-adv-btn" aria-expanded="false" aria-controls="(\w+)">[^\n]*data-i18n="set\.advanced"[^\n]*\n\s*<div class="set-adv-body" id="(\w+)" hidden>/g)];
    ok('SIMP-ADV: every Advanced block starts closed, its button names its body', blocks.length >= 1 && blocks.length === (gh.match(/class="set-adv"/g) || []).length && blocks.every(m => m[2] === m[3]), blocks.map(m => m[1]));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    ok('SIMP-ADV: the label is translated', en['set.advanced'] === 'Advanced');
}
// ---- SIMP-MOVE: rows that left the Engine section sit in their own section (and Advanced where marked) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const sec = (id) => { const i = gh.indexOf(`<section id="${id}"`); return i < 0 ? '' : gh.slice(i, gh.indexOf('</section>', i)); };
    const adv = (id) => { const s = sec(id), i = s.indexOf('<div class="set-adv"'); return i < 0 ? '' : s.slice(i); };
    const where = {
        panel: ['move_notation_select', 'live_stats_checkbox', 'session_stats_checkbox', 'streamer_alert_checkbox',
                'pv_walk_checkbox', 'forced_lines_input', 'refute_checkbox', 'user_arrow_evals_checkbox'],
        'panel adv': ['live_classify_which', 'game_log_checkbox', 'arrow_eval_side_select', 'user_arrow_replies_input'],
        autoplay: ['auto_resign_checkbox', 'auto_resign_cp_input', 'auto_draw_checkbox'],
        'autoplay adv': ['premove_plies_input'],
        timing: ['time_trouble_checkbox', 'time_trouble_at_input', 'human_times_checkbox', 'complexity_clock_checkbox'],
        'timing adv': ['mirror_ratio_input'],
        beyond: ['second_opinion_checkbox', 'opp_prep_checkbox', 'player_book_checkbox', 'player_book_user_input'],
        'beyond adv': ['human_error_checkbox', 'player_book_wins_checkbox'],
    };
    const bad = [];
    for (const [k, ids] of Object.entries(where)) {
        const [s, a] = k.split(' '), body = a ? adv(s) : sec(s);
        for (const id of ids) if (!body.includes(`id="${id}"`) || sec('engine').includes(`id="${id}"`)) bad.push(k + ':' + id);
    }
    ok('SIMP-MOVE: every moved row is in its new section and no longer in Engine', bad.length === 0, bad);
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('SIMP-MOVE: Arrow Opacity lives with the arrow colours on Appearance, bound there and not on General',
       /<section id="arrow_colours"[\s\S]*id="arrow_opacity_range"[\s\S]*<\/section>\s*<section id="language"/.test(ah)
       && /registerFormElement\('arrow_opacity', 'Arrow Opacity:', 'range', 75\)/.test(aj) && /M\.Range\.init/.test(aj)
       && !/arrow_opacity/.test(gh + gj));
}
// ---- SIMP-BUDGET: the settings page's Search Budget is one row, like the panel's ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const i = gh.indexOf('<div class="set-row" id="search_budget_row">'), row = i < 0 ? '' : gh.slice(i, gh.indexOf('\n                </div>\n', i));
    ok('SIMP-BUDGET: the unit select and both steppers share one row; the old per-unit rows are gone',
       /id="search_mode_select"/.test(row) && /id="compute_time_step"[\s\S]*id="compute_time_input"/.test(row)
       && /id="compute_depth_step"[\s\S]*id="compute_depth_input"/.test(row) && !/compute_(time|depth)_row/.test(gh + gj));
    ok('SIMP-BUDGET: the select shows the stepper for its unit and hides the other',
       /showRow\('compute_time_step', !depth\)/.test(gj) && /showRow\('compute_depth_step', depth\)/.test(gj)
       && /const showRow = \(id, on\) => \{ if \(\$\(id\)\) \$\(id\)\.style\.display = on \? '' : 'none'; \};/.test(gj));
}
// ---- SIMP-OFF: toggle + number pairs are one "0 = off" stepper; the stored pair is unchanged ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindOffStepper(toggle, number, viewId) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    // a fake toggle/number pair with the FormElement surface the binder uses
    const fe = (v, extra) => { const ls = []; const o = {missing: false, v, elem: extra || {}, getValue: () => o.v,
        setValue: (x) => { o.v = typeof o.v === 'boolean' ? x : String(x); ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (on, n, typed) => {
        const tog = fe(on), num = fe(String(n), {min: '5', max: '120'});
        const view = {value: '', ev: {}, addEventListener(t, f) { this.ev[t] = f; }, closest: () => ({querySelector: () => unit})};
        const unit = {dataset: {unit: 's'}, textContent: ''};
        const c = vm.createContext({document: {getElementById: () => view, activeElement: null}, MephistoI18n: {t: (k, d) => d}, tog, num});
        vm.runInContext(`${declSrc(gj, 'follow')}\n({${body}}).bindOffStepper(tog, num, 'x')`, c);
        const shown = [view.value, unit.textContent];
        for (const [t, v] of typed) { view.value = v; view.ev[t](); }
        return {shown, on: tog.v, n: num.v, view: view.value, unit: unit.textContent};
    };
    const off = run(false, 30, []), on = run(true, 45, []);
    ok('SIMP-OFF: off shows 0 and the unit reads Off; on shows the stored number with its unit',
       off.shown.join() === '0,Off' && on.shown.join() === '45,s', {off, on});
    const zero = run(true, 45, [['input', '0']]);
    ok('SIMP-OFF: 0 switches the toggle off and keeps the stored number for next time', zero.on === false && zero.n === '45', zero);
    const back = run(false, 45, [['input', '20']]);
    ok('SIMP-OFF: a number in range switches it on and stores the number', back.on === true && back.n === '20', back);
    const typing = run(false, 30, [['input', '1']]), left = run(false, 30, [['input', '1'], ['change', '1']]);
    ok('SIMP-OFF: a first digit under the minimum waits; leaving the field clamps it to the minimum',
       typing.on === false && typing.n === '30' && left.on === true && left.n === '5' && left.view === '5', {typing, left});
    ok('SIMP-OFF: "+" from Off lands on the remembered number (set one step under it before the stepper adds one), and the binders run before initSteppers',
       /if \(!toggle\.getValue\(\)\) view\.value = Number\(number\.getValue\(\)\) - \(Number\(view\.step\) \|\| 1\);/.test(body)
       && gj.indexOf("'time_trouble_view');") < gj.indexOf('this.initSteppers();') && gj.indexOf("'auto_resign_view');") < gj.indexOf('this.initSteppers();')
       && gj.indexOf("'pv_walk_view');") < gj.indexOf('this.initSteppers();'));
    for (const [tog, num, view] of [['time_trouble', 'time_trouble_at', 'time_trouble_view'], ['auto_resign', 'auto_resign_cp', 'auto_resign_view'], ['pv_walk', 'pv_walk_limit', 'pv_walk_view']]) {
        const r = gh.indexOf(`<div class="set-row" id="${tog}_row">`), row = r < 0 ? '' : gh.slice(r, gh.indexOf('\n                </div>\n', r));
        ok(`SIMP-OFF: ${tog} is one row holding the hidden pair and a 0-min stepper, bound by bindOffStepper`,
           new RegExp(`<input id="${tog}_checkbox" type="checkbox" hidden>`).test(row) && new RegExp(`<input id="${num}_input" [^>]*hidden>`).test(row)
           && new RegExp(`<input id="${view}" type="number" min="0"`).test(row) && !gh.includes(`id="${num}_row"`)
           && new RegExp(`registerFormElement\\('${tog}', [^\\n]*\\n\\s*this\\.registerFormElement\\('${num}', [^\\n]*'${view}'\\);`).test(gj));
    }
}
// ---- SIMP-MODEL: the Error Model select is a view over humanize_match and humanize_target_acc ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindViewSelect(viewId, elems, read, write, onShow) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const a = gj.indexOf('    bindHumanizeModel(humanize_match, humanize_target) {'), b = gj.indexOf('\n    }\n', a) + 6;
    const wiring = a < 0 ? '' : gj.slice(a, b);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    // match, target as stored (target a string, as a number input's FormElement returns it)
    const run = (m0, t0, picks = []) => {
        const humanize_match = fe(m0), humanize_target = fe(String(t0)), hidden = {};
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const document = {getElementById: (id) => id === 'humanize_model_view' ? sel
            : {classList: {toggle: (c, on) => { hidden[id] = on; }}}};
        const c = vm.createContext({document, humanize_match, humanize_target, Number, String});
        vm.runInContext(`const page = {${body}, ${wiring}}; page.bindHumanizeModel(humanize_match, humanize_target);`, c);
        const out = [{sel: sel.value, m: humanize_match.v, t: humanize_target.v, hid: {...hidden}}];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push({sel: sel.value, m: humanize_match.v, t: humanize_target.v, hid: {...hidden}}); }
        return out;
    };
    const shown = [run(true, 0), run(false, 0), run(true, 85), run(false, 85)].map(r => r[0].sel);
    ok('SIMP-MODEL: the select shows what humanize_pick plays: a target over 0 first, then the rating, else the custom mix',
       shown.join() === 'rating,custom,target,target', shown);
    const r = run(true, 0, ['target', 'custom', 'target', 'rating', 'target']);
    const st = r.map(x => [x.sel, x.m, x.t]);
    ok('SIMP-MODEL: picking writes the pair (rating: on/0, target: on/N, custom: off/0) and a re-picked target comes back at the last one',
       JSON.stringify(st) === JSON.stringify([['rating', true, '0'], ['target', true, '90'], ['custom', false, '0'], ['target', true, '90'], ['rating', true, '0'], ['target', true, '90']]), st);
    const typed = run(true, 77, ['custom', 'target']).map(x => x.t);
    ok('SIMP-MODEL: a typed target is the one Target accuracy returns to', typed.join() === '77,0,77', typed);
    ok('SIMP-MODEL: the target row shows only under Target accuracy, the mix table and Scale Errors to the Clock only under Custom mix',
       r[1].hid.humanize_target_row === false && r[1].hid.humanize_custom_block === true
       && r[2].hid.humanize_target_row === true && r[2].hid.humanize_custom_block === false
       && r[4].hid.humanize_target_row === true && r[4].hid.humanize_custom_block === true, r.map(x => x.hid));
    ok('SIMP-MODEL: one row holds the hidden switch and the select; the target row and the custom block (table + Scale Errors to the Clock) carry their ids',
       /<div class="set-row" id="humanize_model_row">[\s\S]*?<input id="humanize_match_checkbox" type="checkbox" hidden title="Err Like Your Rating" data-i18n-title="set\.humanize_match">\s*<select id="humanize_model_view">/.test(gh)
       && /<div class="set-row" id="humanize_target_row">[\s\S]*?id="humanize_target_acc_input"/.test(gh)
       && /<div id="humanize_custom_block">[\s\S]*?<table class="set-mix" id="humanize-mix">[\s\S]*?id="humanize_tc_scale_checkbox"[\s\S]*?set\.note\.giving_a_share_to_anything/.test(gh));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-MODEL: the label, tip and three options are translated in all 14 locales',
       locs.length === 14 && locs.every(l => ['set.humanize_model', 'set.tip.humanize_model', 'set.humanize_model.rating', 'set.humanize_model.target', 'set.humanize_model.custom'].every(k => l[k])));
}
// ---- SIMP-PACE: the Clock Pacing select is a view over clock_mode and mirror_mode ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const psrc = panelSource();
    const i = gj.indexOf('    bindViewSelect(viewId, elems, read, write, onShow) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const a = gj.indexOf("        this.bindViewSelect('clock_pacing_view',"), b = gj.indexOf('});\n', a) + 4;
    const wiring = a < 0 ? '' : gj.slice(a, b);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (c0, m0, picks = []) => {
        const clock_mode = fe(c0), mirror_mode = fe(m0);
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: () => sel}, clock_mode, mirror_mode});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const out = [[sel.value, clock_mode.v, mirror_mode.v]];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push([sel.value, clock_mode.v, mirror_mode.v]); }
        return out;
    };
    const shown = [run(false, false), run(true, false), run(false, true), run(true, true)].map(r => r[0][0]);
    ok('SIMP-PACE: the select shows off / budget / mirror, and Mirror wins when both switches are on (as clock_aware and humanize_pick play it)',
       shown.join() === 'off,budget,mirror,mirror' && /function clock_aware\(\) \{\n    return config\.clock_mode \|\| config\.mirror_mode;/.test(psrc), shown);
    const st = run(true, true, ['off', 'budget', 'mirror', 'off']);
    ok('SIMP-PACE: picking writes exactly one switch (or none for Off)',
       JSON.stringify(st) === JSON.stringify([['mirror', true, true], ['off', false, false], ['budget', true, false], ['mirror', false, true], ['off', false, false]]), st);
    ok('SIMP-PACE: one row holds both hidden switches (named for the custom-hotkey picker) and the select; the old rows and their settings-only tips are gone',
       /<div class="set-row" id="clock_pacing_row">[\s\S]*?<input id="clock_mode_checkbox" type="checkbox" hidden title="Clock Mode" data-i18n-title="panel\.clock_mode">\s*<input id="mirror_mode_checkbox" type="checkbox" hidden title="Mirror Time" data-i18n-title="panel\.mirror_time">\s*<select id="clock_pacing_view">/.test(gh)
       && (gh.match(/id="clock_mode_checkbox"/g) || []).length === 1 && (gh.match(/id="mirror_mode_checkbox"/g) || []).length === 1
       && !/set\.tip\.read_the_game_clock_off|set\.tip\.pace_to_the_opponent_instead/.test(gh));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-PACE: the label, tip and three options are translated in all 14 locales; the panel keeps its own two tips',
       locs.length === 14 && locs.every(l => ['set.clock_pacing', 'set.tip.clock_pacing', 'set.clock_pacing.off', 'set.clock_pacing.budget', 'set.clock_pacing.mirror'].every(k => l[k])
           && l['panel.tip.read_the_game_clock_off'] && l['panel.tip.pace_to_the_opponent_instead'] && !('set.tip.read_the_game_clock_off' in l)));
}
// ---- SIMP-MOVES: one Moves select over the four move owners; the panel keeps them exclusive ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const psrc = panelSource();
    const i = gj.indexOf('    bindViewSelect(viewId, elems, read, write, onShow) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const a = gj.indexOf("        this.bindViewSelect('moves_view',"), b = gj.indexOf("classList.toggle('hidden', v !== 'autoplay'));\n", a) + 47;
    const wiring = a < 0 ? '' : gj.slice(a, b);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, picks = []) => {
        const autoplay = fe(st[0]), help_mode = fe(st[1]), manual_mode = fe(st[2]), simon_says_mode = fe(st[3]);
        let premoveHidden = null;
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const document = {getElementById: (id) => id === 'moves_view' ? sel : {classList: {toggle: (c, on) => { premoveHidden = on; }}}};
        const c = vm.createContext({document, autoplay, help_mode, manual_mode, simon_says_mode});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, autoplay.v, help_mode.v, manual_mode.v, simon_says_mode.v, premoveHidden];
        const out = [snap()];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push(snap()); }
        return out;
    };
    const F = false, T = true;
    const shown = [[F, F, F, F], [T, F, F, F], [F, T, F, F], [F, F, T, F], [F, F, F, T], [T, T, F, F], [T, F, T, F], [F, T, T, F], [T, T, T, T]].map(s => run(s)[0][0]);
    ok('SIMP-MOVES: the select shows the owner the panel obeys: Hand & Brain, then Help, then Manual, then Autoplay',
       shown.join() === 'off,autoplay,help,manual,hand_brain,help,manual,help,hand_brain', shown);
    const st = run([T, T, F, F], ['manual', 'autoplay', 'hand_brain', 'off', 'help']);
    ok('SIMP-MOVES: picking writes exactly one owner on (none for Off), and Premove shows only under Autoplay',
       JSON.stringify(st) === JSON.stringify([['help', T, T, F, F, T], ['manual', F, F, T, F, T], ['autoplay', T, F, F, F, F],
           ['hand_brain', F, F, F, T, T], ['off', F, F, F, F, T], ['help', F, T, F, F, T]]), st);
    ok('SIMP-MOVES: one row holds the four hidden switches (named for the custom-hotkey picker) and the select; the old rows are gone; Premove has its id',
       /<div class="set-row" id="moves_row">[\s\S]*?<input id="autoplay_checkbox" type="checkbox" hidden title="Autoplay" data-i18n-title="panel\.autoplay">\s*<input id="help_mode_checkbox" type="checkbox" hidden[^>]*>\s*<input id="manual_mode_checkbox" type="checkbox" hidden[^>]*>\s*<input id="simon_says_mode_checkbox" type="checkbox" hidden[^>]*>\s*<select id="moves_view">/.test(gh)
       && ['autoplay', 'help_mode', 'manual_mode', 'simon_says_mode'].every(k => (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1)
       && /<div class="set-row set-toggle" id="premove_row">/.test(gh));
    // the panel: pure rule, and both write paths use it
    const f = declSrc(psrc, 'move_owners_off');
    const c = vm.createContext({}); vm.runInContext(f, c);
    const off = (k, on, cfg) => vm.runInContext(`move_owners_off(${JSON.stringify(k)}, ${on}, ${JSON.stringify(cfg)})`, c);
    const all = {autoplay: true, help_mode: true, manual_mode: true, simon_says_mode: true, premove: true};
    ok('SIMP-MOVES: panel rule: one owner switched on takes the others that are on off; switching off, or any other toggle, touches nothing',
       off('autoplay', true, all).join() === 'help_mode,manual_mode,simon_says_mode' && off('help_mode', true, {autoplay: true}).join() === 'autoplay'
       && off('simon_says_mode', true, {manual_mode: true, autoplay: false}).join() === 'manual_mode'
       && off('autoplay', false, all).length === 0 && off('premove', true, all).length === 0, [off('autoplay', true, all), off('help_mode', true, {autoplay: true})]);
    ok('SIMP-MOVES: the quick toggles (and so their hotkeys) and the custom toggles both apply it, before the keep-alive reads the owners',
       /save_setting\(key, on\);\n(\s*\/\/[^\n]*\n)+\s*for \(const o of move_owners_off\(key, on, config\)\) \{\n\s*config\[o\] = false;\n\s*save_setting\(o, false\);[\s\S]{0,260}\n\s*\}\n\s*keep_alive\(keep_alive_wanted\(\), true\);/.test(psrc)
       && /for \(const o of move_owners_off\(c\.setting, on, config\)\) \{\n\s*const ob = PANEL_ROOT\.getElementById\(HOTKEY_TOGGLES\[o\] \|\| ''\);\n\s*if \(ob\) \{ ob\.checked = false; ob\.dispatchEvent\(new Event\('change'\)\); \}/.test(psrc));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-MOVES: label and tip in all 14 locales; the options reuse the panel names; the four per-row settings tips are gone',
       locs.length === 14 && locs.every(l => l['set.moves'] && l['set.tip.moves'] && l['panel.autoplay'] && l['panel.help_mode'] && l['panel.manual_mode'] && l['set.hand_brain_mode']
           && !('set.tip.instead_of_autoplaying_all_analysi' in l) && !('set.tip.mephisto_plays_as_the_brain' in l)));
}
// ---- SIMP-AFTER: one After the Game select over Grind Mode and Accept Rematch ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindPairSelect(viewId, a, b, values) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', gj.indexOf('    bindViewSelect(viewId', i)) + 7).replace('\n    }\n', '\n    },\n');
    const a = gj.indexOf("        const grind_mode = this.registerFormElement('grind_mode',"), b = gj.indexOf('        });\n', gj.indexOf('        follow([grind_mode, autoplay]', a)) + 12;
    const wiring = a < 0 ? '' : ['$', 'hideRow', 'follow'].map(n => declSrc(gj, n)).join('\n') + '\n' + gj.slice(a, b);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, steps = []) => {
        const autoplay = fe(st[0]), keys = {grind_mode: fe(st[1]), accept_rematch: fe(st[2]), grind_delay: fe(5)};
        const hidden = {};
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const document = {getElementById: (id) => id === 'after_game_view' ? sel : {classList: {toggle: (c, on) => { hidden[id] = on; }}}};
        const c = vm.createContext({document, autoplay, keys});
        vm.runInContext(`const page = {${body}, registerFormElement: (k) => keys[k]}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, keys.grind_mode.v, keys.accept_rematch.v, hidden.after_game_row, hidden.grind_delay_row];
        const out = [snap()];
        for (const s of steps) {
            if (s === 'autoplay_off') autoplay.setValue(false);
            else if (s === 'autoplay_on') autoplay.setValue(true);
            else { sel.value = s; sel.ev.change(); }
            out.push(snap());
        }
        return out;
    };
    const F = false, T = true;
    const shown = [[T, F, F], [T, F, T], [T, T, T], [T, T, F]].map(s => run(s)[0][0]);
    ok('SIMP-AFTER: the select shows the stored pair: Stop, Accept rematches, Rematch else a new game, New game',
       shown.join() === 'stop,rematch,both,new', shown);
    const st = run([T, F, F], ['new', 'both', 'rematch', 'stop', 'new', 'autoplay_off', 'autoplay_on']);
    ok('SIMP-AFTER: picking writes both keys; the row shows with Autoplay and the delay only when a new game would start',
       JSON.stringify(st) === JSON.stringify([['stop', F, F, F, T], ['new', T, F, F, F], ['both', T, T, F, F], ['rematch', F, T, F, T],
           ['stop', F, F, F, T], ['new', T, F, F, F], ['new', T, F, T, T], ['new', T, F, F, F]]), st);
    ok('SIMP-AFTER: one row holds the two hidden switches (named for the custom-hotkey picker) and the select; the delay row stays; the old rows are gone',
       /<div class="set-row" id="after_game_row">[\s\S]*?<input id="grind_mode_checkbox" type="checkbox" hidden title="Grind Mode" data-i18n-title="set\.grind_mode">\s*<input id="accept_rematch_checkbox" type="checkbox" hidden title="Accept Rematch" data-i18n-title="set\.accept_rematch">\s*<select id="after_game_view">/.test(gh)
       && ['grind_mode', 'accept_rematch'].every(k => (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1)
       && /<div class="set-row" id="grind_delay_row">/.test(gh));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-AFTER: label, tip and four options in all 14 locales; the two per-row tips are gone',
       locs.length === 14 && locs.every(l => ['set.after_game', 'set.tip.after_game', 'set.after_game.stop', 'set.after_game.rematch', 'set.after_game.both', 'set.after_game.new'].every(k => l[k])
           && !('set.tip.grind_mode' in l) && !('set.tip.accept_rematch' in l)));
}
// ---- SIMP-ADV2: the niche switches of Automated play, Timing and Humanize sit behind Advanced ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const where = (sec, marker) => {
        const i = gh.indexOf(`<section id="${sec}"`), j = gh.indexOf('</section>', i), b = gh.indexOf(`<div class="set-adv-body" id="${sec}_adv" hidden>`, i), m = gh.indexOf(marker, i);
        return (gh.split(marker).length - 1) !== 1 ? 'count' : m < 0 || m > j ? 'outside' : b > 0 && b < m ? 'advanced' : 'normal';
    };
    const want = {autoplay: ['id="grind_delay_row"', 'id="background_play_checkbox"', 'id="python_autoplay_backend_checkbox"', 'id="bot_trick_delay_row"', 'id="bot_trick_pgn_row"'],
                  timing: ['id="drag_moves_checkbox"'], humanize: ['id="humanize_guards_checkbox"', 'id="humanize_maia_checkbox"']};
    const got = Object.entries(want).flatMap(([sec, ms]) => ms.map(m => [sec, m, where(sec, m)]));
    ok('SIMP-ADV2: guards, Human-Like Mistakes, drag, background play, the python backend, grind delay, bot delay and bot PGN are in their section\'s Advanced block',
       got.every(g => g[2] === 'advanced'), got.filter(g => g[2] !== 'advanced'));
    ok('SIMP-ADV2: ...while the choices people make every game stay out of it',
       [['autoplay', 'id="moves_view"'], ['autoplay', 'id="after_game_view"'], ['autoplay', 'id="bot_trick_game_row"'], ['timing', 'id="clock_pacing_view"'],
        ['timing', 'id="think_time_input"'], ['humanize', 'id="humanize_model_view"'], ['humanize', 'id="humanize_think_tc_checkbox"']].every(([s, m]) => where(s, m) === 'normal'));
}
// ---- SIMP-SEL: one select over two switches writes the two existing keys (view only) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindPairSelect(viewId, a, b, values) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', gj.indexOf('    bindViewSelect(viewId', i)) + 7).replace('\n    }\n', '\n    },\n');
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const VALUES = {off: [false, false], panel: [true, false], board: [false, true], both: [true, true]};
    const run = (a0, b0, pick) => {
        const a = fe(a0), b = fe(b0), sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: () => sel}, a, b, VALUES});
        vm.runInContext(`({${body}}).bindPairSelect('x', a, b, VALUES)`, c);
        const shown = sel.value;
        if (pick) { sel.value = pick; sel.ev.change(); }
        return {shown, a: a.v, b: b.v, after: sel.value};
    };
    const shows = [run(false, false), run(true, false), run(false, true), run(true, true)].map(r => r.shown);
    ok('SIMP-SEL: the select shows the combination the two stored switches hold', shows.join() === 'off,panel,board,both', shows);
    const picks = ['off', 'panel', 'board', 'both'].map(p => { const r = run(true, true, p); return [r.a, r.b, r.after]; });
    ok('SIMP-SEL: picking an option writes both switches, and the select stays on it',
       JSON.stringify(picks) === JSON.stringify([[false, false, 'off'], [true, false, 'panel'], [false, true, 'board'], [true, true, 'both']]), picks);
    ok('SIMP-SEL: classification badges and arrow labels each sit in one row over their hidden pair, bound by bindPairSelect',
       /<div class="set-row" id="live_classify_row">[\s\S]*?<input id="live_classify_checkbox" type="checkbox" hidden[\s\S]*?<input id="class_on_board_checkbox" type="checkbox" hidden[\s\S]*?<select id="class_where_view">/.test(gh)
       && /<div class="set-row" id="arrow_label_row">[\s\S]*?<input id="arrow_rank_checkbox" type="checkbox" hidden[\s\S]*?<input id="arrow_labels_checkbox" type="checkbox" hidden[\s\S]*?<select id="arrow_label_view">/.test(gh)
       && /this\.bindPairSelect\('class_where_view', live_classify,/.test(gj) && /this\.bindPairSelect\('arrow_label_view', this\.registerFormElement\('arrow_rank'/.test(gj));
    ok('SIMP-SEL: the custom-hotkey picker still names each switch (its hidden input\'s title)', /if \(fe\.elem\?\.hidden && fe\.elem\.title\) return fe\.elem\.title;/.test(gj));
}
// ---- SIMP-PVKEYS: Walk With Arrow Keys became two ordinary hotkeys, unbound by default ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        const h = c.MephistoConfig.hotkeys();
        return {keys: [h.pv_back, h.pv_forward], custom: c.MephistoConfig.get('hotkey_custom') ?? null, marked: c.MephistoConfig.get('__pv_keys_hotkeys')};
    };
    const UI_SAVE = JSON.stringify({autoplay: 'a', pv_back: 'ArrowLeft', pv_forward: 'ArrowRight'});
    Promise.all([boot({}), boot({pv_keys: 'true'}), boot({pv_keys: 'false', hotkeys: UI_SAVE}), boot({hotkeys: UI_SAVE}),
                 boot({pv_keys: 'true', hotkeys: JSON.stringify({pv_back: 'Alt+j'})}),
                 boot({pv_keys: 'true', hotkey_custom: JSON.stringify([{setting: 'pv_keys', label: 'Walk With Arrow Keys'}, {setting: 'refute', label: 'Refute'}])}),
                 boot({hotkeys: UI_SAVE, __pv_keys_hotkeys: '1'})]).then(([fresh, on, off, offDefault, rebound, custom, done]) => {
        ok('SIMP-PVKEYS: a fresh install has both walk keys unbound; the switch on keeps the arrow keys; off (saved by the rebind UI or never set) clears them',
           fresh.keys.join() === ',' && fresh.marked === '1' && on.keys.join() === 'ArrowLeft,ArrowRight'
           && off.keys.join() === ',' && offDefault.keys.join() === ',', {fresh, on, off, offDefault});
        ok('SIMP-PVKEYS: an own rebinding survives, a custom toggle on the retired switch is unassigned, and it runs once',
           rebound.keys.join() === 'Alt+j,ArrowRight' && JSON.parse(custom.custom).map(x => x.setting).join() === ',refute'
           && done.keys.join() === 'ArrowLeft,ArrowRight', {rebound, custom, done});
    });
    const pj = panelSource();
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    ok('SIMP-PVKEYS: no pv_keys switch is left on the settings page or in the panel, and the walk actions are ungated',
       !/pv_keys/.test(gh + gj + pj) && /if \(action === 'pv_back' \|\| action === 'pv_forward'\) \{\n\s+return action === 'pv_back' \? pv_walk_back\(\) : pv_walk_forward\(\);/.test(pj));
}
// ---- SIMP-VARIANT: the variant is the panel's (auto-applied, its own select and Detect), not a settings row ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const pj = panelSource();
    ok('SIMP-VARIANT: the panel still auto-applies a stated variant and has its own Variant select and Detect button',
       /id="qs_variant"/.test(ph) && /id="qs_variant_detect"/.test(ph) && /\n    (if \(!unread\) )?maybe_autodetect_variant\(\);/.test(pj)
       && /on_settled_change\(elem, \(\) => apply_detected_variant\(elem\.value\)\);/.test(pj));
    ok('SIMP-VARIANT: the settings page has no Variant row, reads the stored variant for Playstyle, and still resets a Fairy-only one on an engine change (never while populating)',
       !/variant_select"/.test(gh) && !/variant_select/.test(gj) && /\['chess', 'fischerandom'\]\.includes\(stored_variant\(\)\);/.test(gj)
       && /if \(!this\.populating && !\['fairy-stockfish-14-nnue', 'fairy-native'\]\.includes\(engine_select\.getValue\(\)\)\n\s+&& !\['chess', 'fischerandom'\]\.includes\(stored_variant\(\)\)\) \{\n\s+MephistoConfig\.set\('variant', JSON\.stringify\('chess'\)\);/.test(gj));
}
// ---- audit 3.1.332 GENERAL-1: a tablebase download / puzzle import survives a re-init of the General page ----
(async () => {
const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    // (a) the real download handler, initialised twice over ONE folder and ONE module state, with the
    // page's elements swapped in between the way options.js injectPage swaps #content
    {
        // the download's helpers and run, and its wiring in initTablebaseFolder
        const wire = (gj.match(/^ {8}\$\('tb_download'\)\?\.addEventListener\('click', \(\) => downloadTablebases\(say, notifyWorker\)\);\n {8}if \(tbDownload\.run\?\.started\)[^\n]*$/m) || [''])[0]
        const body = wire && ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n') + '\n' + wire;
        if (!body) { ok('GENERAL-1: the download handler slices out of general.js', false); return; }
        const files = {}, st = {fetches: 0}, log = [];
        let els = {};
        const mk = (id) => (els[id] = els[id] || {id, textContent: id === 'tb_download' ? 'Download tables' : '', value: '', disabled: false,
                                                   handlers: {}, addEventListener(ev, fn) { this.handlers[ev] = fn; }});
        const handle = {
            requestPermission: async () => 'granted', removeEntry: async () => {},
            getFileHandle: async (name, o) => {
                if (!files[name] && !(o && o.create)) throw new Error('NotFoundError');
                files[name] = files[name] || {size: 0};
                return {getFile: async () => ({size: files[name].size}),
                    createWritable: async () => ({write: async (buf) => { files[name].size = buf.byteLength; }, close: async () => {}}),
                    move: async (to) => { files[to] = {size: files[name].size}; delete files[name]; }};
            },
        };
        const listing = Array.from({length: 12}, (_, i) => `<a href="K${i}vK.rtbw">K${i}vK.rtbw</a>   07-Dec-2013 02:14   100`).join('\n');
        const fetchFn = async (url, opt = {}) => {
            if (url.endsWith('/')) return {ok: true, text: async () => listing};
            st.fetches++;
            await new Promise((res, rej) => {
                const t = setTimeout(res, 30);
                opt.signal?.addEventListener('abort', () => { clearTimeout(t); const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
            });
            return new Response(new Uint8Array(100));
        };
        const tbDownload = {run: null};   // module scope: the same object on every init
        const init = () => {
            els = {};
            mk('tb_download_men').value = '345'; mk('tb_download_kind').value = 'wdl';
            const ctx = {$: mk, say: (t) => log.push(t), notifyWorker() {}, fetch: fetchFn, confirm: () => true,
                console: {warn() {}, log() {}}, AbortController, self: {MephistoTbStore: {getHandle: async () => handle}},
                t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m)), chrome: {permissions: {request: async () => true}}, MephistoI18n: {errText: (c) => `ERR ${c}`, num: (x, d = 0) => x.toFixed(d)}, tbDownload};
            ctx.MephistoI18n.t = ctx.t;   // downloadTablebases translates through MephistoI18n.t
            new Function(...Object.keys(ctx), body)(...Object.values(ctx));
            return els.tb_download;
        };
        const b1 = init();
        const r1 = b1.handlers.click();
        await sleep(45);                          // the first run is fetching
        const b2 = init();                        // nav away and back
        const arrived = {text: b2.textContent, disabled: b2.disabled};
        const r2 = b2.disabled ? Promise.resolve() : b2.handlers.click();   // the user presses what the page offers
        await Promise.all([r1, r2]);
        await sleep(10);
        const last = log[log.length - 1] || '';
        ok('GENERAL-1: back on General mid-download, the button reads Stop (the run is still going)', arrived.text === 'Stop' && !arrived.disabled, arrived);
        ok('GENERAL-1: ...pressing it stops that run: no second run over the same files (at most 12 fetches)', st.fetches <= 12, st.fetches);
        ok('GENERAL-1: ...the run ends "Stopped." and the new button is usable again', /^Stopped\. /.test(last) && !b2.disabled && b2.textContent === 'Download tables',
           [last, b2.disabled, b2.textContent]);
        ok('GENERAL-1: ...and the module state is released for the next Download', tbDownload.run === null);
    }
    // (b) the real initPuzzleDb, initialised twice while one import is still running
    {
        const a = gj.indexOf('    initPuzzleDb() {'), b = gj.indexOf('\n}\n', a);   // the class's closing brace
        if (a < 0 || b < 0) { ok('GENERAL-1: initPuzzleDb slices out of general.js', false); return; }
        let els = {};
        const el = (id) => (els[id] = els[id] || {id, textContent: '', disabled: false, files: [], value: '', handlers: {},
                                                  addEventListener(ev, fn) { this.handlers[ev] = fn; }, click() {}});
        let finish;
        const PuzzleDB = {count: async (site) => site ? 5 : {li: 0, cc: 0}, clear: async () => {},
            importCsv: (f, progress) => { progress({rows: 10, kept: 5}); return new Promise(r => { finish = () => r({kept: 5, rows: 10, site: 'li'}); }); }};
        const c = vm.createContext({PuzzleDB, Chess: function () {}, MephistoI18n: {errText: (k) => `ERR ${k}`, t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => v[x]), num: (x, d) => Number(x).toFixed(d)}, console: {warn() {}},
            document: {getElementById: (id) => el(id)}, puzzleImport: {running: false, line: ''}, Date});
        vm.runInContext(declSrc(gj, 'groupDigits') + '\nvar P = class {\n' + gj.slice(a, b) + '\n};', c);
        const init = () => { els = {}; vm.runInContext('new P().initPuzzleDb()', c); return els; };
        const p1 = init();
        p1.puzzle_db_file.files = [{name: 'lichess_db_puzzle.csv'}];
        const run = p1.puzzle_db_file.handlers.change();
        await sleep(5);
        const p2 = init();                        // nav away and back mid-import
        await sleep(5);
        const arrived = {imp: p2.puzzle_db_btn.disabled, clr: p2.puzzle_db_clear_btn.disabled, line: p2.puzzle_db_status.textContent};
        finish();
        await run;
        await sleep(5);
        ok('GENERAL-1: back on General mid-import, Import and Remove are disabled', arrived.imp && arrived.clr, arrived);
        ok('GENERAL-1: ...the status shows the running import, not the idle count', /^Importing/.test(arrived.line), arrived.line);
        ok('GENERAL-1: ...its "Done" line lands on the page on screen, whose buttons come back', /^Done - /.test(p2.puzzle_db_status.textContent)
           && !p2.puzzle_db_btn.disabled && !p2.puzzle_db_clear_btn.disabled, [p2.puzzle_db_status.textContent, p2.puzzle_db_btn.disabled]);
    }
})();
// ---- audit 3.1.332 OPTIONSFRAMEWORK-1: a click on the nav entry of the page already shown re-runs nothing ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const settle = async () => { for (let i = 0; i < 6; i++) await sleep(5); };   // microtasks and 0 ms hashchange timers only
    // the real options.js shell on a stub DOM (same stub as the 3.1.331 OPTIONSFRAMEWORK-1/2 checks)
    const shell = (hash) => {
        const doc = {}, win = {}, calls = [];
        const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
        const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
        const navUl = {id: 'nav-mobile', tagName: 'UL', classList: cls};
        const anchors = {};
        for (const p of ['settings/general', 'analysis', 'review']) {
            const li = {id: '', tagName: 'LI', classList: cls, parentElement: navUl};
            anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, addEventListener(t, f) { this.onclick = f; }};
        }
        const content = {innerHTML: ''}, title = {innerText: ''};
        const loc = {h: hash, get hash() { return this.h; }, set hash(v) {
            v = v.startsWith('#') ? v : '#' + v; if (v === this.h) return; this.h = v;
            setTimeout(() => (win.hashchange || []).forEach(f => f({})), 0); }};
        const titles = {'settings/general': 'General Settings', analysis: 'Analysis', review: 'Game Review'};
        const c = vm.createContext({console, setTimeout, Promise, JSON, Array, location: loc,
            history: {replaceState: (s, t, u) => { loc.h = u; }},
            M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
            MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
            chrome: {storage: {onChanged: {addListener() {}}}},
            MephistoI18n: {use: async () => {}, apply() {}, lang: 'en'},
            document: {addEventListener: on(doc), documentElement: {classList: cls},
                getElementById: (id) => anchors[id] || ({title, header: {scrollIntoView() {}}})[id] || null,
                querySelector: (s) => s === 'head' ? {appendChild() {}} : content,
                querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
                getElementsByClassName: () => []},
            require: async (path, type = 'js') => {
                const p = path.replace(/^pages\//, '').replace(/\/[^/]+$/, '');
                if (type === 'html') return {innerHTML: 'html:' + p};
                if (type === 'css') return {};
                return {title: titles[p], page: {onInit() { calls.push(p); }}};
            }});
        c.window = c; c.addEventListener = on(win);
        vm.runInContext(osrc, c);
        doc.DOMContentLoaded.forEach(f => f());
        return {calls, anchors, loc, title, content};
    };
    (async () => {
        const s = shell('#analysis');
        await settle();
        const a = s.anchors.analysis;
        a.onclick({target: a, button: 0}); s.loc.hash = a.hash;   // handler, then the link's own (same-hash) navigation
        await settle();
        ok('OPTIONSFRAMEWORK-1 (3.1.332): re-clicking Analysis while it is shown does not run its onInit again (no leave hook runs, so its resize observer stayed on the old board)',
           s.calls.join() === 'analysis', s.calls);
        const r = s.anchors.review;
        r.onclick({target: r, button: 0}); s.loc.hash = r.hash;
        await settle();
        ok('...a click on another page still loads it once', s.calls.join() === 'analysis,review' && s.title.innerText === 'Game Review', s.calls);
    })();
}
// ---- audit 3.1.332 OPTIONSFRAMEWORK-2: a modifier-click on a nav entry leaves the current tab where it is ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const settle = async () => { for (let i = 0; i < 6; i++) await sleep(5); };   // microtasks and 0 ms hashchange timers only
    // the real options.js shell on a stub DOM (same stub as the 3.1.331 OPTIONSFRAMEWORK-1/2 checks)
    const shell = (hash) => {
        const doc = {}, win = {}, calls = [];
        const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
        const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
        const navUl = {id: 'nav-mobile', tagName: 'UL', classList: cls};
        const anchors = {};
        for (const p of ['settings/general', 'analysis', 'review']) {
            const li = {id: '', tagName: 'LI', classList: cls, parentElement: navUl};
            anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, addEventListener(t, f) { this.onclick = f; }};
        }
        const content = {innerHTML: ''}, title = {innerText: ''};
        const loc = {h: hash, get hash() { return this.h; }, set hash(v) {
            v = v.startsWith('#') ? v : '#' + v; if (v === this.h) return; this.h = v;
            setTimeout(() => (win.hashchange || []).forEach(f => f({})), 0); }};
        const titles = {'settings/general': 'General Settings', analysis: 'Analysis', review: 'Game Review'};
        const c = vm.createContext({console, setTimeout, Promise, JSON, Array, location: loc,
            history: {replaceState: (s, t, u) => { loc.h = u; }},
            M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
            MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
            chrome: {storage: {onChanged: {addListener() {}}}},
            MephistoI18n: {use: async () => {}, apply() {}, lang: 'en'},
            document: {addEventListener: on(doc), documentElement: {classList: cls},
                getElementById: (id) => anchors[id] || ({title, header: {scrollIntoView() {}}})[id] || null,
                querySelector: (s) => s === 'head' ? {appendChild() {}} : content,
                querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
                getElementsByClassName: () => []},
            require: async (path, type = 'js') => {
                const p = path.replace(/^pages\//, '').replace(/\/[^/]+$/, '');
                if (type === 'html') return {innerHTML: 'html:' + p};
                if (type === 'css') return {};
                return {title: titles[p], page: {onInit() { calls.push(p); }}};
            }});
        c.window = c; c.addEventListener = on(win);
        vm.runInContext(osrc, c);
        doc.DOMContentLoaded.forEach(f => f());
        return {calls, anchors, loc, title, content};
    };
    (async () => {
        const s = shell('#analysis');
        await settle();
        const r = s.anchors.review;
        const res = {};
        for (const k of ['metaKey', 'ctrlKey', 'shiftKey', 'altKey']) {
            r.onclick({target: r, button: 0, [k]: true});   // the browser's default opens the new tab/window; this tab's URL does not move
            await settle();
            res[k] = {calls: s.calls.join(), hash: s.loc.hash, title: s.title.innerText};
        }
        ok('OPTIONSFRAMEWORK-2 (3.1.332): Cmd/Ctrl/Shift/Alt-click on Game Review keeps Analysis loaded in this tab (no hash change, no load, so no teardown)',
           Object.values(res).every(v => v.calls === 'analysis' && v.hash === '#analysis' && v.title === 'Analysis'), res);
        r.onclick({target: r, button: 0}); s.loc.hash = r.hash;
        await settle();
        ok('...a plain click still navigates', s.calls.join() === 'analysis,review' && s.loc.hash === '#review', s.calls);
    })();
}
// ---- audit 3.1.332 PUZZLEDB-1: every Remove button is disabled while a puzzle import runs, so a removal cannot be silently undone ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = gj.indexOf('    initPuzzleDb() {'), b = gj.indexOf('\n    }\n', a);
    if (a < 0 || b < 0) { ok('PUZZLEDB-1 (3.1.332): initPuzzleDb slices out of general.js', false); return; }
    const el = (id) => { const h = {}; return {id, disabled: false, textContent: '', value: '', files: [],
        addEventListener: (t, f) => { h[t] = f; }, fire: (t) => h[t](), click() {}}; };
    const els = {};
    for (const id of ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn', 'puzzle_db_file', 'puzzle_db_status']) els[id] = el(id);
    let finish;
    const c = vm.createContext({console, Date, puzzleImport: {running: false, line: ''}, document: {getElementById: (id) => els[id] || null},
        MephistoI18n: {errText: (k) => k, t: (k, d) => d},
        PuzzleDB: {count: async () => ({li: 1, cc: 0}), clear: async () => {},
                   importCsv: () => new Promise((r) => { finish = r; })}});
    vm.runInContext(declSrc(gj, 'groupDigits'), c);
    const init = vm.runInContext('(function ' + gj.slice(a + 4, b + 6) + ')', c);
    init.call({});
    const dis = () => ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn'].map((id) => els[id].disabled);
    els.puzzle_db_file.files = [{name: 'lichess_db_puzzle.csv'}];
    const run = els.puzzle_db_file.fire('change');
    await new Promise((r) => setImmediate(r));
    ok('PUZZLEDB-1 (3.1.332): during an import the Import, Remove all, Remove Lichess and Remove Chess.com buttons are all disabled',
       dis().every(Boolean), dis());
    finish({rows: 1, kept: 1, site: 'li'});
    await run;
    ok('PUZZLEDB-1 (3.1.332): ...and all four are enabled again when it ends', dis().every((d) => !d), dis());
})();
// ---- audit 3.1.333 LOCALEWEST-1: German 'mated in' no longer reads as 'mate in' ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const de = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/de.json', 'utf8'));
    ok('LOCALEWEST-1 (3.1.333): de panel.tb.mated differs from panel.tb.mate beyond letter case',
       de['panel.tb.mated'].toLowerCase() !== de['panel.tb.mate'].toLowerCase(), [de['panel.tb.mate'], de['panel.tb.mated']]); }
// ---- audit 3.1.333 POPUP1-1: the panel Move Time tooltip describes the mouse time, not the think pause ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const html = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    // the key is panel.tip.move_time since the variance was folded into the time (SIMP-VAR)
    ok('POPUP1-1 (3.1.333): panel.tip.move_time names the mouse and the think pause, not a search inside the time',
       /mouse/.test(en['panel.tip.move_time']) && /Simulated Think Time/.test(en['panel.tip.move_time']) && !/search happens inside/.test(en['panel.tip.move_time']));
    ok('POPUP1-1 (3.1.333): the popup.html fallback matches en.json', html.includes('data-tooltip="' + en['panel.tip.move_time'] + '">Move Time')); }
// ---- every page's English fallback is the en.json text: one that is edited alone shows old facts when no locale loads ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const CHARS = {quot: '"', '#39': "'", lt: '<', gt: '>', nbsp: '\u00a0', times: '\u00d7', lsaquo: '\u2039', rsaquo: '\u203a', hellip: '\u2026', minus: '\u2212', amp: '&'};
    const plain = (s) => s.replace(/&(#?\w+);/g, (m, x) => CHARS[x] ?? m).replace(/\s+/g, ' ').trim();
    const walk = (d) => fs.readdirSync(d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(d + '/' + e.name) : /\.html$/.test(e.name) ? [d + '/' + e.name] : []);
    const ATTRS = {'data-i18n-tip': 'data-tooltip', 'data-i18n-title': 'title', 'data-i18n-ph': 'placeholder', 'data-i18n-aria': 'aria-label'};
    const off = [];
    let seen = 0;
    for (const file of walk(ROOT + '/src')) {
        const html = fs.readFileSync(file, 'utf8');
        for (const m of html.matchAll(/<[a-z][a-z0-9]*\b(?:[^>"]|"[^"]*")*>/gi)) {
            const attr = (n) => (new RegExp('\\s' + n + '="([^"]*)"').exec(m[0]) || [])[1];
            const check = (key, text) => { if (key) { seen++; if (plain(text ?? '') !== plain(en[key] ?? '')) off.push([file.slice(file.lastIndexOf('/') + 1), key]); } };
            for (const [k, v] of Object.entries(ATTRS)) check(attr(k), attr(v));
            check(attr('data-i18n'), /^[^<]*/.exec(html.slice(m.index + m[0].length))[0]);
        }
    }
    ok('HTML-ENGLISH: every translated label and tooltip in the html says what en.json says', seen > 800 && off.length === 0, [seen, off]);
}
// ---- audit 3.1.333 CONFIGSTORE-1: every hotkey label has a hk.<action> key, and the readers use it ----
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const blk = cs.slice(cs.indexOf('HOTKEY_LABELS: {'), cs.indexOf('},', cs.indexOf('HOTKEY_LABELS: {')));
    const pairs = [...blk.matchAll(/(\w+): '([^']*)'/g)].map(m => [m[1], m[2]]);
    const langs = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json'));
    const missing = [];
    for (const f of langs) { const d = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')); for (const [a] of pairs) if (!d['hk.' + a]) missing.push(f + ':' + a); }
    ok('CONFIGSTORE-1 (3.1.333): every hotkey action has hk.<action> in every locale', pairs.length > 20 && missing.length === 0, missing.slice(0, 5));
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    ok('CONFIGSTORE-1 (3.1.333): en.json says what HOTKEY_LABELS says', pairs.every(([a, l]) => en['hk.' + a] === l));
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const pj = panelSource();
    ok('CONFIGSTORE-1 (3.1.333): the settings page and the cheat sheet look labels up', /MephistoI18n\.t\('hk\.' \+ a, l\)/.test(gj) && /i18n\('hk\.' \+ a, l\)/.test(pj)); }
// ---- audit 3.1.335 CONFIG-1: a custom hotkey slot on a removed switch reads as unassigned ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const mk = (stored) => {
        const c = {console, location: {protocol: 'chrome-extension:'}, navigator: {},
            chrome: {storage: {local: {get: async () => ({...stored}), set: async () => {}, remove: async () => {}},
                onChanged: {addListener() {}}}}};
        c.self = c;
        vm.createContext(c);
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
        return c.MephistoConfig;
    };
    (async () => {
        // a v3.1.334 profile: both slots on switches removed since, every older migration already done
        const C = mk({__cfg_migrated: '1', __pv_keys_hotkeys: '1', __clock_pace_retired: '1',
            hotkey_custom: JSON.stringify([{setting: 'board_animation', label: 'Board Animation', def: true},
                                           {setting: 'humanize_maia_where', label: 'Mistakes Where People Make Them', def: false}])});
        await C.ready;
        const cu = C.hotkeyCustom();
        ok('CONFIG-1 (3.1.335): a slot on Board Animation or Mistakes Where People Make Them loads as unassigned',
           cu.every(c => c.setting === '' && c.label === '' && c.def === false), cu);
        // every removed switch, written after load too (an old options tab, a sync)
        for (const s of ['board_animation', 'clock_pace', 'contempt', 'dark_mode', 'humanize_maia_where', 'pv_keys']) {
            C.set('hotkey_custom', JSON.stringify([{setting: s, label: s}, {setting: 'background_play', label: 'Background Play'}]));
            const r = C.hotkeyCustom();
            ok('CONFIG-1 (3.1.335): a slot on ' + s + ' is refused, a live setting beside it is kept',
               r[0].setting === '' && r[1].setting === 'background_play' && r[1].label === 'Background Play', r);
        }
        C.set('hotkey_custom', JSON.stringify([{setting: 'humanize_guards', def: true}, {setting: ''}]));
        ok('CONFIG-1 (3.1.335): a live humanize_* switch is still accepted', C.hotkeyCustom()[0].setting === 'humanize_guards'
           && C.hotkeyCustom()[0].def === true, C.hotkeyCustom());
        // the popup's custom_hotkey bails on an empty slot, so the key goes back to the site
        const psrc = panelSource();
        ok('CONFIG-1 (3.1.335): the panel ignores an unassigned slot (key not swallowed)',
           /function custom_hotkey\(i\) \{\s*const c = MephistoConfig\.hotkeyCustom\(\)\[i\];\s*if \(!c \|\| !c\.setting\) return false;/.test(psrc));
    })();
}
(async () => {
    // A FAILED ENGINE START FREES WHAT IT ARMED. The Analysis page rebuilds its engine on every cursor
    // move while the net will not load; each failed WasmEngine.start() used to leave its 15 s ping,
    // its lease port and its onMessage listener running, and a NativeEngine whose configure was
    // refused kept its host port open.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const intervals = new Set(); let nextId = 1;
    const listeners = new Set(); const ports = [];
    let initReply = {kind: 'error', error: 'net fetch failed'};
    const mkPort = (name) => {
        const p = {name, open: true, msg: [], disc: [], sent: [],
            onMessage: {addListener: (f) => p.msg.push(f)}, onDisconnect: {addListener: (f) => p.disc.push(f)},
            postMessage: (x) => { p.sent.push(x); if (x.cmd === 'configure') Promise.resolve().then(() => p.msg.forEach(f => f({id: x.id, error: 'configure refused'}))); },
            disconnect: () => { p.open = false; }};
        ports.push(p); return p;
    };
    const chrome = {runtime: {
        sendMessage: async (m) => {
            if (m && m.toOffscreen && m.cmd === 'init') {
                const r = {fromOffscreen: true, clientId: m.clientId, ...initReply};
                Promise.resolve().then(() => [...listeners].forEach(f => f(r)));
            }
            return undefined;
        },
        onMessage: {addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f)},
        connect: ({name}) => mkPort(name),
    }};
    const ctx = {console: {log() {}, warn() {}}, chrome,
        setInterval: () => { const id = nextId++; intervals.add(id); return id; },
        clearInterval: (id) => intervals.delete(id),
        setTimeout: () => 0, clearTimeout() {}};
    ctx.self = ctx;
    ctx.self.MephistoReviewCore = {parseInfo: () => null};
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    const {makeEngine} = ctx.self.MephistoEngines;
    const opts = {variant: 'chess', threads: 1, hash: 16, multipv: 1};
    let threw = 0;
    for (let i = 0; i < 3; i++) {
        try { await makeEngine('stockfish-18-nnue', opts, 'analysis').start(); } catch (e) { threw++; }
    }
    const leaseOpen = ports.filter(p => p.open && /^mephisto-engine-lease:/.test(p.name)).length;
    ok('ENGINES-1 (3.1.335): three failed WASM starts all throw', threw === 3, threw);
    ok('ENGINES-1 (3.1.335): a failed WASM start leaves no keepAlive interval, lease port or onMessage listener behind',
       intervals.size === 0 && leaseOpen === 0 && listeners.size === 0,
       {intervals: intervals.size, ports: leaseOpen, listeners: listeners.size});

    // a start that works keeps all three, and its dispose frees them
    initReply = {kind: 'ready'};
    const good = makeEngine('stockfish-18-nnue', opts, 'analysis');
    const started = good.start();
    // isready: answer readyok once the engine asks for it
    const origSend = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async (m) => {
        if (m && m.cmd === 'uci' && m.line === 'isready') Promise.resolve().then(() => [...listeners].forEach(f => f({fromOffscreen: true, clientId: m.clientId, kind: 'line', line: 'readyok'})));
        return origSend(m);
    };
    await started;
    ok('ENGINES-1 (3.1.335): a WASM start that succeeds keeps its ping, port and listener',
       intervals.size === 1 && listeners.size === 1 && ports.filter(p => p.open).length === 1);
    good.dispose();
    ok('ENGINES-1 (3.1.335): ...and its dispose frees them', intervals.size === 0 && listeners.size === 0);

    // a dispose DURING start (Stop pressed while the net loads) is not followed by a second one
    initReply = null;
    let disposes = 0;
    const send2 = chrome.runtime.sendMessage;
    chrome.runtime.sendMessage = async (m) => { if (m && m.cmd === 'dispose') disposes++; if (m && m.cmd === 'init') return; return send2(m); };
    const mid = makeEngine('stockfish-18-nnue', opts, 'analysis');
    const p = mid.start().catch(e => e);
    for (let i = 0; i < 5; i++) await Promise.resolve();
    mid.dispose();
    const err = await p;
    ok('ENGINES-1 (3.1.335): a start cancelled by dispose rejects once and sends one dispose',
       /disposed/.test(String(err && err.message)) && disposes === 1, [String(err && err.message), disposes]);

    // native: a refused configure closes the host port
    const nat = makeEngine('sf-native', opts, 'analysis');
    let nerr = null;
    try { await nat.start(); } catch (e) { nerr = e; }
    const np = ports.filter(p => p.name === 'sf-native');
    ok('ENGINES-1 (3.1.335): a native start whose configure is refused throws and disconnects its port',
       nerr && /configure refused/.test(nerr.message) && np.length === 1 && !np[0].open && nat.port === null,
       [nerr && nerr.message, np.map(p => p.open)]);
})().catch(e => { fails++; console.log('FAIL ENGINES-1 checks threw: ' + (e && e.stack || e)); });
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the REAL rebind capture listener from general.js, run against an AltGr press
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = gj.indexOf("document.addEventListener('keydown', (e) => {\n            if (!capturing) return;");
    const b = gj.indexOf('}, true);', a);
    ok('GENERALJS-1 (3.1.335): capture listener found', a > 0 && b > a, [a, b]);
    if (!(a > 0 && b > a)) return;
    const body = gj.slice(gj.indexOf('(e) => {', a), b + 1);
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const hs = cs.slice(cs.indexOf('        canonHotkey(k) {'), cs.indexOf('        hotkeyString(e) {'));
    const hb = cs.slice(cs.indexOf('        hotkeyString(e) {'), cs.indexOf('return this.canonHotkey(parts.join(\'+\'));', cs.indexOf('        hotkeyString(e) {')) + 60);
    const hbEnd = hb.slice(0, hb.indexOf('},', hb.indexOf('return this.canonHotkey')) + 2);
    const ctx = vm.createContext({ stored: [] });
    vm.runInContext(`
        const MephistoConfig = { ${hs} ${hbEnd} hotkeyOwner: () => null };
        let capturing = 'autoplay';
        const macros = [], bindings = {};
        const say = () => {}, render = () => {}, saveMacros = () => {}, t = (k, d) => d, pretty = (k) => k, ownerName = (o) => o;
        const save = (o) => { stored.push(JSON.stringify(o)); };
        const keyString = (e) => MephistoConfig.hotkeyString(e);
        var onKey = ${body};
        var ev = (o) => Object.assign({ ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, preventDefault() {}, stopPropagation() {} }, o);
        var press = (o) => onKey(ev(o));
        var state = () => ({ capturing, binding: bindings.autoplay });
    `, ctx);
    // Windows AltGr+2 on a Swiss/German layout: Control, then AltGraph, then '@' (ctrl+alt set)
    vm.runInContext(`press({ key: 'Control', ctrlKey: true }); press({ key: 'AltGraph', ctrlKey: true, altKey: true });`, ctx);
    let s = vm.runInContext('state()', ctx);
    ok('GENERALJS-1 (3.1.335): the AltGraph keydown does not end the capture', s.capturing === 'autoplay' && s.binding === undefined, s);
    vm.runInContext(`press({ key: '@', ctrlKey: true, altKey: true });`, ctx);
    s = vm.runInContext('state()', ctx);
    ok('GENERALJS-1 (3.1.335): the AltGr symbol itself is bound', s.capturing === null && s.binding === 'Ctrl+Alt+@', s);
    // Linux ISO_Level3_Shift reports a bare AltGraph
    vm.runInContext(`capturing = 'autoplay'; press({ key: 'AltGraph' });`, ctx);
    s = vm.runInContext('state()', ctx);
    ok('GENERALJS-1 (3.1.335): a bare AltGraph (Linux) keeps capturing', s.capturing === 'autoplay' && s.binding === 'Ctrl+Alt+@', s);
    // the other modifiers still wait, and a plain key still binds
    vm.runInContext(`press({ key: 'Shift', shiftKey: true }); press({ key: 'Meta', metaKey: true }); press({ key: 'k' });`, ctx);
    s = vm.runInContext('state()', ctx);
    ok('GENERALJS-1 (3.1.335): ordinary modifiers still wait and a plain key binds', s.capturing === null && s.binding === 'k', s);
})();
// ---- audit 3.1.335 GENERALJS-2: the Settings Elo field can hold the panel's full-strength value ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const pj = panelSource();
    const max = +((gh.match(/<input id="elo_input"[^>]*max="(\d+)"/) || [])[1]);
    const full = +((pj.match(/const FULL_STRENGTH_ELO = (\d+);/) || [])[1]);
    ok('GENERALJS-2 (3.1.335): the Elo field max reaches FULL_STRENGTH_ELO, so an edit never turns full strength into a 3190 cap', max > 0 && full > 0 && max >= full, [max, full]);
}
// ---- audit 3.1.335 OPTIONSJS-1: a range value set from code (Restore Defaults) repaints its slider fill ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const fsrc = fs.readFileSync(ROOT + '/src/options/util/FormElement.js', 'utf8').replace(/^export class/m, 'class');
    // the real options.js shell on a stub DOM; document listeners keep their capture flag so the
    // range's dispatchEvent can follow the DOM rule: capture listeners on ancestors always run,
    // bubble-phase ones only for an event built with {bubbles: true}
    const docL = [], win = {};
    const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
    const flag = (o) => typeof o === 'boolean' ? o : !!(o && o.capture);
    const range = {
        type: 'range', min: '0', max: '100', value: '20', own: [], props: {},
        style: {setProperty(k, v) { range.props[k] = v; }},
        matches: (s) => s === 'input[type=range]',
        addEventListener(t, f) { this.own.push([t, f]); },
        dispatchEvent(ev) {
            const e = {type: ev.type, bubbles: !!ev.bubbles, target: range};
            docL.filter(l => l.t === e.type && l.capture).forEach(l => l.f(e));
            this.own.filter(([t]) => t === e.type).forEach(([, f]) => f(e));
            if (e.bubbles) docL.filter(l => l.t === e.type && !l.capture).forEach(l => l.f(e));
            return true;
        },
    };
    const doc = {addEventListener: (t, f, o) => docL.push({t, f, capture: flag(o)}), documentElement: {classList: cls},
        getElementById: (id) => id === 'arrow_opacity_range' ? range : null,
        querySelector: () => ({appendChild() {}}), querySelectorAll: () => [], getElementsByClassName: () => []};
    const c = vm.createContext({console, setTimeout, Promise, JSON, Array, Event, location: {hash: '#about'},
        history: {replaceState() {}},
        M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
        MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
        chrome: {storage: {onChanged: {addListener() {}}}},
        MephistoI18n: {use: async () => {}, apply() {}, lang: 'en', t: (k, d) => d},
        document: doc, require: () => new Promise(() => {})});   // the page load never finishes: only the listeners matter
    c.window = c; c.addEventListener = (t, f) => (win[t] = win[t] || []).push(f);
    vm.runInContext(osrc, c);
    (doc.DOMContentLoaded || []).forEach(f => f());
    docL.filter(l => l.t === 'DOMContentLoaded').forEach(l => l.f({}));
    vm.runInContext(fsrc + '; var fe = new FormElement("arrow_opacity", "Arrow Opacity:", "range", 75);', c);
    c.fe.setValue(75);   // what pullConfigValues does after Appearance's Restore Defaults
    ok('OPTIONSJS-1 (3.1.335): FormElement.setValue on a range (Appearance Restore Defaults, 20 -> 75) repaints its fill to 75%',
       range.value === 75 && range.props['--fill'] === '75%', {value: range.value, fill: range.props['--fill']});
    range.value = '30'; range.dispatchEvent({type: 'input', bubbles: true});   // a user drag: the browser's input bubbles
    ok('...a user drag still repaints the fill live', range.props['--fill'] === '30%', range.props['--fill']);
}
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/dragdrop.js', 'utf8');
    const start = src.indexOf('export function wirePgnDrop');
    const code = src.slice(start).replace(/^export\s+/, '');
    const ctx = vm.createContext({ console: { log() {}, warn() {} } });
    vm.runInContext(code + '\nthis.wirePgnDrop = wirePgnDrop;', ctx);
    const handlers = {}, got = [];
    const zone = { addEventListener: (t, f) => { handlers[t] = f; } };
    ctx.wirePgnDrop(zone, null, (text) => got.push(text));
    const file = (name, type, text, reject) => ({ name, type, text: () => reject ? Promise.reject(new Error('NotReadableError')) : Promise.resolve(text) });
    const drop = (files) => { let prevented = false; const p = handlers.drop({ dataTransfer: { types: ['Files'], files }, preventDefault: () => { prevented = true; } }); return { p, prevented: () => prevented }; };
    (async () => {
        got.length = 0;
        const b = drop([file('book.bin', '', '\u0000\u0001binary')]); await b.p;
        ok('OPTUTIL-1 (3.1.335): a dropped .bin book never reaches the PGN box', got.length === 0, got);
        ok('OPTUTIL-1 (3.1.335): the ignored drop is still swallowed (the browser does not open the file)', b.prevented());
        got.length = 0;
        let threw = null;
        try { await drop([file('game.pgn', '', '', true)]).p; } catch (e) { threw = String(e); }
        ok('OPTUTIL-1 (3.1.335): an unreadable PGN file does not leave an unhandled rejection', threw === null, threw);
        ok('OPTUTIL-1 (3.1.335): an unreadable PGN file delivers nothing', got.length === 0, got);
        got.length = 0;
        await drop([file('book.bin', '', 'x'), file('Game.PGN', '', '1. e4 e5')]).p;
        ok('OPTUTIL-1 (3.1.335): the .pgn file is picked out of a mixed drop', got.length === 1 && got[0] === '1. e4 e5', got);
        got.length = 0;
        await drop([file('clip', 'text/plain', '1. d4')]).p;
        ok('OPTUTIL-1 (3.1.335): a text/* file without an extension still loads', got.length === 1 && got[0] === '1. d4', got);
    })();
})();
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/framework/require.js', 'utf8');
    const code = src.replace(/^export\s+/gm, '');
    // Browser model per the HTML spec: a module that evaluates runs its define() and then fires 'load'
    // in the same task; one that throws at top level reports the error and STILL fires 'load'; a fetch
    // failure (404, missing import) fires only 'error'. A URL is evaluated once per document.
    const pages = { general: 'define', review: 'throw', missing: '404' };
    const evaluated = new Set();
    let ctx;
    const document = {
        createElement: () => ({ setAttribute() {}, remove() { this.removed = true; } }),
        body: {
            appendChild(s) {
                const name = s.src.replace(/\.js$/, '');
                setTimeout(() => {
                    const kind = pages[name];
                    if (kind === '404') { s.onerror && s.onerror(); return; }
                    if (!evaluated.has(s.src)) {
                        evaluated.add(s.src);
                        if (kind === 'define') ctx.define({ title: name[0].toUpperCase() + name.slice(1) });
                    }
                    s.onload && s.onload();
                }, 0);
            },
        },
    };
    ctx = vm.createContext({ document, Promise, Error });
    vm.runInContext(code + '\nthis.require = require; this.define = define;', ctx);
    // counted in event-loop turns, not milliseconds: a wall-clock limit lost its race against a
    // synchronous stretch of other suite work (see PUZZLEDB-3); a real hang never settles at all
    const settle = async (p) => { let out = null; p.then(v => { out = { v }; }, e => { out = { e: String(e && e.message || e) }; });
        for (let i = 0; i < 2000 && out === null; i++) await new Promise(r => setTimeout(r, 0));
        return out ?? { hang: true }; };
    (async () => {
        const g = await settle(ctx.require('general'));
        ok('OPTUTIL-2 (3.1.335): a page that defines itself resolves to its own module', g.v && g.v.title === 'General', g);
        const r1 = await settle(ctx.require('review'));
        ok('OPTUTIL-2 (3.1.335): a page that throws before define() is rejected, not given the previous page\'s module', 'e' in r1, r1);
        const r2 = await settle(ctx.require('review'));
        ok('OPTUTIL-2 (3.1.335): the wrong module is not cached for later visits', 'e' in r2, r2);
        const m = await settle(ctx.require('missing'));
        ok('OPTUTIL-2 (3.1.335): a module that fails to load rejects instead of hanging', 'e' in m, m);
        const g2 = await settle(ctx.require('general'));
        ok('OPTUTIL-2 (3.1.335): the cached good module still resolves after the failures', g2.v && g2.v.title === 'General', g2);
    })();
})();
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const run = async (file) => { const set = {}, alerts = [];
        const c = vm.createContext({console, alert: (m) => alerts.push(String(m)), chrome: {storage: {local: {get: async () => ({elo: '"1500"'})}}},
            MephistoConfig: {set: (k, v) => { set[k] = v; }, remove: () => {}}});
        c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(src + '; class P extends SettingsPage { init() {} pullConfigValues() {} }; var page = new P();', c);
        c.file = {text: async () => JSON.stringify(file)}; await vm.runInContext('page.onImportConfigValues(file)', c);
        return {set: Object.keys(set).sort(), refused: alerts.some(a => /^MPH-S0/.test(a)), alerts}; };
    (async () => {
        // the shape Export Settings wrote from 17.07 to 15.08.2026: settings plus the worker's bookkeeping
        const old = await run({elo: '2000', autoplay: 'true', mephisto_startup: [{t: 1}], mephisto_update_check: {at: 1},
                               mephisto_focus_updates: true, mephisto_autostart_update: 1755000000000});
        ok('SETTINGSPAGE-1 (3.1.335): a backup exported before v3.1.259 imports its settings and skips the non-string bookkeeping',
           !old.refused && JSON.stringify(old.set) === '["autoplay","elo"]', old);
        const junk = await run({a: 1, b: [2], c: {d: 3}});
        const arr = await run([1, 2]);
        ok('SETTINGSPAGE-1 (3.1.335): ...a file with no string value at all, or an array, is still refused as not ours (MPH-S02)',
           junk.refused && /^MPH-S02/.test(junk.alerts[0]) && junk.set.length === 0 && arr.refused && /^MPH-S02/.test(arr.alerts[0]), {junk, arr});
    })(); }
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const fa = sp.indexOf('    wireFilter() {'), fn = sp.slice(fa, sp.indexOf('\n    }\n', fa) + 7);
    // a small DOM: enough of Element for wireFilter (class/attr/tag selectors, comma lists, closest)
    class El {
        constructor(tag, cls = '', attrs = {}, kids = []) { this.tag = tag; this.cls = new Set(cls.split(' ').filter(Boolean)); this.attrs = attrs; this.parent = null; this.childNodes = [];
            const self = this; this.classList = {contains: c => self.cls.has(c), add: c => self.cls.add(c), toggle: (c, on) => { on ? self.cls.add(c) : self.cls.delete(c); }};
            for (const k of kids) this.append(k); }
        append(k) { if (typeof k === 'string') k = {nodeType: 3, nodeValue: k, parent: this}; else k.parent = this; this.childNodes.push(k); }
        get nodeType() { return 1; }
        get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join(''); }
        getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
        matches(sel) { return sel.split(',').some(one => { one = one.trim();
            const m = one.match(/^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)\])?$/); if (!m) throw new Error('selector ' + one);
            return (!m[1] || m[1] === this.tag) && m[2].split('.').filter(Boolean).every(c => this.cls.has(c)) && (!m[3] || m[3] in this.attrs); }); }
        querySelectorAll(sel) { const out = []; const walk = (e) => { for (const n of e.childNodes) if (n.nodeType === 1) { if (n.matches(sel)) out.push(n); walk(n); } }; walk(this); return out; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) { for (let e = this; e && e.nodeType === 1; e = e.parent) if (e.matches(sel)) return e; return null; }
        cloneNode() { throw new Error('not needed'); }
    }
    const E = (tag, cls, attrs, ...kids) => new El(tag, cls, attrs, kids);
    const tip = (t) => E('span', 'tooltipped', {'data-tooltip': t}, E('i', 'material-icons info-tooltip', {}, 'info'));
    const keyRow = (label, key) => E('div', 'set-key', {}, E('span', '', {}, label), E('button', '', {}, key));
    const box = E('input', '', {}); box.value = '';
    let listener = null; box.addEventListener = (t, f) => { listener = f; };
    const auto = E('section', 'set-sec', {}, E('h3', 'set-h', {}, 'Autoplay'),
        E('div', 'set-row', {}, E('div', 'set-lbl', {}, E('span', '', {}, 'Autoplay'), tip('Plays the move for you; the hotkey toggles it.'))));
    const adv = E('div', 'set-adv', {}, E('button', 'set-adv-btn', {}), E('div', 'set-adv-body', {},
        E('div', 'set-keys', {}, keyRow('Flip board', 'F'), keyRow('Copy FEN', 'C')),
        E('div', 'set-row', {}, E('div', 'set-lbl', {}, E('span', '', {}, 'Macros'), tip('One key that runs several of the actions above in order.')))));
    const hot = E('section', 'set-sec', {}, E('h3', 'set-h', {}, 'Hotkeys'), adv);
    const root = E('div', '', {}, auto, hot);
    const c = vm.createContext({document: {getElementById: id => id === 'settings_filter' ? box : null, querySelectorAll: s => root.querySelectorAll(s)}});
    vm.runInContext('var page = {' + fn.trim() + '};', c);
    c.page.wireFilter();
    const type = (q) => { box.value = q; listener(); return {
        hotkeys: !hot.cls.has('filter-hidden'), autoplay: !auto.cls.has('filter-hidden'), advOpen: adv.cls.has('set-adv-match'),
        keys: hot.querySelectorAll('.set-key').filter(r => !r.cls.has('filter-hidden')).map(r => r.textContent) }; };
    const flip = type('flip'), fen = type('copy fen'), hk = type('hotkey'), mac = type('macro'), none = type('');
    ok('SETTINGSPAGE-2 (3.1.335): searching a hotkey action ("flip", "copy fen") keeps the Hotkeys section and opens its Advanced block on that binding',
       flip.hotkeys && flip.advOpen && JSON.stringify(flip.keys) === '["Flip boardF"]' && !flip.autoplay
       && fen.hotkeys && JSON.stringify(fen.keys) === '["Copy FENC"]', {flip, fen});
    ok('SETTINGSPAGE-2 (3.1.335): searching the section\'s own name ("hotkey") keeps the whole Hotkeys section, every binding included',
       hk.hotkeys && hk.advOpen && hk.keys.length === 2, hk);
    ok('SETTINGSPAGE-2 (3.1.335): ...a query that misses the bindings still hides them, and an empty box shows everything',
       mac.hotkeys && mac.keys.length === 0 && none.hotkeys && none.autoplay && none.keys.length === 2 && !none.advOpen, {mac, none});
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const fa = sp.indexOf('    wireFilter() {'), fn = sp.slice(fa, sp.indexOf('\n    }\n', fa) + 7);
    // a small DOM: enough of Element for wireFilter (class/attr/tag selectors, comma lists, closest)
    class El {
        constructor(tag, cls = '', attrs = {}, kids = []) { this.tag = tag; this.cls = new Set(cls.split(' ').filter(Boolean)); this.attrs = attrs; this.parent = null; this.childNodes = [];
            const self = this; this.classList = {contains: c => self.cls.has(c), add: c => self.cls.add(c), toggle: (c, on) => { on ? self.cls.add(c) : self.cls.delete(c); }};
            for (const k of kids) this.append(k); }
        append(k) { if (typeof k === 'string') k = {nodeType: 3, nodeValue: k, parent: this}; else k.parent = this; this.childNodes.push(k); }
        get nodeType() { return 1; }
        get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join(''); }
        getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
        matches(sel) { return sel.split(',').some(one => { one = one.trim();
            const m = one.match(/^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)\])?$/); if (!m) throw new Error('selector ' + one);
            return (!m[1] || m[1] === this.tag) && m[2].split('.').filter(Boolean).every(c => this.cls.has(c)) && (!m[3] || m[3] in this.attrs); }); }
        querySelectorAll(sel) { const out = []; const walk = (e) => { for (const n of e.childNodes) if (n.nodeType === 1) { if (n.matches(sel)) out.push(n); walk(n); } }; walk(this); return out; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) { for (let e = this; e && e.nodeType === 1; e = e.parent) if (e.matches(sel)) return e; return null; }
        cloneNode() { throw new Error('not needed'); }
    }
    const E = (tag, cls, attrs, ...kids) => new El(tag, cls, attrs, kids);
    const tip = (t) => E('span', 'tooltipped', {'data-tooltip': t}, E('i', 'material-icons info-tooltip', {}, 'info'));
    const box = E('input', '', {}); box.value = '';
    let listener = null; box.addEventListener = (t, f) => { listener = f; };
    const a = E('div', 'set-row', {}, E('div', 'set-lbl', {}, E('span', '', {}, 'Autoplay'), tip('Plays the move for you.')));
    const b = E('div', 'set-row', {}, E('div', 'set-lbl', {}, E('span', '', {}, 'Elo cap'), tip('Limits engine strength.')));
    const d = E('div', 'set-row', {}, E('div', 'set-lbl', {}, E('span', '', {}, 'Debug info'), tip('Writes a log.')));
    const sec = E('section', 'set-sec', {}, E('h3', 'set-h', {}, 'General'), a, b, d);
    const root = E('div', '', {}, sec);
    const c = vm.createContext({document: {getElementById: id => id === 'settings_filter' ? box : null, querySelectorAll: s => root.querySelectorAll(s)}});
    vm.runInContext('var page = {' + fn.trim() + '};', c);
    c.page.wireFilter();
    const shown = (q) => { box.value = q; listener(); return [a, b, d].filter(r => !r.cls.has('filter-hidden')).map(r => r.querySelector('span').textContent); };
    const info = shown('info'), inf = shown('inf'), auto = shown('auto'), eng = shown('engine strength');
    ok('SETTINGSPAGE-3 (3.1.335): "info" and "inf" match only a row that says it, not every row carrying the info icon',
       JSON.stringify(info) === '["Debug info"]' && JSON.stringify(inf) === '["Debug info"]', {info, inf});
    ok('SETTINGSPAGE-3 (3.1.335): ...labels and tooltip text still match',
       JSON.stringify(auto) === '["Autoplay"]' && JSON.stringify(eng) === '["Elo cap"]', {auto, eng});
}
{ const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const run = async (file) => { const set = {}, alerts = [];
        const c = vm.createContext({console, alert: (m) => alerts.push(String(m)), chrome: {storage: {local: {get: async () => ({})}}},
            MephistoConfig: {set: (k, v) => { set[k] = v; }, remove: () => {}}});
        c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(src + '; class P extends SettingsPage { init() {} pullConfigValues() {} }; var page = new P();', c);
        c.file = {text: async () => JSON.stringify(file)}; await vm.runInContext('page.onImportConfigValues(file)', c);
        return {set: Object.keys(set).sort(), alerts}; };
    (async () => {
        const markers = ['__theme', '__variance_folded', '__arrow_palette', '__contempt_fighter', '__maia_merged', '__match_default', '__pv_keys_hotkeys', '__clock_pace_retired'];
        const r = await run(Object.assign({elo: '2000', autoplay: 'true'}, Object.fromEntries(markers.map(k => [k, '1']))));
        ok('SETTINGSPAGE-4 (3.1.335): a file with 2 settings and the 8 migration markers reports "Imported 2 settings"',
           r.alerts.length === 1 && /^Imported 2 settings\./.test(r.alerts[0]), r.alerts);
        ok('SETTINGSPAGE-4 (3.1.335): ...and the markers are still carried over', markers.every(k => r.set.includes(k)) && r.set.includes('elo'), r.set);
    })(); }
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // The settings search keeps a section open while any row in it matches. A match that sits inside a
    // `.hidden` block (Appearance's custom arrow colours under Palette = Default) is not on screen, so a
    // section whose only matches are there showed a bare heading.
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const a = sp.indexOf('    wireFilter() {'), b = sp.indexOf('\n    }\n', a);
    const body = sp.slice(a, b + 7);
    class CL { constructor(a) { this.s = new Set(a); } contains(c) { return this.s.has(c); } toggle(c, f) { f ? this.s.add(c) : this.s.delete(c); } }
    const node = (cls, parent, text = '', tip = '') => {
        const n = { nodeType: 1, classList: new CL(cls), parent, kids: [], textContent: text, style: {}, tip };
        if (parent) parent.kids.push(n);
        // wireFilter reads a row's words from childNodes (text nodes plus child elements)
        Object.defineProperty(n, 'childNodes', { get: () => [{ nodeType: 3, nodeValue: text }, ...n.kids] });
        n.all = () => n.kids.flatMap(k => [k, ...k.all()]);
        n.querySelectorAll = (sel) => sel === '[data-tooltip]' ? n.all().filter(k => k.tip).map(k => ({ getAttribute: () => k.tip }))
            : n.all().filter(k => sel.split(',').some(c => k.classList.contains(c.trim().slice(1))));
        n.querySelector = (sel) => n.querySelectorAll(sel)[0] || null;
        n.closest = (sel) => { for (let x = n; x; x = x.parent) if (x.classList.contains(sel.slice(1))) return x; return null; };
        return n;
    };
    const root = node([]);
    const board = node(['set-sec'], root);
    node(['set-row'], board, 'Board brown');
    const arrows = node(['set-sec'], root);
    node(['set-row'], arrows, 'Arrow Palette Default');
    const custom = node(['hidden'], arrows);
    node(['set-row'], custom, 'Threat arrow colour');
    const adv = node(['set-adv'], arrows);
    node(['set-row'], adv, 'Arrow Opacity');
    const selfHidden = node(['set-sec'], root);
    node(['set-row', 'hidden'], selfHidden, 'Skill threat level');
    let listener;
    const box = { value: '', addEventListener: (e, f) => { listener = f; } };
    const document = { getElementById: () => box, querySelectorAll: (sel) => root.querySelectorAll(sel) };
    const obj = vm.runInNewContext('({' + body + '})', { document });
    obj.wireFilter();
    box.value = 'threat'; listener();
    ok('SMALLPAGES-2 (3.1.335): a section whose only match is inside a hidden block folds', arrows.classList.contains('filter-hidden'));
    ok('SMALLPAGES-2 (3.1.335): a section whose only match is a hidden row folds', selfHidden.classList.contains('filter-hidden'));
    ok('SMALLPAGES-2 (3.1.335): an unrelated section folds as before', board.classList.contains('filter-hidden'));
    custom.classList.toggle('hidden', false); listener();
    ok('SMALLPAGES-2 (3.1.335): with the block shown, its match keeps the section open', !arrows.classList.contains('filter-hidden'));
    custom.classList.toggle('hidden', true);
    box.value = 'opacity'; listener();
    ok('SMALLPAGES-2 (3.1.335): a visible match in an Advanced block still keeps section and block open',
       !arrows.classList.contains('filter-hidden') && adv.classList.contains('set-adv-match'));
    box.value = ''; listener();
    ok('SMALLPAGES-2 (3.1.335): emptying the box unfolds every section', [board, arrows, selfHidden].every(s => !s.classList.contains('filter-hidden')));
}
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Materialize copies each <option>'s text into its own dropdown once, at FormSelect.init. A live
    // language change re-translates the hidden <option>s only, so the Theme and Arrow Palette
    // dropdowns stayed in the old language until the page was re-entered.
    const src = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const a = src.indexOf('    init() {'), b = src.indexOf('\n}\n\ndefine(', a);
    const body = src.slice(a, b);
    const inits = [];
    const listeners = {};
    const sel = (id) => ({ id, value: '', options: [{}], add() {}, addEventListener() {}, dispatchEvent() {}, setAttribute() {}, classList: { toggle() {} } });
    const ctx = {
        console,
        MephistoI18n: { LANGUAGES: [], DEFAULT_LANG: 'en' },
        M: { FormSelect: { init: (els) => inits.push([...(els.length !== undefined ? els : [els])].map(e => e.id)) }, Range: { init() {} } },
        document: {
            getElementById: (id) => sel(id),
            querySelectorAll: (q) => q.split(',').map(s => s.trim()).map(s => s.startsWith('#') ? sel(s.slice(1)) : sel(s)),
        },
        window: { mephistoApplyTheme() {}, mephistoApplyLanguage: () => Promise.resolve() },
        Base: class { registerFormElement(name) { return { name, missing: false, elem: null, getValue: () => name === 'arrow_palette' ? 'default' : 'de', registerChangeListener: (fn) => { (listeners[name] = listeners[name] || []).push(fn); } }; } },
    };
    let Page;
    try { Page = vm.runInNewContext('(class extends Base {\n' + body + '\n})', ctx); } catch (e) { ok('SMALLPAGES-3 (3.1.335): appearance init slices and compiles', false, String(e)); return; }
    new Page().init();
    const before = inits.length;
    for (const fn of listeners.language || []) fn();
    setTimeout(() => {
        const after = inits.slice(before).flat();
        ok('SMALLPAGES-3 (3.1.335): a language change rebuilds the Theme dropdown', after.includes('theme_select'), inits);
        ok('SMALLPAGES-3 (3.1.335): a language change rebuilds the Arrow Palette dropdown', after.includes('arrow_palette_select'), inits);
    }, 20);
})();
// ---- GENERALJS-2: a forced re-init of General ends the earlier init's hotkey capture ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const g0 = gj.indexOf('    initHotkeys() {'), g1 = gj.indexOf('    initUiMode() {');
    ok('GENERALJS-2 (3.1.337): initHotkeys found', g0 > 0 && g1 > g0, [g0, g1]);
    if (!(g0 > 0 && g1 > g0)) return;
    const el = () => ({kids: [], on: {}, className: '', textContent: '', set innerHTML(v) { this.kids = []; },
        classList: {add() {}}, value: '', dataset: {},
        appendChild(c) { this.kids.push(c); }, append(...c) { this.kids.push(...c); },
        addEventListener(t, f) { this.on[t] = f; }, add() {}});
    const store = {hotkeys: JSON.stringify({autoplay: 'a'}), hotkey_macros: '[]'};
    let els = {};
    const saves = [];
    const hc = vm.createContext({store, keydown: [], queueMicrotask, Option: function () {},
        MephistoI18n: {t: (k, d) => d},
        MephistoConfig: {HOTKEY_LABELS: {}, HOTKEY_MACRO_MAX_STEPS: 8, HOTKEY_CUSTOM: [],
            hotkeyCustom: () => [], get: (k) => store[k], set: (k, v) => { store[k] = v; saves.push([k, v]); }, remove: (k) => { delete store[k]; },
            hotkeys: () => JSON.parse(store.hotkeys || '{}'), hotkeyMacros: () => JSON.parse(store.hotkey_macros || '[]'),
            hotkeyString: (e) => e.key, hotkeyOwner: () => null,
            hotkeyPretty: (k, t, sep = '+') => k.split(/\+(?=.)/).map(p => p === ' ' ? t('key.space', 'Space') : (p.length === 1 ? p.toUpperCase() : p)).join(sep)},
        document: {getElementById: (id) => els[id] || (els[id] = el()), createElement: el,
                   addEventListener(t, f) { if (t === 'keydown') hc.keydown.push(f); }}});
    vm.runInContext('class Base { formElements = []; pullConfigValues() {} }\nclass Page extends Base {\n' + gj.slice(g0, g1) + '}\n'
                    + 'var page = new Page(); page.initHotkeys();', hc);
    await Promise.resolve();                                        // initHotkeys renders in a microtask
    // the button rows of the first init: ORDER starts manual_play, manual_mode, autoplay
    els.hotkey_rows.kids[2].kids[1].on.click();                     // capture Autoplay
    // the update flag lands: options.js injects fresh markup and re-runs init on the cached page
    els = {};
    vm.runInContext('page.initHotkeys();', hc);
    await Promise.resolve();
    const press = (key) => { let swallowed = false; for (const f of hc.keydown) f({key, preventDefault() { swallowed = true; }, stopPropagation() {}}); return swallowed; };
    const n = saves.length;
    const swallowed = press('k');                                   // typing in the filter box afterwards
    const afterK = saves.slice(n);
    els.hotkey_rows.kids[0].kids[1].on.click();                     // on the new page: rebind Play move to "m"
    press('m');
    ok('GENERALJS-2 (3.1.337): after a re-init the earlier capture is over: the next key is neither swallowed nor bound',
       !swallowed && afterK.length === 0, {swallowed, saves: afterK});
    ok('GENERALJS-2 (3.1.337): ...and the rebind made on the new page stands', JSON.parse(store.hotkeys).manual_play === 'm' && JSON.parse(store.hotkeys).autoplay === 'a', store.hotkeys);
})();
// ---- ENGINES-1 (3.1.337): overlapping WasmEngine.analyse() calls each get their OWN position's answer ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    // A stub offscreen host shaped like maia.js: each `go` reads the position current at that moment and
    // answers it later with its own info line and its own bestmove, in order.
    const sent = [];
    let cur = null, hold = false;
    const jobs = [];
    let c;
    const answer = (fen) => {
        const mv = 'mv-' + fen;
        sent.push('answered ' + fen);
        for (const line of [`info depth 1 multipv 1 score cp 10 pv ${mv}`, `bestmove ${mv}`]) {
            c.E.onMessage({fromOffscreen: true, clientId: c.E.clientId, kind: 'line', line});
        }
    };
    const pump = () => { while (!hold && jobs.length) { const f = jobs.shift(); Promise.resolve().then(() => answer(f)); } };
    c = vm.createContext({console, setTimeout, clearTimeout, clearInterval, Promise, Error, Map, Math, Number,
        LIMIT_INFINITE: 1e9, ONE_PASS_NETS: ['maia'],
        Core: {
            parseInfo: (l) => { const m = /^info depth (\d+) multipv (\d+) score cp (-?\d+) pv (\S+)/.exec(l); return m ? {depth: +m[1], multipv: +m[2], score: +m[3], pv: [m[4]], nodes: 0} : null; },
            toWhiteCp: (s) => s,
        },
        chrome: {runtime: {sendMessage: (m) => {
            sent.push(m.line || m.cmd);
            if (m.cmd !== 'uci') return;
            if (/^position fen /.test(m.line)) cur = m.line.slice(13);
            else if (m.line === 'go') { jobs.push(cur); pump(); }
        }}}});
    vm.runInContext(['WasmEngine', 'NATIVE_DEPTH_CAP_MS', 'NATIVE_INFINITE_MS', 'NATIVE_VARIANT_ENGINES'].map(n => declSrc(ej, n)).join('\n')
        + ';this.E = new WasmEngine("maia", {multipv: 1}, "analysis-human"); this.E.disposed = false;', c);
    // the burst after ensureHuman(): three positions asked back to back, none awaited before the next
    const ps = ['F1', 'F2', 'F3'].map(f => c.E.analyse(f, 'w'));
    const got = (await Promise.all(ps)).map(r => r.lines.map(l => l.pv[0]).join());
    ok('ENGINES-1 (3.1.337): each of three overlapping analyse() calls returns its own position\'s move',
       JSON.stringify(got) === '["mv-F1","mv-F2","mv-F3"]', got);
    ok('ENGINES-1 (3.1.337): the next position is sent only after the previous search\'s bestmove',
       JSON.stringify(sent) === '["position fen F1","go","answered F1","position fen F2","go","answered F2","position fen F3","go","answered F3"]', sent);
    // a single call still sends at once (Review and the match loop await each search, nothing queues)
    sent.length = 0;
    const one = c.E.analyse('F4', 'w');
    ok('ENGINES-1 (3.1.337): a lone analyse() sends its position synchronously', sent[0] === 'position fen F4', sent);
    await one;
    // a call queued behind a search that never ends must not hang when the engine is disposed
    hold = true; sent.length = 0;
    const a = c.E.analyse('F5', 'w').then(() => 'resolved', e => String(e && e.message));
    const b = c.E.analyse('F6', 'w').then(() => 'resolved', e => String(e && e.message));
    c.E.dispose();
    const r = await Promise.all([a, b]);
    ok('ENGINES-1 (3.1.337): dispose() rejects the running AND the queued analyse(), and the queued one sends nothing',
       r[0] === 'engine disposed' && r[1] === 'engine disposed' && !sent.includes('position fen F6'), [r, sent]);
})().catch(e => { fails++; console.log('FAIL ENGINES-1 (3.1.337) threw: ' + (e && e.stack || e)); });
// ---- ENGINES-2 (3.1.337): two options tabs asking for the same engine slot get different offscreen clients ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    // each tab is its own JS realm: load the REAL class twice, once per "tab"
    const tab = () => {
        const sent = [];
        const c = vm.createContext({console, setTimeout, clearTimeout, clearInterval, Math, Promise, Error, Map, String,
            chrome: {runtime: {sendMessage: (m) => { sent.push(m); }}}});
        vm.runInContext(['WasmEngine', 'NATIVE_DEPTH_CAP_MS', 'NATIVE_INFINITE_MS', 'NATIVE_VARIANT_ENGINES'].map(n => declSrc(ej, n)).join('\n')
            + ';this.A = new WasmEngine("stockfish-18-nnue", {}, "analysis"); this.B = new WasmEngine("stockfish-18-nnue", {}, "analysis-b");'
            + 'this.R = new WasmEngine("stockfish-18-nnue", {});', c);
        return {c, sent};
    };
    const t1 = tab(), t2 = tab();
    ok('ENGINES-2 (3.1.337): the same slot in two tabs is two offscreen clients',
       t1.c.A.clientId !== t2.c.A.clientId && t1.c.R.clientId !== t2.c.R.clientId, [t1.c.A.clientId, t2.c.A.clientId]);
    ok('ENGINES-2 (3.1.337): two slots in one tab stay two clients (one id per engine)',
       t1.c.A.clientId !== t1.c.B.clientId, [t1.c.A.clientId, t1.c.B.clientId]);
    ok('ENGINES-2 (3.1.337): the id keeps its slot name and never parses as a tab id (the worker relays numeric ids to tabs)',
       [t1.c.A, t1.c.B, t1.c.R].every(e => Number.isNaN(parseInt(e.clientId, 10)))
       && t1.c.A.clientId.startsWith('analysis') && t1.c.B.clientId.startsWith('analysis-b') && t1.c.R.clientId.startsWith('review'),
       [t1.c.A.clientId, t1.c.B.clientId, t1.c.R.clientId]);
    // tab 2's lines must not reach tab 1's listener, and tab 1's dispose must not name tab 2's client
    let heard = 0;
    t1.c.A.listeners.push(() => { heard++; });
    t1.c.A.onMessage({fromOffscreen: true, clientId: t2.c.A.clientId, kind: 'line', line: 'bestmove e2e4'});
    t1.c.A.dispose();
    const disp = t1.sent.filter(m => m.cmd === 'dispose').map(m => m.clientId);
    ok('ENGINES-2 (3.1.337): one tab neither hears nor disposes the other tab\'s engine',
       heard === 0 && disp.length === 1 && disp[0] !== t2.c.A.clientId, [heard, disp]);
}
// ---- ENGINES-3 (3.1.337): a dispose() while start() waits for the offscreen document leaves nothing running ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const intervals = new Set(); let nextId = 1;
    const listeners = new Set(); const ports = []; const cmds = [];
    let openDoc = null;   // resolves the ensureOffscreen round trip (the slow one: the document has to be created)
    const chrome = {runtime: {
        sendMessage: (m) => {
            if (m && m.ensureOffscreen) return new Promise(r => { openDoc = r; });
            if (m && m.toOffscreen) {
                cmds.push(m.cmd);
                // a live host: init answers ready, isready answers readyok
                const reply = m.cmd === 'init' ? {kind: 'ready'} : (m.cmd === 'uci' && m.line === 'isready') ? {kind: 'line', line: 'readyok'} : null;
                if (reply) Promise.resolve().then(() => [...listeners].forEach(f => f({fromOffscreen: true, clientId: m.clientId, ...reply})));
            }
            return Promise.resolve();
        },
        onMessage: {addListener: (f) => listeners.add(f), removeListener: (f) => listeners.delete(f)},
        connect: ({name}) => { const p = {name, open: true, postMessage() {}, disconnect() { p.open = false; }}; ports.push(p); return p; },
    }};
    const ctx = {console: {log() {}, warn() {}}, chrome,
        setInterval: () => { const id = nextId++; intervals.add(id); return id; },
        clearInterval: (id) => intervals.delete(id),
        setTimeout: () => 0, clearTimeout() {}};
    ctx.self = ctx;
    ctx.self.MephistoReviewCore = {parseInfo: () => null};
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    const e = ctx.self.MephistoEngines.makeEngine('stockfish-18-nnue', {variant: 'chess', threads: 1, hash: 16, multipv: 1}, 'review-retry');
    const started = e.start().then(() => 'resolved', err => String(err && err.message));
    for (let i = 0; i < 3; i++) await Promise.resolve();
    ok('ENGINES-3 (3.1.337): the start is parked on ensureOffscreen', typeof openDoc === 'function' && cmds.length === 0, cmds);
    e.dispose();   // Try again / Back while the offscreen document is still being created
    const disposesBefore = cmds.filter(c => c === 'dispose').length;
    openDoc();
    const res = await started;
    ok('ENGINES-3 (3.1.337): a start cancelled before the document existed rejects as disposed', res === 'engine disposed', res);
    ok('ENGINES-3 (3.1.337): ...and arms no listener, lease port or ping, and sends no init',
       listeners.size === 0 && intervals.size === 0 && ports.filter(p => p.open).length === 0 && !cmds.includes('init'),
       {listeners: listeners.size, intervals: intervals.size, ports: ports.filter(p => p.open).length, cmds});
    ok('ENGINES-3 (3.1.337): ...and sends no second dispose', cmds.filter(c => c === 'dispose').length === disposesBefore, cmds);
})().catch(e => { fails++; console.log('FAIL ENGINES-3 (3.1.337) threw: ' + (e && e.stack || e)); });
// ---- CONFIG-1: a colour-blind set from an older version (pre-3.1.332 table, or 14 keys from before Human Error) is the Colour-blind palette ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        const g = (k) => c.MephistoConfig.get(k);
        return {pal: g('arrow_palette'), flag: g('__arrow_palette'), tb: g('arrow_color_tb'), CB: c.MephistoConfig.ARROW_COLORBLIND};
    };
    const enc = (t) => Object.fromEntries(Object.entries(t).map(([k, v]) => [k, JSON.stringify(v)]));
    boot({}).then(async (fresh) => {
        const CB = fresh.CB;
        // The tables the old 'Colour-blind safe' button wrote (fork appearance.js at 436f6757 and 9de09cfa).
        const old15 = {...CB, arrow_color_forced_theirs: '#8c8c8c', arrow_color_tb: '#e69f00', arrow_color_refute: '#d55e00'};
        const old14 = {...old15}; delete old14.arrow_color_human_error;
        const upper = Object.fromEntries(Object.entries(old15).map(([k, v]) => [k, v.toUpperCase()]));
        const migrated = {__arrow_palette: '1', arrow_palette: '"custom"'};
        const [a, b, u, cur] = await Promise.all([boot(enc(old15)), boot(enc(old14)), boot(enc(upper)), boot(enc(CB))]);
        ok('CONFIG-1 (3.1.337): a stored pre-3.1.332 colour-blind set (15 keys, 14 keys, any case) becomes Colour-blind safe on first load, and the current table still does',
           [a, b, u, cur].every(r => r.pal === '"colorblind"'), [a.pal, b.pal, u.pal, cur.pal]);
        ok('CONFIG-1 (3.1.337): ...the stored colours are kept for Custom', a.tb === '"#e69f00"', a.tb);
        const [m15, m14] = await Promise.all([boot({...migrated, ...enc(old15)}), boot({...migrated, ...enc(old14)})]);
        ok('CONFIG-1 (3.1.337): an install already filed as Custom by the old migration is re-checked once and moves to Colour-blind safe',
           m15.pal === '"colorblind"' && m14.pal === '"colorblind"', [m15.pal, m14.pal]);
        const tweaked = {...old15, arrow_color_line1: '#123456'};
        const [t1, t2, t3, t4, t5] = await Promise.all([
            boot(enc(tweaked)),                                                    // one colour of its own
            boot({...enc(old14), arrow_color_human_error: '"#123456"'}),           // 14-key table plus an own colour
            boot({...migrated, ...enc(CB)}),                                       // Custom picked over the current table
            boot({__arrow_palette: '1', arrow_palette: '"default"', ...enc(old15)}), // a palette picked by hand
            boot({...migrated, ...enc(tweaked)})]);
        ok('CONFIG-1 (3.1.337): a set with any colour of its own stays Custom, and a palette already picked (Default, or Custom over the current table) is left alone',
           t1.pal === '"custom"' && t2.pal === '"custom"' && t3.pal === '"custom"' && t4.pal === '"default"' && t5.pal === '"custom"',
           [t1.pal, t2.pal, t3.pal, t4.pal, t5.pal]);
        ok('CONFIG-1 (3.1.337): nothing stored stays Default and the flag is set', fresh.pal === null && fresh.flag === '1', fresh);
    });
}
// ---- SETTINGSPAGE-1 (3.1.337): a row the page un-hides while a search is active unfolds its block and section ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    // the real wireAdvanced + wireFilter, run together as the page runs them
    const aa = sp.indexOf('    wireAdvanced() {'), advFn = sp.slice(aa, sp.indexOf('\n    }\n', aa) + 7);
    const fa = sp.indexOf('    wireFilter() {'), filterFn = sp.slice(fa, sp.indexOf('\n    }\n', fa) + 7);
    // A small DOM whose class changes queue MutationRecords the way a browser does: only a real change
    // makes a record, and a callback runs later (flush), not inside the change.
    const queue = [];
    const observers = [];
    class MO {
        constructor(cb) { this.cb = cb; this.pending = []; this.root = null; this.live = true; observers.push(this); }
        observe(root, opts) { this.root = root; this.opts = opts; }
        takeRecords() { const r = this.pending; this.pending = []; return r; }
        disconnect() { this.live = false; this.pending = []; }
    }
    const record = (target, attributeName) => {
        for (const o of observers) {
            if (!o.live || !o.root) continue;
            if (o.opts.attributeFilter && !o.opts.attributeFilter.includes(attributeName)) continue;
            for (let e = target; e; e = e.parent) if (e === o.root) { o.pending.push({type: 'attributes', target, attributeName}); break; }
        }
    };
    const flush = () => { let rounds = 0;
        while (observers.some(o => o.live && o.pending.length) && rounds < 50) { rounds++;
            for (const o of observers) if (o.live && o.pending.length) { const r = o.takeRecords(); o.cb(r, o); } }
        return rounds; };
    class El {
        constructor(tag, cls = '', attrs = {}, kids = []) {
            this.tag = tag; this.cls = new Set(cls.split(' ').filter(Boolean)); this.attrs = attrs; this.parent = null; this.childNodes = [];
            this.style = {}; this.dataset = {}; this._hidden = false;
            const self = this;
            this.classList = {
                contains: c => self.cls.has(c),
                add: c => { if (!self.cls.has(c)) { self.cls.add(c); record(self, 'class'); } },
                remove: c => { if (self.cls.has(c)) { self.cls.delete(c); record(self, 'class'); } },
                toggle: (c, on) => { if (on === undefined) on = !self.cls.has(c); if (on !== self.cls.has(c)) { on ? self.cls.add(c) : self.cls.delete(c); record(self, 'class'); } return on; },
            };
            for (const k of kids) this.append(k);
        }
        get hidden() { return this._hidden; }
        set hidden(v) { if (!!v !== this._hidden) { this._hidden = !!v; record(this, 'hidden'); } }
        append(k) { if (typeof k === 'string') k = {nodeType: 3, nodeValue: k, parent: this}; else k.parent = this; this.childNodes.push(k); }
        get nodeType() { return 1; }
        get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join(''); }
        getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
        setAttribute(a, v) { this.attrs[a] = String(v); record(this, a); }
        addEventListener(t, f) { (this.ls ||= {})[t] = f; }
        matches(sel) { return sel.split(',').some(one => { one = one.trim();
            const m = one.match(/^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)\])?$/); if (!m) throw new Error('selector ' + one);
            return (!m[1] || m[1] === this.tag) && m[2].split('.').filter(Boolean).every(c => this.cls.has(c)) && (!m[3] || m[3] in this.attrs); }); }
        querySelectorAll(sel) {
            if (sel.startsWith(':scope > ')) { const s = sel.slice(9); return this.childNodes.filter(n => n.nodeType === 1 && n.matches(s)); }
            const out = []; const walk = (e) => { for (const n of e.childNodes) if (n.nodeType === 1) { if (n.matches(sel)) out.push(n); walk(n); } }; walk(this); return out; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) { for (let e = this; e && e.nodeType === 1; e = e.parent) if (e.matches(sel)) return e; return null; }
    }
    const E = (tag, cls, attrs, ...kids) => new El(tag, cls, attrs, kids);
    const tip = (t) => E('span', 'tooltipped', {'data-tooltip': t}, E('i', 'material-icons info-tooltip', {}, 'info'));
    const row = (label, t, cls = '') => E('div', 'set-row ' + cls, {}, E('div', 'set-lbl', {}, E('span', '', {}, label), ...(t ? [tip(t)] : [])));
    // General's Autoplay section: After the Game sits outside the Advanced block and its tooltip names
    // the Grind Delay; Grind Delay sits inside it, hidden while After the Game = Stop.
    const afterGame = row('After the Game', 'What happens after the game. A new game starts after the Grind Delay.');
    const grindDelay = row('Grind Delay (s)', 'Seconds before the next game.', 'hidden');
    const advBody = E('div', 'set-adv-body', {}, grindDelay, row('Autoplay Speed', 'How fast it moves.'));
    const adv = E('div', 'set-adv', {}, E('button', 'set-adv-btn', {}), advBody); adv.dataset.adv = 'autoplay';
    const auto = E('section', 'set-sec', {}, E('h3', 'set-h', {}, 'Autoplay'), row('Autoplay', 'Plays the move for you.'), afterGame, adv);
    // a section whose only match is a row the page hides
    const lonely = row('Threat colour', 'Colour of the threat arrow.', 'hidden');
    const arrows = E('section', 'set-sec', {}, E('h3', 'set-h', {}, 'Arrows'), row('Arrow Opacity', 'How see-through the arrows are.'), lonely);
    const content = E('main', '', {}, auto, arrows);
    const box = E('input', '', {}); box.value = '';
    const document = {getElementById: id => id === 'settings_filter' ? box : id === 'content' ? content : null,
        querySelectorAll: s => content.querySelectorAll(s), body: content};
    const c = vm.createContext({document, MutationObserver: MO, console});
    vm.runInContext('var page = {' + advFn.trim() + ',\n' + filterFn.trim() + '};', c);
    c.page.wireAdvanced(); c.page.wireFilter();
    flush();
    const type = (q) => { box.value = q; box.ls.input(); return flush(); };

    const r1 = type('grind delay');
    ok('SETTINGSPAGE-1 (3.1.337): "grind delay" with Grind Delay hidden keeps Autoplay (tooltip hit) and folds its Advanced block',
       !auto.cls.has('filter-hidden') && adv.cls.has('filter-hidden') && !afterGame.cls.has('filter-hidden'), {sec: [...auto.cls], adv: [...adv.cls]});
    ok('SETTINGSPAGE-1 (3.1.337): the filter\'s own folds do not re-trigger it (settles in at most one extra round)', r1 <= 1, r1);
    // After the Game -> New game: sync_grind_row takes `hidden` off the row
    grindDelay.classList.toggle('hidden', false);
    const r2 = flush();
    ok('SETTINGSPAGE-1 (3.1.337): once the page un-hides Grind Delay, its Advanced block unfolds and opens on the match',
       !adv.cls.has('filter-hidden') && adv.cls.has('set-adv-match') && advBody.hidden === false, {adv: [...adv.cls], bodyHidden: advBody.hidden});
    ok('SETTINGSPAGE-1 (3.1.337): ...and the observers settle', r2 < 5, r2);
    grindDelay.classList.toggle('hidden', true); flush();
    ok('SETTINGSPAGE-1 (3.1.337): hidden again, the block folds again', adv.cls.has('filter-hidden'), [...adv.cls]);

    type('threat');
    ok('SETTINGSPAGE-1 (3.1.337): a section whose only match is a hidden row folds', arrows.cls.has('filter-hidden'));
    lonely.classList.toggle('hidden', false); flush();
    ok('SETTINGSPAGE-1 (3.1.337): ...and unfolds once the page shows that row', !arrows.cls.has('filter-hidden'), [...arrows.cls]);

    // an animating dropdown holds no row: no re-run
    const dd = E('ul', 'dropdown-content', {}); content.append(dd);
    const runs = []; const realQSA = document.querySelectorAll; document.querySelectorAll = (s) => { runs.push(s); return realQSA(s); };
    dd.style.opacity = '0.5'; dd.classList.toggle('active', true); flush();
    ok('SETTINGSPAGE-1 (3.1.337): a class change on an element that holds no row does not re-run the filter', runs.length === 0, runs);
    // an empty box leaves the page alone
    type(''); runs.length = 0;
    grindDelay.classList.toggle('hidden', false); flush();
    ok('SETTINGSPAGE-1 (3.1.337): with the box empty a page change runs no filter pass', runs.length === 0 && !adv.cls.has('filter-hidden'), runs);
    document.querySelectorAll = realQSA;
    // a route change leaves #content in place: a box that left the page disconnects its observer
    type('opacity'); box.isConnected = false;
    lonely.classList.toggle('hidden', true); flush();
    const mine = observers.filter(o => o.opts && o.opts.attributeFilter && o.root === content);
    ok('SETTINGSPAGE-1 (3.1.337): the filter observes #content, and a detached box disconnects it on the next change',
       mine.length === 1 && mine[0].live === false, mine.map(o => o.live));
}
// ---- SETTINGSPAGE-2 (3.1.337): an older backup that still carries this machine's own keys does not overwrite them ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const run = async (file, have) => { const removed = [], set = {}, alerts = [];
        const c = vm.createContext({console, alert: (m) => alerts.push(m), chrome: {storage: {local: {get: async () => have}}},
            MephistoConfig: {set: (k, v) => { set[k] = v; }, remove: (k) => removed.push(k)}});
        c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(src + '; class P extends SettingsPage { init() {} pullConfigValues() {} }; var page = new P();', c);
        c.file = {text: async () => JSON.stringify(file)}; await vm.runInContext('page.onImportConfigValues(file)', c);
        return {removed: removed.sort(), set, alerts: alerts.length, text: alerts[0]}; };
    (async () => {
        // an export from October 2026, made on another machine: it still names tb_path, and one from
        // before 12.09.2026 also carries the session totals and the cached player book
        const file = {elo: '1800', tb_path: '"/Users/other/tb"', session_totals: '{"games":3}', player_book_cache: '{"user":"x"}'};
        const have = {elo: '2000', help_mode: 'true', tb_path: '"/Volumes/syzygy"', session_totals: '{"games":9}', player_book_cache: '{"user":"me"}', lichess_token: '"t"'};
        const r = await run(file, have);
        const keys = Object.keys(r.set).sort();
        ok('SETTINGSPAGE-2 (3.1.337): importing a file that carries tb_path, session_totals, player_book_cache writes none of them',
           JSON.stringify(keys) === '["elo"]', keys);
        ok('SETTINGSPAGE-2 (3.1.337): ...and removes none of this machine\'s values either; settings still restore',
           JSON.stringify(r.removed) === '["help_mode"]' && r.set.elo === '1800', r.removed);
        ok('SETTINGSPAGE-2 (3.1.337): ...and the count names only the settings it imported', /Imported 1 settings/.test(r.text || ''), r.text);
        // a broken value in one of these keys is not a setting, so it no longer refuses the backup
        const b = await run({elo: '1800', tb_path: 'C:\\tb'}, {});
        ok('SETTINGSPAGE-2 (3.1.337): a non-JSON tb_path in an old file is skipped, not a refusal of the whole backup',
           b.set.elo === '1800' && !('tb_path' in b.set) && !/MPH-S03/.test(b.text || ''), b);
    })();
})();
// ---- SETTINGSPAGE-3 (3.1.337): the one-time calibration and engine-advice flags describe this machine ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const FLAGS = ['calibrate_pending', 'calibrated', 'engine_advised'];
    const mk = (have, extra = {}) => { const removed = [], set = {}, alerts = [];
        const c = vm.createContext({console, alert: (m) => alerts.push(m), chrome: {storage: {local: {get: async () => ({...have})}}},
            MephistoConfig: {set: (k, v) => { set[k] = v; }, remove: (k) => removed.push(k)}, ...extra});
        c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        vm.runInContext(src + '; class P extends SettingsPage { init() {} pullConfigValues() {} }; var page = new P();', c);
        return {c, removed, set, alerts}; };
    (async () => {
        // export on machine A, where the notice was spent and the advice given
        let blobText = null;
        const A = {elo: '1800', compute_time: '500', calibrate_pending: 'false', calibrated: 'true', engine_advised: 'true'};
        const ex = mk(A, {Blob: class { constructor(parts) { blobText = parts.join(''); } },
            URL: {createObjectURL: () => 'blob:x', revokeObjectURL: () => {}}, document: {createElement: () => ({click() {}})}});
        await vm.runInContext('page.onExportConfigValues()', ex.c);
        const out = blobText ? JSON.parse(blobText) : {};
        ok('SETTINGSPAGE-3 (3.1.337): the export leaves out calibrate_pending, calibrated and engine_advised, settings stay',
           FLAGS.every(k => !(k in out)) && out.elo === '1800' && out.compute_time === '500', Object.keys(out));
        // import on a fresh machine B before its first panel: the worker armed the notice
        const B = {calibrate_pending: 'true', help_mode: 'true'};
        const withFlags = mk(B); withFlags.c.file = {text: async () => JSON.stringify(A)};
        await vm.runInContext('page.onImportConfigValues(file)', withFlags.c);
        ok('SETTINGSPAGE-3 (3.1.337): importing an older file that carries the flags writes none of them',
           FLAGS.every(k => !(k in withFlags.set)) && withFlags.set.elo === '1800', Object.keys(withFlags.set));
        const without = mk(B); without.c.file = {text: async () => JSON.stringify({elo: '1800'})};
        await vm.runInContext('page.onImportConfigValues(file)', without.c);
        ok('SETTINGSPAGE-3 (3.1.337): a file without them does not clear this machine\'s armed calibration offer',
           !without.removed.includes('calibrate_pending') && without.removed.includes('help_mode'), without.removed);
    })();
})();
// ---- audit 3.1.337 OPTUTIL-1: a second require() of a page whose module is still loading shares the first load ----
(() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/framework/require.js', 'utf8');
    const code = src.replace(/^export\s+/gm, '');
    // Browser model per the HTML spec: a URL is evaluated once per document, but EVERY <script type=module>
    // element with that src still fires 'load' right after its own run step (a no-op for a repeat).
    const pages = { general: 'define', review: 'throw' };
    const evaluated = new Set();
    let inserted = 0;
    let ctx;
    const document = {
        createElement: () => ({ setAttribute() {}, remove() { this.removed = true; } }),
        body: {
            appendChild(s) {
                inserted++;
                const name = s.src.replace(/\.js$/, '');
                setTimeout(() => {
                    if (!evaluated.has(s.src)) {
                        evaluated.add(s.src);
                        if (pages[name] === 'define') ctx.define({ title: name[0].toUpperCase() + name.slice(1) });
                    }
                    s.onload && s.onload();
                }, 0);
            },
        },
    };
    ctx = vm.createContext({ document, Promise, Error });
    vm.runInContext(code + '\nthis.require = require; this.define = define;', ctx);
    // counted in event-loop turns, not milliseconds
    const settle = async (p) => { let out = null; p.then(v => { out = { v }; }, e => { out = { e: String(e && e.message || e) }; });
        for (let i = 0; i < 2000 && out === null; i++) await new Promise(r => setTimeout(r, 0));
        return out ?? { hang: true }; };
    (async () => {
        // A -> B -> A while A's module is still loading: the stale and the current load overlap
        const p1 = ctx.require('general');
        const p2 = ctx.require('general');
        const [a, b] = await Promise.all([settle(p1), settle(p2)]);
        ok('OPTUTIL-1 (3.1.337): the first of two overlapping loads of one page resolves to its module', a.v && a.v.title === 'General', a);
        ok('OPTUTIL-1 (3.1.337): the overlapping second load resolves too instead of "did not define"', b.v && b.v.title === 'General', b);
        ok('OPTUTIL-1 (3.1.337): the overlapping loads insert one script tag, not two', inserted === 1, inserted);
        const c = await settle(ctx.require('general'));
        ok('OPTUTIL-1 (3.1.337): a later visit gets the cached module', c.v && c.v.title === 'General' && inserted === 1, { c, inserted });
        // a failed load is not cached: both overlapping callers see the failure, and a later visit tries again
        const r1 = ctx.require('review'), r2 = ctx.require('review');
        const [x, y] = await Promise.all([settle(r1), settle(r2)]);
        ok('OPTUTIL-1 (3.1.337): both overlapping loads of a page that throws before define() reject', 'e' in x && 'e' in y, { x, y });
        const before = inserted;
        const z = await settle(ctx.require('review'));
        ok('OPTUTIL-1 (3.1.337): a failed load is dropped from the cache, so the next visit loads it again', 'e' in z && inserted === before + 1, { z, inserted, before });
    })();
})();

// G4: the explanation-engine sandbox relays boot / send / quit and wraps every reply with the request id.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/ee-sandbox.js', 'utf8');
    const html = fs.readFileSync(ROOT + '/src/options/ee-sandbox.html', 'utf8');
    let handler = null;
    const workers = [];
    class Worker { constructor(url) { this.url = url; this.sent = []; this.dead = false; workers.push(this); } postMessage(l) { this.sent.push(l); } terminate() { this.dead = true; } }
    let blobs = 0;
    const c = vm.createContext({Worker, Blob: class { constructor(parts, o) { this.type = o.type; } },
        URL: {createObjectURL: (b) => `blob:${b.type}:${++blobs}`}, String, JSON,
        window: {addEventListener: (t, f) => { if (t === 'message') handler = f; }}});
    vm.runInContext(src, c);
    const replies = [];
    const source = {postMessage: (m, o) => replies.push([m, o])};
    const send = (data) => handler({data, source});
    send({cmd: 'boot', id: 7, js: 'JS', wasm: new ArrayBuffer(1), hashSuffix: ','});
    ok('G4: sandbox boot starts a worker on the script blob with the wasm blob in its hash plus the suffix',
        workers.length === 1 && workers[0].url === 'blob:text/javascript:2#blob:application/wasm:1,' && JSON.stringify(replies[0]) === JSON.stringify([{type: 'booted', id: 7}, '*']), [workers[0] && workers[0].url, replies]);
    workers[0].onmessage({data: 'uciok'});
    workers[0].onmessage({data: {a: 1}});
    workers[0].onerror({message: 'boom', filename: 'f.js', lineno: 3});
    ok('G4: sandbox relays worker lines as text (objects as JSON) and errors with their detail, each with the boot id',
        JSON.stringify(replies.slice(1).map(r => r[0])) === JSON.stringify([{type: 'line', line: 'uciok', id: 7}, {type: 'line', line: '{"a":1}', id: 7},
            {type: 'error', error: 'boom', detail: {msg: 'boom', file: 'f.js', line: 3}, id: 7}]), replies.slice(1));
    send({cmd: 'send', id: 8, line: 'go depth 10'});
    send({cmd: 'quit', id: 9});
    ok('G4: sandbox send forwards the line and quit terminates the worker', workers[0].sent.join() === 'go depth 10' && workers[0].dead === true);
    send({cmd: 'send', id: 10, line: 'x'});
    ok('G4: sandbox send with no worker answers an error instead of throwing', replies[replies.length - 1][0].type === 'error' && replies[replies.length - 1][0].id === 10, replies[replies.length - 1]);
    const before = replies.length;
    send(null);
    send({cmd: 'other'});
    ok('G4: sandbox ignores an empty or unknown command', replies.length === before);
    ok('G4: the sandbox page loads only its own script', /<script src="ee-sandbox\.js"><\/script>/.test(html) && (html.match(/<script/g) || []).length === 1);
}
// G5: i18n.js lookup, formatting, error registry (the real file, whole)
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const load = (extra = {}) => { const c = vm.createContext({...extra}); c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c); return c.MephistoI18n; };
    const I = load({navigator: {platform: 'MacIntel'}});
    ok('G5: format fills known placeholders, leaves unknown ones, and passes text through with no vars',
       I.format('{a} and {b}', {a: 1}) === '1 and {b}' && I.format('{a}', null) === '{a}' && I.format('{n}', {n: 0}) === '0');
    I.setFallback({k: 'EN', only_en: 'EN only'});
    I.setStrings('de', {k: 'DE'});
    ok('G5: t prefers the active locale, then English, then the default, then the key',
       I.t('k', 'dflt') === 'DE' && I.t('only_en', 'dflt') === 'EN only' && I.t('nope', 'dflt {x}', {x: 2}) === 'dflt 2' && I.t('nope') === 'nope');
    ok('G5: the active language is the one set', I.lang === 'de');
    I.setStrings('xx', {k: 'XX'});
    ok('G5: an unknown language code is stored as English, and English also becomes the fallback', I.lang === 'en' && I.t('only_en', 'd') === 'd' && I.t('k') === 'XX');
    ok('G5: errText prefixes the code and fills placeholders; an unknown code comes back bare',
       I.errText('MPH-U08', {status: 503}) === 'MPH-U08: The download failed (HTTP 503). Try again in a minute.' && I.errText('MPH-Z99') === 'MPH-Z99');
    const e = I.fail('MPH-U08', {status: 404}, 'GET x');
    ok('G5: fail builds an Error with the English line, the code, the vars and the log-only detail',
       typeof e.stack === 'string' && e.message === 'MPH-U08: The download failed (HTTP 404). Try again in a minute. [GET x]' && e.code === 'MPH-U08' && e.vars.status === 404 && e.detail === 'GET x', e.message);
    const bare = I.fail('MPH-Q00');
    ok('G5: fail with an unregistered code keeps the code as the message, with empty vars and detail', bare.message === 'MPH-Q00' && bare.vars === null && bare.detail === '', [bare.message, bare.vars, bare.detail]);
    ok('G5: errMsg reads a coded error, a code carried in a plain message, and falls back to the message',
       I.errMsg(e) === I.errText('MPH-U08', {status: 404}) && I.errMsg(new Error('boom MPH-U12 here')) === 'MPH-U12: There is nothing to roll back to.'
       && I.errMsg(new Error('plain')) === 'plain' && I.errMsg('str') === 'str' && I.errMsg(null) === '', [I.errMsg(new Error('boom MPH-U12 here'))]);
    ok('G5: every registry entry carries its own code, a key and English text', Object.entries(I.ERRORS).every(([k, v]) => v.code === k && v.key && v.en && Object.isFrozen(v)));
    const W = load({navigator: {userAgentData: {platform: 'Windows'}}});
    ok('G5: on Windows the host setup error and the setup phrases are the Windows ones',
       W.ERRORS['MPH-E01'].key === 'err.E01_win' && /Windows steps/.test(W.nativeSetup()) && /Windows steps/.test(W.nativeUpdate())
       && I.ERRORS['MPH-E01'].key === 'err.E01' && /installer/.test(I.nativeSetup()) && /re-run/.test(I.nativeUpdate()));
    const fetched = [];
    let missing = new Set();
    const N = load({navigator: {}, fetch: async (u) => { fetched.push(u); return missing.has(u) ? {ok: false} : {ok: true, json: async () => ({k: u})}; }});
    const out = await N.use('fr');
    ok('G5: use(lang) loads English underneath the language and makes both active', N.lang === 'fr' && out.k === 'locales/fr.json' && N.t('k') === 'locales/fr.json'
       && fetched.join() === 'locales/en.json,locales/fr.json', [N.lang, fetched]);
    ok('G5: fetchLocale refuses a code not on the list (the path guard) without fetching', (await N.fetchLocale('../x')) === null && fetched.length === 2);
    missing = new Set(['locales/de.json']);
    await N.use('de');
    ok('G5: a language that fails to load falls back to English as the active table', N.lang === 'en' && N.t('k') === 'locales/en.json', N.lang);
    missing = new Set(['locales/en.json', 'locales/it.json']);
    const kept = await N.use('it');
    ok('G5: when nothing loads, the tables already active are kept', N.lang === 'en' && kept.k === 'locales/en.json', N.lang);
})().catch(e => { fails++; console.log('FAIL G5: i18n checks threw: ' + (e && e.stack || e)); });
// G5: config-store.js accessors (the real file, whole, over stubbed storage)
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const mk = (stored = {}, extra = {}) => {
        const area = {...stored}, writes = [];
        const c = vm.createContext({console, location: {protocol: 'https:'}, navigator: extra.navigator || {},
            matchMedia: extra.matchMedia,
            chrome: {storage: {local: {get: async () => ({...area}), set: (o) => { writes.push(o); Object.assign(area, o); }, remove: (k) => { delete area[k]; }},
                               onChanged: {addListener() {}}}}});
        c.self = c; c.globalThis = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
        return {C: c.MephistoConfig, area, writes};
    };
    const {C} = mk();
    await C.ready;
    ok('G5: canonHotkey drops Shift for a symbol (also behind Meta), keeps it for letters and Space, and maps a non-string to ""',
       C.canonHotkey('Shift+?') === '?' && C.canonHotkey('Shift+Meta+!') === 'Meta+!' && C.canonHotkey('Shift+a') === 'Shift+a'
       && C.canonHotkey('Shift+ ') === 'Shift+ ' && C.canonHotkey(null) === '' && C.canonHotkey('ArrowUp') === 'ArrowUp');
    ok('G5: hotkeyString orders the modifiers Ctrl, Alt, Shift, Meta and keeps named keys whole',
       C.hotkeyString({ctrlKey: true, altKey: true, shiftKey: true, metaKey: true, key: 'K'}) === 'Ctrl+Alt+Shift+Meta+k'
       && C.hotkeyString({key: 'ArrowLeft'}) === 'ArrowLeft');
    C.set('hotkeys', JSON.stringify({panic: 'w'}));
    C.set('hotkey_macros', JSON.stringify([{key: 'e', steps: ['autoplay']}]));
    const hk = C.hotkeys();
    ok('G5: an action you did not save gives up a default letter you use elsewhere (saved key or macro key)',
       hk.panic === 'w' && hk.bot_trick === '' && hk.eval_bar === '' && hk.autoplay === 'a', [hk.panic, hk.bot_trick, hk.eval_bar]);
    C.set('hotkey_macros', JSON.stringify([{key: 'Shift+?', steps: ['autoplay', 'nope', 'premove', 'autoplay', 'autoplay', 'autoplay', 'autoplay', 'autoplay', 'autoplay', 'autoplay']},
        null, {key: 'q'}, {key: 'j', steps: []}]));
    const ms = C.hotkeyMacros();
    ok('G5: hotkeyMacros drops entries with no step list, unknown steps and steps past 8, and canonicalises the key',
       ms.length === 2 && ms[0].key === '?' && ms[0].steps.length === 8 && !ms[0].steps.includes('nope') && ms[1].key === 'j', ms);
    C.set('hotkey_macros', '{"not": "a list"}');
    ok('G5: hotkeyMacros on a non-list is empty', JSON.stringify(C.hotkeyMacros()) === '[]');
    C.set('hotkey_macros', JSON.stringify([{key: 'k', steps: ['autoplay']}, {key: 'k', steps: ['premove']}]));
    ok('G5: hotkeyOwner names an action, a macro by index, skips the macro being rebound, and knows no owner for ""',
       C.hotkeyOwner('a') === 'autoplay' && C.hotkeyOwner('k') === 'macro:0' && C.hotkeyOwner('k', 0) === 'macro:1' && C.hotkeyOwner('') === null && C.hotkeyOwner('F9') === null,
       [C.hotkeyOwner('k'), C.hotkeyOwner('k', 0)]);
    C.set('hotkey_custom', JSON.stringify([{setting: 'autoplay', label: 'x'.repeat(100), def: 'yes'}, {setting: 'hotkeys'}]));
    let cu = C.hotkeyCustom();
    ok('G5: hotkeyCustom keeps a valid slot (label cut to 80, def only when true) and unassigns a reserved one',
       cu.length === 2 && cu[0].setting === 'autoplay' && cu[0].label.length === 80 && cu[0].def === false && cu[1].setting === '' && cu[1].label === '', cu);
    C.set('hotkey_custom', JSON.stringify([{setting: 'dark_mode', def: true}, {setting: 'Bad-Name'}]));
    cu = C.hotkeyCustom();
    ok('G5: hotkeyCustom unassigns a retired setting and a name that is not a setting key', cu.every(s => s.setting === ''), cu);
    C.set('hotkey_custom', JSON.stringify([{setting: 'eval_bar', def: true}]));
    cu = C.hotkeyCustom();
    ok('G5: hotkeyCustom pads a short list and labels a slot with its setting when no label was saved',
       cu.length === 2 && cu[0].label === 'eval_bar' && cu[0].def === true && cu[1].setting === '', cu);
    ok('G5: liveEngine maps a retired engine and passes anything else through, falsy included',
       C.liveEngine('stockfish-dev-nnue') === 'stockfish-19-nnue' && C.liveEngine('stockfish-19-nnue') === 'stockfish-19-nnue' && C.liveEngine(undefined) === undefined);
    ok('G5: defaultThreads is half the cores, clamped 1..24, and 4 when the count is unknown',
       mk({}, {navigator: {hardwareConcurrency: 8}}).C.defaultThreads() === 4 && mk({}, {navigator: {hardwareConcurrency: 1}}).C.defaultThreads() === 1
       && mk({}, {navigator: {hardwareConcurrency: 64}}).C.defaultThreads() === 24 && C.defaultThreads() === 4);
    const T = mk({}, {matchMedia: (q) => ({matches: q === '(prefers-color-scheme: dark)'})}).C;
    await T.ready;
    T.set('theme', '"light"');
    const light = [T.theme(), T.themeIsDark()];
    T.set('theme', 'not json'); T.set('dark_mode', 'true');
    const fromDark = T.theme();
    T.remove('dark_mode');
    ok('G5: theme reads the stored theme, falls back to an old dark_mode, then System; System follows the OS',
       light[0] === 'light' && light[1] === false && fromDark === 'dark' && T.theme() === 'system' && T.themeIsDark() === true && T.themeIsDark('dark') && !C.themeIsDark('system'),
       [light, fromDark, T.theme()]);
    const B = mk({search_mode: '"time"'}).C;
    await B.ready;
    const toDepth = B.applyEngineBudgetRule('cloud-stockfish-online');
    const memo = B.get(B.BUDGET_MEMO_KEY);
    const again = B.applyEngineBudgetRule('cloud-stockfish-online');
    const back = B.applyEngineBudgetRule('stockfish-19-nnue');
    ok('G5: a depth-only engine moves the budget to Depth and remembers Time once; leaving it restores Time and drops the memo',
       toDepth === 'depth' && memo === '"time"' && again === 'depth' && B.get(B.BUDGET_MEMO_KEY) === null && back === 'time' && B.get('search_mode') === '"time"',
       [toDepth, memo, again, back]);
    B.applyEngineBudgetRule('cloud-stockfish-online');
    B.set('search_mode', '"nodes"');
    const chosen = B.applyEngineBudgetRule('stockfish-19-nnue');
    ok('G5: a budget chosen while on the depth-only engine stays, and the memo goes', chosen === 'nodes' && B.get(B.BUDGET_MEMO_KEY) === null && B.get('search_mode') === '"nodes"', chosen);
    ok('G5: with no memo the stored budget is left alone', B.applyEngineBudgetRule('stockfish-19-nnue') === 'nodes');
})().catch(e => { fails++; console.log('FAIL G5: config-store checks threw: ' + (e && e.stack || e)); });
// G5: config-store.js one-time migrations in loadOnce
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const boot = async (stored) => {
        const area = {...stored};
        const c = vm.createContext({console, location: {protocol: 'https:'}, navigator: {},
            chrome: {storage: {local: {get: async () => ({...area}), set: (o) => { Object.assign(area, o); }, remove: (k) => { delete area[k]; }},
                               onChanged: {addListener() {}}}}});
        c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), c);
        await c.MephistoConfig.ready;
        return area;
    };
    const m1 = await boot({engine: '"maia"', maia_level: '"1700"'}), m2 = await boot({engine: '"maia2"', maia2_self_elo: '1900'});
    ok('G5: a Maia-1 selection moves to Maia-3 at its band; a Maia-2 one keeps its own rating', m1.engine === '"maia3"' && m1.maia3_elo === '1700'
       && m2.engine === '"maia2"' && m2.maia3_elo === '1900' && m1.__maia_merged === '1', [m1, m2]);
    const v = await boot({think_time: '300', think_variance: '600', move_time: '100'});
    ok('G5: the variances fold into their times at the same average ((300 + 600/2) / 1.5 = 400; move 100 + 400/2 -> 200) and are removed',
       v.think_time === '400' && v.move_time === '200' && !('think_variance' in v) && v.__variance_folded === '1', v);
    const none = await boot({});
    ok('G5: an install with no stored times gets the flag and no time keys', none.__variance_folded === '1' && !('think_time' in none) && !('move_time' in none), none);
    const pc = await boot({arrow_color_line1: '"#123456"'}), pcb = await boot(Object.fromEntries(Object.entries({
        arrow_color_line1: '#0072b2', arrow_color_line2: '#009e73', arrow_color_line3: '#e69f00', arrow_color_line4: '#56b4e9', arrow_color_line5: '#cc79a7',
        arrow_color_forced_ours: '#f0e442', arrow_color_forced_theirs: '#bbbbbb', arrow_color_pv_walk: '#5a5a5a', arrow_color_threat: '#d55e00',
        arrow_color_book: '#000000', arrow_color_human_reply: '#7f7f7f', arrow_color_safety_net: '#004c6d', arrow_color_tb: '#9900ff',
        arrow_color_refute: '#772200', arrow_color_human_error: '#332288'}).map(([k, x]) => [k, JSON.stringify(x.toUpperCase())])));
    ok('G5: stored arrow colours read as Custom, the full colour-blind table (any case) as Colorblind, none as no key',
       pc.arrow_palette === '"custom"' && pcb.arrow_palette === '"colorblind"' && !('arrow_palette' in none) && none.__arrow_palette2 === '1', [pc.arrow_palette, pcb.arrow_palette]);
    const f1 = await boot({contempt: 'true', contempt_cp: '40', hotkey_custom: JSON.stringify([{setting: 'contempt'}, {setting: 'autoplay'}])});
    const f2 = await boot({contempt: 'true', playstyle: '"solid"'});
    ok('G5: Play for the Win on Balanced becomes Fighter, beside another style the style stays; both keys and a custom slot on it go',
       f1.playstyle === '"fighter"' && !('contempt' in f1) && !('contempt_cp' in f1) && JSON.parse(f1.hotkey_custom)[0].setting === '' && JSON.parse(f1.hotkey_custom)[1].setting === 'autoplay'
       && f2.playstyle === '"solid"', [f1, f2.playstyle]);
    const t1 = await boot({dark_mode: 'true'}), t2 = await boot({dark_mode: 'false', theme: '"system"'});
    ok('G5: dark_mode true becomes the Dark theme; a theme already stored is kept; the old key goes',
       t1.theme === '"dark"' && !('dark_mode' in t1) && t2.theme === '"system"' && !('dark_mode' in t2) && none.theme === '"light"', [t1.theme, t2.theme, none.theme]);
    const pv1 = await boot({pv_keys: 'true'}), pv0 = await boot({pv_keys: 'false', hotkeys: JSON.stringify({pv_back: 'ArrowLeft', autoplay: 'a'})});
    ok('G5: Walk With Arrow Keys on binds the arrows; off clears the saved ones',
       JSON.parse(pv1.hotkeys).pv_back === 'ArrowLeft' && JSON.parse(pv1.hotkeys).pv_forward === 'ArrowRight'
       && JSON.parse(pv0.hotkeys).pv_back === '' && JSON.parse(pv0.hotkeys).autoplay === 'a', [pv1.hotkeys, pv0.hotkeys]);
    const cp = await boot({hotkeys: JSON.stringify({clock_pace: 'k', autoplay: 'a'})});
    ok('G5: a saved clock_pace binding is dropped', JSON.parse(cp.hotkeys).clock_pace === undefined && JSON.parse(cp.hotkeys).autoplay === 'a', cp.hotkeys);
})().catch(e => { fails++; console.log('FAIL G5: config-store migration checks threw: ' + (e && e.stack || e)); });

// ---- G6: limits.js, the threads and hash warnings ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const src = fs.readFileSync(ROOT + '/src/options/util/limits.js', 'utf8').replace(/^export /gm, '');
    const load = (nav, i18n) => {
        const c = vm.createContext({navigator: nav, self: i18n ? {MephistoI18n: i18n} : {}});
        vm.runInContext(src + '\nthis.L = {threadsWarning, hashWarning, refreshLimitWarnings};', c);
        return c.L;
    };
    const L = load({hardwareConcurrency: 8, deviceMemory: 4});
    ok('G6: limits: as many threads as cores is fine, one more is warned with both numbers',
       L.threadsWarning(8) === '' && L.threadsWarning(9) === 'This machine has 8 cores - 9 threads will fight each other and search slower, not faster.',
       [L.threadsWarning(8), L.threadsWarning(9)]);
    ok('G6: limits: a thread count that is not a number, or a machine that reports no cores, warns about nothing',
       L.threadsWarning(NaN) === '' && L.threadsWarning('x') === '' && load({}).threadsWarning(64) === '');
    ok('G6: limits: under the 8 GB cap, a hash up to half the memory is fine and one MB more is warned',
       L.hashWarning(2048) === '' && L.hashWarning(2049) === 'This machine reports 4 GB of memory - a 2049 MB hash will push it into swapping.',
       [L.hashWarning(2048), L.hashWarning(2049)]);
    ok('G6: limits: at the 8 GB spec cap (or no report) the hash is never warned', load({deviceMemory: 8}).hashWarning(1e6) === '' && load({}).hashWarning(1e6) === '');
    const el = {textContent: 'stale'};
    L.refreshLimitWarnings(el, '16', '4096');
    const both = el.textContent;
    L.refreshLimitWarnings(el, '2', '16');
    const none = el.textContent;
    L.refreshLimitWarnings(el, 'junk', undefined);
    ok('G6: limits: refreshLimitWarnings joins both warnings with one space, clears when both are fine, reads junk as 0',
       both === L.threadsWarning(16) + ' ' + L.hashWarning(4096) && none === '' && el.textContent === '', [both, none, el.textContent]);
    let threw = false;
    try { L.refreshLimitWarnings(null, 99, 99999); } catch (e) { threw = true; }
    ok('G6: limits: a page without the warning element is left alone', !threw);
    const asked = [];
    const T = load({hardwareConcurrency: 2, deviceMemory: 2}, {t: (k, d, v) => { asked.push([k, v]); return 'T:' + k; }});
    ok('G6: limits: with the locale layer loaded the text goes through set.warn_threads / set.warn_hash with its numbers',
       T.threadsWarning(3) === 'T:set.warn_threads' && T.hashWarning(1025) === 'T:set.warn_hash'
       && JSON.stringify(asked) === JSON.stringify([['set.warn_threads', {cores: 2, n: 3}], ['set.warn_hash', {gb: 2, mb: 1025}]]), asked);
}

// G7: shared fakes for the options-page checks below: a tiny element with real event dispatch and a
// classList, an Event class, and loaders that run the real FormElement / SettingsPage / general.js
// sources in a vm context with their imports stubbed out.
const G7 = (() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    class Event { constructor(type, o) { this.type = type; this.bubbles = !!(o && o.bubbles); } }
    const el = (props = {}) => {
        const cls = new Set(), handlers = {};
        const e = {
            value: '', textContent: '', innerText: '', innerHTML: '', hidden: false, disabled: false, checked: false,
            dataset: {}, attrs: {}, children: [], parentElement: null, handlers,
            style: {setProperty(k, v) { this[k] = v; }},
            addEventListener(t, f) { (handlers[t] = handlers[t] || []).push(f); },
            dispatchEvent(ev) { (handlers[ev.type] || []).forEach(f => f(ev)); return true; },
            fire(t, extra) { this.dispatchEvent(Object.assign({type: t, target: this}, extra)); },
            setAttribute(k, v) { this.attrs[k] = String(v); },
            getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
            appendChild(c) { this.children.push(c); c.parentElement = this; return c; },
            contains(x) { for (; x; x = x.parentElement) if (x === this) return true; return false; },
            querySelector() { return null; },
            querySelectorAll() { return []; },
            closest() { return null; },
            classList: {
                add: (...k) => k.forEach(x => cls.add(x)), remove: (...k) => k.forEach(x => cls.delete(x)),
                contains: (k) => cls.has(k),
                toggle: (k, on) => { on = on === undefined ? !cls.has(k) : !!on; if (on) cls.add(k); else cls.delete(k); return on; },
            },
        };
        return Object.assign(e, props);
    };
    const i18n = {t: (k, d, v) => String(d ?? k).replace(/\{(\w+)\}/g, (m, n) => (v && n in v) ? String(v[n]) : m),
        errText: (code, v) => `ERR ${code}${v && v.key ? ' ' + v.key : ''}`, errMsg: (e) => `MSG ${e.code}`, apply() {}};
    // the node readout is the real i18n layer's (English, no locale loaded), shared with the Analysis page
    const realI18n = vm.createContext({});
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), realI18n);
    i18n.nodes = realI18n.MephistoI18n.nodes;
    i18n.bytes = realI18n.MephistoI18n.bytes;   // the own-book size (MephistoI18n.bytes)
    const formSrc = fs.readFileSync(ROOT + '/src/options/util/FormElement.js', 'utf8').replace(/^export /m, '');
    const pageSrc = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const generalSrc = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // a FormElement over one element; `extra` lands in the context (document.activeElement, ...)
    const form = (elem, name, type, dflt, extra = {}) => {
        const warns = [];
        const c = vm.createContext(Object.assign({console: {warn: (m) => warns.push(m), log() {}}, Event,
            document: {getElementById: (id) => id === `${name}_${type}` ? elem : null}}, extra));
        c.args = [name, name + ':', type, dflt];
        vm.runInContext(formSrc + '; var fe = new FormElement(...args);', c);
        return {fe: c.fe, warns, c};
    };
    // a SettingsPage subclass with the given store; `els` answers getElementById
    const page = (opts = {}) => {
        const store = Object.assign({}, opts.store), sets = [], removes = [], alerts = [], log = [];
        const els = opts.els || {};
        const doc = Object.assign({getElementById: (id) => els[id] || null, querySelectorAll: () => [], activeElement: null,
            createElement: (t) => el({tagName: t.toUpperCase(), click() { log.push('click ' + this.download); }})}, opts.doc);
        const c = vm.createContext(Object.assign({console, Event, Promise, JSON, alert: (m) => alerts.push(m),
            document: doc, MephistoI18n: i18n, M: {Tooltip: {init: (els2, o) => log.push('tooltip ' + o.enterDelay)}},
            MephistoConfig: {ready: Promise.resolve(), get: (k) => store[k], set: (k, v) => { store[k] = v; sets.push([k, v]); }, remove: (k) => { delete store[k]; removes.push(k); }},
        }, opts.ctx));
        c.window = c;
        vm.runInContext(formSrc + '\n' + pageSrc + '; class P extends SettingsPage { init() {} }; var page = new P();', c);
        return {c, page: c.page, store, sets, removes, alerts, log, doc};
    };
    // the whole real general.js, imports stubbed; `doc` is the document it sees
    const general = (doc = {}, extra = {}) => {
        const c = vm.createContext(Object.assign({console: {warn() {}, log() {}}, Event, Promise, JSON, Math, setTimeout: () => 0,
            MephistoI18n: i18n, document: Object.assign({getElementById: () => null, querySelectorAll: () => [], addEventListener() {}}, doc)}, extra));
        c.self = c;
        const body = generalSrc.replace(/^import .*$/mg, '');
        vm.runInContext('var __mod; const define = (m) => { __mod = m; }; const refreshLimitWarnings = () => {};'
            + ' class SettingsPage { constructor() { this.formElements = []; } pullConfigValues() {} };\n' + body, c);
        return {c, page: vm.runInContext('__mod.page', c), mod: vm.runInContext('__mod', c)};
    };
    // a slice of general.js between two exact anchors (the start anchor included)
    return {ok, Event, el, i18n, form, page, general, generalSrc};
})();

// ---- G7: FormElement ----
{
    const {ok, el, form} = G7;
    const miss = form(null, 'gone', 'input', 7);
    ok('G7: a FormElement with no control warns once, naming the id, and is marked missing',
       miss.warns.length === 1 && /gone_input/.test(miss.warns[0]) && miss.fe.missing === true, miss.warns);
    let threw = null;
    try { miss.fe.setValue(3); miss.fe.registerChangeListener(() => {}); } catch (e) { threw = String(e); }
    ok('G7: ...reads as its default, and setValue / registerChangeListener do nothing instead of throwing',
       miss.fe.getValue() === 7 && threw === null, threw);
    const t = form(el({type: 'text', value: 'abc'}), 'name', 'input', 'x');
    ok('G7: FormElement keeps name, description, type, default and the default\'s type',
       t.fe.name === 'name' && t.fe.desc === 'name:' && t.fe.type === 'input' && t.fe.default === 'x' && t.fe.valueType === 'string' && t.fe.missing === false);
    ok('G7: a text input reads its raw value, unclamped', t.fe.getValue() === 'abc');
    const seen = [];
    t.fe.elem.addEventListener('input', () => seen.push(t.fe.elem.value));
    t.fe.setValue('new');
    ok('G7: setValue on an input writes the value and fires a (non-bubbling) input event', seen.join() === 'new' && t.fe.elem.value === 'new', seen);
    const r = form(el({type: 'range', value: '400', min: '0', max: '100'}), 'r', 'range', 5);
    ok('G7: a range reads its own value: only number fields are clamped', r.fe.getValue() === '400');
    const cb = form(el({type: 'checkbox', checked: true}), 'cb', 'checkbox', false);
    const cbEv = [];
    cb.fe.elem.addEventListener('change', () => cbEv.push(cb.fe.elem.checked));
    ok('G7: a checkbox reads .checked', cb.fe.getValue() === true);
    cb.fe.setValue(false);
    ok('G7: setValue on a checkbox sets .checked and fires change', cbEv.join() === 'false' && cb.fe.getValue() === false, cbEv);
    // which DOM event each type persists on
    const wired = {};
    for (const type of ['input', 'range', 'checkbox', 'select', 'other']) {
        const e = el({type: 'text'});
        form(e, 'k', type, '').fe.registerChangeListener(() => {});
        wired[type] = Object.keys(e.handlers).join();
    }
    ok('G7: registerChangeListener listens to input for input/range, change for checkbox/select, nothing for an unknown type',
       wired.input === 'input' && wired.range === 'input' && wired.checkbox === 'change' && wired.select === 'change' && wired.other === '', wired);
}
{
    const {ok, el, form} = G7;
    const n = form(el({type: 'number', min: '0', max: '100', step: '1', value: ''}), 'n', 'input', 50).fe;
    const clamp = (raw) => n.clampNumber(raw);
    ok('G7: clampNumber: empty, null, undefined and junk read as the default, as a string',
       clamp('') === '50' && clamp(null) === '50' && clamp(undefined) === '50' && clamp('abc') === '50' && clamp('Infinity') === '50',
       [clamp(''), clamp(null), clamp('abc'), clamp('Infinity')]);
    ok('G7: clampNumber: inside min/max, rounded on a whole step', clamp('150') === '100' && clamp('-3') === '0' && clamp('12.5') === '13' && clamp('7') === '7',
       [clamp('150'), clamp('-3'), clamp('12.5'), clamp('7')]);
    n.elem.step = '';
    ok('G7: clampNumber: an empty step counts as whole', clamp('2.4') === '2');
    n.elem.step = '0.5'; n.elem.min = ''; n.elem.max = '';
    ok('G7: clampNumber: a decimal step keeps decimals, and an empty min/max is no bound', clamp('2.25') === '2.25' && clamp('-1e6') === '-1000000' && clamp('1e9') === '1000000000',
       [clamp('2.25'), clamp('-1e6')]);
    // the 'change' write-back on a number field
    const e = el({type: 'number', min: '1', max: '10', step: '1', value: '99'});
    const fe = form(e, 'w', 'input', 5).fe;
    const inputs = [];
    e.addEventListener('input', () => inputs.push(e.value));
    e.fire('change');
    const after = e.value;
    e.fire('change');
    ok('G7: leaving a number field writes the clamped value back and fires input once; an in-range value fires nothing',
       after === '10' && inputs.join() === '10' && fe.getValue() === '10', {after, inputs});
    const t = el({type: 'text', value: '99'});
    form(t, 't', 'input', '');
    ok('G7: a text field gets no clamp listener', !t.handlers.change);
}
{
    const {ok, el, form} = G7;
    const mkSel = (vals, wrap) => {
        const shown = {value: ''};
        const parent = {classList: {contains: (k) => wrap && k === 'select-wrapper'}, querySelector: (q) => q === 'input.select-dropdown' ? shown : null};
        const s = el({type: 'select-one', options: vals.map(v => ({value: v, innerText: 'T:' + v})), value: vals[0], parentElement: parent});
        return {s, shown};
    };
    const {s, shown} = mkSel(['a', 'b', 'q"x'], true);
    const fe = form(s, 'sel', 'select', 'b').fe;
    const changes = [];
    s.addEventListener('change', () => changes.push(s.value));
    fe.setValue('q"x');
    ok('G7: select setValue finds a value holding a quote and shows its text in the Materialize box', s.value === 'q"x' && shown.value === 'T:q"x', [s.value, shown.value]);
    fe.setValue('gone');
    ok('G7: a stored value with no option falls back to the default option', s.value === 'b' && shown.value === 'T:b');
    fe.setValue(3);
    ok('G7: ...a number is compared as a string (no option "3": default again)', s.value === 'b');
    const bad = mkSel(['a'], false);
    const fe2 = form(bad.s, 'sel2', 'select', 'zz').fe;
    const ch2 = [];
    bad.s.addEventListener('change', () => ch2.push(1));
    fe2.setValue('nope');
    ok('G7: no stored option and no default option keeps the markup\'s value and fires no change', bad.s.value === 'a' && ch2.length === 0);
    ok('G7: setValue on a select fires change once per successful write', changes.length === 3, changes);
    ok('G7: a select reads its value as is', fe.getValue() === 'b');
}

// ---- G7: SettingsPage ----
{
    const {ok, page} = G7;
    const p = page();
    let abs = null, initErr = null;
    try { vm.runInContext('new SettingsPage()', p.c); } catch (e) { abs = e.message; }
    try { vm.runInContext('new (class Q extends SettingsPage {})().init()', p.c); } catch (e) { initErr = e.message; }
    ok('G7: SettingsPage is abstract, and a subclass without init() says so', abs === "Can't instantiate abstract class!" && initErr === 'init() must be implemented!', [abs, initErr]);
    const ser = (valueType, raw, dflt) => p.page.serializeValue({valueType, default: dflt, getValue: () => raw});
    ok('G7: serializeValue: a number field that is empty or junk stores its default',
       ser('number', '', 7) === '7' && ser('number', 'abc', 7) === '7' && ser('number', 'NaN', 3) === '3');
    ok('G7: serializeValue: a number string stores as a JSON number', ser('number', '12', 7) === '12' && ser('number', '1e3', 7) === '1000' && ser('number', '-2.5', 0) === '-2.5');
    ok('G7: serializeValue: a string is JSON-quoted, quotes and backslashes escaped', ser('string', 'a"b\\c', '') === JSON.stringify('a"b\\c') && ser('string', 5, '') === '"5"');
    ok('G7: serializeValue: a checkbox stores true/false', ser('boolean', true, false) === 'true' && ser('boolean', false, true) === 'false');
}
{
    const {ok, page} = G7;
    const p = page({store: {a: '"x"', b: '0', c: ''}});
    const got = [], during = [];
    const fe = (name, dflt) => ({name, default: dflt, setValue: (v) => { got.push([name, v]); during.push(p.page.populating); }});
    p.page.formElements = [fe('a', 'd'), fe('b', 5), fe('c', 'dc'), fe('missing', true)];
    p.page.pullConfigValues();
    ok('G7: pullConfigValues parses stored JSON and fills the default where nothing (or an empty string) is stored',
       JSON.stringify(got) === JSON.stringify([['a', 'x'], ['b', 0], ['c', 'dc'], ['missing', true]]), got);
    ok('G7: ...with populating set while filling and cleared after', during.every(Boolean) && p.page.populating === false, during);
    const bad = page({store: {a: 'not json', b: '7'}});
    const filled = [];
    bad.page.formElements = [{name: 'a', default: 'da', setValue: (v) => filled.push(['a', v])}, {name: 'b', default: 1, setValue: (v) => filled.push(['b', v])}];
    let badThrew = null;
    try { bad.page.pullConfigValues(); } catch (e) { badThrew = e.message; }
    ok('PULL-BADJSON: a stored value that is not JSON shows its default and the fields after it still load',
       badThrew === null && JSON.stringify(filled) === JSON.stringify([['a', 'da'], ['b', 7]]), {badThrew, filled});
    p.page.formElements = [{name: 'boom', default: 1, setValue: () => { throw new Error('x'); }}];
    let threw = false;
    try { p.page.pullConfigValues(); } catch (e) { threw = true; }
    ok('G7: ...and cleared even when a setValue throws', threw && p.page.populating === false);
    const q = page({store: {a: '1', b: '2', c: '3'}});
    q.page.formElements = ['a', 'b', 'c'].map(name => ({name}));
    q.page.clearConfigValues(['b']);
    ok('G7: clearConfigValues removes every registered key except the kept ones', q.removes.join() === 'a,c', q.removes);
    const order = [];
    q.page.clearConfigValues = () => order.push('clear');
    q.page.pullConfigValues = () => order.push('pull');
    q.page.onResetConfigValues();
    ok('G7: Restore Defaults on a plain settings page clears, then re-reads', order.join() === 'clear,pull', order);
}
{
    const {ok, el, page} = G7;
    const num = el({type: 'number', value: '', min: '', max: '', step: '1'});
    const box = el({type: 'checkbox', checked: false});
    const p = page({els: {elo_input: num, flag_checkbox: box}});
    const elo = p.page.registerFormElement('elo', 'Elo:', 'input', 1500);
    const flag = p.page.registerFormElement('flag', 'Flag:', 'checkbox', false);
    ok('G7: registerFormElement returns the FormElement and keeps it in formElements', p.page.formElements.length === 2 && p.page.formElements[0] === elo && flag.elem === box);
    box.checked = true; box.fire('change');
    ok('G7: an edit is saved as the serialized value', JSON.stringify(p.sets) === JSON.stringify([['flag', 'true']]), p.sets);
    p.page.populating = true; box.fire('change'); p.page.populating = false;
    ok('G7: ...but not while the form is being filled from storage', p.sets.length === 1, p.sets);
    p.doc.activeElement = num; num.value = ''; num.fire('input');
    ok('G7: an emptied number field still being typed into saves nothing', p.sets.length === 1, p.sets);
    p.doc.activeElement = null; num.fire('input');
    num.value = '1800'; p.doc.activeElement = num; num.fire('input');
    ok('G7: ...an empty one that lost focus saves its default, and a typed number saves as typed',
       JSON.stringify(p.sets.slice(1)) === JSON.stringify([['elo', '1500'], ['elo', '1800']]), p.sets);
}
(async () => {
    const {ok, el, page} = G7;
    const btns = {reset_btn: el(), export_btn: el(), import_btn: el(), import_file: el({files: [], click() { this.clicked = true; }})};
    const p = page({els: btns, ctx: {confirm: () => true}});
    const order = [];
    p.page.init = () => order.push('init');
    p.page.decorateTooltips = () => order.push('tooltips');
    p.page.wireAdvanced = () => order.push('advanced');
    p.page.wireFilter = () => order.push('filter');
    p.page.pullConfigValues = () => order.push('pull');
    p.c.mephistoApplyLanguage = async () => order.push('language');
    p.page.formElements = ['stale'];
    await p.page.onInit();
    ok('G7: onInit translates, builds, then decorates, wires Advanced and the filter, then fills the form',
       order.join() === 'language,init,tooltips,advanced,filter,pull' && p.page.formElements.length === 0, order);
    btns.import_btn.fire('click');
    ok('G7: the Import button opens the hidden file input', btns.import_file.clicked === true);
    let imported = null;
    p.page.onImportConfigValues = async (f) => { imported = f; };
    btns.import_file.files = [{name: 'x.json'}]; btns.import_file.value = 'C:/x.json';
    for (const f of btns.import_file.handlers.change) await f();
    ok('G7: picking a file imports it and clears the input so the same file can be picked again', imported && imported.name === 'x.json' && btns.import_file.value === '', btns.import_file.value);
    let reset = 0;
    p.page.onResetConfigValues = () => reset++;
    btns.reset_btn.fire('click');
    ok('G7: Restore Defaults, once confirmed, is wired to onResetConfigValues', reset === 1);
})();
{
    const {ok, el, page} = G7;
    const legacy = el({querySelector: (q) => q === '.info-tooltip' ? {} : null});
    const plain = el({querySelector: () => null});
    const p = page({doc: {querySelectorAll: (q) => q === '.tooltipped[data-tooltip]' ? [legacy, plain] : []}});
    p.page.decorateTooltips();
    ok('G7: decorateTooltips adds one info icon to a tooltipped label that has none, and none to one that has its own',
       legacy.children.length === 0 && plain.children.length === 1 && plain.children[0].className === 'material-icons info-tooltip' && plain.children[0].textContent === 'info');
    ok('G7: ...and initialises every tooltip at the 250 ms delay', p.log.includes('tooltip 250'), p.log);
}
{
    const {ok, el, page} = G7;
    // one Advanced block: button, body and two rows; the storage key comes from data-adv, else the section id, else 'page'
    const mk = (dataAdv, secId) => {
        const rows = [el(), el()];
        const btn = el(), body = el({querySelectorAll: (q) => q === '.set-row' ? rows : []});
        const adv = el({dataset: dataAdv ? {adv: dataAdv} : {},
            querySelector: (q) => q === ':scope > .set-adv-btn' ? btn : q === ':scope > .set-adv-body' ? body : null,
            closest: (q) => q === '.set-sec' && secId ? {id: secId} : null});
        return {adv, btn, body, rows};
    };
    const blocks = [mk('engine'), mk(null, 'timing'), mk(null, null)];
    const stored = {'mephisto.set_adv.engine': '1'}, writes = [];
    const observers = [];
    const p = page({doc: {querySelectorAll: (q) => q === '.set-adv' ? blocks.map(b => b.adv) : []},
        ctx: {localStorage: {getItem: (k) => stored[k] ?? null, setItem: (k, v) => writes.push(k + '=' + v)},
              MutationObserver: class { constructor(f) { this.f = f; observers.push(this); } observe() {} }}});
    p.page.wireAdvanced();
    ok('G7: wireAdvanced opens a block remembered as open and leaves the others closed',
       blocks[0].body.hidden === false && blocks[0].btn.getAttribute('aria-expanded') === 'true'
       && blocks[1].body.hidden === true && blocks[2].body.hidden === true && blocks[1].btn.getAttribute('aria-expanded') === 'false');
    blocks[1].btn.fire('click'); blocks[0].btn.fire('click');
    ok('G7: a click flips the block and remembers it under data-adv, else the section id',
       writes.join() === 'mephisto.set_adv.timing=1,mephisto.set_adv.engine=0' && blocks[1].body.hidden === false && blocks[0].body.hidden === true, writes);
    blocks[2].btn.fire('click');
    ok('G7: ...else under "page"', writes[2] === 'mephisto.set_adv.page=1', writes);
    blocks[2].adv.classList.add('set-adv-match'); blocks[2].btn.fire('click');
    ok('G7: a click on a block opened by a search match closes it and drops the match', !blocks[2].adv.classList.contains('set-adv-match') && blocks[2].body.hidden === true);
    blocks[0].rows[0].classList.add('hidden'); blocks[0].rows[1].style.display = 'none';
    observers[0].f();
    ok('G7: a block whose rows are all hidden (class or inline style) marks itself empty, and un-marks when one shows',
       blocks[0].adv.classList.contains('set-adv-empty') && (blocks[0].rows[1].style.display = '', observers[0].f(), !blocks[0].adv.classList.contains('set-adv-empty')));
    const q = page({doc: {querySelectorAll: (s) => s === '.set-adv' ? [mk('x').adv] : []},
        ctx: {localStorage: {getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); }}, MutationObserver: class { observe() {} }}});
    let threw = null;
    try { q.page.wireAdvanced(); } catch (e) { threw = e.message; }
    ok('G7: a profile that refuses localStorage just starts closed', threw === null, threw);
    ok('G7: wireAdvanced needs no instance (Game Review calls it with this = null)', !/this\./.test(vm.runInContext('SettingsPage.prototype.wireAdvanced.toString()', p.c)));
}
(async () => {
    const {ok, page} = G7;
    // the real export over a store holding every kind of key the worker leaves beside the settings
    const store = {elo: '1800', theme: '"dark"', __cfg_migrated: '1', timings: [1, 2], last_check: {a: 1}, flag: true,
        lichess_token: '"tok"', session_totals: '{}', player_book_cache: '{}', tb_path: '"/x"', calibrate_pending: 'true',
        calibrated: 'true', engine_advised: 'true', ui_mode: 'popup', mephisto_installed_version: '3.1.0'};
    const blobs = [], revoked = [];
    const run = async (get) => {
        const p = page({ctx: {chrome: {storage: {local: {get}}},
            Blob: class { constructor(parts, o) { this.text = parts.join(''); this.type = o.type; blobs.push(this); } },
            URL: {createObjectURL: (b) => 'blob:' + blobs.indexOf(b), revokeObjectURL: (u) => revoked.push(u)}}});
        await p.page.onExportConfigValues();
        return p;
    };
    const p = await run(async () => Object.assign({}, store));
    const out = JSON.parse(blobs[0].text);
    ok('G7: Export keeps only string settings that belong to no machine: no token, records, folder, calibration flags, raw keys or migration marker',
       Object.keys(out).sort().join() === 'elo,theme', Object.keys(out));
    ok('G7: ...pretty-printed JSON, downloaded as mephisto-settings.json, and the object URL is released',
       blobs[0].type === 'application/json' && blobs[0].text.includes('\n  "elo": "1800"') && p.log.includes('click mephisto-settings.json') && revoked.join() === 'blob:0', p.log);
    const unread = await run(async () => { throw new Error('no storage'); });
    ok('GAP-21 (3.1.347): Export with storage unreadable says MPH-S05 and saves no file (it saved {}, which an import takes for all defaults)',
       blobs.length === 1 && unread.alerts.join() === 'ERR MPH-S05', [blobs.length, unread.alerts]);
})();
(async () => {
    const {ok, page} = G7;
    const run = async (text, have = {}, answer = true) => {
        let reloaded = 0;
        const asked = [];
        const p = page({ctx: {chrome: {storage: {local: {get: async () => have}}}, location: {reload: () => reloaded++},
            confirm: (m) => { asked.push(m); return answer; }}});
        let pulled = 0;
        p.page.pullConfigValues = () => pulled++;
        await p.page.onImportConfigValues({text: async () => text});
        return {sets: p.sets, removes: p.removes, alerts: p.alerts, pulled, reloaded, asked};
    };
    const badJson = await run('{not json');
    ok('G7: Import of a file that is not JSON is refused as MPH-S01 and writes nothing', badJson.alerts.join() === 'ERR MPH-S01' && !badJson.sets.length && !badJson.removes.length, badJson);
    const arr = await run('[1,2]'), nul = await run('null'), str = await run('"x"'), nonStr = await run('{"a": 1, "b": [2]}');
    ok('G7: an array, null, a bare string or an object with no string value is refused as MPH-S02',
       [arr, nul, str, nonStr].every(r => r.alerts.join() === 'ERR MPH-S02' && !r.sets.length), [arr.alerts, nul.alerts, str.alerts, nonStr.alerts]);
    const empty = await run('{}', {elo: '1'});
    ok('G7: an empty object is a valid (empty) backup: once confirmed, every stored setting goes back to default',
       empty.asked.length === 1 && empty.alerts.length === 1 && /Imported 0 settings/.test(empty.alerts[0]) && empty.removes.join() === 'elo' && empty.reloaded === 1, empty);
    const declined = await run('{"__cfg_migrated": "1"}', {elo: '1'}, false);
    ok('IMPORT-EMPTY: a file with no settings asks first, and declining keeps every setting',
       declined.asked.length === 1 && /every setting back to its default/.test(declined.asked[0])
       && !declined.sets.length && !declined.removes.length && !declined.alerts.length && !declined.reloaded, declined);
    const mixed = await run(JSON.stringify({elo: '1800', timings: [1], __marker: '1', lichess_token: '"x"', tb_path: '"/y"', ui_mode: 'popup',
        calibrated: 'true', session_totals: '{}'}), {elo: '1500', tb_path: '"/mine"', lichess_token: '"mine"', other: 'true', counter: 5});
    ok('G7: Import writes only the file\'s settings: non-strings, the token, folder, records, flags and raw keys are skipped',
       mixed.sets.map(s => s[0]).sort().join() === '__marker,elo', mixed.sets);
    ok('G7: ...a stored string setting the file does not name is removed; machine-local keys and non-strings are not',
       mixed.removes.join() === 'other', mixed.removes);
    ok('G7: ...the count leaves out __ markers, the form is re-read and the page reloads',
       /Imported 1 settings/.test(mixed.alerts[0]) && mixed.pulled === 1 && mixed.reloaded === 1, mixed.alerts);
    ok('IMPORT-EMPTY: ...a file that names a setting is not asked about', mixed.asked.length === 0, mixed.asked);
    const broken = await run(JSON.stringify({elo: '1800', theme: 'dark'}));
    ok('G7: one value that is not JSON refuses the whole file as MPH-S03 naming the key', broken.alerts.join() === 'ERR MPH-S03 theme' && !broken.sets.length, broken.alerts);
    const noRead = await (async () => {
        const p = page({ctx: {chrome: {storage: {local: {get: async () => { throw new Error('x'); }}}}}});
        p.page.pullConfigValues = () => {};
        await p.page.onImportConfigValues({text: async () => '{"elo": "1"}'});
        return p;
    })();
    ok('GAP-21 (3.1.347): Import with storage unreadable is refused as MPH-S05 and writes nothing: what to put back to default is unknown',
       noRead.sets.length === 0 && noRead.removes.length === 0 && noRead.alerts.join() === 'ERR MPH-S05', [noRead.sets, noRead.alerts]);
})();

// ---- G7: general.js, module scope ----
{
    const {ok, general} = G7;
    const {c} = general();
    const q = (cp) => vm.runInContext(`moveQuality(${cp})`, c);
    ok('G7: moveQuality(0) is a perfect move: 100% accuracy, no win drop', q(0).acc === 100 && q(0).drop === 0, q(0));
    const d = [110, 230, 377].map(cp => q(cp).drop);
    ok('G7: moveQuality: the default thresholds 110/230/377 cp sit at a 10/20/30% win drop from equal',
       Math.abs(d[0] - 10) < 0.5 && Math.abs(d[1] - 20) < 0.5 && Math.abs(d[2] - 30) < 0.5, d);
    const accs = [0, 40, 110, 230, 377, 600, 800].map(cp => q(cp).acc);
    ok('G7: moveQuality: accuracy falls as the loss grows and stays inside 0..100',
       accs.every((a, i) => i === 0 || a < accs[i - 1]) && accs.every(a => a >= 0 && a <= 100) && q(1e6).acc >= 0, accs);
    const bands = vm.runInContext('HUMANIZE_BANDS', c);
    ok('G7: HUMANIZE_BANDS pairs the seven mix shares with a threshold each, none for the top move',
       bands.length === 7 && bands[0][0] === 'humanize_top' && bands[0][1] === null && bands.slice(1).every(([m, cp]) => cp === m.replace('humanize_', 'humanize_cp_')), bands);
}
{
    const {ok, general} = G7;
    const {c} = general();
    const b = (s) => JSON.stringify(vm.runInContext('updater_buttons(' + JSON.stringify(s) + ')', c));
    const none = JSON.stringify({check: false, folder: false, install: false, rollback: false, resume: false});
    ok('G7: updater_buttons: updates off, or on without the permission, shows no button at all',
       b({}) === none && b({on: true, dir: 'd', newer: true, asset: true, back: 1, pending: 1}) === none && b({granted: true, dir: 'd', back: 1}) === none);
    ok('G7: updater_buttons: on with no folder offers Check and Choose Folder only',
       b({on: true, granted: true}) === JSON.stringify({check: true, folder: true, install: false, rollback: false, resume: false}));
    ok('G7: updater_buttons: a folder and a newer release with an archive offer Install, no folder button',
       b({on: true, granted: true, dir: 'd', newer: true, asset: 'a'}) === JSON.stringify({check: true, folder: false, install: true, rollback: false, resume: false}));
    ok('G7: updater_buttons: no archive, or an interrupted install pending, hides Install; pending offers Finish',
       !JSON.parse(b({on: 1, granted: 1, dir: 'd', newer: 1})).install && JSON.parse(b({on: 1, granted: 1, dir: 'd', newer: 1, asset: 1, pending: 1})).install === false
       && JSON.parse(b({on: 1, granted: 1, dir: 'd', pending: 1})).resume === true);
    ok('G7: updater_buttons: a failed write brings Choose Folder back beside a set folder; a backup offers Roll Back',
       JSON.parse(b({on: 1, granted: 1, dir: 'd', forceFolder: 1})).folder === true && JSON.parse(b({on: 1, granted: 1, dir: 'd', back: {}})).rollback === true);
    const pd = (v) => vm.runInContext('panel_detail_of(' + JSON.stringify(v) + ')', c);
    ok('G7: panel_detail_of names each preset and calls any other mix Custom',
       pd([true, false, false, false]) === 'minimal' && pd([true, true, false, false]) === 'standard' && pd([true, true, true, true]) === 'full'
       && pd([false, false, false, false]) === 'custom' && pd([true, false, true, false]) === 'custom' && pd([]) === 'custom');
    ok('G7: the long-job state objects start idle', JSON.stringify(vm.runInContext('[tbDownload, puzzleImport]', c)) === JSON.stringify([{run: null}, {running: false, line: ''}]));
}
{
    const {ok, el, general} = G7;
    const opts = [];
    const sel = el({options: opts, appendChild(o) { opts.push(o); }});
    const {c} = general({getElementById: (id) => id === 'bot_trick_game_select' ? sel : null, createElement: () => ({})},
        {MephistoBotGames: [{id: 'g1', name: 'Opera', winner: 'white', moves: new Array(33)},
                            {id: 'g2', name: 'Loss', winner: 'black', moves: new Array(4)},
                            {id: 'g3', name: 'Draw', winner: null, moves: []}]});
    vm.runInContext('fill_bot_games()', c);
    // the count says "moves" (a bare "Opera - 17" read as a game number or a rating, SHOT-PANEL-22)
    ok('G7: fill_bot_games lists Auto, every library game with its move count and result, then the pasted game',
       opts.map(o => o.value).join() === 'auto,g1,g2,g3,pgn'
       && opts.map(o => o.textContent).join('|') === 'Auto (fits your colour)|Opera - 17 moves (1-0)|Loss - 2 moves (0-1)|Draw - 0 moves (\u00bd-\u00bd)|Your pasted game',
       opts.map(o => o.textContent));
    vm.runInContext('fill_bot_games()', c);
    ok('G7: ...and does nothing on a select that already has options', opts.length === 5);
    const bare = general({getElementById: () => null});
    let threw = null;
    try { vm.runInContext('fill_bot_games()', bare.c); } catch (e) { threw = e.message; }
    ok('G7: ...or on a page without the select', threw === null, threw);
    const opts2 = [];
    const sel2 = el({options: opts2, appendChild(o) { opts2.push(o); }});
    const noLib = general({getElementById: () => sel2, createElement: () => ({})}, {MephistoI18n: undefined});
    vm.runInContext('fill_bot_games()', noLib.c);
    ok('G7: ...without the game library or the i18n layer it still offers Auto and the pasted game, in English',
       opts2.map(o => o.value).join() === 'auto,pgn' && opts2[0].textContent === 'Auto (fits your colour)', opts2.map(o => o.value));
}
{
    const {ok, i18n, generalSrc} = G7;
    const code = ['ANALYSIS_LIMIT_MAX', 'analysis_limit_value', 'analysis_limit_label'].map(n => declSrc(generalSrc, n)).join('\n');
    const c = vm.createContext({MephistoI18n: i18n, Math, Number});
    vm.runInContext(code + '\nthis.v = analysis_limit_value; this.l = analysis_limit_label;', c);
    ok('G7: General analysis_limit_value: position 61 (and above, and junk) is no limit; time is seconds, depth is plies',
       c.v('time', 61) === null && c.v('time', 99) === null && c.v('time', 'x') === null && c.v('time', 1) === 1000 && c.v('time', 30) === 30000 && c.v('depth', 20) === 20,
       [c.v('time', 1), c.v('depth', 20)]);
    ok('G7: General analysis_limit_value: 0 and negatives clamp to position 1, as the slider thumb does',
       c.v('time', 0) === 1000 && c.v('time', '0') === 1000 && c.v('depth', -5) === 1 && c.v('depth', 2.6) === 3 && c.v('time', '') === null);
    ok('G7: General analysis_limit_value: nodes run 1M to 1B on a log scale', c.v('nodes', 1) === 1e6 && c.v('nodes', 60) === 1e9 && c.v('nodes', 31) === 33529241, c.v('nodes', 31));
    ok('G7: General analysis_limit_label: No Limit, Depth n, seconds, and nodes as M/B with one decimal under 10M',
       c.l('time', 61) === 'No Limit' && c.l('depth', 12) === 'Depth 12' && c.l('time', 5) === '5s' && c.l('nodes', 1) === '1.0M nodes'
       && c.l('nodes', 60) === '1.0B nodes' && /^\d\dM nodes$/.test(c.l('nodes', 30)), [c.l('nodes', 30), c.l('nodes', 60)]);
}
{
    const {ok, generalSrc} = G7;
    const code = ['TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'clockTime', 'tbParseIndex'].map(n => declSrc(generalSrc, n)).join('\n');
    const vals = {};
    const c = vm.createContext({$: (id) => (id in vals ? {value: vals[id]} : null)});
    vm.runInContext(code + '\nthis.dirs = tbChosenDirs; this.par = tbParallel; this.eta = tbEta; this.parse = tbParseIndex;', c);
    ok('G7: tbChosenDirs defaults to the 3-4-5 WDL+DTZ pair when the selects are missing', JSON.stringify(c.dirs()) === JSON.stringify(['3-4-5-wdl', '3-4-5-dtz']));
    Object.assign(vals, {tb_download_men: 'both', tb_download_kind: 'wdl'});
    const both = JSON.stringify(c.dirs());
    Object.assign(vals, {tb_download_men: '6', tb_download_kind: 'dtz'});
    ok('G7: tbChosenDirs crosses the men and kind choices', both === JSON.stringify(['3-4-5-wdl', '6-wdl']) && JSON.stringify(c.dirs()) === JSON.stringify(['6-dtz']), both);
    ok('G7: tbParallel runs four fetches, two while a six-man directory is in the run', c.par(['3-4-5-wdl']) === 4 && c.par(['3-4-5-wdl', '6-dtz']) === 2);
    const MB = 1e6;   // decimal, like every size on the page (GENERALJS-VIS-16)
    const e1 = c.eta(100 * MB, 300 * MB, 900 * MB, 10);
    ok('G7: tbEta takes skipped bytes off the total and measures the rate on downloaded bytes only',
       e1.mb === 100 && e1.totalMb === 600 && e1.rate === 10 && e1.eta === 50, e1);
    const e2 = c.eta(0, 0, 50 * MB, 0), e3 = c.eta(0, 50 * MB, 50 * MB, 0), e4 = c.eta(10 * MB, 50 * MB, 40 * MB, 2);
    ok('G7: tbEta: no rate with bytes left is no ETA (null); nothing left is 0; skipped over total never goes negative',
       e2.eta === null && e3.eta === 0 && e4.totalMb === 0 && e4.eta === 0, [e2, e3, e4]);
    const files = c.parse('<a href="KQvK.rtbw">KQvK.rtbw</a>   07-Dec-2013 02:14   12345\n<a href="../">../</a>\n<a href="KRvK.rtbz">KRvK.rtbz</a>  01-Jan-2014 00:00  678\n<a href="README.txt">README.txt</a> 01-Jan-2014 00:00 9');
    ok('G7: tbParseIndex reads name and size of each .rtbw/.rtbz entry and nothing else',
       JSON.stringify(files) === JSON.stringify([{name: 'KQvK.rtbw', size: 12345}, {name: 'KRvK.rtbz', size: 678}]), files);
}

// ---- G7: general.js, the hand-drawn rows ----
{
    const {ok, el, general} = G7;
    const els = {}, set = [];
    const mix = {humanize_top: 50, humanize_second: 40, humanize_third: 4, humanize_fourth: 0, humanize_inaccuracy: 0, humanize_mistake: 5, humanize_blunder: 1};
    for (const k of Object.keys(mix)) els[`${k}_mixnum`] = el({type: 'number'});
    els.humanize_mix_total = el();
    els.humanize_mix_summary = el();
    const store = {humanize_second: '30', humanize_third: 'junk'};
    const {page} = general({getElementById: (id) => els[id] || null},
        {MephistoConfig: {get: (k) => store[k], set: (k, v) => set.push([k, v])}});
    page.initHumanizeMix();
    ok('G7: Humanize mix: stored shares fill the table, junk falls back to the default, and opening writes nothing',
       els.humanize_second_mixnum.value === 30 && els.humanize_third_mixnum.value === 4 && els.humanize_top_mixnum.value === 50 && set.length === 0,
       [els.humanize_second_mixnum.value, els.humanize_third_mixnum.value]);
    ok('G7: Humanize mix: the total shows the sum and what is off ("90 (-10)")', els.humanize_mix_total.textContent === '90 (-10)'
       && els.humanize_mix_total.classList.contains('off') && !els.humanize_mix_total.classList.contains('ok'), els.humanize_mix_total.textContent);
    els.humanize_second_mixnum.value = '40.4'; els.humanize_second_mixnum.fire('change');
    ok('G7: Humanize mix: an edit is rounded, saved as a number, and a 100 total reads "100 ✓"',
       JSON.stringify(set) === JSON.stringify([['humanize_second', 40]]) && els.humanize_mix_total.textContent === '100 ✓' && els.humanize_mix_total.classList.contains('ok'), [set, els.humanize_mix_total.textContent]);
    els.humanize_top_mixnum.value = '250'; els.humanize_top_mixnum.fire('change');
    els.humanize_blunder_mixnum.value = '-4'; els.humanize_blunder_mixnum.fire('change');
    ok('G7: Humanize mix: a share is clamped to 0..100', els.humanize_top_mixnum.value === 100 && els.humanize_blunder_mixnum.value === 0 && els.humanize_mix_total.textContent === '149 (+49)',
       els.humanize_mix_total.textContent);
    const missing = general({getElementById: (id) => id === 'humanize_mix_total' ? null : els[id] || null}, {MephistoConfig: {get: () => null, set: () => set.push('x')}});
    let threw = null;
    try { missing.page.initHumanizeMix(); } catch (e) { threw = e.message; }
    ok('G7: Humanize mix: a stale page without the total row builds nothing', threw === null && !set.includes('x'), threw);
}
{
    const {ok, el, general} = G7;
    const els = {}, set = [];
    const CP = ['humanize_cp_second', 'humanize_cp_third', 'humanize_cp_fourth', 'humanize_cp_inaccuracy', 'humanize_cp_mistake', 'humanize_cp_blunder'];
    for (const k of CP) { els[`${k}_num`] = el({type: 'number'}); els[`${k}_readout`] = el(); }
    els.humanize_top_mixnum = el({value: '100'});
    els.humanize_mix_summary = el();
    const {page} = general({getElementById: (id) => els[id] || null},
        {MephistoConfig: {get: (k) => (k === 'humanize_cp_blunder' ? '9999' : null), set: (k, v) => set.push([k, v])}});
    page.initHumanizeThresholds();
    ok('G7: Humanize thresholds: defaults fill in, a stored value over 800 is clamped, and opening writes nothing',
       els.humanize_cp_second_num.value === 40 && els.humanize_cp_mistake_num.value === 377 && els.humanize_cp_blunder_num.value === 800 && set.length === 0,
       [els.humanize_cp_second_num.value, els.humanize_cp_blunder_num.value]);
    ok('G7: Humanize thresholds: each row reads out its accuracy and win drop', els.humanize_cp_inaccuracy_readout.textContent === '41% acc · 20% drop'
       && /^\d+% acc · \d+% drop$/.test(els.humanize_cp_second_readout.textContent), els.humanize_cp_inaccuracy_readout.textContent);
    els.humanize_cp_third_num.value = '-20'; els.humanize_cp_third_num.fire('change');
    ok('G7: Humanize thresholds: an edit is clamped at 0 and saved', JSON.stringify(set) === JSON.stringify([['humanize_cp_third', 0]]) && els.humanize_cp_third_readout.textContent === '100% acc · 0% drop', set);
    ok('G7: Humanize summary: a mix of only top moves reads 100% acc, 0% drop', els.humanize_mix_summary.textContent === '100% acc · 0% drop', els.humanize_mix_summary.textContent);
    els.humanize_top_mixnum.value = '0';
    page.updateHumanizeSummary();
    ok('G7: Humanize summary: a mix whose shares are all 0 reads " - "', els.humanize_mix_summary.textContent === ' - ', els.humanize_mix_summary.textContent);
    els.humanize_top_mixnum.value = '50'; els.humanize_mistake_mixnum = el({value: '50'});
    page.updateHumanizeSummary();
    ok('G7: Humanize summary: shares are weighted by the actual sum (half top, half 377 cp mistakes: 30/2 = 15% drop)',
       / 15% drop$/.test(els.humanize_mix_summary.textContent), els.humanize_mix_summary.textContent);
}
{
    const {ok, el, general} = G7;
    const els = {live_classify_which: el(), live_classify_which_row: el(), live_classify_checkbox: el({checked: false}), class_on_board_checkbox: el({checked: false})};
    const store = {}, set = [];
    const {page} = general({getElementById: (id) => els[id] || null}, {MephistoConfig: {get: (k) => store[k], set: (k, v) => { store[k] = v; set.push(k); }}});
    page.initClassifyChips();
    const chips = () => [...els.live_classify_which.innerHTML.matchAll(/class="set-chip( on)?" data-k="(\w+)"/g)].map(m => (m[1] ? '+' : '-') + m[2]);
    ok('G7: classification chips: all twelve verdicts, all on by default, in order', chips().join() === '+brilliant,+great,+best,+excellent,+good,+book,+forced,+tricky,+inaccuracy,+mistake,+miss,+blunder', chips());
    ok('G7: classification chips: the row is hidden while both classification switches are off', els.live_classify_which_row.style.display === 'none');
    els.class_on_board_checkbox.checked = true; els.class_on_board_checkbox.fire('change');
    ok('G7: ...and shows when classification on the board is on', els.live_classify_which_row.style.display === '');
    const click = (k) => els.live_classify_which.fire('click', {target: {closest: () => ({dataset: {k}})}});
    click('book'); click('miss'); click('book');
    ok('G7: a chip click toggles that verdict and saves the list as JSON (a re-enabled one goes to the end)',
       JSON.parse(store.live_classify_which).join() === 'brilliant,great,best,excellent,good,forced,tricky,inaccuracy,mistake,blunder,book' && set.length === 3, store.live_classify_which);
    els.live_classify_which.fire('click', {target: {closest: () => null}});
    ok('G7: a click beside the chips changes nothing', set.length === 3);
    const els2 = {live_classify_which: el(), live_classify_which_row: el()};
    const g2 = general({getElementById: (id) => els2[id] || null}, {MephistoConfig: {get: () => '{"not": "a list"}', set() {}}});
    g2.page.initClassifyChips();
    ok('G7: a stored value that is not a list reads as all verdicts on', (els2.live_classify_which.innerHTML.match(/set-chip on/g) || []).length === 12);
}
{
    // every verdict has a name in every language: a class added without its keys showed "set.verdict.tricky"
    const {ok, el, general} = G7;
    const load = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const en = load('en'), K = vm.createContext({});
    vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/classify-core.js', 'utf8') + '\nthis.out = MephistoClassify;', Object.assign(K, {self: K}));
    const raw = [], lacking = [];
    for (const l of fs.readdirSync(ROOT + '/src/i18n/locales').map(f => f.slice(0, -5))) {
        const loc = load(l), els = {live_classify_which: el(), live_classify_which_row: el()};
        general({getElementById: (id) => els[id] || null}, {MephistoConfig: {get: () => null, set() {}},
            MephistoI18n: Object.assign({}, G7.i18n, {t: (k, d) => loc[k] ?? en[k] ?? d ?? k})}).page.initClassifyChips();
        const names = [...els.live_classify_which.innerHTML.matchAll(/<\/i>([^<]*)<\/button>/g)].map(m => m[1]);
        if (names.length !== K.out.CLASS_ORDER.length || names.some(x => !x || /^set\.|^undefined$/.test(x))) raw.push([l, names]);
        const want = K.out.CLASS_ORDER.flatMap(k => ['set.verdict.' + k, 'rv.class.' + k])
            .concat(K.out.CLASS_NOTABLE.flatMap(k => [`panel.live.${k}_one`, `panel.live.${k}_many`]));
        lacking.push(...want.filter(k => !loc[k]).map(k => `${l} ${k}`));
    }
    ok('VERDICT-NAMES: every verdict chip shows a name, never its key, in every language', raw.length === 0, raw);
    ok('VERDICT-NAMES: ...and each language names every class in Settings, the review and the live strip', lacking.length === 0, lacking);
}
{
    const {ok, el, general} = G7;
    const sel = el({value: ''});
    const writes = [];
    let reply = {};
    const {page} = general({getElementById: (id) => id === 'ui_mode_select' ? sel : null},
        {M: {FormSelect: {init: () => { throw new Error('browser-default'); }}},
         chrome: {storage: {local: {get: (k, cb) => cb(reply), set: (o) => writes.push(o)}}}});
    page.initUiMode();
    ok('G7: Panel Style reads Floating when nothing is stored, even when Materialize refuses the select', sel.value === 'floating');
    reply = {ui_mode: 'popup'};
    page.initUiMode();
    ok('G7: Panel Style shows a stored Toolbar popup', sel.value === 'popup');
    sel.value = 'floating'; sel.fire('change');
    ok('G7: Panel Style writes the raw key on change', JSON.stringify(writes[0]) === JSON.stringify({ui_mode: 'floating'}), writes);
}
{
    const {ok, general} = G7;
    const removed = [];
    let rawRemoved = null, reloaded = 0;
    const {page} = general({}, {MephistoConfig: {remove: (k) => removed.push(k), BUDGET_MEMO_KEY: 'memo_key'},
        chrome: {storage: {local: {remove: (k, cb) => { rawRemoved = k; cb(); }}}}, location: {reload: () => reloaded++}});
    let kept = null;
    page.clearConfigValues = (keep) => { kept = keep; };
    page.onResetConfigValues();
    ok('G7: General Restore Defaults keeps the lichess token and the tablebase folder', JSON.stringify(kept) === JSON.stringify(['lichess_token', 'tb_path']), kept);
    ok('G7: ...clears the mix, thresholds, chips, hotkeys, macros, custom toggles and the budget memo',
       removed.length === 18 && removed.includes('humanize_top') && removed.includes('humanize_cp_blunder') && removed.includes('hotkey_custom') && removed.at(-1) === 'memo_key', removed);
    ok('G7: ...then removes the raw Panel Style key and reloads', rawRemoved === 'ui_mode' && reloaded === 1);
    let refreshed = 0;
    page.refreshHotkeys = () => refreshed++;
    page.pullConfigValues();
    ok('G7: General pullConfigValues also re-reads the hotkey editor', refreshed === 1);
}
(async () => {
    const {ok, el, general} = G7;
    const btn = el(), status = el();
    let answer = null, clip = null, lastError = null;
    const {page} = general({getElementById: (id) => ({copy_diag_btn: btn, copy_diag_status: status})[id] || null},
        {navigator: {clipboard: {writeText: async (t) => { if (clip === 'refuse') throw new Error('denied'); clip = t; }}},
         chrome: {runtime: {get lastError() { return lastError; }, sendMessage: (msg, cb) => { page._msg = msg; cb(answer); }}}});
    page.initCopyDiagnostics();
    answer = {report: 'a\nb\nc'};
    btn.fire('click'); await new Promise(r => setTimeout(r, 0));
    ok('G7: Copy Diagnostics asks the worker for the settings-page report and copies it, counting its lines',
       page._msg.diagnostics.site === 'settings page' && clip === 'a\nb\nc' && status.textContent === 'Copied - 3 lines. Paste it into your report.', status.textContent);
    answer = null; lastError = {message: 'gone'};
    btn.fire('click'); await new Promise(r => setTimeout(r, 0));
    ok('G7: Copy Diagnostics: no answer says why', status.textContent === 'Could not collect diagnostics: gone', status.textContent);
    lastError = null; answer = {error: 'busy'};
    btn.fire('click'); await new Promise(r => setTimeout(r, 0));
    const e2 = status.textContent;
    answer = {report: 'x'}; clip = 'refuse';
    btn.fire('click'); await new Promise(r => setTimeout(r, 0));
    ok('G7: Copy Diagnostics: a worker error and a refused clipboard are each reported',
       e2 === 'Could not collect diagnostics: busy' && status.textContent === 'Collected, but the clipboard refused: denied', [e2, status.textContent]);
})();
(async () => {
    const {ok, el, general} = G7;
    const els = {own_book_status: el(), own_book_remove: el()};
    let info = null;
    const {page} = general({getElementById: (id) => els[id] || null}, {MephistoBooks: {info: async () => { if (info === 'throw') throw new Error('x'); return info; }}});
    page.initOwnBook();
    await new Promise(r => setTimeout(r, 0));
    ok('G7: own book: no book says the online database is used, and hides Remove',
       els.own_book_status.textContent === 'No book loaded: Opening Book plays from the online database.' && els.own_book_remove.classList.contains('hidden'), els.own_book_status.textContent);
    info = {name: 'gm.bin', entries: 123456, bytes: 2e6};   // 2 MB decimal, not 1.9 (GENERALJS-VIS-16), through MephistoI18n.bytes
    page.initOwnBook();
    await new Promise(r => setTimeout(r, 0));
    ok('G7: own book: a loaded book names itself, its size and move count, and shows Remove',
       els.own_book_status.textContent === 'gm.bin: 123\'456 book moves (2.0\u00a0MB). Opening Book plays from this book under "Show + play" and "Play silently".'
       && !els.own_book_remove.classList.contains('hidden'), els.own_book_status.textContent);
    info = 'throw';
    page.initOwnBook();
    await new Promise(r => setTimeout(r, 0));
    ok('G7: own book: a store that cannot be read counts as no book', /^No book loaded/.test(els.own_book_status.textContent));
})();

// ---- G7: options.js, require.js, dragdrop.js ----
{
    const {ok} = G7;
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    const code = declSrc(osrc, 'paintRange');
    const c = vm.createContext({});
    vm.runInContext(code + '\nthis.paint = paintRange;', c);
    const r = (min, max, value) => { const props = {}; c.paint({min, max, value, style: {setProperty: (k, v) => { props[k] = v; }}}); return props['--fill']; };
    ok('G7: options paintRange sets --fill to the value\'s share of min..max', r('0', '200', '50') === '25%' && r('10', '20', '20') === '100%', [r('0', '200', '50')]);
    ok('G7: ...an empty min reads 0 and an empty max reads 100', r('', '', '30') === '30%');
    const theme = declSrc(osrc, 'applyTheme');
    const cls = {};
    let dark = true;
    const t = vm.createContext({document: {documentElement: {classList: {toggle: (k, on) => { cls[k] = on; }}}}, MephistoConfig: {themeIsDark: () => dark}});
    vm.runInContext(theme + '\nthis.apply = applyTheme;', t);
    t.apply(); const a = cls.dark; dark = false; t.apply();
    ok('G7: options applyTheme sets the dark class from MephistoConfig.themeIsDark', a === true && cls.dark === false);
}
(async () => {
    const {ok} = G7;
    const code = fs.readFileSync(ROOT + '/src/options/framework/require.js', 'utf8').replace(/^export\s+/gm, '');
    const made = [];
    const c = vm.createContext({Promise, Error, Object,
        document: {createElement: (t) => { const e = {tag: t, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }}; made.push(e); return e; }, body: {appendChild() {}}},
        fetch: async (url) => ({ok: true, text: async () => '<p>' + url + '</p>'})});
    vm.runInContext(code + '\nthis.require = require;', c);
    const css = await c.require('pages/about/about', 'css');
    ok('G7: require(path, "css") builds a page stylesheet link',
       css.tag === 'link' && css.id === 'pages/about/about-stylesheet' && css.rel === 'stylesheet' && css.href === 'pages/about/about.css' && css.className === 'page-stylesheet', css);
    const html = await c.require('pages/about/about', 'html');
    ok('G7: require(path, "html") fetches the page markup into a page-body div',
       html.tag === 'div' && html.id === 'pages/about/about-body' && html.className === 'page-body' && html.innerHTML === '<p>pages/about/about.html</p>', html);
    c.fetch = async () => ({ok: false, status: 404, text: async () => 'Not found'});
    const refused = await c.require('pages/about/about', 'html').then(() => null, e => e.message);
    ok('GAP-24 (3.1.347): an error answer is a failed load, not the page\'s content', /about\.html answered 404/.test(refused || ''), refused);
    ok('G7: require with an unknown type answers undefined', (await c.require('x', 'png')) === undefined);
    c.require('pages/x/x');
    const s = made.at(-1);
    ok('G7: require(path) inserts one async module script for the page',
       s.tag === 'script' && s.id === 'pages/x/x-script' && s.src === 'pages/x/x.js' && s.type === 'module' && s.className === 'page-script' && 'async' in s.attrs && 'defer' in s.attrs, s);
})();
{
    const {ok, el} = G7;
    const code = fs.readFileSync(ROOT + '/src/options/util/dragdrop.js', 'utf8').replace(/^export\s+/m, '');
    const c = vm.createContext({console: {warn() {}}});
    vm.runInContext(code + '\nthis.wire = wirePgnDrop;', c);
    let threw = null;
    try { c.wire(null, null, () => {}); } catch (e) { threw = e.message; }
    ok('G7: wirePgnDrop with no zone does nothing', threw === null, threw);
    const zone = el(), box = el();
    c.wire(zone, box, () => {});
    let prevented = 0;
    const ev = (types) => ({dataTransfer: {types}, preventDefault: () => prevented++});
    zone.handlers.dragover[0](ev(['text/plain']));
    ok('G7: a drag without files is left to the browser and lights nothing', prevented === 0 && !box.classList.contains('drop-ready'));
    zone.handlers.dragover[0](ev(['Files']));
    ok('G7: a file drag is accepted and lights the box', prevented === 1 && box.classList.contains('drop-ready'));
    zone.handlers.dragleave[0]({});
    ok('G7: leaving the zone puts the box back', !box.classList.contains('drop-ready'));
    let threw2 = null;
    const z2 = el();
    c.wire(z2, null, () => {});
    try { z2.handlers.dragover[0]({dataTransfer: null, preventDefault() {}}); z2.handlers.dragleave[0]({}); } catch (e) { threw2 = e.message; }
    ok('G7: no highlight element and no dataTransfer are both fine', threw2 === null, threw2);
}
// ==== END STALE BESTMOVE KEEPS THE NEW SEARCH LIVE ====
// ---- SIMP-NEST: no settings row sits inside another row (a row left unclosed swallows the next) ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const nested = (file) => {
        const html = fs.readFileSync(ROOT + file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
        const stack = [], bad = [];
        for (const m of html.matchAll(/<(\/?)div\b([^>]*)>/g)) {
            if (m[1]) { stack.pop(); continue; }
            const row = /class="[^"]*\bset-row\b/.test(m[2]);
            if (row && stack.some(Boolean)) bad.push((m[2].match(/id="([^"]+)"/) || [])[1] || html.slice(m.index, m.index + 60));
            stack.push(row);
        }
        return {bad, open: stack.length};
    };
    for (const f of ['/src/options/pages/settings/general/general.html', '/src/options/pages/settings/appearance/appearance.html']) {
        const r = nested(f);
        ok(`SIMP-NEST: ${f.split('/').pop()}: every row closes before the next opens, and every div closes`, r.bad.length === 0 && r.open === 0, r);
    }
}
// ---- SIMP-PAL: one Arrow Palette select (Default / Colour-blind safe / Custom); custom colours survive ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove() {}},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        return {pal: c.MephistoConfig.get('arrow_palette'), flag: c.MephistoConfig.get('__arrow_palette'), line1: c.MephistoConfig.get('arrow_color_line1'), CB: c.MephistoConfig.ARROW_COLORBLIND};
    };
    const cbAll = (CB) => Object.fromEntries(Object.entries(CB).map(([k, v]) => [k, JSON.stringify(v.toUpperCase())]));
    boot({}).then(async (fresh) => {
        const cb = await boot(cbAll(fresh.CB)), custom = await boot({arrow_color_line1: '"#123456"'}),
              chosen = await boot({arrow_color_line1: '"#123456"', arrow_palette: '"default"'}), blank = await boot({arrow_color_line1: '""'});
        ok('SIMP-PAL: once on load, a stored colour-blind set becomes that palette, any other stored colour Custom (kept), nothing stored stays Default',
           fresh.pal === null && fresh.flag === '1' && cb.pal === '"colorblind"' && custom.pal === '"custom"' && custom.line1 === '"#123456"'
           && chosen.pal === '"default"' && blank.pal === null, {fresh: fresh.pal, cb: cb.pal, custom, chosen: chosen.pal, blank: blank.pal});
    });
    const psrc = panelSource();
    const body = ['palette_color', 'user_color'].map(n => declSrc(psrc, n)).join('\n');
    const draw = (palette) => {
        const c = vm.createContext({HEX_COLOR_RE: /^#[0-9a-fA-F]{6}$/, MephistoConfig: {ARROW_COLORBLIND: {arrow_color_line1: '#0072b2'}},
            config: {arrow_palette: palette, arrow_color_line1: '#123456', arrow_color_threat: 'junk'}});
        vm.runInContext(body, c);
        return [vm.runInContext("user_color('arrow_color_line1', '#0a5bd3')", c), vm.runInContext("user_color('arrow_color_threat', '#bf0000')", c)];
    };
    const got = ['default', 'colorblind', 'custom', 'bogus'].map(draw);
    ok('SIMP-PAL: the panel draws the shipped colour under Default, the table under Colour-blind safe, the stored one only under Custom (junk falls back)',
       JSON.stringify(got) === JSON.stringify([['#0a5bd3', '#bf0000'], ['#0072b2', '#bf0000'], ['#123456', '#bf0000'], ['#0a5bd3', '#bf0000']]), got);
    ok('SIMP-PAL: the forced ramps follow the palette too, and an open panel picks a new palette up live',
       /const base = palette_color\(ours \? 'arrow_color_forced_ours' : 'arrow_color_forced_theirs'\);/.test(psrc)
       && /\.\.\.ARROW_COLOR_KEYS, 'arrow_palette',/.test(psrc) && /arrow_palette: choice\('arrow_palette', MephistoConfig\.ARROW_PALETTES \|\| \[\], 'default'\),/.test(psrc));
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const blk = ah.slice(ah.indexOf('<div id="arrow_custom_block"'), ah.indexOf('<div class="set-adv" data-adv="arrow_colours">'));
    ok('SIMP-PAL: one select row; the fifteen pickers sit in the Custom block; the Apply button is gone; Arrow Opacity is under Advanced',
       /<select name="arrow_palette" id="arrow_palette_select">\s*<option value="default"[^>]*>[^<]*<\/option>\s*<option value="colorblind"[^>]*>[^<]*<\/option>\s*<option value="custom"/.test(ah)
       && (blk.match(/type="color"/g) || []).length === 15 && !/arrow_colorblind|set\.apply/.test(ah + aj)
       && /<div class="set-adv-body" id="arrow_colours_adv" hidden>[\s\S]*id="arrow_opacity_range"/.test(ah));
    ok('SIMP-PAL: the page registers the palette and shows the block only under Custom',
       /registerFormElement\('arrow_palette', 'Arrow Palette:', 'select', 'default'\)/.test(aj)
       && /getElementById\('arrow_custom_block'\)\?\.classList\.toggle\('hidden', palette\.getValue\(\) !== 'custom'\)/.test(aj));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-PAL: label, tip and three options in all 14 locales; the button\'s strings are gone',
       locs.length === 14 && locs.every(l => ['set.arrow_palette', 'set.tip.arrow_palette', 'set.arrow_palette.default', 'set.arrow_palette.colorblind', 'set.arrow_palette.custom'].every(k => l[k])
           && !('set.arrow_colorblind' in l) && !('set.tip.arrow_colorblind' in l) && !('set.apply' in l)));
}
// ---- SIMP-DETAIL: one Panel Detail preset over the four display-only switches; any other mix reads Custom ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindViewSelect(viewId, elems, read, write, onShow) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const top = ['PANEL_DETAIL', 'panel_detail_of'].map(n => declSrc(gj, n)).join('\n');
    const a = gj.indexOf('        const detail = [computer_evaluation'), wiring = a < 0 ? '' : gj.slice(a, gj.indexOf('\n', gj.indexOf("PANEL_DETAIL[v][i]); }); });", a)) + 1);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, picks = []) => {
        const [computer_evaluation, material_balance, square_heatmap, move_reason] = st.map(fe);
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: () => sel}, computer_evaluation, material_balance, square_heatmap, move_reason});
        vm.runInContext(`${top}\nconst page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, ...[computer_evaluation, material_balance, square_heatmap, move_reason].map(e => e.v)];
        const out = [snap()];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push(snap()); }
        return out;
    };
    const T = true, F = false;
    const shown = [[T, F, F, F], [T, T, F, F], [T, T, T, T], [F, F, F, F], [T, F, T, F]].map(s => run(s)[0][0]);
    ok('SIMP-DETAIL: the select shows the preset the four stored switches make, Custom for any other mix (the defaults read Minimal)',
       shown.join() === 'minimal,standard,full,custom,custom', shown);
    const st = run([F, F, T, F], ['full', 'standard', 'minimal', 'custom']);
    ok('SIMP-DETAIL: picking a preset writes the four switches; Custom writes nothing',
       JSON.stringify(st) === JSON.stringify([['custom', F, F, T, F], ['full', T, T, T, T], ['standard', T, T, F, F], ['minimal', T, F, F, F], ['minimal', T, F, F, F]]), st);
    const sec = (id) => { const k = gh.indexOf(`<section id="${id}"`); return k < 0 ? '' : gh.slice(k, gh.indexOf('</section>', k)); };
    const panel = sec('panel'), adv = panel.slice(panel.indexOf('<div class="set-adv"'));
    ok('SIMP-DETAIL: the select row sits in the Panel section with a disabled Custom option; the four switches sit under its Advanced block',
       /<div class="set-row" id="panel_detail_row">[\s\S]*?<select id="panel_detail_view">[\s\S]*?<option value="custom" data-i18n="set\.panel_detail\.custom" disabled>/.test(panel)
       && ['computer_evaluation', 'material_balance', 'square_heatmap', 'move_reason'].every(k => adv.includes(`id="${k}_checkbox"`) && (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-DETAIL: label, tip and four options in all 14 locales',
       locs.length === 14 && locs.every(l => ['set.panel_detail', 'set.tip.panel_detail', 'set.panel_detail.minimal', 'set.panel_detail.standard', 'set.panel_detail.full', 'set.panel_detail.custom'].every(k => l[k])));
}
// ---- SIMP-THREAT: one Threat select over threat_analysis + threat_human ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gj.indexOf('    bindPairSelect(viewId, a, b, values) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', gj.indexOf('    bindViewSelect(viewId', i)) + 7).replace('\n    }\n', '\n    },\n');
    const a = gj.indexOf("        this.bindPairSelect('threat_view',"), wiring = a < 0 ? '' : gj.slice(a, gj.indexOf('});\n', a) + 4);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, picks = []) => {
        const threat_analysis = fe(st[0]), threat_human = fe(st[1]);
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: () => sel}, threat_analysis, threat_human});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, threat_analysis.v, threat_human.v];
        const out = [snap()];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push(snap()); }
        return out;
    };
    const T = true, F = false;
    const shown = [[F, F], [T, F], [T, T], [F, T]].map(s => run(s)[0][0]);
    ok('SIMP-THREAT: the select shows Off / Threat arrow / Arrow + human reply; a stored reply without the threat (inert in the panel) reads Off',
       shown.join() === 'off,arrow,human,off', shown);
    const st = run([F, T], ['human', 'arrow', 'off']);
    ok('SIMP-THREAT: picking writes both switches; Off clears both',
       JSON.stringify(st) === JSON.stringify([['off', F, T], ['human', T, T], ['arrow', T, F], ['off', F, F]]), st);
    ok('SIMP-THREAT: one row holds both hidden switches (named for the custom-hotkey picker) and the select; the old rows are gone',
       /<div class="set-row" id="threat_row">[\s\S]*?<input id="threat_analysis_checkbox" type="checkbox" hidden title="Show Threat Analysis" data-i18n-title="set\.show_threat_analysis">\s*<input id="threat_human_checkbox" type="checkbox" hidden title="Human Reply \(Maia\)" data-i18n-title="set\.threat_human">\s*<select id="threat_view">/.test(gh)
       && ['threat_analysis', 'threat_human'].every(k => (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-THREAT: label, tip and two options in all 14 locales; the two per-row tips are gone',
       locs.length === 14 && locs.every(l => ['set.threat_view', 'set.tip.threat_view', 'set.threat_view.arrow', 'set.threat_view.human'].every(k => l[k])
           && !('set.tip.threat_analysis' in l) && !('set.tip.threat_human' in l)));
}
// ---- SIMP-NET: Playing with a Net is one Off / Quiet / Live select; the fallback count is fixed at 3 ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const psrc = panelSource();
    const i = gj.indexOf('    bindViewSelect(viewId, elems, read, write, onShow) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', i) + 7);
    const a = gj.indexOf("        this.bindViewSelect('safety_net_view',"), wiring = a < 0 ? '' : gj.slice(a, gj.indexOf("v === 'off'));\n", a) + 15);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, picks = []) => {
        const safety_net = fe(st[0]), safety_net_mode = fe(st[1]);
        let dropHidden = null;
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: (id) => id === 'safety_net_view' ? sel : {classList: {toggle: (cl, on) => { dropHidden = on; }}}}, safety_net, safety_net_mode});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, safety_net.v, safety_net_mode.v, dropHidden];
        const out = [snap()];
        for (const p of picks) { sel.value = p; sel.ev.change(); out.push(snap()); }
        return out;
    };
    const T = true, F = false;
    const shown = [[F, 'quiet'], [F, 'live'], [T, 'quiet'], [T, 'live'], [T, 'junk']].map(s => run(s)[0][0]);
    ok('SIMP-NET: the select shows Off while the net is off (whatever the mode), else the mode', shown.join() === 'off,off,quiet,live,quiet', shown);
    const st = run([F, 'live'], ['quiet', 'live', 'off', 'live']);
    ok('SIMP-NET: picking writes the switch and the mode; Off keeps the mode; the tolerance row shows only while it is on',
       JSON.stringify(st) === JSON.stringify([['off', F, 'live', T], ['quiet', T, 'quiet', F], ['live', T, 'live', F], ['off', F, 'live', T], ['live', T, 'live', F]]), st);
    ok('SIMP-NET: one row holds the hidden switch, a hidden browser-default mode select and the view; the tolerance row sits under Panel Advanced',
       /<div class="set-row" id="safety_net_row">[\s\S]*?<input id="safety_net_checkbox" type="checkbox" hidden title="Playing with a Net" data-i18n-title="set\.safety_net">\s*<select name="safety_net_mode" id="safety_net_mode_select" class="browser-default hidden" hidden>[\s\S]*?<select id="safety_net_view">/.test(gh)
       && /<div class="set-adv-body" id="panel_adv" hidden>[\s\S]*<div class="set-row" id="safety_net_drop_row">[\s\S]*<\/section>\s*<section id="autoplay"/.test(gh) && !/safety_net_mode_row/.test(gh + gj));
    const all = gj + gh + psrc + fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    ok('SIMP-NET: Warn When At Most is no setting any more; quiet mode falls back on SAFETY_NET_MAX = 3',
       !/safety_net_max/.test(all) && /const SAFETY_NET_MAX = 3;/.test(psrc) && /const critical = SAFETY_NET_MAX;/.test(psrc));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-NET: one tip in all 14 locales; the mode and fallback rows\' strings are gone',
       locs.length === 14 && locs.every(l => l['set.tip.safety_net_view'] && l['set.net_quiet'] && l['set.net_live']
           && ['set.tip.safety_net', 'set.tip.safety_net_mode', 'set.safety_net_mode', 'set.safety_net_max', 'set.tip.safety_net_max'].every(k => !(k in l))));
}
// ---- SIMP-BOOK: one Opening Book select over explorer + book_play; the database row only while one is on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const i = gj.indexOf('    bindPairSelect(viewId, a, b, values) {'), body = i < 0 ? '' : gj.slice(i, gj.indexOf('\n    }\n', gj.indexOf('    bindViewSelect(viewId', i)) + 7).replace('\n    }\n', '\n    },\n');
    const a = gj.indexOf("        this.bindPairSelect('opening_book_view',"), wiring = a < 0 ? '' : ['$', 'hideRow', 'follow'].map(n => declSrc(gj, n)).join('\n') + '\n' + gj.slice(a, gj.indexOf('\n', gj.indexOf('        follow([explorer, book_play]', a)) + 1);
    const fe = (v) => { const ls = []; const o = {missing: false, v, getValue: () => o.v, setValue: (x) => { o.v = x; ls.forEach(f => f()); }, registerChangeListener: (f) => ls.push(f)}; return o; };
    const run = (st, steps = []) => {
        const explorer = fe(st[0]), book_play = fe(st[1]);
        let dbHidden = null;
        const sel = {value: '', ev: {}, parentElement: null, selectedOptions: [], addEventListener(t, f) { this.ev[t] = f; }};
        const c = vm.createContext({document: {getElementById: (id) => id === 'opening_book_view' ? sel : {classList: {toggle: (cl, on) => { dbHidden = on; }}}}, explorer, book_play});
        vm.runInContext(`const page = {${body}}; (function () { ${wiring} }).call(page);`, c);
        const snap = () => [sel.value, explorer.v, book_play.v, dbHidden];
        const out = [snap()];
        for (const p of steps) {
            if (p.startsWith('panel:')) { const [k, v] = p.slice(6).split('='); (k === 'explorer' ? explorer : book_play).setValue(v === 'true'); }
            else { sel.value = p; sel.ev.change(); }
            out.push(snap());
        }
        return out;
    };
    const T = true, F = false;
    const shown = [[F, F], [T, F], [T, T], [F, T]].map(s => run(s)[0][0]);
    ok('SIMP-BOOK: every stored pair has its option: Off, Show, Show + play, Play silently', shown.join() === 'off,show,both,play', shown);
    const st = run([F, F], ['both', 'play', 'panel:explorer=true', 'panel:book_play=false', 'off']);
    ok('SIMP-BOOK: picking writes both switches; a boolean written beside it (the panel\'s quick toggles) moves the select; the database row shows only while one is on',
       JSON.stringify(st) === JSON.stringify([['off', F, F, T], ['both', T, T, F], ['play', F, T, F], ['both', T, T, F], ['show', T, F, F], ['off', F, F, T]]), st);
    ok('SIMP-BOOK: one row holds both hidden switches (named for the custom-hotkey picker) and the select; the database row has its id; the panel keeps its two quick toggles',
       /<div class="set-row" id="opening_book_row">[\s\S]*?<input id="explorer_checkbox" type="checkbox" hidden title="Explorer" data-i18n-title="set\.opening_explorer">\s*<input id="book_play_checkbox" type="checkbox" hidden title="Book Moves" data-i18n-title="set\.play_book_moves">\s*<select id="opening_book_view">/.test(gh)
       && ['explorer', 'book_play'].every(k => (gh.match(new RegExp(`id="${k}_checkbox"`, 'g')) || []).length === 1)
       && /<div class="set-row" id="explorer_db_row">/.test(gh) && /id="qs_explorer"/.test(ph) && /id="qs_book"/.test(ph));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-BOOK: label, tip and three options in all 14 locales; the two per-row tips are gone (the panel keeps its own)',
       locs.length === 14 && locs.every(l => ['set.opening_book', 'set.tip.opening_book', 'set.opening_book.show', 'set.opening_book.both', 'set.opening_book.play', 'panel.tip.show_how_humans_actually_played', 'panel.tip.play_the_opening_from_the'].every(k => l[k])
           && !('set.tip.show_how_humans_actually_played' in l) && !('set.tip.play_the_opening_from_the' in l)));
}
// ---- SIMP-FIGHTER: Play For The Win is the Fighter playstyle, with a fixed 30cp ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored) => {
        const removed = [];
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove(k) { removed.push(k); }},
                                                       onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        const g = (k) => c.MephistoConfig.get(k);
        return {style: g('playstyle'), contempt: g('contempt'), cp: g('contempt_cp'), hk: g('hotkey_custom'), flag: g('__contempt_fighter'), removed: removed.sort().join()};
    };
    const hk = JSON.stringify([{setting: 'contempt', label: 'Play For The Win', def: false}, {setting: 'autoplay', label: 'Autoplay', def: false}]);
    Promise.all([
        boot({contempt: 'true', contempt_cp: '50'}), boot({contempt: 'true', playstyle: '"balanced"'}), boot({contempt: 'true', playstyle: '"attacking"'}),
        boot({contempt: 'false', playstyle: '"quiet"', hotkey_custom: hk}), boot({}), boot({contempt: 'true', __contempt_fighter: '1'}),
    ]).then(([on, onBal, onOther, off, fresh, done]) => {
        ok('SIMP-FIGHTER: the switch on with Balanced or no style becomes Fighter; both old keys are dropped',
           on.style === '"fighter"' && onBal.style === '"fighter"' && on.contempt === null && on.cp === null && on.removed === 'contempt,contempt_cp' && on.flag === '1',
           {on, onBal});
        ok('SIMP-FIGHTER: on beside another style, that style stays and contempt is dropped',
           onOther.style === '"attacking"' && onOther.contempt === null, onOther);
        ok('SIMP-FIGHTER: off leaves the style alone, and a custom hotkey on the switch is unassigned (the other slot kept)',
           off.style === '"quiet"' && JSON.stringify(JSON.parse(off.hk)) === JSON.stringify([{setting: ''}, {setting: 'autoplay', label: 'Autoplay', def: false}]), off);
        ok('SIMP-FIGHTER: a fresh install writes no style, and the migration runs once',
           fresh.style === null && fresh.flag === '1' && done.style === null && done.contempt === 'true', {fresh, done});
    }).catch(e => { fails++; console.log('FAIL SIMP-FIGHTER migration threw: ' + (e && e.stack || e)); });
    const psrc = panelSource();
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    ok('SIMP-FIGHTER: the panel reads no contempt keys; contempt_pick runs on Fighter alone with a fixed 30; the other styles\' picker stands down for it',
       !/config\.contempt|MephistoConfig\.get\('contempt|'contempt_cp'|'contempt',/.test(psrc)
       && /function contempt_pick\(best\) \{\n(    \/\/.*\n)*    if \(config\.playstyle !== 'fighter' \|\| !best \|\| !playstyle_applies\(\)\) return best;\n    const margin = CONTEMPT_CP;/.test(psrc)
       && /\nconst CONTEMPT_CP = 30;\n/.test(psrc) && /'ultra', 'fighter'\];/.test(psrc)
       && /if \(!style \|\| style === 'balanced' \|\| style === 'fighter'\) return best;/.test(psrc));
    ok('SIMP-FIGHTER: PGN modes and the diagnostics report still name it',
       (psrc.match(/\.concat\(config\.playstyle === 'fighter' \? \['fighter'\] : \[\]\)/g) || []).length === 2);
    ok('SIMP-FIGHTER: both style selects offer Fighter; the settings page has no contempt row or registration',
       [gh, ph].every(h => /<option data-i18n="set\.style_fighter" value="fighter">Fighter<\/option>/.test(h)) && !/contempt/.test(gh + gj));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-FIGHTER: the style name in all 14 locales, the tooltip describes it, the four contempt strings are gone',
       locs.length === 14 && locs.every(l => l['set.style_fighter'] && /30/.test(l['set.tip.playstyle']) && !Object.keys(l).some(k => /contempt/.test(k))));
}
// ---- SIMP-TBSHOW: Tablebase Display lives in the panel alone, which covers everything the settings row did ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ph = fs.readFileSync(ROOT + '/src/popup/popup.html', 'utf8');
    const pj = panelSource();
    ok('SIMP-TBSHOW: the settings page has no Tablebase Display row or registration',
       !/tb_show|tablebase_show/.test(gh) && !/registerFormElement\('tablebase_show'/.test(gj));
    const opts = (h, id) => [...(h.slice(h.indexOf(`<select id="${id}"`), h.indexOf('</select>', h.indexOf(`<select id="${id}"`))).matchAll(/value="([a-z]+)"/g))].map(m => m[1]).join();
    ok('SIMP-TBSHOW: the panel select offers the same three choices, writes tablebase_show, shows while the tablebase is on, and follows a change made elsewhere',
       opts(ph, 'qs_tb_show') === 'both,tablebase,engine'
       && /config\.tablebase_show = v;\n\s+save_setting\('tablebase_show', v\);/.test(pj)
       && /row\.style\.display = config\.tablebase \? '' : 'none';/.test(pj)
       && /\['qs_tb_show', tb_show\(\)\]/.test(pj) && /'playstyle', 'tablebase_show',/.test(pj));
}
// ---- SIMP-BEYOND-ADV: the token, own book, local tablebases and host path rows sit under Beyond's Advanced ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const sec = gh.slice(gh.indexOf('<section id="beyond"'), gh.indexOf('</section>', gh.indexOf('<section id="beyond"')));
    const adv = sec.slice(sec.indexOf('<div class="set-adv-body" id="beyond_adv" hidden>'));
    const ids = ['lichess_token_input', 'own_book_load', 'own_book_status', 'tb_choose', 'tb_path_status', 'tb_path_input'];
    ok('SIMP-BEYOND-ADV: each of them is inside the Advanced body, once, and each status line follows its own row',
       ids.every(id => adv.includes(`id="${id}"`) && (gh.match(new RegExp(`id="${id}"`, 'g')) || []).length === 1)
       && adv.indexOf('id="own_book_load"') < adv.indexOf('id="own_book_status"') && adv.indexOf('id="own_book_status"') < adv.indexOf('id="tb_choose"')
       && adv.indexOf('id="tb_choose"') < adv.indexOf('id="tb_path_status"') && adv.indexOf('id="tb_path_status"') < adv.indexOf('id="tb_path_input"'),
       ids.filter(id => !adv.includes(`id="${id}"`)));
    ok('SIMP-BEYOND-ADV: the Tablebase switch itself stays in view', sec.indexOf('id="tablebase_checkbox"') < sec.indexOf('id="beyond_adv"'));
}
// ---- SIMP-THEME: Dark Mode is a Light / Dark / System select; System follows prefers-color-scheme live ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    const boot = async (stored, osDark = false) => {
        const removed = [];
        const c = vm.createContext({console, location: {protocol: 'https:'}, matchMedia: (q) => ({matches: q === '(prefers-color-scheme: dark)' && osDark}),
            chrome: {storage: {local: {get: async () => ({...stored}), set() {}, remove(k) { removed.push(k); }}, onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        const M = c.MephistoConfig;
        return {theme: M.get('theme'), read: M.theme(), dark: M.themeIsDark(), dm: M.get('dark_mode'), hk: M.get('hotkey_custom'), removed: removed.join(), M};
    };
    const hk = JSON.stringify([{setting: 'autoplay', label: 'Autoplay', def: false}, {setting: 'dark_mode', label: 'Dark Mode', def: false}]);
    Promise.all([
        boot({dark_mode: 'true', hotkey_custom: hk}), boot({dark_mode: 'false'}), boot({autoplay: 'true'}), boot({theme: '"system"'}, true),
        boot({theme: '"system"'}, false), boot({theme: '"bogus"', __theme: '1'}, true), boot({dark_mode: 'true', __theme: '1'}),
    ]).then(([dk, lt, old, sysDark, sysLight, bogus, premig]) => {
        ok('SIMP-THEME: once on load, dark_mode true is Dark, false or nothing stored is Light; the old key goes and a custom hotkey on it is unassigned',
           dk.theme === '"dark"' && dk.dark && dk.dm === null && dk.removed === 'dark_mode'
           && JSON.stringify(JSON.parse(dk.hk)) === JSON.stringify([{setting: 'autoplay', label: 'Autoplay', def: false}, {setting: ''}])
           && lt.theme === '"light"' && !lt.dark && old.theme === '"light"', {dk, lt: lt.theme, old: old.theme});
        ok('SIMP-THEME: a theme already stored (a fresh install\'s System) is kept, and System follows prefers-color-scheme',
           sysDark.theme === '"system"' && sysDark.dark === true && sysLight.dark === false, [sysDark.dark, sysLight.dark]);
        ok('SIMP-THEME: a corrupt value reads as System; before the migration a stored dark_mode still reads Dark',
           bogus.read === 'system' && bogus.dark === true && premig.read === 'dark', [bogus.read, premig.read]);
    }).catch(e => { fails++; console.log('FAIL SIMP-THEME migration threw: ' + (e && e.stack || e)); });
    const oj = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    const pj = panelSource();
    const bg = fs.readFileSync(ROOT + '/src/scripts/background-script.js', 'utf8');
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    ok('SIMP-THEME: the options pages (settings, review, analysis) apply it and re-apply on a system change',
       /document\.documentElement\.classList\.toggle\('dark', MephistoConfig\.themeIsDark\(\)\);/.test(oj)
       && /matchMedia\('\(prefers-color-scheme: dark\)'\)\.addEventListener\('change', applyTheme\)/.test(oj) && !/dark_mode/.test(oj));
    // the panel: apply_theme follows config.theme, and the one listener re-applies on a system change
    const fn = (name) => declSrc(pj, name) + '\n';
    let listener = null; const cls = {on: null};
    const c = vm.createContext({config: {theme: 'system'}, osDark: false, IS_CONTENT_SCRIPT: true,
        MephistoConfig: {themeIsDark: (t) => t === 'dark' || (t === 'system' && c.osDark)},
        panel_body: () => ({classList: {toggle: (k, on) => { if (k === 'mephisto-dark') cls.on = on; }}}),
        matchMedia: () => ({addEventListener: (t, f) => { listener = f; }})});
    vm.runInContext('let theme_mq = null;\n' + fn('apply_theme') + fn('watch_system_theme') + 'apply_theme(); watch_system_theme(); watch_system_theme();', c);
    const before = cls.on; c.osDark = true; listener && listener(); const after = cls.on;
    c.config.theme = 'light'; listener && listener();
    ok('SIMP-THEME: the panel follows System live without a rebuild, wires one listener, and a fixed theme ignores the system',
       before === false && after === true && cls.on === false && typeof listener === 'function', [before, after, cls.on]);
    ok('SIMP-THEME: the panel reads theme at boot, rebuilds on a theme change, and no longer reads dark_mode',
       /theme: MephistoConfig\.theme\(\),/.test(pj) && /\['pieces', 'board', 'coordinates', 'theme'\]\.some/.test(pj) && !/dark_mode/.test(pj));
    ok('SIMP-THEME: a fresh install is written System; the Appearance page has the three-way select and no Dark Mode toggle',
       /if \(details\.reason !== 'install'\) return;[\s\S]{0,400}chrome\.storage\.local\.set\(\{theme: '"system"'\}\)/.test(bg)
       && /<select name="theme" id="theme_select">\s*<option value="light"[^>]*>Light<\/option>\s*<option value="dark"[^>]*>Dark<\/option>\s*<option value="system"[^>]*>System<\/option>/.test(ah)
       && /registerFormElement\('theme', 'Theme:', 'select', 'system'\)/.test(aj) && !/dark_mode/.test(ah + aj));
    const locs = fs.readdirSync(ROOT + '/src/i18n/locales').map(f => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8')));
    ok('SIMP-THEME: label, tip and three options in all 14 locales; the Dark Mode strings are gone',
       locs.length === 14 && locs.every(l => ['set.theme', 'set.tip.theme', 'set.theme.light', 'set.theme.dark', 'set.theme.system'].every(k => l[k]) && !('set.dark_mode' in l) && !('set.tip.dark_mode' in l)));
}
// ---- REVIEW-NEWGAME: every review game starts its engines clean, so a batch game reads as it does alone ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ej = fs.readFileSync(ROOT + '/src/options/util/engines.js', 'utf8');
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8');
    const sent = [];
    const c = vm.createContext({console, setTimeout, clearTimeout, chrome: {runtime: {sendMessage: (m) => { sent.push(m.line); }}}});
    vm.runInContext(['WasmEngine', 'NATIVE_DEPTH_CAP_MS', 'NATIVE_INFINITE_MS', 'NATIVE_VARIANT_ENGINES'].map(n => declSrc(ej, n)).join('\n') + ';this.E = new WasmEngine("sf", {}, "r1");', c);
    const done = vm.runInContext('E.newGame().then(() => "resolved")', c);
    const before = sent.slice();
    c.E.onMessage({fromOffscreen: true, clientId: c.E.clientId, kind: 'line', line: 'readyok'});   // the id carries a per-page tag (ENGINES-2)
    done.then((v) => {
        ok('REVIEW-NEWGAME: newGame sends ucinewgame then isready, and resolves on readyok', JSON.stringify(before) === '["ucinewgame","isready"]' && v === 'resolved', [before, v]);
    }).catch(e => { fails++; console.log('FAIL REVIEW-NEWGAME threw: ' + e); });
    const i = rj.indexOf('async function runReview(game, rig, onProgress) {'), j = rj.indexOf('const enginePass = (async () => {', i);
    ok('REVIEW-NEWGAME: runReview resets the whole pool and the human model before the first search of each game',
       i > 0 && j > i && /await Promise\.all\(\[\.\.\.pool, rig\.human\]\.filter\(e => e && e\.newGame\)\.map\(e => e\.newGame\(\)\)\);/.test(rj.slice(i, j))
       && /class NativeEngine \{[\s\S]*async newGame\(\) \{\}/.test(ej));
    // ...and EVERY POSITION starts clean too: with several engines, which positions an engine had
    // searched before (its hash) depended on timing, so a depth review graded differently run to run
    const k = rj.indexOf('const worker = async (e) => {', j), m = rj.indexOf('searched++;', k);
    ok('REVIEW-NEWGAME: the review search resets the engine before each position (reproducible with several engines)',
       k > 0 && m > k && /try \{ if \(e\.newGame\) await e\.newGame\(\); r = await e\.analyse\(p\.efen \|\| p\.fen, p\.turn\); \}/.test(rj.slice(k, m)));
}
// ---- BUDGET-FIT: the Search Budget block stays inside its 356px and never runs over its label ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    // measured in the rig: Materialize's fixed 250/180px select input made the block 374-444px and it
    // covered the label at 800px; with these the block is 330px at 700-1440px in en, de and ru
    ok('BUDGET-FIT: the unit select shrinks to what the stepper leaves',
       /#search_budget_row \.set-ctl > \.select-wrapper \{ flex: 1 1 0; min-width: 0; \}/.test(css)
       && /#search_budget_row \.set-ctl > \.select-wrapper input\.select-dropdown \{ width: 100%; box-sizing: border-box; \}/.test(css)
       && /#search_budget_row \.set-ctl > \.set-step \{ flex: 0 0 auto; \}/.test(css));
    ok('BUDGET-FIT: the row wraps the block under the label rather than squashing the label',
       /#search_budget_row \{ flex-wrap: wrap;/.test(css) && /#search_budget_row > \.set-ctl \{ margin-inline-start: auto; \}/.test(css));
    // OPT-SELECT-FIT (round 4 locale audit): 330px clipped fr "Temps de recherche (ms)" by 19 px and es by 23;
    // 356 fits both (measured at 1500 and 1000 px). Any other over-long select label ends in an ellipsis.
    const basis = +((css.match(/\.set-ctl\.set-budget[^{]*\{ flex-basis: (\d+)px; \}/) || [])[1] || 0);
    ok('...the block is wide enough for the fr and es unit labels (356px or more)', basis >= 356, basis);
    const sel = (css.match(/\.set-ctl \.select-wrapper input\.select-dropdown \{[^}]*\}/) || [''])[0];
    ok('...an option select\'s over-long label ends in an ellipsis', /text-overflow: ellipsis;/.test(sel));
    const fr = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/fr.json', 'utf8'))['set.floating_panel_over_the_board'];
    ok('...the French panel placement fits its 250px select (was 12 px over)', [...fr].length <= 36, fr);
}
// Audit 3.1.343 VIS-FORMATS-4: the puzzle database counts are grouped like the panel's NPS readout
// (3'456'789), never by the browser locale (3,456,789 on en-US). Runs the REAL initPuzzleDb and groupDigits.
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = gj.indexOf('    initPuzzleDb() {'), b = gj.indexOf('\n    }\n', a);
    if (a < 0 || b < 0) { ok('VIS-FORMATS-4 (3.1.343): initPuzzleDb slices out of general.js', false); return; }
    const el = (id) => { const h = {}; return {id, disabled: false, textContent: '', value: '', files: [],
        addEventListener: (t, f) => { h[t] = f; }, fire: (t) => h[t](), click() {}}; };
    const els = {};
    for (const id of ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn', 'puzzle_db_file', 'puzzle_db_status']) els[id] = el(id);
    const lines = [];   // every line the status showed, in order
    let shown = '';
    Object.defineProperty(els.puzzle_db_status, 'textContent', {get: () => shown, set: (v) => { shown = v; lines.push(v); }});
    const c = vm.createContext({console, Date, puzzleImport: {running: false, line: ''}, document: {getElementById: (id) => els[id] || null},
        MephistoI18n: {errText: (k) => k, t: (k, d, v) => String(d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m),
            num: (x, d) => Number(x).toFixed(d)},   // the minutes in the progress line
        PuzzleDB: {count: async (site) => site ? 1500000 : {li: 3456789, cc: 1234}, clear: async () => {},
                   importCsv: async (f, progress) => { progress({rows: 5678, kept: 1234}); return {rows: 2000000, kept: 1500000, site: 'li'}; }}});
    try {
        vm.runInContext(declSrc(gj, 'groupDigits'), c);
        const init = vm.runInContext('(function ' + gj.slice(a + 4, b + 6) + ')', c);
        init.call({});
        await new Promise((r) => setImmediate(r));
        const idle = els.puzzle_db_status.textContent;
        els.puzzle_db_file.files = [{name: 'lichess_db_puzzle.csv'}];
        await els.puzzle_db_file.fire('change');
        const done = lines.find(l => /^Done/.test(l)) || '';
        ok('VIS-FORMATS-4 (3.1.343): the loaded counts read 3\'456\'789 Lichess and 1\'234 Chess.com', idle.startsWith("3'456'789 Lichess · 1'234 Chess.com"), idle);
        ok('VIS-FORMATS-4 (3.1.343): the import progress and summary use the same grouping',
           lines.some(l => l.includes("1'234 positions from 5'678 puzzles")) && done.includes("1'500'000") && done.includes("2'000'000") && !/\d,\d{3}/.test(lines.join() + done), [lines, done]);
    } catch (e) { fails++; console.log('FAIL VIS-FORMATS-4 (3.1.343) threw: ' + (e && e.stack || e)); }
})();

{
    // VIS-FORMATS-9: a live decimal follows the UI language's separator, as the locale's own text does
    // (de.json writes '0,5 s'), and a byte count carries that language's unit (ru МБ, fr Mo). Keyed on the
    // UI language: a German page showed '65.1%' and 'Speicher: 1.25 GB' beside tooltips saying '0,5'.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const c = vm.createContext({}); c.self = c;
    vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    const I = c.MephistoI18n, en = loc('en');
    I.setFallback(en);
    const as = (l, f) => { I.setStrings(l, l === 'en' ? en : loc(l)); return f(); };
    const got = {};
    for (const l of ['en', 'de', 'fr', 'ru', 'ja']) got[l] = as(l, () => [I.num(45.25 + 0.05, 1), I.bytes(1.25e9), I.bytes(1.5e6), I.bytes(2e3)]);
    ok('VIS-FORMATS-9: English and Japanese keep the decimal point and the SI unit',
       got.en.join('|') === '45.3|1.25 GB|1.5 MB|2 KB' && got.ja.join('|') === '45.3|1.25 GB|1.5 MB|2 KB', [got.en, got.ja]);
    ok('...German writes the comma its own text uses', got.de.join('|') === '45,3|1,25 GB|1,5 MB|2 KB', got.de);
    ok('...French and Russian get the comma and their own unit', got.fr.join('|') === '45,3|1,25 Go|1,5 Mo|2 Ko'
       && got.ru.join('|') === '45,3|1,25 ГБ|1,5 МБ|2 КБ', [got.fr, got.ru]);
    // the panel's WDL line, run with the real i18n in German
    const pj = panelSource();
    const el = {style: {}, textContent: ''};
    const p = vm.createContext({MephistoI18n: I, PANEL_ROOT: {getElementById: () => el}, board: {orientation: () => 'white'}});
    vm.runInContext(declSrc(pj, 'i18n') + '\n' + declSrc(pj, 'fmt_num') + '\n' + declSrc(pj, 'render_wdl'), p);
    as('de', () => p.render_wdl({wdl: [453, 320, 227]}));
    ok('...the panel WDL line in German reads "Weiß 45,3%"', el.textContent === 'Weiß 45,3% | Remis 32,0% | Schwarz 22,7%', el.textContent);
    // the Settings storage line and the Analysis percentages go through the same helpers
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/analysis/analysis.js', 'utf8');
    ok('...the Settings storage line formats with MephistoI18n.bytes', /const fmt = \(b\) => MephistoI18n\.bytes\(b\)/.test(gj) && !/toFixed\(2\)\} GB/.test(gj));
    // the panel's console diagnostics stay in English with the point; only what the user reads is checked
    const pl = pj.split('\n');
    const shown = pl.filter((l, i) => /toFixed\(1\)\}%/.test(l) && !pl.slice(Math.max(0, i - 3), i + 1).some(x => /console\.log\(/.test(x)));
    ok('...no Analysis or panel percentage is a bare toFixed', !/toFixed\(1\)\}%/.test(aj) && shown.length === 0, shown);
}

{
    // SHOT-GEN-DARK-24: one name per concept in a locale. de called the puzzle database Taktik-Datenbank,
    // Aufgabendatenbank and Chess.com-Rätseldatenbank in one block, and mixed Rating with Wertung; ja mixed
    // 問題 with パズル; en had sentence-case labels and buttons among Title Case ones.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de'), ja = loc('ja'), en = loc('en');
    const hits = (j, re) => Object.keys(j).filter(k => re.test(j[k]));
    ok('SHOT-GEN-DARK-24: de names the puzzle database Taktik-Datenbank only', hits(de, /Aufgabendatenbank|Rätseldatenbank|Puzzle-Datenbank/).length === 0
       && de['set.puzzle_database'] === de['panel.puzzle_db_label'], hits(de, /Aufgabendatenbank|Rätseldatenbank|Puzzle-Datenbank/));
    ok('...de says Wertung, never Rating', hits(de, /Rating/).length === 0, hits(de, /Rating/));
    ok('...ja says パズル, never 問題', hits(ja, /問題/).length === 0, hits(ja, /問題/));
    const keys = ['set.puzzle_solution_source', 'set.remove', 'set.puzzle_remove_one', 'set.reset_hotkeys_to_defaults', 'set.puzzle_database', 'set.load_puzzle_database'];
    const small = /^(a|an|the|and|or|to|of|in|on|for|with)$/;
    const lower = keys.filter(k => en[k].split(' ').slice(1).some(w => !small.test(w) && w[0] !== w[0].toUpperCase()));
    ok('...en Puzzles and Hotkeys labels and buttons are Title Case', lower.length === 0, lower);
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('...and the markup\'s English matches', /Solution Source <i/.test(gh) && />Remove All<\/button>/.test(gh) && />Remove One Database</.test(gh) && />Reset Hotkeys to Defaults<\/button>/.test(gh));
}

{
    // VIS-I18N-17: the panel toggle is translated (Humanisieren, Humaniser, Очеловечить...), so every other
    // string names the feature the same way; 8 locales kept the English "Humanize" in 15 Settings strings,
    // and ru/ja/ko/hi in the Humanize model tip.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales/', left = [];
    for (const f of fs.readdirSync(dir)) {
        if (f === 'en.json') continue;
        const j = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        for (const k in j) if (/Humanize/.test(j[k])) left.push(f + ' ' + k);
    }
    ok('VIS-I18N-17: no translated locale names the feature "Humanize" in English', left.length === 0, left.slice(0, 8));
    const de = JSON.parse(fs.readFileSync(dir + 'de.json', 'utf8'));
    ok('...de: the Settings section and the guards carry the panel\'s name', de['set.sec.humanize_move_mix'].startsWith(de['panel.humanize'])
       && de['set.humanize_guards'].includes(de['panel.humanize']), [de['set.sec.humanize_move_mix'], de['set.humanize_guards']]);
}

{
    // SHOT-GEN-LIGHT-17: ja named the rating レート in the panel and レーティング in the Humanize rows right
    // below it. レート, the shorter: レーティング wrapped the panel's 「このレーティングで指す」 onto two lines.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const ja = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/ja.json', 'utf8'));
    const long = Object.keys(ja).filter(k => /レーティング/.test(ja[k]));
    ok('SHOT-GEN-LIGHT-17: ja says レート for a rating, never レーティング', long.length === 0, long);
    ok('...and Settings names Play Like Rating as the panel does', ja['set.play_like_rating'] === ja['panel.maia3_elo'], [ja['set.play_like_rating'], ja['panel.maia3_elo']]);
}

{
    // VIS-CSS-29: section headings are sentence case ("Arrow colours" on the same page); this was the one
    // Title Case heading, in the page and in its section nav.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    ok('VIS-CSS-29: the Appearance heading reads "Board and pieces", in en.json, the heading and the section nav',
       en['set.board_and_pieces'] === 'Board and pieces' && (ah.match(/>Board and pieces</g) || []).length === 2 && !/Board and Pieces/.test(ah), en['set.board_and_pieces']);
}

{
    // VIS-I18N-17 follow-up: in ko and hi the panel name is an adverb/adjective ('인간처럼', 'मानवीय'), so the
    // Humanize model tip has to quote it before it can be the sentence's subject: bare '인간처럼이' is not Korean.
    // ja and ru already quote it (「人間らしく」が, «Очеловечить»).
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales/', bad = [];
    for (const [l, open, close] of [['ko', "'", "'"], ['hi', "'", "'"], ['ja', '「', '」'], ['ru', '«', '»']]) {
        const j = JSON.parse(fs.readFileSync(dir + l + '.json', 'utf8'));
        if (!j['set.tip.humanize_model'].includes(open + j['panel.humanize'] + close)) bad.push(l + ': ' + j['set.tip.humanize_model'].slice(0, 30));
    }
    ok('VIS-I18N-17: ko, hi, ja and ru quote the panel name in the Humanize model tip', bad.length === 0, bad);
}

{
    // SHOT-GEN-LIGHT-17 follow-up: the Diagnostics note read "... </b> -- ни полного URL" in ru (and "</b>--" in
    // zh) where en and every other locale write " - ". A "--" is only kept where the en source has one.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales/', en = JSON.parse(fs.readFileSync(dir + 'en.json', 'utf8')), extra = [];
    for (const f of fs.readdirSync(dir)) {
        const j = JSON.parse(fs.readFileSync(dir + f, 'utf8'));
        for (const k in j) if (j[k].includes('--') && !(en[k] || '').includes('--')) extra.push(f + ' ' + k);
    }
    ok('SHOT-GEN-LIGHT-17: no locale writes "--" where the en source does not', extra.length === 0, extra);
}

{
    // VIS-PANELBOARD-12: the panel's material line prints the English piece letters (material_label() never
    // localises them), and the tooltip says so; es, pl, pt, tr and ru still listed their own letters in the
    // value legend ("D 9" for the queen), so the reader was told D and then saw Q.
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const dir = ROOT + '/src/i18n/locales/', bad = [];
    for (const f of fs.readdirSync(dir)) {
        const t = JSON.parse(fs.readFileSync(dir + f, 'utf8'))['set.tip.material_balance'];
        if (!/Q 9[,、] ?R 5[,、] ?B 3[,、] ?N 3[,、] ?P 1/.test(t)) bad.push(f);   // zh lists with 、
    }
    ok('VIS-PANELBOARD-12: every locale gives the material legend in the English letters the panel shows', bad.length === 0, bad);
}

{
    // VIS-A11Y-8: the options pages' info icons are a ligature font whose text is the word "info", with no
    // aria-hidden, so a screen reader read "info" after every label.
    const {ok, el, page} = G7;
    const plain = el({querySelector: () => null});
    const p = page({doc: {querySelectorAll: (q) => q === '.tooltipped[data-tooltip]' ? [plain] : []}});
    p.page.decorateTooltips();
    ok('VIS-A11Y-8: an info icon added by decorateTooltips is hidden from screen readers',
       plain.children.length === 1 && plain.children[0].attrs['aria-hidden'] === 'true', plain.children[0] && plain.children[0].attrs);
    const files = ['src/options/pages/settings/general/general.html', 'src/options/pages/settings/appearance/appearance.html', 'src/options/pages/review/review.html'];
    const icons = files.flatMap(f => fs.readFileSync(ROOT + '/' + f, 'utf8').match(/<i class="material-icons info-tooltip"[^>]*>/g) || []);
    ok('...and so is every info icon written in the pages\' markup', icons.length > 0 && icons.every(t => /aria-hidden="true"/.test(t)), icons.filter(t => !/aria-hidden/.test(t)).length);
}
// ---- SHOT-SMALLPAGES-9 (3.1.343): the Custom colour rows never flash open on a Default palette ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // options.js paints the injected markup before init() runs (it awaits the page module, the config
    // and a locale fetch), so the 15 rows showed for a frame or two (rig: 1175 px tall) and the page jumped
    const ah = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.html', 'utf8');
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const tag = (ah.match(/<div id="arrow_custom_block"[^>]*>/) || [''])[0];
    const shipped = ((tag.match(/class="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(Boolean);
    const a = aj.indexOf('    init() {'), b = aj.indexOf('\n}\n\ndefine(', a);
    const run = (pal) => {
        const cls = new Set(shipped);
        const block = {classList: {toggle: (k, on) => { if (on) cls.add(k); else cls.delete(k); }}};
        const stub = (id) => ({id, value: '', options: [{}], add() {}, addEventListener() {}, dispatchEvent() {}, setAttribute() {}, classList: {toggle() {}}});
        const ctx = {console, MephistoI18n: {LANGUAGES: [], DEFAULT_LANG: 'en'}, M: {FormSelect: {init() {}}, Range: {init() {}}},
            document: {getElementById: (id) => id === 'arrow_custom_block' ? block : stub(id), querySelectorAll: () => []},
            window: {},
            Base: class { registerFormElement(name) { return {name, missing: false, elem: null, getValue: () => name === 'arrow_palette' ? pal : '', registerChangeListener() {}}; } }};
        new (vm.runInNewContext('(class extends Base {\n' + aj.slice(a, b) + '\n})', ctx))().init();
        return cls.has('hidden');
    };
    ok('SHOT-SMALLPAGES-9: the Custom colour block ships hidden, so the first paint before init() shows no rows',
       tag !== '' && shipped.includes('hidden'), tag);
    let got;
    try { got = ['default', 'colorblind', 'custom'].map(run); } catch (e) { got = String(e); }
    ok('SHOT-SMALLPAGES-9: ...and init() still reveals it under Custom only', JSON.stringify(got) === '[true,true,false]', got);
}
// ---- SHOT-SMALLPAGES-8 (3.1.343): a typed arrow colour the panel cannot read is written out or flagged ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the panel draws only #rrggbb; '#f00' or 'red' was stored, the swatch jumped to the shipped colour
    // and the arrow kept it, with nothing saying why
    const aj = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8');
    const a = aj.indexOf('    init() {'), b = aj.indexOf('\n}\n\ndefine(', a);
    const el = (id) => ({id, value: '', title: '', attrs: {}, on: {}, options: [{}], add() {}, classList: {toggle() {}},
        setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; },
        addEventListener(t, f) { (this.on[t] = this.on[t] || []).push(f); },
        dispatchEvent(e) { for (const f of this.on[e.type] || []) f(e); }});
    const els = {};
    const saves = [];
    const doc = {activeElement: null, getElementById: (id) => els[id] || (els[id] = el(id)), querySelectorAll: () => []};
    const ctx = {console, Event: class { constructor(type) { this.type = type; } },
        MephistoI18n: {LANGUAGES: [], DEFAULT_LANG: 'en', t: (k, d) => d}, M: {FormSelect: {init() {}}, Range: {init() {}}},
        document: doc, window: {},
        Base: class { registerFormElement(name) {
            const e = doc.getElementById(name + '_input');
            if (name.startsWith('arrow_color_')) e.addEventListener('input', () => saves.push([name, e.value]));
            return {name, missing: false, elem: null, getValue: () => name === 'arrow_palette' ? 'custom' : '',
                registerChangeListener: (fn) => { if (name.startsWith('arrow_color_')) e.addEventListener('input', fn); }}; } }};
    let err = null;
    try { new (vm.runInNewContext('(class extends Base {\n' + aj.slice(a, b) + '\n})', ctx))().init(); } catch (e) { err = String(e); }
    const text = els.arrow_color_threat_input, picker = els.arrow_color_threat_picker;
    const type = (v) => { doc.activeElement = text; text.value = v; text.dispatchEvent(new ctx.Event('input')); };
    const leave = () => { doc.activeElement = null; text.dispatchEvent(new ctx.Event('change')); };
    const state = () => ({v: text.value, picker: picker.value, bad: text.getAttribute('aria-invalid'), tip: !!text.title});
    ok('SHOT-SMALLPAGES-8: init runs with the hex fields wired', !err && !!text && !!text.on.change, err);
    const got = {};
    type('#f00'); got.typing = state();
    leave(); got.short = state(); got.saved = saves.filter(s => s[0] === 'arrow_color_threat').pop();
    type('red'); leave(); got.name = state();
    type('#12345'); got.fixing = state();
    type('#123456'); got.fixed = state();
    type('  '); leave(); got.empty = state();
    doc.activeElement = null; text.value = 'blue'; text.dispatchEvent(new ctx.Event('input')); got.loaded = state();
    ok('SHOT-SMALLPAGES-8: a 3-digit hex is written out as #rrggbb when the field is left, and that is what gets stored',
       got.short.v === '#ff0000' && got.short.picker === '#ff0000' && got.short.bad === 'false' && JSON.stringify(got.saved) === '["arrow_color_threat","#ff0000"]', got);
    ok('SHOT-SMALLPAGES-8: a value the panel cannot use is flagged with a reason; a half-typed one is not flagged mid-word',
       got.name.v === 'red' && got.name.bad === 'true' && got.name.tip && got.name.picker === '#bf0000'
       && got.typing.bad === 'false' && got.fixing.bad === 'true', got);
    ok('SHOT-SMALLPAGES-8: a valid or emptied field clears the flag, and a stored bad value shows flagged on load',
       got.fixed.bad === 'false' && !got.fixed.tip && got.empty.v === '' && got.empty.bad === 'false' && got.loaded.bad === 'true', got);
    const css = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.css', 'utf8');
    const loc = (f) => JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['set.arrow_color_bad'];
    const en = loc('en.json'), others = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f !== 'en.json').map(loc);
    ok('SHOT-SMALLPAGES-8: the flag shows as a red border, and its reason is translated in all 14 locales',
       /\.set-color-hex\[aria-invalid="true"\] \{ border-color: #c25b5b !important; \}/.test(css)
       && !!en && others.length === 13 && others.every(v => v && v !== en));
}
// ---- SHOT-GEN-LIGHT-12 (3.1.343): the settings search box has a readable placeholder and a translated accessible name ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // materialize's ::placeholder #d1d1d1 measured 1.5:1 on the white page (rig), and the box had no other label
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('SHOT-GEN-LIGHT-12: the placeholder uses the page\'s muted text colour (5.2:1 light, 5.5:1 dark)',
       /\.set-filter input::placeholder \{ color: var\(--mp-mute\); opacity: 1; \}/.test(css));
    const boxes = ['general', 'appearance'].map(p => (fs.readFileSync(ROOT + `/src/options/pages/settings/${p}/${p}.html`, 'utf8').match(/<input id="settings_filter"[^>]*>/) || [''])[0]);
    ok('SHOT-GEN-LIGHT-12: both search boxes carry an aria-label tied to the locale key',
       boxes.every(b => /aria-label="[^"]+"/.test(b) && /data-i18n-aria="set\.filter_ph"/.test(b)), boxes);
    const c = vm.createContext({navigator: {platform: 'MacIntel'}, fetch: async () => { throw new Error('unused'); }});
    c.self = c; vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
    c.MephistoI18n.setStrings('de', {'set.filter_ph': 'Diese Einstellungen durchsuchen…'});
    const box = {dataset: {i18nAria: 'set.filter_ph'}, attrs: {'aria-label': 'Search these settings…'}, setAttribute(k, v) { this.attrs[k] = v; }};
    c.MephistoI18n.apply({querySelectorAll: (s) => s === '[data-i18n-aria]' ? [box] : []});
    ok('SHOT-GEN-LIGHT-12: apply() translates data-i18n-aria into aria-label', box.attrs['aria-label'] === 'Diese Einstellungen durchsuchen…', box.attrs);
}
// ---- SHOT-GEN-DARK-16 (3.1.343): the hidden Maia-2 option is not offered in the Materialize dropdown ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Materialize copies `disabled` into its <li> but never `hidden`, so "Maia (rating vs opponent)" was listed
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const c = vm.createContext({});
    let err = null;
    try { vm.runInContext(declSrc(gj, 'hide_hidden_options') + '\nthis.run = hide_hidden_options;', c); } catch (e) { err = String(e); }
    const li = () => ({style: {display: ''}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }});
    const items = {a: {el: {hidden: false}, optionEl: li()}, b: {el: {hidden: true}, optionEl: li()}, c: {el: {hidden: false}, optionEl: li()}};
    try { c.run([{_valueDict: items}, {}]); c.run(undefined); } catch (e) { err = err || String(e); }
    const got = Object.fromEntries(Object.entries(items).map(([k, v]) => [k, v.optionEl.style.display + '/' + (v.optionEl.attrs.tabindex ?? '')]));
    ok('SHOT-GEN-DARK-16: a hidden option\'s list item is hidden and taken out of the arrow-key order; the others are untouched',
       !err && JSON.stringify(got) === '{"a":"/","b":"none/-1","c":"/"}', err || got);
    ok('SHOT-GEN-DARK-16: init() applies it to the selects FormSelect builds',
       /hide_hidden_options\(M\.FormSelect\.init\(document\.querySelectorAll\('select'\)/.test(gj));
}
// ---- SHOT-GEN-LIGHT-15 (3.1.343): "0 is off" steppers say Off at 0, like PV Arrows beside them ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // Forced Lines Ahead showed a bare 0 under PV Arrows' "0 ... Off", for the same meaning
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const a = gj.indexOf('    bindZeroOff(number) {'), b = gj.indexOf('\n    }\n', a);
    const unit = {dataset: {unit: ''}, textContent: ''};
    let val = '0', fire = null, err = null;
    const number = {missing: false, elem: {closest: (s) => s === '.set-ctl' ? {querySelector: (q) => q === '.set-unit' ? unit : null} : null},
        getValue: () => val, registerChangeListener: (f) => { fire = f; }};
    const seen = [];
    try {
        const c = vm.createContext({MephistoI18n: {t: (k, d) => k === 'ui.off' ? 'Aus' : d}});
        vm.runInContext(declSrc(gj, 'follow'), c);
        const P = vm.runInContext('(class {\n' + (a < 0 ? '' : gj.slice(a, b + 6)) + '\n})', c);
        new P().bindZeroOff(number);
        seen.push(unit.textContent);
        val = '2'; fire(); seen.push(unit.textContent);
        val = '0'; fire(); seen.push(unit.textContent);
    } catch (e) { err = String(e); }
    ok('SHOT-GEN-LIGHT-15: the unit reads the translated Off at 0 and nothing at 1-5, live as the value changes',
       !err && JSON.stringify(seen) === '["Aus","","Aus"]', err || seen);
    const rowHasUnit = (id) => { const i = gh.indexOf(`id="${id}"`), j = gh.indexOf('</div>', i); return i > 0 && /<span class="set-unit" data-unit=""><\/span>/.test(gh.slice(i, j)); };
    ok('SHOT-GEN-LIGHT-15: Forced Lines Ahead and Replies on Your Arrows carry a unit span and are bound',
       rowHasUnit('forced_lines_input') && rowHasUnit('user_arrow_replies_input')
       && /this\.bindZeroOff\(this\.registerFormElement\('forced_lines',/.test(gj)
       && /this\.bindZeroOff\(this\.registerFormElement\('user_arrow_replies',/.test(gj));
}
// ---- SHOT-GEN-LIGHT-18 (3.1.343): one case, one person and one dash style on the General page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // "Solution source" sat among Title Case rows, "Refute My Mistakes" beside "Evals on Your Arrows",
    // and one Panel note used &mdash; under a note written with " - "
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const en = JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/en.json', 'utf8'));
    const got = [en['set.puzzle_solution_source'], en['set.refute']];
    ok('SHOT-GEN-LIGHT-18: Solution Source is Title Case and Refute Your Mistakes matches "Your Arrows", in the locale and the markup',
       JSON.stringify(got) === '["Solution Source","Refute Your Mistakes"]' && /\n\s*Solution Source <i/.test(gh) && />Refute Your Mistakes</.test(gh), got);
    const dashed = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => /&mdash;|—/.test(JSON.parse(fs.readFileSync(ROOT + '/src/i18n/locales/' + f, 'utf8'))['set.note.the_panel_button_row_bottom']));
    ok('SHOT-GEN-LIGHT-18: the General page markup and the set-up-position note carry no em dash in any locale',
       !/&mdash;|—/.test(gh) && !dashed.length, dashed);
}
// ---- SHOT-GEN-LIGHT-13 / SHOT-GEN-DARK-23 (3.1.343): the Hotkeys section is not a bare Advanced bar ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // With every row and note behind Advanced the section showed its heading and one collapsed bar, and
    // the nav link and Diagnostics' "rebindable under Hotkeys" led to what looked like an empty section
    const gh = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const i = gh.indexOf('<section id="hotkeys"'), s = gh.slice(i, gh.indexOf('</section>', i));
    const note = s.indexOf('data-i18n-html="set.note.keyboard_shortcuts_that_work_while"'), adv = s.indexOf('<div class="set-adv"');
    ok('SHOT-GEN-LIGHT-13: the Hotkeys intro note sits above the Advanced block, in view',
       i > 0 && note > 0 && adv > note && s.indexOf('id="hotkey_rows"') > adv, {note, adv});
}
// ---- SHOT-GEN-DARK-8 / GENERALJS-VIS-10 (3.1.343): error text reaches 4.5:1 in both themes ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // statusLine() used an undefined --mp-bad, so its #c0392b fallback was 3.3:1 on the dark page, and
    // the off Humanize mix total used a fixed #c25b5b (4.2:1 in both themes)
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const block = (sel) => { const i = css.indexOf(sel + ' {'); return i < 0 ? '' : css.slice(i, css.indexOf('}', i)); };
    const v = (b, name) => (new RegExp(`--${name}:\\s*(#[0-9a-f]{6})`, 'i').exec(b) || [])[1];
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
        .map(c => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
        .reduce((s, c, i) => s + c * [0.2126, 0.7152, 0.0722][i], 0);
    const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
    const got = {};
    for (const [theme, sel] of [['light', ':root'], ['dark', 'html.dark']]) {
        const b = block(sel), bad = v(b, 'mp-bad');
        got[theme] = bad ? Math.min(ratio(bad, v(b, 'mp-bg')), ratio(bad, v(b, 'mp-raised'))).toFixed(2) : null;
    }
    ok('SHOT-GEN-DARK-8: --mp-bad is defined per theme and reads at 4.5:1 or more on the page and raised backgrounds',
       got.light >= 4.5 && got.dark >= 4.5, got);
    ok('SHOT-GEN-DARK-8: the error status lines and the off mix total both use --mp-bad',
       /el\.style\.color = bad \? 'var\(--mp-bad\)'/.test(gj) && /#humanize_mix_total\.off\s*\{\s*color:\s*var\(--mp-bad\)/.test(css));
}
// ---- GENERALJS-VIS-19 (3.1.343): the Analysis Limit readout's slot fits the language's widest label ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // a fixed 92px slot fit "1.0B nodes" but not ru "Без ограничения" (15 characters, ~117px), so the
    // range track moved under the cursor at the No Limit stop
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const ru = {'set.no_limit': 'Без ограничения', 'set.limit_depth_at': 'Глубина {n}'};
    const i18n = {lang: 'ru', t: (k, d, v) => (i18n.lang === 'ru' && ru[k] || d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? v[x] : m)};
    // i18n.js's nodes() in English (the Analysis Limit labels use it since an earlier lane)
    i18n.nodes = (count) => { const n = Math.max(0, Math.round(Number(count) || 0));
        const u = [[1e9, 'B'], [1e6, 'M'], [1e3, 'k']].find(([z]) => n >= z * 0.9995);
        if (!u) return `${n} nodes`; const x = n / u[0]; return `${x.toFixed(x < 9.95 ? 1 : 0)}${u[1]} nodes`; };
    // the probe is a laid-out copy of the readout: 8px per character stands in for the monospace font
    let measured = 0, err = null, fit = null, attached = 0;
    const out = {style: {}, cloneNode: (deep) => ({style: {}, deep, textContent: '',
        getBoundingClientRect() { measured++; return {width: 8 * [...this.textContent].length}; }, remove() { attached--; }})};
    try {
        const c = vm.createContext({MephistoI18n: i18n, Math, Number,
            document: {body: {appendChild: (e) => { attached++; return e; }}}});
        const code = ['ANALYSIS_LIMIT_MAX', 'analysis_limit_value', 'analysis_limit_label', 'analysis_limit_fitted', 'fit_analysis_limit']
            .map(n => declSrc(gj, n)).join('\n');
        fit = vm.runInContext(code + '\nfit_analysis_limit', c);
        fit(out);
    } catch (e) { err = String(e); }
    const first = out.style.minWidth, n1 = measured;
    ok('GENERALJS-VIS-19: the slot is sized to the widest label of every mode (ru No Limit, 15 characters), and the probe is removed',
       !err && first === '120px' && n1 === 3 * 61 && attached === 0, err || [first, n1, attached]);
    let again = null;
    if (!err) {
        measured = 0; fit(out); const same = measured;
        i18n.lang = 'en'; fit(out);
        again = [same, measured, out.style.minWidth];
    }
    ok('GENERALJS-VIS-19: dragging does not re-measure; a language change does, and English ("1.0B nodes") is narrower',
       JSON.stringify(again) === JSON.stringify([0, 3 * 61, '80px']), again);
    ok('GENERALJS-VIS-19: sync measures before it writes the label', /fit_analysis_limit\(out\);\s*\n\s*out\.innerText = analysis_limit_label\(/.test(gj));
}
// ---- GENERALJS-VIS-8 (3.1.343): the Humanize Accuracy readouts are translated ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the threshold rows and the Total row read "88% acc · 12% drop" in every language
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m)};
    let got = null, err = null;
    try {
        const c = vm.createContext({MephistoI18n: i18n, Math});
        vm.runInContext(['moveQuality', 'qualityText'].map(n => declSrc(gj, n)).join('\n') + '\nthis.q = moveQuality; this.t = qualityText;', c);
        const at = (cp) => { const {acc, drop} = c.q(cp); return c.t(acc, drop); };
        got = [at(0), at(377)];
    } catch (e) { err = String(e); }
    ok('GENERALJS-VIS-8: German reads "100% Gen. · 0% Verlust" and the 377cp default "… · 30% Verlust"',
       !err && got[0] === '100% Gen. · 0% Verlust' && /^\d+% Gen\. · 30% Verlust$/.test(got[1]), err || got);
    const body = (name) => { const i = gj.indexOf(name); return gj.slice(i, gj.indexOf('\n    }\n', i)); };
    ok('GENERALJS-VIS-8: both the threshold readout and the mix summary go through qualityText, no English template left',
       !/\}% acc · \$\{/.test(gj)
       && /qualityText\(acc \/ share, drop \/ share\)/.test(body('updateHumanizeSummary() {'))
       && /return qualityText\(acc, drop\)/.test(body('initHumanizeThresholds() {')));
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
        .filter(l => { const v = loc(l)['set.hz_readout'] || ''; return !v.includes('{acc}') || !v.includes('{drop}') || (l !== 'en' && v === loc('en')['set.hz_readout']); });
    ok('GENERALJS-VIS-8: every locale translates the readout and keeps both placeholders', !bad.length, bad);
}
// ---- SHOT-GEN-LIGHT-6 / SHOT-GEN-DARK-4 / GENERALJS-VIS-16 (3.1.343): one size format on the Settings page ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the Storage row read "64.40 GB" / "620 KB" in every language (ru under a "7 МБ" note), floored 0 B to
    // "1 KB", and divided by 1e6 while the book, tablebase and update lines divided by 1048576 for the same "MB"
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    // the page formats through the shared MephistoI18n.bytes (the panel's format), with no-break spaces
    let got = null, err = null;
    try {
        const c = vm.createContext({navigator: {platform: 'MacIntel'}}); c.self = c;
        vm.runInContext(fs.readFileSync(ROOT + '/src/i18n/i18n.js', 'utf8'), c);
        c.MephistoI18n.setFallback(loc('en'));
        const run = (l) => { c.MephistoI18n.setStrings(l, loc(l)); return [620e3, 28.7e6, 64.39e9].map(b => c.MephistoI18n.bytes(b)); };
        got = {ru: run('ru'), fr: run('fr')};
    } catch (e) { err = String(e); }
    ok('SHOT-GEN-DARK-4: sizes use the language\'s decimal mark and unit words, decimal MB',
       !err && JSON.stringify(got) === JSON.stringify({ru: ['620 КБ', '28,7 МБ', '64,39 ГБ'], fr: ['620 Ko', '28,7 Mo', '64,39 Go']}), err || got);
    ok('SHOT-GEN-DARK-4: no size breaks between number and unit (ja "619 KB" wrapped)',
       /const fmt = \(b\) => MephistoI18n\.bytes\(b\)\.replace\(\/ \/g, '\\u00a0'\);/.test(gj));
    ok('GENERALJS-VIS-16: no binary divisor is left on the page, and the Storage row formats through fmt',
       !/1048576|1073741824|1024 \* 1024/.test(gj) && /used: fmt\(est\.usage/.test(gj) && /quota: fmt\(est\.quota/.test(gj));
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
        .filter(l => { const v = loc(l)['set.storage'] || ''; return !['{used}', '{idb}', '{quota}'].every(p => v.includes(p)) || / - /.test(v) || /のうち。$/.test(v); });
    ok('SHOT-GEN-LIGHT-6: the Storage sentence reads as one sentence in every locale (no "used - of")', !bad.length, bad);
}
// ---- VIS-FORMATS-14 (3.1.343): a space before every size unit, and one Stockfish size ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // the hash warning read "4GB … 2049MB" while every other size has a space; the Stockfish 18 Lite
    // button said "7.3 MB" in its markup and tooltip, then sfSize relabelled it "7 MB" on sync
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const glued = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5))
        .filter(l => /\}(GB|MB|Go|Mo|ГБ|МБ)/.test(loc(l)['set.warn_hash'] || ''));
    ok('VIS-FORMATS-14: every locale puts a space between the hash warning\'s number and its unit', !glued.length, glued);
    const rj = fs.readFileSync(ROOT + '/src/options/pages/review/review.js', 'utf8'), rh = fs.readFileSync(ROOT + '/src/options/pages/review/review.html', 'utf8');
    let lite = null;
    try { lite = vm.runInNewContext(declSrc(rj, 'sfSize') + `\nsfSize('lite')`, {SF16_BUILD: 'sf16'}); } catch (e) { lite = String(e); }
    const btn = (/id="rv_sf_get"[^>]*>Download Stockfish \(([^)]+)\)/.exec(rh) || [])[1];
    ok('VIS-FORMATS-14: the Stockfish 18 Lite button keeps the size its markup shows', lite === btn && btn === '7.3 MB', [lite, btn]);
}
// ---- SHOT-GEN-DARK-3 / GENERALJS-VIS-21 (3.1.343): the own-book status speaks the panel's language ----
{
    const {ok, el, general} = G7;
    // the line was hardcoded English, the count a bare toLocaleString() (browser locale), and it named
    // "Book Moves", a checkbox this page hides: the visible control is Opening Book
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m),
                  errMsg: (e) => `MSG ${e.code}`,
                  bytes: (b) => `${(b / 1e6).toFixed(1).replace('.', ',')} MB`};   // i18n.js bytes() with de's mark
    const run = async (info, failSave) => {
        const els = {own_book_status: el(), own_book_remove: el(), own_book_load: el(), own_book_file: el()};
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, chrome: {runtime: {sendMessage() {}}},
            MephistoBooks: {info: async () => info, save: async () => { if (failSave) throw new Error('not a Polyglot book'); }, remove: async () => {}}});
        page.initOwnBook();
        await new Promise(r => setTimeout(r, 0));
        const first = els.own_book_status.textContent;
        let refused = null;
        if (failSave) {
            els.own_book_file.fire('change', {target: {files: [{name: 'x.bin', arrayBuffer: async () => new ArrayBuffer(0)}], value: ''}});
            await new Promise(r => setTimeout(r, 0));
            refused = els.own_book_status.textContent;
        }
        return {first, refused};
    };
    const nb = (s) => String(s).replace(/[  ]/g, ' ');
    Promise.all([run({name: 'gm.bin', entries: 123456, bytes: 28.7e6}), run(null, true)]).then(([loaded, none]) => {
        ok('SHOT-GEN-DARK-3: a loaded book reads in German, with the page\'s grouped count (VIS-FORMATS-4) and a German size',
           nb(loaded.first) === 'gm.bin: 123\'456 Buchzüge (28,7 MB). Das Eröffnungsbuch spielt bei „Anzeigen + spielen“ und „Still spielen“ aus diesem Buch.', loaded.first);
        ok('SHOT-GEN-DARK-3: no book, and a refused file, read in German too',
           none.first === de['set.own_book_none'] && none.refused === 'Abgelehnt: not a Polyglot book', none);
    }).catch(e => ok('SHOT-GEN-DARK-3: the own-book status runs', false, String(e)));
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const body = gj.slice(gj.indexOf('initOwnBook() {'), gj.indexOf('initClassifyChips() {'));
    ok('GENERALJS-VIS-21: the own-book code names no "Book Moves" and formats nothing with toLocaleString',
       !/Book Moves|toLocaleString/.test(body.replace(/\/\/.*$/mg, '')));
    const en = loc('en');
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(l => {
        const d = loc(l);
        return ['set.own_book_loaded', 'set.own_book_none', 'set.own_book_reading', 'set.own_book_refused'].some(k => !d[k] || (l !== 'en' && d[k] === en[k]))
            || !['{name}', '{count}', '{size}'].every(p => d['set.own_book_loaded'].includes(p)) || /Book Moves/.test(d['set.own_book_loaded'] + d['set.own_book_none']);
    });
    ok('SHOT-GEN-DARK-3: every locale translates the four own-book lines and keeps their placeholders', !bad.length, bad);
}
// ---- SHOT-GEN-DARK-18 / VIS-A11Y-14 / GENERALJS-VIS-12 (3.1.343): the verdict chips name the verdict ----
{
    const {ok, el, general} = G7;
    // the chips showed the stored key ("inaccuracy", lowercase English in every language) and gave a
    // screen reader no on/off state
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m)};
    const els = {live_classify_which: el(), live_classify_which_row: el()};
    const {page} = general({getElementById: (id) => els[id] || null},
        {MephistoI18n: i18n, MephistoConfig: {get: () => '["brilliant","blunder"]', set() {}}});
    page.initClassifyChips();
    const chips = [...els.live_classify_which.innerHTML.matchAll(/<button[^>]*data-k="(\w+)" aria-pressed="(true|false)"><i [^>]*><\/i>([^<]*)<\/button>/g)]
        .map(m => `${m[1]}=${m[3]}:${m[2]}`);
    ok('SHOT-GEN-DARK-18: in German each chip carries the translated verdict name, not its key',
       chips.length === 11 && chips[0].startsWith('brilliant=Brillant:') && chips[7].startsWith('inaccuracy=Ungenauigkeit:') && chips[10].startsWith('blunder=Patzer:'), chips);
    ok('GENERALJS-VIS-12: aria-pressed says which chips are on', chips.filter(c => c.endsWith(':true')).map(c => c.split('=')[0]).join() === 'brilliant,blunder'
       && chips.filter(c => c.endsWith(':false')).length === 9, chips);
    const K = ['brilliant', 'great', 'best', 'excellent', 'good', 'book', 'forced', 'inaccuracy', 'mistake', 'miss', 'blunder'];
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(l => {
        const v = K.map(k => loc(l)[`set.verdict.${k}`]);
        return v.some(x => !x) || new Set(v).size !== K.length || (l !== 'en' && v.filter((x, i) => x === loc('en')[`set.verdict.${K[i]}`]).length > 1);
    });
    ok('VIS-A11Y-14: every locale names all eleven verdicts, eleven distinct names, translated', !bad.length, bad);
}
// ---- GENERALJS-VIS-5 (3.1.343): the tablebase status lines follow the panel's language ----
{
    const {ok, el, general} = G7;
    // every tablebase status line, the progress line and the >10 GB confirm were English literals
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de'), en = loc('en');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m),
                  errText: (c) => `ERR ${c}`, nativeSetup: () => 'SETUP', nativeUpdate: () => 'UPDATE'};
    const run = async (perm, inv, tbInfo) => {
        const els = {tb_path_status: el(), tb_check: el(), tb_forget: el(), tb_allow: el(), tb_download: el()};
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, Intl,
            MephistoConfig: {get: () => '""'},
            MephistoTbStore: {permission: async () => perm, inventory: async () => inv},
            chrome: {runtime: {sendMessage: (m, cb) => cb && cb(tbInfo)}}});
        page.initTablebaseFolder();
        await new Promise(r => setTimeout(r, 0));
        const first = els.tb_path_status.textContent;
        els.tb_check.fire('click');
        return {first, check: els.tb_path_status.textContent};
    };
    const nb = (s) => String(s).replace(/[  ]/g, ' ');
    Promise.all([run('missing', null, {error: 'no native engine host installed - x'}), run('missing', null, {error: 'no folder chosen'}),
                 run('granted', {tables: 1234, men: {3: 5, 4: 30}}, {tables: 1234, men: {3: 5, 4: 30}, route: 'native'})]).then(([none, unset, have]) => {
        ok('GENERALJS-VIS-5: no folder reads in German, and so does a missing native host on Check',
           none.first === de['set.tb_none'] && none.check === 'Kein nativer Engine-Host installiert: SETUP.', none);
        ok('GENERALJS-VIS-5: Check with no folder and no Host Path says so in German, not "(no folder chosen)" inside MPH-T07',
           unset.check === de['set.tb_none'], unset);
        // the count is grouped 1'234 as every count on the page (groupDigits), no longer Intl's German 1.234
        ok('GENERALJS-VIS-5: a folder\'s table count reads in German, grouped like the page\'s other counts, and "-Steiner"',
           nb(have.first).startsWith("1'234 Tabellen (3-Steiner: 5, 4-Steiner: 30). ") && /im Browser/.test(have.first)
           && /über den nativen Host\.$/.test(have.check), have);
    }).catch(e => ok('GENERALJS-VIS-5: the tablebase status runs', false, String(e)));
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const body = gj.slice(gj.indexOf('initTablebaseFolder() {'), gj.indexOf('// ONE SELECT OVER TWO SWITCHES')) + declSrc(gj, 'downloadTablebases');
    ok('GENERALJS-VIS-5: the tablebase code hands say(), confirm() and the button no English literal',
       !/(say|confirm|tbBtn)\((['"]|`\w)/.test(body), body.match(/(say|confirm|tbBtn)\((['"]|`\w).{0,40}/g));
    const K = Object.keys(en).filter(k => /^set\.tb_(none|men_count|tables_|checking|no_host|old_host|choose_first|stop$|reading_list|confirm_big|cancelled|progress|stopped|done|summary)/.test(k));
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(l => {
        const d = loc(l);
        return K.some(k => !d[k] || (l !== 'en' && d[k] === en[k]) || (en[k].match(/\{\w+\}/g) || []).some(p => !d[k].includes(p)));
    });
    ok('GENERALJS-VIS-5: every locale translates the 19 tablebase lines and keeps their placeholders', K.length === 19 && !bad.length, [K.length, bad]);
}
// ---- VIS-FORMATS-12 (3.1.343): the tablebase download's elapsed and ETA carry hours ----
{
    const {ok, generalSrc} = G7;
    // "elapsed 312m07s  ETA 497m12s" on a six-man set: no hours, and "m" is the metre
    const c = vm.createContext({Math, String});
    vm.runInContext(declSrc(generalSrc, 'clockTime') + '\nthis.f = clockTime;', c);
    const got = [5, 59.9, 427, 3600, 29832, -3].map(c.f);
    ok('VIS-FORMATS-12: clockTime is m:ss under an hour and h:mm:ss from one, never negative',
       JSON.stringify(got) === JSON.stringify(['0:05', '0:59', '7:07', '1:00:00', '8:17:12', '0:00']), got);
}
// ---- GENERALJS-RARE-3 (3.1.343): the host permission is asked while the click is still live ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // chrome.permissions.request came after the folder's write prompt; a user who read that prompt for
    // more than ~5 s had no activation left, the request threw, and the page showed MPH-T04
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // the download's helpers and run, and its wiring in initTablebaseFolder
    const wire = (gj.match(/^ {8}\$\('tb_download'\)\?\.addEventListener\('click', \(\) => downloadTablebases\(say, notifyWorker\)\);\n {8}if \(tbDownload\.run\?\.started\)[^\n]*$/m) || [''])[0]
    const body = wire && ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n') + '\n' + wire;
    const env = (request) => {
        const order = [], log = [], els = {};
        const mk = (id) => (els[id] = els[id] || {id, textContent: '', value: '', disabled: false, handlers: {}, addEventListener(ev, fn) { this.handlers[ev] = fn; }});
        const handle = {requestPermission: async () => { order.push('folder prompt'); return 'granted'; }};
        const ctx = {$: mk, say: (t, bad) => log.push((bad ? '[BAD] ' : '') + t), notifyWorker() {}, confirm: () => true,
            fetch: async () => ({ok: true, text: async () => ''}), console: {warn() {}, log() {}}, AbortController,
            self: {MephistoTbStore: {getHandle: async () => { order.push('getHandle'); return handle; }}},
            chrome: {permissions: {request: (o) => { order.push('host request'); return request(o); }}},
            t: (k, d) => d, MephistoI18n: {num: (x) => String(x), errText: (c) => `ERR ${c}`}, tbDownload: {run: null}};
        ctx.MephistoI18n.t = ctx.t;   // downloadTablebases translates through MephistoI18n.t
        new Function(...Object.keys(ctx), body)(...Object.values(ctx));
        return {order, log, click: () => els.tb_download.handlers.click()};
    };
    if (!body) { ok('GENERALJS-RARE-3: the download handler slices out of general.js', false); return; }
    const e1 = env(async () => true);
    const p1 = e1.click();
    const sync1 = e1.order.slice();
    await p1;
    ok('GENERALJS-RARE-3: the host permission is requested inside the click, before the folder lookup and its prompt',
       sync1[0] === 'host request' && e1.order.indexOf('host request') < e1.order.indexOf('folder prompt'), [sync1, e1.order]);
    ok('GENERALJS-RARE-3: ...and a granted request goes on to the file list', e1.log.some(l => /ERR MPH-T05/.test(l)) && !e1.log.some(l => /MPH-T04/.test(l)), e1.log);
    const e2 = env(async () => { throw new Error('This function must be called during a user gesture'); });
    await e2.click();
    const e3 = env(() => { throw new TypeError('no permissions API'); });
    await e3.click();
    ok('GENERALJS-RARE-3: a refused or throwing request still ends on MPH-T04, never an escape',
       e2.log[e2.log.length - 1] === '[BAD] ERR MPH-T04' && e3.log[e3.log.length - 1] === '[BAD] ERR MPH-T04', [e2.log, e3.log]);
})();
// ---- GENERALJS-RARE-3 review (3.1.343): no host prompt when no folder is chosen ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    // asking the host before the first await put a tablebase.lichess.ovh prompt in front of a user with no
    // folder at all, whose run then ended on "Choose a folder first"
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // the download's helpers and run, and its wiring in initTablebaseFolder
    const wire = (gj.match(/^ {8}\$\('tb_download'\)\?\.addEventListener\('click', \(\) => downloadTablebases\(say, notifyWorker\)\);\n {8}if \(tbDownload\.run\?\.started\)[^\n]*$/m) || [''])[0]
    const body = wire && ['TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'groupDigits', 'fmtNum', 'clockTime', 'tbParseIndex', 'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n') + '\n' + wire;
    const env = (folder, handle) => {
        const order = [], log = [], els = {};
        const mk = (id) => (els[id] = els[id] || {id, textContent: '', value: '', disabled: false, handlers: {}, addEventListener(ev, fn) { this.handlers[ev] = fn; }});
        const ctx = {$: mk, say: (t, bad) => log.push((bad ? '[BAD] ' : '') + t), notifyWorker() {}, confirm: () => true,
            fetch: async () => ({ok: true, text: async () => ''}), console: {warn() {}, log() {}}, AbortController,
            self: {MephistoTbStore: {getHandle: async () => { order.push('getHandle'); return handle; }}},
            chrome: {permissions: {request: async () => { order.push('host request'); return true; }}},
            t: (k, d) => d, MephistoI18n: {num: (x) => String(x), errText: (c) => `ERR ${c}`}, tbDownload: {run: null, folder}};
        ctx.MephistoI18n.t = ctx.t;   // downloadTablebases translates through MephistoI18n.t
        new Function(...Object.keys(ctx), body)(...Object.values(ctx));
        return {order, log, click: () => els.tb_download.handlers.click()};
    };
    if (!body) { ok('GENERALJS-RARE-3 review: the download handler slices out of general.js', false); return; }
    const none = env(false, null);
    await none.click();
    ok('GENERALJS-RARE-3 review: with no folder known the host is never asked, the run ends on "Choose a folder first"',
       !none.order.includes('host request') && /^\[BAD\] Choose a folder first/.test(none.log[none.log.length - 1] || ''), [none.order, none.log]);
    const handle = {requestPermission: async () => 'granted'};
    const stale = env(false, handle);
    await stale.click();
    ok('GENERALJS-RARE-3 review: a folder chosen since the last sync is asked for late and goes on to the file list',
       stale.order.join() === 'getHandle,host request' && stale.log.some(l => /ERR MPH-T05/.test(l)), [stale.order, stale.log]);
    const unknown = env(undefined, handle);
    const p = unknown.click();
    const first = unknown.order.slice();
    await p;
    ok('GENERALJS-RARE-3 review: before sync() has run the host is still asked inside the click',
       first[0] === 'host request' && unknown.log.some(l => /ERR MPH-T05/.test(l)), [first, unknown.log]);
})();
// ---- GENERALJS-RARE-3 review (3.1.343): sync() tells the download click whether a folder is chosen ----
{
    const {ok, el, general, i18n} = G7;
    const flag = async (perm) => {
        const els = {tb_path_status: el(), tb_check: el(), tb_forget: el(), tb_allow: el(), tb_download: el()};
        const {c, page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: Object.assign({}, i18n, {errText: (x) => x}), Intl,
            MephistoConfig: {get: () => '""'},
            MephistoTbStore: {permission: async () => perm, inventory: async () => ({tables: 1, men: {3: 1}})},
            chrome: {runtime: {sendMessage() {}}}});
        const before = vm.runInContext('tbDownload.folder', c);
        page.initTablebaseFolder();
        await new Promise(r => setTimeout(r, 0));
        return [before, vm.runInContext('tbDownload.folder', c)];
    };
    Promise.all([flag('missing'), flag('granted'), flag('prompt')]).then((got) => {
        ok('GENERALJS-RARE-3 review: the folder flag is unknown before sync(), then false only with no folder',
           JSON.stringify(got) === JSON.stringify([[undefined, false], [undefined, true], [undefined, true]]), got);
    }).catch(e => ok('GENERALJS-RARE-3 review: the folder flag check runs', false, String(e)));
}
// ---- VIS-FORMATS-13 (3.1.343): the tablebase download reads 100% only when every file is in ----
{
    const {ok, generalSrc} = G7;
    const c = vm.createContext({Math});
    vm.runInContext(declSrc(generalSrc, 'tbPct') + '\nthis.f = tbPct;', c);
    const got = [[289, 290], [290, 290], [1, 3], [0, 0]].map(([a, b]) => c.f(a, b));
    ok('VIS-FORMATS-13: tablebase progress is floored: 289/290 files is 99%, all of them 100%, no files 0%',
       JSON.stringify(got) === JSON.stringify([99, 100, 33, 0]), got);
    ok('VIS-FORMATS-13: ...and report() uses it', /const pct = tbPct\(done \+ skipped, total\);/.test(generalSrc));
}
// ---- GENERALJS-VIS-15 (3.1.343): the tablebase progress keeps its two-space field gaps ----
{
    const {ok} = G7;
    const css = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.css', 'utf8');
    const rule = (css.match(/#tb_path_status\s*\{([^}]*)\}/) || [])[1] || '';
    ok('GENERALJS-VIS-15: #tb_path_status keeps its double spaces (pre-wrap) and steady digits (tabular-nums)',
       /white-space:\s*pre-wrap/.test(rule) && /font-variant-numeric:\s*tabular-nums/.test(rule), rule);
}
// ---- GENERALJS-VIS-11 / VIS-A11Y-12 (3.1.343): the hotkey editor and the verdict chips keep keyboard focus ----
// Every click and capture rebuilt the rows with innerHTML and focus fell to <body>. The REAL initHotkeys
// and initClassifyChips run here against a stub DOM that tracks attachment and document.activeElement.
const HK = (() => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const slice = (a, b) => { const i = gj.indexOf(a), j = gj.indexOf(b, i); if (i < 0 || j < 0) throw new Error('slice ' + a); return gj.slice(i, j); };
    const methods = slice('    initClassifyChips() {', '    // Local Tablebases') + slice('    initHotkeys() {', '    initUiMode() {');
    const make = (opts = {}) => {
        const store = Object.assign({}, opts.store);
        const doc = {activeElement: null, keydown: []};
        const el = (tag) => {
            const e = {tag, kids: [], parent: null, dataset: {}, on: {}, style: {}, className: '', textContent: '', value: '', title: '',
                classList: {add() {}},
                set innerHTML(v) {
                    for (const k of this.kids) k.parent = null;
                    this.kids = [];
                    String(v).replace(/data-k="(\w+)"/g, (m, k) => { const c = el('button'); c.dataset.k = k; this.appendChild(c); return m; });
                },
                appendChild(c) { c.parent = this; this.kids.push(c); return c; },
                append(...c) { c.forEach(x => this.appendChild(x)); },
                add() {},
                addEventListener(t, f) { this.on[t] = f; },
                contains(x) { for (; x; x = x.parent) if (x === this) return true; return false; },
                closest() { return this; },
                querySelector(q) {
                    const m = /^\[data-(hk|k)="([^"]*)"\]$/.exec(q);
                    const walk = (n) => { for (const c of n.kids) { if (m && c.dataset[m[1]] === m[2]) return c; const r = walk(c); if (r) return r; } return null; };
                    return walk(this);
                },
                focus() { doc.activeElement = this; },
            };
            return e;
        };
        const body = el('body');
        const els = {};
        Object.assign(doc, {body, createElement: el,
            getElementById: (id) => els[id] || (els[id] = body.appendChild(el('div'))),
            addEventListener(t, f) { if (t === 'keydown') doc.keydown.push(f); }});
        doc.activeElement = body;
        // config-store.js's own hotkeyPretty, loaded under this navigator (⌘ / ⌥ on a Mac, Win elsewhere)
        const realHotkeyPretty = (navigator) => { const k = {console, location: {protocol: 'https:'}, navigator: navigator || {platform: 'Linux'},
            chrome: {storage: {local: {get: async () => ({}), set() {}, remove() {}}, onChanged: {addListener() {}}}}}; k.self = k;
            vm.createContext(k); vm.runInContext(fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8'), k); return k.MephistoConfig.hotkeyPretty; };
        const c = vm.createContext({store, queueMicrotask, setTimeout() {}, document: doc, navigator: opts.navigator,
            $: (id) => doc.getElementById(id),
            Option: function (text, value) { this.text = text; this.value = value; },
            // opts.tr: a stand-in language, {key: text}
            MephistoI18n: {t: (k, d, v) => String((opts.tr || {})[k] ?? d).replace(/\{(\w+)\}/g, (m, n) => (v && n in v) ? String(v[n]) : m)},
            MephistoConfig: {HOTKEY_LABELS: {manual_play: 'Play move'}, HOTKEY_MACRO_MAX_STEPS: 8, HOTKEY_CUSTOM: [],
                hotkeyCustom: () => [], get: (k) => store[k], set: (k, v) => { store[k] = v; }, remove: (k) => { delete store[k]; },
                hotkeys: () => JSON.parse(store.hotkeys || '{"manual_play":" "}'), hotkeyMacros: () => JSON.parse(store.hotkey_macros || '[]'),
                hotkeyString: (e) => e.key, hotkeyOwner: () => null,
                hotkeyPretty: realHotkeyPretty(opts.navigator)}});
        vm.runInContext('class Page { formElements = [];\n' + methods + '}\nvar page = new Page(); page.initHotkeys(); page.initClassifyChips();', c);
        const key = (k, extra) => { let prevented = false;
            doc.keydown.forEach(f => f(Object.assign({key: k, preventDefault() { prevented = true; }, stopPropagation() {}}, extra)));
            return prevented; };
        const find = (hk) => body.querySelector(`[data-hk="${hk}"]`);
        // a keyboard press on a button: it holds focus, then activates
        const press = (hk) => { const b = hk === 'add' ? els.hotkey_macro_add_btn : find(hk); b.focus(); b.on.click(); };
        const focused = () => !body.contains(doc.activeElement) ? 'detached' : doc.activeElement === body ? 'body'
            : doc.activeElement === els.hotkey_macro_add_btn ? 'add' : doc.activeElement.dataset.hk || 'chip:' + doc.activeElement.dataset.k;
        return {ok, doc, els, store, key, find, press, focused};
    };
    return {ok, make};
})();
(async () => {
    const {ok, make} = HK;
    const h = make();
    await Promise.resolve();                                        // initHotkeys renders in a microtask
    const seen = [];
    h.press('a:manual_play');
    seen.push(h.focused(), h.find('a:manual_play')?.className, h.els.hotkey_macro_msg.textContent !== '');
    h.key('m');
    seen.push(h.focused(), h.find('a:manual_play')?.textContent, h.els.hotkey_macro_msg.textContent);
    ok('GENERALJS-VIS-11: a keyboard rebind keeps focus on the rebuilt key button, and the role=status line announces the capture',
       JSON.stringify(seen) === JSON.stringify(['a:manual_play', 'capturing', true, 'a:manual_play', 'M', '']), seen);
    const m = [];
    h.press('add');                  m.push(h.focused());
    h.key('j');                      m.push(h.focused());
    h.press('s:0');                  m.push(h.focused());
    h.press('x:0:0');                m.push(h.focused());
    h.press('r:0');                  m.push(h.focused());
    ok('GENERALJS-VIS-11: macro buttons hand focus on: Add macro -> its key, + Step -> the new step, × -> the step left, Remove -> Add macro',
       JSON.stringify(m) === JSON.stringify(['m:0', 'm:0', 'p:0:1', 'p:0:0', 'add']), m);
    const host = h.els.live_classify_which;
    const chip = host.querySelector('[data-k="best"]');
    chip.focus();
    host.on.click({target: chip});
    ok('GENERALJS-VIS-11: toggling a verdict chip keeps focus on the repainted chip',
       h.focused() === 'chip:best' && JSON.parse(h.store.live_classify_which).includes('best') === false, [h.focused(), h.store.live_classify_which]);
    // focus outside the editor (a mouse user) is never pulled into it
    const h2 = make();
    await Promise.resolve();
    h2.find('a:manual_play').on.click();
    ok('GENERALJS-VIS-11: ...but a rebuild with focus outside the editor moves no focus', h2.focused() === 'body', h2.focused());
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-11 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-VIS-7 (3.1.343): the hotkey editor's capture text and key names follow the language ----
(async () => {
    const {ok, make} = HK;
    const h = make({tr: {'set.hk_press': 'Taste drücken…', 'key.space': 'Leertaste'},   // key.space: MephistoConfig.hotkeyPretty's key
        store: {hotkeys: JSON.stringify({manual_play: ' ', pv_back: 'Shift+ArrowLeft'}), hotkey_macros: JSON.stringify([{key: 'Alt+ ', steps: ['manual_play']}])}});
    await Promise.resolve();
    const got = [h.find('a:manual_play').textContent, h.find('a:pv_back').textContent, h.find('m:0').textContent];
    h.press('a:manual_play'); got.push(h.find('a:manual_play').textContent);
    h.press('m:0'); got.push(h.find('m:0').textContent);
    ok('GENERALJS-VIS-7: Space, the arrows and "press a key…" are shown in the panel language, not English',
       JSON.stringify(got) === JSON.stringify(['Leertaste', 'Shift + ←', 'Alt + Leertaste', 'Taste drücken…', 'Taste drücken…']), got);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-7 checks threw: ' + (e && e.stack || e)); });
// ---- VIS-A11Y-12 (3.1.343): Tab leaves a hotkey capture instead of being bound, and a held key never binds ----
(async () => {
    const {ok, make} = HK;
    const h = make();
    await Promise.resolve();
    h.press('a:manual_play');
    const tabPrevented = h.key('Tab');
    const got = [tabPrevented, h.find('a:manual_play').className, JSON.parse(h.store.hotkeys || '{"manual_play":" "}').manual_play, h.focused()];
    h.press('a:manual_play');
    h.key('Enter', {repeat: true});
    got.push(h.find('a:manual_play').className, h.store.hotkeys === undefined);
    h.key('Escape');
    // Add macro opens a capture at once: a keyboard user's next Tab must not become the macro's key
    h.press('add');
    h.key('Tab', {shiftKey: true});
    got.push(JSON.parse(h.store.hotkey_macros)[0].key, h.find('m:0').className);
    ok('VIS-A11Y-12: Tab ends a capture unprevented (focus moves on), a repeated Enter binds nothing, Add macro + Tab leaves the key unset',
       JSON.stringify(got) === JSON.stringify([false, '', ' ', 'a:manual_play', 'capturing', true, '', '']), got);
})().catch(e => { fails++; console.log('FAIL VIS-A11Y-12 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-VIS-13 / GENERALJS-RARE-6 (3.1.343): dead keys and IME keys are refused; Mac shows ⌘ / ⌥ ----
(async () => {
    const {ok, make} = HK;
    const h = make({store: {hotkeys: JSON.stringify({manual_play: ' ', autoplay: 'Alt+å', copy_fen: 'Meta+f'})}});
    await Promise.resolve();
    const got = [];
    h.press('a:manual_play');
    for (const [k, extra] of [['Dead'], ['Dead', {shiftKey: true}], ['Process'], ['Unidentified'], ['a', {isComposing: true}]]) {
        h.key(k, extra);
        got.push(h.find('a:manual_play').className === 'capturing' && /cannot be a hotkey/.test(h.els.hotkey_macro_msg.textContent));
    }
    got.push(JSON.parse(h.store.hotkeys).manual_play);
    h.key('k');
    got.push(JSON.parse(h.store.hotkeys).manual_play, h.els.hotkey_macro_msg.textContent);
    ok('GENERALJS-RARE-6: Dead, Process, Unidentified and a composing key keep the capture open with a reason; the next real key binds',
       JSON.stringify(got) === JSON.stringify([true, true, true, true, true, ' ', 'k', '']), got);
    const names = (navigator) => { const m = make({navigator, store: {hotkeys: JSON.stringify({autoplay: 'Alt+å', copy_fen: 'Meta+f'})}});
        return Promise.resolve().then(() => [m.find('a:autoplay').textContent, m.find('a:copy_fen').textContent]); };
    const mac = await names({platform: 'MacIntel'}), win = await names({platform: 'Win32'});
    ok('GENERALJS-VIS-13: on a Mac an Option / Cmd binding reads "⌥ + Å" / "⌘ + F", on Windows Alt / Win',
       JSON.stringify([mac, win]) === JSON.stringify([['⌥ + Å', '⌘ + F'], ['Alt + Å', 'Win + F']]), [mac, win]);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-13 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-RARE-1 / SHOT-GEN-LIGHT-1 / SHOT-GEN-DARK-5 (3.1.343): Restore Defaults asks first ----
(async () => {
    const {ok, el, page} = G7;
    const btns = {reset_btn: el(), export_btn: el(), import_btn: el(), import_file: el({files: []})};
    let answer = false;
    const asked = [];
    const p = page({els: btns, ctx: {confirm: (m) => { asked.push(m); return answer; }}});
    p.page.init = () => {};
    p.page.pullConfigValues = () => {};
    await p.page.onInit();
    let reset = 0;
    p.page.onResetConfigValues = () => reset++;
    btns.reset_btn.fire('click');
    const cancelled = reset;
    answer = true;
    btns.reset_btn.fire('click');
    ok('GENERALJS-RARE-1: Restore Defaults asks first; Cancel clears nothing, OK restores',
       cancelled === 0 && reset === 1 && asked.length === 2 && /cannot be undone/.test(asked[0]) && /Export Settings/.test(asked[0]), {cancelled, reset, asked});
})().catch(e => { fails++; console.log('FAIL GENERALJS-RARE-1 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-RARE-2 (3.1.343): a reload mid puzzle import / tablebase download asks first ----
(async () => {
    const {ok, el, page, general} = G7;
    // general.js: the warning names each live job, and the tab's beforeunload asks only while one runs
    const listeners = {};
    const g = general({}, {addEventListener: (t, f) => { listeners[t] = f; }});
    const unload = () => { const e = {prevented: false, preventDefault() { this.prevented = true; }}; listeners.beforeunload(e); return e.prevented; };
    const got = [g.page.longJobWarning(), unload()];
    vm.runInContext('puzzleImport.running = true', g.c);
    got.push(/puzzle import/.test(g.page.longJobWarning()), unload());
    vm.runInContext('puzzleImport.running = false; tbDownload.run = {started: true, stop: false}', g.c);
    got.push(/tablebase download/.test(g.page.longJobWarning()), unload());
    vm.runInContext('tbDownload.run.stop = true', g.c);
    got.push(g.page.longJobWarning(), unload());
    vm.runInContext('tbDownload.run.stop = false', g.c);
    g.page.leaving = true;
    got.push(unload());
    ok('GENERALJS-RARE-2: a running puzzle import or download is named and guards the tab; idle, stopped or already asked it does not',
       JSON.stringify(got) === JSON.stringify(['', false, true, true, true, true, '', false, false]), got);
    // SettingsPage: Restore Defaults and Import put the warning in their question and Cancel keeps the job alive
    const asked = [];
    let answer = false;
    const btns = {reset_btn: el(), export_btn: el(), import_btn: el(), import_file: el({files: []})};
    const p = page({els: btns, ctx: {confirm: (m) => { asked.push(m); return answer; },
        chrome: {storage: {local: {get: async () => ({})}}}, location: {reload() { asked.push('reload'); }}}});
    p.page.init = () => {};
    p.page.pullConfigValues = () => {};
    p.page.longJobWarning = () => 'BUSY';
    await p.page.onInit();
    let reset = 0;
    p.page.onResetConfigValues = () => reset++;
    btns.reset_btn.fire('click');
    const file = {text: async () => JSON.stringify({elo: '2000'})};
    await p.page.onImportConfigValues(file);
    const cancelled = {reset, sets: p.sets.length, leaving: !!p.page.leaving};
    answer = true;
    await p.page.onImportConfigValues(file);
    ok('GENERALJS-RARE-2: Restore Defaults and Import name the running job first; Cancel changes nothing, OK imports and reloads unguarded',
       JSON.stringify(cancelled) === JSON.stringify({reset: 0, sets: 0, leaving: false}) && /^BUSY\n\n.*cannot be undone/.test(asked[0])
       && asked[1] === 'BUSY\n\nImport the settings file anyway?' && p.sets.length === 1 && p.page.leaving === true && asked.at(-1) === 'reload',
       {cancelled, asked, sets: p.sets, leaving: p.page.leaving});
})().catch(e => { fails++; console.log('FAIL GENERALJS-RARE-2 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-VIS-18 (3.1.343): the Top move row reads in the same "acc · drop" form as the others ----
{
    const {ok, el, general} = G7;
    const els = {humanize_top_readout: el(), humanize_mix_summary: el()};
    for (const k of ['humanize_cp_second', 'humanize_cp_third', 'humanize_cp_fourth', 'humanize_cp_inaccuracy', 'humanize_cp_mistake', 'humanize_cp_blunder']) {
        els[`${k}_num`] = el({type: 'number'}); els[`${k}_readout`] = el();
    }
    const {page} = general({getElementById: (id) => els[id] || null}, {MephistoConfig: {get: () => null, set() {}}});
    page.initHumanizeThresholds();
    const html = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    ok('GENERALJS-VIS-18: the Top move readout is filled as "100% acc · 0% drop", not a bare static "100%"',
       els.humanize_top_readout.textContent === '100% acc · 0% drop' && /id="humanize_top_readout"><\/td>/.test(html),
       els.humanize_top_readout.textContent);
}
// ---- SHOT-GEN-DARK-1 / GENERALJS-VIS-1 (3.1.343): the updater status line follows the page language ----
(async () => {
    const {ok, el, general} = G7;
    // the "Off - Mephisto downloads nothing…" line sat in English under a German Updates section, and the
    // lines told a German reader to press "Install Update" next to a button reading "Update installieren"
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de'), en = loc('en');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m),
        errMsg: (e) => e.code, errText: (c) => c, bytes: (b) => `${(b / 1e6).toFixed(1).replace('.', ',')} MB`};   // i18n.js bytes() with de's mark
    const run = async (up) => {
        const els = {};
        for (const id of ['auto_update_checkbox', 'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn',
            'update_resume_btn', 'update_status']) els[id] = el();
        els.update_rollback_btn.textContent = de['set.roll_back'];
        const MephistoUpdater = Object.assign({enabled: async () => true, hasPermission: async () => true, savedFolder: async () => ({name: 'mephisto'}),
            rollbackInfo: async () => null, pendingInstall: async () => null, check: async () => null, isReady: async () => false, folder: async () => null}, up);
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, MephistoUpdater, navigator: {},
            chrome: {runtime: {getManifest: () => ({version: '3.1.343'})}, storage: {local: {get: async () => ({}), remove: async () => {}}}}});
        page.initUpdater();
        for (let i = 0; i < 20; i++) await Promise.resolve();
        return [els.update_status.textContent, els.update_rollback_btn.textContent];
    };
    const off = await run({enabled: async () => false});
    const avail = await run({rollbackInfo: async () => ({version: '3.1.342'}),
        check: async () => ({latest: '3.1.344', newer: true, asset: true, size: 7.1e6})});
    const nofolder = await run({savedFolder: async () => null});
    ok('SHOT-GEN-DARK-1: with the page in German the Off line, the update line and the Roll Back label are German',
       off[0] === de['set.upd_off'] && off[0] !== en['set.upd_off']
       && avail[0] === 'Update verfügbar - v3.1.344 (7,1 MB). Drücke „Update installieren“.' && avail[1] === 'Zurück auf v3.1.342',
       [off, avail]);
    ok('GENERALJS-VIS-1: a line that names a button uses the button\'s translated label',
       nofolder[0].includes('„' + de['set.choose_extension_folder'] + '“') && avail[0].includes(de['set.install_update']), nofolder);
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const up = fs.readFileSync(ROOT + '/src/scripts/updater.js', 'utf8');
    const body = g.slice(g.indexOf('    initUpdater() {'), g.indexOf('    initPuzzleDb() {'));
    ok('SHOT-GEN-DARK-1: no updater line is an English literal any more (Settings and the install progress)',
       !/say\(['`]/.test(body) && !/textContent = `/.test(body) && !/onStatus\(['`]/.test(up), [body.match(/say\(['`][^)]{0,40}/), up.match(/onStatus\(['`][^)]{0,40}/)]);
    const keys = Object.keys(en).filter(k => k.startsWith('set.upd_') || k === 'set.roll_back_to');
    const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(l => l !== 'en')
        .flatMap(l => { const d = loc(l); return keys.filter(k => !d[k] || d[k] === en[k] || ph(d[k]) !== ph(en[k])).map(k => l + ':' + k); });
    ok('SHOT-GEN-DARK-1: every updater line is translated in all 13 other locales, with the same placeholders', keys.length >= 36 && !bad.length, bad);
})().catch(e => { fails++; console.log('FAIL SHOT-GEN-DARK-1 checks threw: ' + (e && e.stack || e)); });
// ---- VIS-I18N-8 / GENERALJS-RARE-9 (3.1.343): Copy Diagnostics and the puzzle database speak the page language ----
(async () => {
    const {ok, el, general} = G7;
    // both status lines were English literals on a translated page, and the puzzle counts were grouped by
    // a bare toLocaleString(), so the browser's locale and not the panel's language picked the separator
    const loc = (l) => JSON.parse(fs.readFileSync(ROOT + `/src/i18n/locales/${l}.json`, 'utf8'));
    const de = loc('de'), en = loc('en');
    const i18n = {lang: 'de', t: (k, d, v) => String(de[k] ?? d).replace(/\{(\w+)\}/g, (m, x) => v && x in v ? String(v[x]) : m),
        errText: (c) => c, errMsg: (e) => e.code};
    const dbtn = el(), dstat = el();
    const d = general({getElementById: (id) => ({copy_diag_btn: dbtn, copy_diag_status: dstat})[id] || null},
        {MephistoI18n: i18n, navigator: {clipboard: {writeText: async () => {}}},
         chrome: {runtime: {lastError: null, sendMessage: (msg, cb) => cb({report: 'x\n'.repeat(1499) + 'x'})}}});
    d.page.initCopyDiagnostics();
    dbtn.fire('click'); await new Promise(r => setTimeout(r, 0));
    const els = {puzzle_db_btn: el(), puzzle_db_file: el({files: []}), puzzle_db_status: el()};
    let counts = {li: 1234567, cc: 0};
    const p = general({getElementById: (id) => els[id] || null},
        {MephistoI18n: i18n, PuzzleDB: {count: async () => counts, clear: async () => { counts = {li: 0, cc: 0}; }}});
    p.page.initPuzzleDb();
    await new Promise(r => setTimeout(r, 0));
    const loaded = els.puzzle_db_status.textContent;
    els.puzzle_db_clear_btn = el();
    // Remove all asks first since GENERALJS-VIS-3 (OK here), so the Removing line is read when clear() runs
    let removing = null;
    const q = general({getElementById: (id) => els[id] || null},
        {MephistoI18n: i18n, Intl, confirm: () => true, PuzzleDB: {count: async () => ({...counts, total: counts.li + counts.cc}),
            clear: async () => { removing = els.puzzle_db_status.textContent; counts = {li: 0, cc: 0}; }}});
    q.page.initPuzzleDb();
    els.puzzle_db_clear_btn.fire('click');
    await new Promise(r => setTimeout(r, 0));
    ok('VIS-I18N-8: in German Copy Diagnostics reads "Kopiert - 1\'500 Zeilen…" and the puzzle line groups like the rest of the page (VIS-FORMATS-4)',
       dstat.textContent === 'Kopiert - 1\'500 Zeilen. Füge sie in deinen Bericht ein.'
       && loaded === 'Geladene Aufgabenstellungen: 1\'234\'567 Lichess. Der Taktik-Modus spielt die bekannte Lösung.',
       [dstat.textContent, loaded]);
    ok('GENERALJS-RARE-9: Remove all and the empty database read German too',
       removing === de['set.pz_removing_all'] && els.puzzle_db_status.textContent === de['set.pz_none'] && de['set.pz_none'] !== en['set.pz_none'],
       [removing, els.puzzle_db_status.textContent]);
    const g = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const slice = (a, b) => g.slice(g.indexOf(a), g.indexOf(b));
    const diag = slice('    initCopyDiagnostics() {', '    initUpdater() {'), pz = g.slice(g.indexOf('    initPuzzleDb() {'));
    const pop = panelSource();
    ok('GENERALJS-RARE-9: no English template left in the diagnostics and puzzle lines, and no bare toLocaleString() on the page or the book counts',
       !/textContent = [`']/.test(diag) && !/textContent = `/.test(pz) && !/say\([`']/.test(pz) && !/toLocaleString\(\)/.test(g) && !/toLocaleString\(\)/.test(pop),
       [diag.match(/textContent = [`'][^;]{0,30}/), pz.match(/(textContent = `|say\([`'])[^;]{0,30}/)]);
    // the tablebase lines grouped their counts with Intl (1,234 / 1.234 / 1 234 by language), every other count here groupDigits
    const tbAt = g.indexOf('        const menList = '), tb = g.slice(tbAt, g.indexOf('        const sync = async () => {', tbAt));
    ok('GENERALJS-RARE-9: ...and the tablebase table counts are grouped like every other count on the page (groupDigits, no Intl)',
       !/Intl\./.test(g) && (tb.match(/groupDigits\(/g) || []).length === 3, tb.slice(0, 200));
    const keys = Object.keys(en).filter(k => k.startsWith('set.diag_') || k.startsWith('set.pz_'));
    const ph = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
    const bad = fs.readdirSync(ROOT + '/src/i18n/locales').filter(f => f.endsWith('.json')).map(f => f.slice(0, -5)).filter(l => l !== 'en')
        .flatMap(l => { const x = loc(l); return keys.filter(k => !x[k] || x[k] === en[k] || ph(x[k]) !== ph(en[k])).map(k => l + ':' + k); });
    ok('VIS-I18N-8: every diagnostics and puzzle line is translated in all 13 other locales, with the same placeholders', keys.length === 13 && !bad.length, bad);
})().catch(e => { fails++; console.log('FAIL VIS-I18N-8 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-RARE-5 (3.1.343): a late update check never writes over the "Off" line ----
(async () => {
    const {ok, el, general, i18n} = G7;
    // render() and Check had no generation guard: unchecking the box while the first GitHub check ran let
    // that check's late "Up to date" land on top of "Off" under an unchecked box
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    const run = async (viaCheck) => {
        const els = {};
        for (const id of ['auto_update_checkbox', 'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn',
            'update_resume_btn', 'update_status']) els[id] = el();
        let on = true, answer;
        const MephistoUpdater = {enabled: async () => on, hasPermission: async () => on, savedFolder: async () => ({name: 'mephisto'}),
            rollbackInfo: async () => null, pendingInstall: async () => null, isReady: async () => false, folder: async () => null,
            setEnabled: async (v) => { on = v; }, dropPermission: async () => {},
            check: (o) => (viaCheck && !(o && o.force)) ? Promise.resolve(null) : new Promise(r => { answer = r; })};
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, MephistoUpdater, navigator: {},
            chrome: {runtime: {getManifest: () => ({version: '3.1.343'})}, storage: {local: {get: async () => ({}), remove: async () => {}}}}});
        page.initUpdater();
        await flush();
        if (viaCheck) { els.update_check_btn.fire('click'); await flush(); }
        els.auto_update_checkbox.checked = false;
        els.auto_update_checkbox.fire('change');
        await flush();
        answer({latest: '3.1.344', newer: true, asset: true, size: 7.1e6});
        await flush();
        return {line: els.update_status.textContent, install: !els.update_install_btn.classList.contains('hidden'),
            checkEnabled: !els.update_check_btn.disabled};
    };
    const first = await run(false), check = await run(true);
    const off = (r) => /^Off - /.test(r.line) && !r.install && !r.checkEnabled;
    ok('GENERALJS-RARE-5: switching updates off during the first check, or during a Check, leaves "Off" with no button on offer',
       off(first) && off(check), [first, check]);
})().catch(e => { fails++; console.log('FAIL GENERALJS-RARE-5 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-VIS-17 (3.1.343): the folder confirmation stays on screen next to the update line ----
(async () => {
    const {ok, el, general, i18n} = G7;
    // "Folder set - …" was said and then replaced by report() in the same tick, so it was never painted
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    const run = async (checkFirst) => {
        const els = {};
        for (const id of ['auto_update_checkbox', 'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn',
            'update_resume_btn', 'update_status']) els[id] = el();
        const MephistoUpdater = {enabled: async () => true, hasPermission: async () => true, savedFolder: async () => null,
            rollbackInfo: async () => null, pendingInstall: async () => null, isReady: async () => false, folder: async () => null,
            pickFolder: async () => ({name: 'mephisto', version: '3.1.343'}),
            check: async () => ({latest: '3.1.344', newer: true, asset: true, size: 7.1e6})};
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, MephistoUpdater, navigator: {},
            chrome: {runtime: {getManifest: () => ({version: '3.1.343'})}, storage: {local: {get: async () => ({}), remove: async () => {}}}}});
        page.initUpdater();
        await flush();
        if (checkFirst) { els.update_check_btn.fire('click'); await flush(); }
        els.update_folder_btn.fire('click');
        await flush();
        return els.update_status.textContent;
    };
    const want = 'Folder set - "mephisto", holding v3.1.343. Update available - v3.1.344 (7.1\u00a0MB). Press Install Update.';
    const known = await run(true), fresh = await run(false);
    ok('GENERALJS-VIS-17: after Choose Extension Folder the line names the folder and its version, then the update',
       known === want && fresh === want, [known, fresh]);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-17 checks threw: ' + (e && e.stack || e)); });
// ---- GENERALJS-RARE-4 (3.1.343): one updater run at a time, in this page and across options tabs ----
(async () => {
    const {ok, el, general, i18n} = G7;
    // act() only disabled this page's buttons once it started: autostart and an Install click in the same
    // few ms, or Install in two options tabs, ran two installs over one staging folder and one backup
    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
    // Web Locks: a held name answers ifAvailable with null, and queues a plain request behind the holder
    const held = new Set(), tail = {};
    const locks = {request: (name, opts, fn) => {
        if (typeof opts === 'function') { fn = opts; opts = {}; }
        if (held.has(name) && opts.ifAvailable) return Promise.resolve(fn(null));
        held.add(name);
        const p = (tail[name] || Promise.resolve()).then(() => fn({name}));
        tail[name] = p.catch(() => {}).finally(() => { if (tail[name] === q) held.delete(name); });
        const q = tail[name];
        return p;
    }};
    const starts = [], finish = [];
    const tab = () => {
        const els = {};
        for (const id of ['auto_update_checkbox', 'update_check_btn', 'update_folder_btn', 'update_install_btn', 'update_rollback_btn',
            'update_resume_btn', 'update_status']) els[id] = el();
        const MephistoUpdater = {enabled: async () => true, hasPermission: async () => true, savedFolder: async () => ({name: 'mephisto'}),
            rollbackInfo: async () => null, pendingInstall: async () => null, isReady: async () => false, folder: async () => null,
            check: async () => ({latest: '3.1.344', newer: true, asset: true, size: 7.1e6}),
            install: () => { starts.push(1); return new Promise(r => finish.push(r)); }};
        const {page} = general({getElementById: (id) => els[id] || null}, {MephistoI18n: i18n, MephistoUpdater, navigator: {locks},
            chrome: {runtime: {getManifest: () => ({version: '3.1.343'}), reload() {}},
                     storage: {local: {get: async () => ({}), remove: async () => {}, set: async () => {}}}}});
        page.initUpdater();
        return els;
    };
    const a = tab(), b = tab();
    await flush();
    a.update_install_btn.fire('click'); a.update_install_btn.fire('click');   // the autostart and the click
    await flush();
    const samePage = starts.length;
    b.update_install_btn.fire('click');
    await flush();
    const busy = b.update_status.textContent;
    finish.forEach(r => r({installed: '3.1.344', from: '3.1.343', files: 3}));
    await flush();
    b.update_install_btn.fire('click');   // A is about to reload the extension: the lock is still held
    await flush();
    ok('GENERALJS-RARE-4: a second Install in the same page or in another options tab starts no second install, even after the first one wrote',
       samePage === 1 && starts.length === 1 && /^Another Mephisto tab is already updating/.test(busy)
       && /^Another Mephisto tab/.test(b.update_status.textContent) && !b.update_install_btn.disabled,
       [samePage, starts.length, busy, b.update_status.textContent]);
})().catch(e => { fails++; console.log('FAIL GENERALJS-RARE-4 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 GENERALJS-VIS-3: a Remove click on a loaded puzzle database asks first; Cancel keeps it ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = gj.indexOf('    initPuzzleDb() {'), b = gj.indexOf('\n    }\n', a);
    if (a < 0 || b < 0) { ok('GENERALJS-VIS-3: initPuzzleDb slices out of general.js', false); return; }
    const el = (id) => { const h = {}; return {id, disabled: false, textContent: '', value: '', files: [],
        addEventListener: (t, f) => { h[t] = f; }, fire: (t) => h[t](), click() {}}; };
    const els = {};
    for (const id of ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn', 'puzzle_db_file', 'puzzle_db_status']) els[id] = el(id);
    const stored = {li: 1234567, cc: 0};
    const cleared = [], asked = [];
    let answer = false;
    const c = vm.createContext({console, Date, puzzleImport: {running: false, line: ''}, document: {getElementById: (id) => els[id] || null},
        confirm: (q) => { asked.push(q); return answer; }, Intl,
        MephistoI18n: {lang: 'de', errText: (k) => k, t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => v[x])},
        PuzzleDB: {count: async (site) => site ? stored[site] : {...stored, total: stored.li + stored.cc},
                   clear: async (site) => { cleared.push(site || 'all'); if (site) stored[site] = 0; else stored.li = stored.cc = 0; }}});
    vm.runInContext(declSrc(gj, 'groupDigits'), c);   // the counts are grouped like the page (VIS-FORMATS-4)
    const init = vm.runInContext('(function ' + gj.slice(a + 4, b + 6) + ')', c);
    init.call({});
    const flush = () => new Promise((r) => setTimeout(r, 5));
    await flush();
    await els.puzzle_db_clear_btn.fire('click');
    await flush();
    ok('GENERALJS-VIS-3: Remove all on a loaded database asks, naming the count grouped like the page, and Cancel removes nothing',
       asked.length === 1 && /1'234'567/.test(asked[0]) && cleared.length === 0 && stored.li === 1234567, [asked, cleared]);
    answer = true;
    await els.puzzle_db_clear_li_btn.fire('click');
    await flush();
    ok('GENERALJS-VIS-3: ...Remove Lichess asks too, and OK removes that site', asked.length === 2 && /Lichess/.test(asked[1]) && cleared.join() === 'li', [asked, cleared]);
    await els.puzzle_db_clear_cc_btn.fire('click');
    await flush();
    ok('GENERALJS-VIS-3: ...a site with nothing stored removes without asking', asked.length === 2 && cleared.join() === 'li,cc', [asked.length, cleared]);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-3 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 GENERALJS-VIS-20: the half-hour puzzle import shows percentage, rate, elapsed and ETA ----
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    const a = gj.indexOf('    initPuzzleDb() {'), b = gj.indexOf('\n    }\n', a);
    if (a < 0 || b < 0) { ok('GENERALJS-VIS-20: initPuzzleDb slices out of general.js', false); return; }
    const el = (id) => { const h = {}; return {id, disabled: false, textContent: '', value: '', files: [],
        addEventListener: (t, f) => { h[t] = f; }, fire: (t) => h[t](), click() {}}; };
    const els = {};
    for (const id of ['puzzle_db_btn', 'puzzle_db_clear_btn', 'puzzle_db_clear_li_btn', 'puzzle_db_clear_cc_btn', 'puzzle_db_file', 'puzzle_db_status']) els[id] = el(id);
    let now = 0;
    const lines = [];
    let finish;
    // a quarter of the bytes read after 100 s: 25%, 5 puzzles/s, 1.7 min elapsed, 300 s = 5 min to go
    const c = vm.createContext({console, Date: {now: () => now}, puzzleImport: {running: false, line: ''}, Intl, Chess: function () {},
        document: {getElementById: (id) => els[id] || null},
        MephistoI18n: {lang: 'en', errText: (k) => k, t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => v[x]), num: (x, d) => Number(x).toFixed(d)},
        PuzzleDB: {count: async () => ({li: 0, cc: 0, total: 0}),
                   importCsv: (f, progress) => { now = 100000; progress({rows: 500, kept: 400, bytes: 250, size: 1000});
                       lines.push(els.puzzle_db_status.textContent);
                       return new Promise((r) => { finish = () => r({rows: 500, kept: 0, site: 'li'}); }); }}});
    vm.runInContext(declSrc(gj, 'groupDigits'), c);
    const init = vm.runInContext('(function ' + gj.slice(a + 4, b + 6) + ')', c);
    init.call({});
    els.puzzle_db_file.files = [{name: 'lichess_db_puzzle.csv', size: 1000}];
    const run = els.puzzle_db_file.fire('change');
    await new Promise((r) => setTimeout(r, 5));
    finish();
    await run;
    ok('GENERALJS-VIS-20: the import line shows the byte percentage, the counts, the rate, the elapsed time and the ETA',
       lines[0] === 'Importing… 25% · 400 positions from 500 puzzles · 5 puzzles/s · 1.7 min, about 5 min left', lines);
})().catch(e => { fails++; console.log('FAIL GENERALJS-VIS-20 checks threw: ' + (e && e.stack || e)); });
// ---- audit 3.1.343 SHOT-SMALLPAGES-7: a search with no hit says so, the contents follow the folds, and a
// custom colour row hidden behind the palette answers through the palette row with a hint ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8');
    const fa = sp.indexOf('    wireFilter() {'), fn = sp.slice(fa, sp.indexOf('\n    }\n', fa) + 7);
    // a small DOM: tag, class, [attr] and [attr^="x"] selectors, comma lists, closest, ids
    class El {
        constructor(tag, cls = '', attrs = {}, kids = []) { this.tag = tag; this.cls = new Set(cls.split(' ').filter(Boolean)); this.attrs = attrs; this.parent = null; this.childNodes = []; this.hidden = false; this.style = {};
            const self = this; this.classList = {contains: c => self.cls.has(c), toggle: (c, on) => { on ? self.cls.add(c) : self.cls.delete(c); }};
            for (const k of kids) this.append(k); }
        append(k) { if (typeof k === 'string') k = {nodeType: 3, nodeValue: k, parent: this}; else k.parent = this; this.childNodes.push(k); }
        get nodeType() { return 1; }
        get textContent() { return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.textContent).join(''); }
        getAttribute(a) { return a in this.attrs ? this.attrs[a] : null; }
        matches(sel) { return sel.split(',').some(one => { one = one.trim();
            const m = one.match(/^([a-z0-9]*)((?:\.[\w-]+)*)(?:\[([\w-]+)(?:\^="([^"]*)")?\])?$/); if (!m) throw new Error('selector ' + one);
            return (!m[1] || m[1] === this.tag) && m[2].split('.').filter(Boolean).every(c => this.cls.has(c))
                && (!m[3] || (m[3] in this.attrs && (m[4] === undefined || String(this.attrs[m[3]]).startsWith(m[4])))); }); }
        querySelectorAll(sel) { const out = []; const walk = (e) => { for (const n of e.childNodes) if (n.nodeType === 1) { if (n.matches(sel)) out.push(n); walk(n); } }; walk(this); return out; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) { for (let e = this; e && e.nodeType === 1; e = e.parent) if (e.matches(sel)) return e; return null; }
    }
    const E = (tag, cls, attrs, ...kids) => new El(tag, cls, attrs, kids);
    const row = (label, attrs = {}) => E('div', 'set-row', attrs, E('div', 'set-lbl', {}, E('span', '', {}, label)));
    const box = E('input', '', {id: 'settings_filter'}); box.value = '';
    let listener = null; box.addEventListener = (t, f) => { listener = f; };
    const none = E('p', 'set-note', {id: 'settings_filter_none'}); none.hidden = true;
    const hint = E('p', 'set-note', {id: 'arrow_custom_hint'}); hint.hidden = true;
    const custom = E('div', 'hidden', {id: 'arrow_custom_block', 'data-filter-via': 'arrow_palette_row', 'data-filter-hint': 'arrow_custom_hint'},
        row('Line 1 Arrow'), row('Threat Arrow'));
    const palette = row('Arrow Palette', {id: 'arrow_palette_row'});
    const board = E('section', 'set-sec', {id: 'board_and_pieces'}, E('h3', 'set-h', {}, 'Board and pieces'), row('Pieces'));
    const arrows = E('section', 'set-sec', {id: 'arrow_colours'}, E('h3', 'set-h', {}, 'Arrow colours'), palette, hint, custom, row('Arrow Opacity'));
    const toc = E('ul', '', {id: 'toc'}, E('li', '', {}, E('a', '', {href: '#board_and_pieces'}, 'Board and pieces')),
        E('li', '', {}, E('a', '', {href: '#arrow_colours'}, 'Arrow colours')));
    const root = E('div', '', {}, box, none, board, arrows, toc);
    const byId = (id) => root.querySelectorAll('[id]').find(e => e.attrs.id === id) || null;
    const c = vm.createContext({document: {getElementById: byId, querySelectorAll: s => root.querySelectorAll(s)}});
    vm.runInContext('var page = {' + fn.trim() + '};', c);
    c.page.wireFilter();
    const look = (q) => { box.value = q; listener(); return {none: !none.hidden, hint: !hint.hidden,
        secs: [board, arrows].filter(s => !s.cls.has('filter-hidden')).map(s => s.attrs.id),
        toc: toc.querySelectorAll('li').filter(l => !l.cls.has('filter-hidden')).map(l => l.textContent),
        palette: !palette.cls.has('filter-hidden')}; };
    const miss = look('xyz');
    ok('SHOT-SMALLPAGES-7: a search with no hit shows the "no setting matches" line and folds every contents entry',
       miss.none && miss.secs.length === 0 && miss.toc.length === 0, miss);
    const threat = look('threat');
    ok('SHOT-SMALLPAGES-7: "threat" under the Default palette keeps Arrow colours, shows the palette row and the Custom hint',
       !threat.none && threat.hint && threat.palette && JSON.stringify(threat.secs) === '["arrow_colours"]' && JSON.stringify(threat.toc) === '["Arrow colours"]', threat);
    custom.classList.toggle('hidden', false);
    const shown = look('threat');
    ok('SHOT-SMALLPAGES-7: ...with Custom chosen the row itself shows, without the hint or the palette row',
       !shown.hint && !shown.palette && JSON.stringify(shown.secs) === '["arrow_colours"]', shown);
    custom.classList.toggle('hidden', true);
    const pieces = look('pieces'), empty = look('');
    ok('SHOT-SMALLPAGES-7: a hit elsewhere hides the hint and the line; an empty box shows every section and contents entry',
       !pieces.hint && !pieces.none && JSON.stringify(pieces.toc) === '["Board and pieces"]'
       && !empty.none && !empty.hint && empty.secs.length === 2 && empty.toc.length === 2, {pieces, empty});
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-6: Restore Defaults on Appearance keeps the language ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const sp = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    const ap = fs.readFileSync(ROOT + '/src/options/pages/settings/appearance/appearance.js', 'utf8').replace(/^import .*$/gm, '');
    const store = {language: '"de"', arrow_palette: '"custom"', arrow_color_threat: '"#123456"'};
    const shown = {};
    const c = vm.createContext({console, MephistoConfig: {get: (k) => store[k], remove: (k) => { delete store[k]; }, set: (k, v) => { store[k] = v; }}});
    vm.runInContext(sp + '\n' + ap.slice(0, ap.indexOf('\ndefine(')) + '\nvar page = new AppearanceSettings();', c);
    const fe = (name, dflt) => ({name, default: dflt, setValue: (v) => { shown[name] = v; }});
    c.page.formElements = [fe('language', 'en'), fe('arrow_palette', 'default'), fe('arrow_color_threat', '')];
    c.page.onResetConfigValues();
    ok('SHOT-SMALLPAGES-6: Appearance Restore Defaults keeps the stored language and shows it, not English',
       store.language === '"de"' && shown.language === 'de', [store, shown]);
    ok('SHOT-SMALLPAGES-6: ...and still resets the palette and the custom colours', !('arrow_palette' in store) && !('arrow_color_threat' in store)
       && shown.arrow_palette === 'default' && shown.arrow_color_threat === '', [store, shown]);
}
// ---- audit 3.1.343 SHOT-GEN-LIGHT-11: a settings label's info icon follows its last word ----
// The label flows as text (options.css), so the icon ends a wrapped label instead of floating at the
// column's far right. Whitespace before the icon (legacy rows, a separate .set-tip) would let it wrap
// alone onto a line of its own, so decorateTooltips removes it, inside .set-lbl only.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const spsrc = fs.readFileSync(ROOT + '/src/options/util/SettingsPage.js', 'utf8').replace(/^import .*$/m, '').replace('export class', 'class');
    // a DOM just big enough for decorateTooltips
    class Node {
        constructor(type, cls, text) { this.nodeType = type; this.className = cls || ''; this.childNodes = []; this.parentNode = null; this._text = text || ''; this.attrs = {}; }
        setAttribute(k, v) { this.attrs[k] = String(v); }   // the added icon is aria-hidden
        get classList() { return {contains: (c) => this.className.split(/\s+/).includes(c)}; }
        get textContent() { return this.nodeType === 3 ? this._text : this.childNodes.map(n => n.textContent).join(''); }
        set textContent(v) { if (this.nodeType === 3) this._text = v; else { this.childNodes = []; this.appendChild(new Node(3, '', v)); } }
        get previousSibling() { const s = this.parentNode && this.parentNode.childNodes; const i = s ? s.indexOf(this) : -1; return i > 0 ? s[i - 1] : null; }
        appendChild(n) { n.parentNode = this; this.childNodes.push(n); return n; }
        remove() { const s = this.parentNode.childNodes; s.splice(s.indexOf(this), 1); this.parentNode = null; }
        all() { return this.childNodes.flatMap(n => n.nodeType === 1 ? [n, ...n.all()] : []); }
        querySelector(sel) { return this.all().find(n => n.classList.contains(sel.slice(1))) || null; }
        closest(sel) { for (let n = this; n; n = n.parentNode) if (n.nodeType === 1 && n.classList.contains(sel.slice(1))) return n; return null; }
    }
    const el = (cls, ...kids) => { const n = new Node(1, cls); for (const k of kids) n.appendChild(typeof k === 'string' ? new Node(3, '', k) : k); return n; };
    const icon = () => el('material-icons info-tooltip', 'info');
    const tip = (...kids) => { const n = el('tooltipped', ...kids); n.attrs.tip = 1; return n; };
    const legacy = tip(el('', 'Personality'), ' ', icon());                  // <span>Personality</span> <i>
    const textFirst = tip('\n      Elo ', icon());                           // untranslated "Elo <i>"
    const fresh = tip(el('', 'Tablebase Arrow'));                            // the icon is added here
    const setTip = tip(icon()); setTip.className = 'set-tip tooltipped';
    const pondering = el('set-lbl', el('', 'Pondering'), '\n         ', setTip);
    const outside = tip('Foo ', icon());                                     // not a settings label
    const body = el('', el('set-lbl', legacy), el('set-lbl', textFirst), el('set-lbl', fresh), pondering, el('rv-head', outside));
    const c = vm.createContext({
        document: {querySelectorAll: (sel) => sel === '.tooltipped[data-tooltip]' ? body.all().filter(n => n.classList.contains('tooltipped') && n.attrs.tip) : [],
                   createElement: () => new Node(1)},
        M: {Tooltip: {init: () => {}}},
    });
    vm.runInContext(spsrc + '; SettingsPage.prototype.decorateTooltips.call(null);', c);
    const before = (n) => { const p = n.previousSibling; return p ? (p.nodeType === 3 ? JSON.stringify(p.textContent) : '<' + (p.className || 'span') + '>') : null; };
    ok('SHOT-GEN-LIGHT-11: a legacy icon after "<span>Personality</span> " follows the span directly', before(legacy.querySelector('.info-tooltip')) === '<span>', before(legacy.querySelector('.info-tooltip')));
    ok('SHOT-GEN-LIGHT-11: ..."Elo <i>" loses only the trailing space', before(textFirst.querySelector('.info-tooltip')) === '"\\n      Elo"', before(textFirst.querySelector('.info-tooltip')));
    ok('SHOT-GEN-LIGHT-11: ...an added icon follows its label', before(fresh.querySelector('.info-tooltip')) === '<span>' && fresh.childNodes.length === 2);
    ok('SHOT-GEN-LIGHT-11: ...a separate .set-tip follows "Pondering" directly', before(setTip) === '<span>' && pondering.childNodes.length === 2, before(setTip));
    ok('SHOT-GEN-LIGHT-11: ...a tooltip outside a settings label keeps its space', before(outside.querySelector('.info-tooltip')) === '"Foo "', before(outside.querySelector('.info-tooltip')));
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8');
    ok('SHOT-GEN-LIGHT-11: ...and the label flows as text with an inline, joined icon',
       !/\.set-lbl > span \{[^}]*inline-flex/.test(css) && /\.set-lbl:has\(> \.set-tip\) \{ display: block; \}/.test(css)
       && /\.set-lbl \.info-tooltip \{ display: inline;/.test(css) && /\.set-lbl \.info-tooltip::before \{ content: '\\2060'; font-family: sans-serif; \}/.test(css));
}
// ---- audit 3.1.343 SHOT-GEN-LIGHT-8 / SHOT-GEN-DARK-9 / SHOT-GEN-DARK-10 / SHOT-SMALLPAGES-10: options.css states ----
// Materialize's `.table-of-contents a:hover` / `a.active` (0,2,1) set 15px / 14px padding: every hover and
// scrollspy step moved the TOC label 4px and re-wrapped long entries. Hover and active keep the base padding
// and a 2px bar, hover before active (same specificity, so the later rule wins under the mouse), and the
// active entry stays at weight 400 (bold re-wrapped de "Jenseits der Engine" at 820px). The Custom arrow
// palette's last row sits in its own wrapper, so `.set-row:last-of-type` ate the hairline above Advanced.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m, i) => ({i, sel: m[1].trim(), decl: Object.fromEntries(
        m[2].split(';').map(d => d.split(':')).filter(p => p.length > 1).map(([k, ...v]) => [k.trim(), v.join(':').trim()]))}));
    const rule = (sel) => rules.filter(r => r.sel === sel).pop() || {i: -1, decl: {}};
    const base = rule('ul.table-of-contents a'), hover = rule('ul.table-of-contents a:hover'), active = rule('ul.table-of-contents a.active');
    const bar = (r) => (r.decl['border-left'] || '').split(/\s+/)[0];
    ok('SHOT-GEN-LIGHT-8: a hovered TOC entry keeps the base 10px padding and 2px bar',
       base.decl['padding-left'] === '10px' && hover.decl['padding-left'] === base.decl['padding-left'] && bar(hover) === '2px', hover.decl);
    ok('SHOT-GEN-DARK-10: ...so does the active entry, at weight 400',
       active.decl['padding-left'] === base.decl['padding-left'] && bar(active) === '2px' && /^(400|normal)?$/.test(active.decl['font-weight'] || ''), active.decl);
    ok('SHOT-GEN-DARK-9: ...and the active rule comes after hover, so its green bar wins under the mouse',
       hover.i >= 0 && active.i > hover.i && /--mp-on\b/.test(active.decl['border-left'] || ''), [hover.i, active.i]);
    const custom = rule('#arrow_custom_block > .set-row:last-of-type');
    ok('SHOT-SMALLPAGES-10: the Custom arrow palette\'s last row keeps its hairline above Advanced',
       /^1px solid /.test(custom.decl['border-bottom'] || ''), custom.decl);
}
// ---- audit 3.1.343 VIS-A11Y-5: a clicked options-page button keeps its own background ----
// Materialize's global `button:focus{background-color:#2ab7a9}` is (0,1,1) and beat these (0,1,0) class
// backgrounds, so a clicked stepper, Advanced fold, Key-moment chip or hand piece stayed solid teal until
// focus moved on. Each class restates its background under :focus, before any :hover/:active background.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const parse = (file) => [...fs.readFileSync(ROOT + file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
        .map((m, i) => ({i, sels: m[1].split(',').map(s => s.trim()), decl: Object.fromEntries(
            m[2].split(';').map(d => d.split(':')).filter(p => p.length > 1).map(([k, ...v]) => [k.trim(), v.join(':').trim()]))}));
    const bg = (r) => r.decl.background ?? r.decl['background-color'];
    const mat = fs.readFileSync(ROOT + '/lib/materialize/materialize.min.css', 'utf8');
    ok('VIS-A11Y-5: Materialize still paints every focused button teal (the rule these guard against)', /(^|[},])button:focus\{[^}]*background-color:#2ab7a9/.test(mat));
    for (const [file, cls] of [['/src/options/options.css', '.set-step-btn'], ['/src/options/options.css', '.set-adv-btn'],
                               ['/src/options/options.css', '.set-chip'], ['/src/options/pages/review/review.css', '.rv-key'],
                               ['/src/options/pages/review/review.css', '.rv-key-retry'], ['/src/options/pages/analysis/analysis.css', '.an-lg-handpc']]) {
        const rules = parse(file);
        const base = rules.filter(r => r.sels.includes(cls) && bg(r) !== undefined).pop();
        const focus = rules.filter(r => r.sels.includes(cls + ':focus') && bg(r) !== undefined).pop();
        const later = rules.filter(r => r.sels.some(s => s === cls + ':hover' || s === cls + ':active') && bg(r) !== undefined);
        ok(`VIS-A11Y-5: ${cls}:focus keeps the ${cls} background, ahead of its hover/active`,
           !!base && !!focus && bg(focus) === bg(base) && later.every(r => r.i > focus.i), [base && bg(base), focus && bg(focus)]);
    }
}
// ---- audit 3.1.343 SHOT-GEN-LIGHT-10: a clipped select label shows in full on hover ----
// The select's text box ends a long label in an ellipsis (the cloud engines lost "position leaves your
// machine" at every width), and nothing put the full label anywhere. options.js titles the box at hover
// time, only while it is clipped, so every writer of the value (Materialize, setValue, a language) is covered.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    const titleClippedSelect = vm.runInNewContext(declSrc(osrc, 'titleClippedSelect') + '; titleClippedSelect');
    const box = (value, scrollWidth, clientWidth) => ({value, scrollWidth, clientWidth, attrs: {},
        set title(v) { this.attrs.title = v; }, get title() { return this.attrs.title ?? ''; },
        removeAttribute(k) { delete this.attrs[k]; },
        closest(sel) { return sel === '.select-wrapper input.select-dropdown' ? this : null; }});
    const long = 'Stockfish 18 (online - chess-api.com, position leaves your machine)';
    const clipped = box(long, 430, 213);
    titleClippedSelect({target: clipped});
    ok('SHOT-GEN-LIGHT-10: a clipped select label is its own hover title', clipped.title === long, clipped.attrs);
    clipped.value = 'Stockfish 18'; clipped.scrollWidth = 90;
    titleClippedSelect({target: clipped});
    ok('SHOT-GEN-LIGHT-10: ...and drops it once the chosen label fits', !('title' in clipped.attrs), clipped.attrs);
    const other = {closest: () => null, attrs: {}};
    titleClippedSelect({target: other}); titleClippedSelect({target: {}}); titleClippedSelect({target: null});
    ok('SHOT-GEN-LIGHT-10: ...anything else under the mouse is left alone', Object.keys(other.attrs).length === 0);
    ok('SHOT-GEN-LIGHT-10: ...on every options page, from one document listener', /document\.addEventListener\('mouseover', titleClippedSelect\)/.test(osrc));
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-4 / SHOT-GEN-DARK-11: selects line up with the control column ----
// The column was 234px (200px under 1100px) while Materialize's content-box select input was 250px +
// 26/9px padding + 2px border = 287px (217px under 992px), so every select stuck 53px (17px) out left of
// the toggles and steppers. Both now read ONE width, --set-ctl-w, and the select is border-box, so its
// label box keeps 250px (180px): the fr/es labels sized for it still fit.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const raw = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    // rules with the media query they sit in ('' at top level)
    const rules = [];
    const walk = (src, media) => {
        for (let i = 0; i < src.length;) {
            const open = src.indexOf('{', i); if (open < 0) break;
            const head = src.slice(i, open).trim();
            let depth = 1, j = open + 1;
            for (; j < src.length && depth; j++) depth += src[j] === '{' ? 1 : src[j] === '}' ? -1 : 0;
            const body = src.slice(open + 1, j - 1);
            if (head.startsWith('@media')) walk(body, head);
            else rules.push({media, sels: head.split(',').map(s => s.trim()), decl: Object.fromEntries(
                body.split(';').map(d => d.split(':')).filter(p => p.length > 1).map(([k, ...v]) => [k.trim(), v.join(':').trim().replace(/\s*!important$/, '')]))});
            i = j;
        }
    };
    walk(raw, '');
    const COL = '.set-sec .set-ctl:not(.rv-oneline):not(:has(> .set-btn)):not(:has(> .set-ta))';
    const SEL = '.set-ctl .select-wrapper input.select-dropdown';
    const px = (v) => parseFloat(v) || 0;
    const at = (vw) => {   // the cascade for these two rules at viewport width vw (max-width queries only)
        const on = (m) => !m || (/max-width:\s*(\d+)px/.test(m) && vw <= +m.match(/max-width:\s*(\d+)px/)[1] && !/min-width/.test(m));
        const live = rules.filter(r => on(r.media));
        const get = (sel, prop) => live.filter(r => r.sels.includes(sel) && r.decl[prop] !== undefined).map(r => r.decl[prop]).pop();
        const vars = {}; for (const r of live) if (r.sels.includes(':root') && r.decl['--set-ctl-w']) vars.w = r.decl['--set-ctl-w'];
        const res = (v) => v && v.replace(/var\(--set-ctl-w\)/, vars.w);
        const col = res(get(COL, 'flex-basis')) || res((get(COL, 'flex') || '').split(/\s+/)[2]);
        const pad = (get(SEL, 'padding') || '').split(/\s+/).map(px);
        const border = px((get(SEL, 'border') || '').split(/\s+/)[0]) * 2;
        const w = px(res(get(SEL, 'width')));
        const outer = get(SEL, 'box-sizing') === 'border-box' ? w : w + pad[1] + pad[3] + border;
        return {col: px(col), outer, box: outer - pad[1] - pad[3] - border};
    };
    for (const vw of [1440, 1150, 1050, 900, 820]) {
        const g = at(vw);
        ok(`SHOT-SMALLPAGES-4: at ${vw}px a select is exactly as wide as the control column`, g.col > 0 && g.outer === g.col, g);
    }
    ok('SHOT-GEN-DARK-11: ...with a 250px label box on wide windows and 180px under 1100px', at(1440).box === 250 && at(1050).box === 180 && at(820).box === 180, [at(1440), at(1050)]);
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-12 / VIS-CSS-8: options links are the accent green in both themes ----
// Only html.dark recoloured links, so light mode kept materialize's a{color:#039be5}: 3.0:1 on white, under
// the 4.5:1 text needs, and the only cyan on the About, Getting Started and Disclaimers pages.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({sels: m[1].split(',').map(s => s.trim()), body: m[2]}));
    const linkColor = rules.filter(r => r.sels.includes('a')).map(r => /(?:^|;)\s*color:\s*([^;]+)/.exec(r.body)?.[1].trim()).filter(Boolean).pop();
    ok('SHOT-SMALLPAGES-12: a plain link takes --mp-on in every theme, not only under html.dark', linkColor === 'var(--mp-on)', linkColor);
    const theme = (sel) => Object.fromEntries([...(rules.find(r => r.sels.includes(sel))?.body || '').matchAll(/(--mp-[\w-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
    const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    for (const sel of [':root', 'html.dark']) {
        const t = theme(sel), c = t['--mp-on'] && t['--mp-bg'] ? cr(t['--mp-on'], t['--mp-bg']) : 0;
        ok(`VIS-CSS-8: ...and that green reads at 4.5:1 or better on the ${sel} page colour`, c >= 4.5, c.toFixed(2));
    }
}
// ---- audit 3.1.343 SHOT-GEN-DARK-6: dark mode shows the hovered and the arrow-key row of a select list ----
// Materialize paints both 8% black, 1.03:1 on --mp-raised, so no row lit up in dark mode, and its focus
// rule outranked li.selected, so the chosen row lost its green when the list opened. Each dark rule is
// html.dark plus materialize's own selector, so it always wins.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({sels: m[1].split(',').map(s => s.trim()), body: m[2]}));
    const decl = (sel, prop) => rules.filter(r => r.sels.includes(sel)).map(r => new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+)`).exec(r.body)?.[1].trim()).filter(Boolean).pop();
    const dark = Object.fromEntries([...(rules.find(r => r.sels.includes('html.dark'))?.body || '').matchAll(/(--mp-[\w-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
    const res = (v) => (/^var\((--mp-[\w-]+)\)$/.exec(v || '') || [])[1];
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
    const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    const D = 'html.dark ', HOV = '.select-dropdown.dropdown-content li:hover', KEY = 'body.keyboard-focused .select-dropdown.dropdown-content li:focus';
    for (const [what, sel] of [['hovered', D + HOV], ['arrow-key', D + KEY]]) {
        const v = res(decl(sel, 'background-color')), c = v && dark[v] ? cr(dark[v], dark['--mp-raised']) : 0;
        ok(`SHOT-GEN-DARK-6: the ${what} row stands out from the dark list (1.3:1 or more, was 1.03:1)`, c >= 1.3, [v, c.toFixed(2)]);
    }
    ok('SHOT-GEN-DARK-6: ...the chosen row keeps its green while hovered or focused',
        res(decl(D + HOV.replace('li:', 'li.selected:'), 'background-color')) === '--mp-on-soft'
        && res(decl(D + KEY.replace('li:', 'li.selected:'), 'background-color')) === '--mp-on-soft');
    ok('SHOT-GEN-DARK-6: ...and keyboard focus draws an accent bar, as materialize removes the li outline',
        /var\(--mp-on\)/.test(decl(D + KEY, 'box-shadow') || ''), decl(D + KEY, 'box-shadow'));
}
// ---- audit 3.1.343 SHOT-GEN-DARK-7: dark mode greys out a disabled select row ----
// html.dark's `.dropdown-content li > span` text colour (0,2,3) outranked materialize's li.disabled 30% black
// (0,2,2), so Panel Detail's disabled "Custom" read as pickable as Minimal/Standard/Full and lit up on hover.
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/options.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({sels: m[1].split(',').map(s => s.trim()), body: m[2]}));
    const decl = (sel, prop) => rules.filter(r => r.sels.includes(sel)).map(r => new RegExp(`(?:^|;)\\s*${prop}:\\s*([^;]+)`).exec(r.body)?.[1].trim()).filter(Boolean).pop();
    // specificity of a plain compound selector list: [ids, classes + pseudo-classes, elements]
    const spec = (sel) => [(sel.match(/#/g) || []).length, (sel.match(/\.|:(?!:)/g) || []).length, (sel.match(/(?:^|[\s>+~])[a-z]+/gi) || []).length];
    const beats = (a, b) => { const x = spec(a), y = spec(b); for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]; return true; };
    const DIS = 'html.dark .select-dropdown.dropdown-content li.disabled > span';
    ok('SHOT-GEN-DARK-7: a disabled row reads --mp-mute in dark mode', decl(DIS, 'color') === 'var(--mp-mute)', decl(DIS, 'color'));
    ok('SHOT-GEN-DARK-7: ...and that rule outranks the dark li > span text colour', beats(DIS, 'html.dark .dropdown-content li > span'), [spec(DIS)]);
    const HOV = 'html.dark .select-dropdown.dropdown-content li.disabled:hover';
    ok('SHOT-GEN-DARK-7: ...a hovered disabled row is not lit like a pickable one',
        decl(HOV, 'background-color') === 'transparent' && beats(HOV, 'html.dark .select-dropdown.dropdown-content li:hover') && spec(HOV).join() !== spec('html.dark .select-dropdown.dropdown-content li:hover').join(),
        decl(HOV, 'background-color'));
    ok('SHOT-GEN-DARK-7: ...and it shows the default cursor, not the pointer', decl('.select-dropdown.dropdown-content li.disabled', 'cursor') === 'default');
}
// ---- audit 3.1.343 SHOT-GEN-DARK-20 / SHOT-SMALLPAGES-5 / VIS-CSS-4: placeholders read --mp-mute ----
// materialize's ::placeholder #d1d1d1 is 1.5:1 on white and nearly --mp-text on the dark page, so an empty
// settings filter, hex field, PGN box or panel FEN box looked filled in. Both stylesheets now set --mp-mute
// with a selector that outranks materialize's bare ::placeholder (popup.html loads materialize AFTER popup.css).
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const parse = (file) => [...fs.readFileSync(ROOT + file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({sels: m[1].split(',').map(s => s.trim()), body: m[2]}));
    const elems = (sel) => (sel.replace(/::?[\w-]+/g, '').match(/(?:^|[\s>+~])[a-z]+/gi) || []).length;
    // the FIRST rule naming the selector that sets --mp-bg (popup.css has an earlier color-scheme-only one)
    const theme = (rules, sel) => Object.fromEntries([...(rules.find(r => r.sels.includes(sel) && /--mp-bg:/.test(r.body))?.body || '').matchAll(/(--mp-[\w-]+):\s*(#[0-9a-f]{6})/gi)].map(m => [m[1], m[2]]));
    const lum = (h) => [1, 3, 5].map(i => parseInt(h.substr(i, 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((s, v, i) => s + v * [.2126, .7152, .0722][i], 0);
    const cr = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); };
    for (const [file, dark] of [['/src/options/options.css', 'html.dark'], ['/src/popup/popup.css', 'body.mephisto-dark']]) {
        const rules = parse(file);
        for (const tag of ['input', 'textarea']) {
            const r = rules.filter(x => x.sels.includes(tag + '::placeholder')).pop();
            const c = r && /(?:^|;)\s*color:\s*([^;]+)/.exec(r.body)?.[1].trim();
            ok(`VIS-CSS-4: ${file.split('/').pop()} gives ${tag} placeholders --mp-mute, outranking materialize's bare ::placeholder`,
                c === 'var(--mp-mute)' && elems(tag + '::placeholder') > 0, c);
        }
        const L = theme(rules, ':root'), D = theme(rules, dark);
        const [lc, dc] = [cr(L['--mp-mute'] || '#000000', L['--mp-bg'] || '#000000'), cr(D['--mp-mute'] || '#000000', D['--mp-bg'] || '#000000')];
        ok(`SHOT-SMALLPAGES-5: ...${file.split('/').pop()} placeholders read 4.5:1 or better in both themes (was 1.5:1 light)`, lc >= 4.5 && dc >= 4.5, [lc.toFixed(2), dc.toFixed(2)]);
        const gap = D['--mp-text'] && D['--mp-mute'] ? cr(D['--mp-text'], D['--mp-mute']) : 0;
        ok(`SHOT-GEN-DARK-20: ...and in dark mode stay clearly dimmer than typed text (2:1 or more, #d1d1d1 was 1.3:1)`, gap >= 2, gap.toFixed(2));
    }
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-19: the options tab names the page in the UI language ----
// the static <title> read an English "Mephisto Options" on every page and in every language
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const settle = async () => { for (let i = 0; i < 6; i++) await sleep(5); };
    const doc = {}, win = {};
    const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
    const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
    const navUl = {id: 'nav-mobile', tagName: 'UL', classList: cls};
    const anchors = {};
    for (const p of ['settings/general', 'about']) {
        const li = {id: '', tagName: 'LI', classList: cls, parentElement: navUl};
        anchors[p] = {id: p, tagName: 'A', hash: '#' + p, classList: cls, parentElement: li, dataset: {i18n: 'nav_' + p}, addEventListener(t, f) { this.onclick = f; }};
    }
    // #title as the DOM has it: innerText and textContent are one text
    const title = {dataset: {}, _t: '', get innerText() { return this._t; }, set innerText(v) { this._t = v; }, get textContent() { return this._t; }};
    const de = {'nav_settings/general': 'Allgemeine Einstellungen', nav_about: 'Über'};
    let lang = 'en';
    const document = {title: 'Mephisto Options', addEventListener: on(doc), documentElement: {classList: cls},
        getElementById: (id) => anchors[id] || ({title, header: {scrollIntoView() {}}})[id] || null,
        querySelector: (s) => s === 'head' ? {appendChild() {}} : {innerHTML: ''},
        querySelectorAll: (s) => s === '#nav-mobile a.menu-item' ? Object.values(anchors) : [],
        getElementsByClassName: () => []};
    const loc = {h: '#about', get hash() { return this.h; }, set hash(v) { this.h = v.startsWith('#') ? v : '#' + v; }};
    const c = vm.createContext({console, setTimeout, Promise, JSON, Array, location: loc, document,
        M: {Sidenav: {init() {}}, ScrollSpy: {init: () => []}, Tooltip: {init() {}}},
        MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
        chrome: {storage: {onChanged: {addListener() {}}}},
        // apply() rewrites #title from its data-i18n key, as the real one does
        MephistoI18n: {use: async (l) => { lang = l; c.MephistoI18n.lang = l; }, lang: 'en',
            t: (k, fb) => lang === 'de' ? de[k] : fb,
            apply() { if (title.dataset.i18n && lang === 'de') title.innerText = de[title.dataset.i18n]; }},
        require: async (path, type = 'js') => type === 'html' ? {innerHTML: ''} : type === 'css' ? {} :
            {title: path.includes('about') ? 'About' : 'General Settings', page: {onInit() {}}}});
    c.window = c; c.addEventListener = on(win);
    vm.runInContext(osrc, c);
    (async () => {
        doc.DOMContentLoaded.forEach(f => f());
        await settle();
        const en = document.title;
        await c.applyLanguage('de');
        const deAbout = document.title;
        anchors['settings/general'].onclick({target: anchors['settings/general']});
        await settle();
        ok('SHOT-SMALLPAGES-19: the options tab names the page, not "Mephisto Options"', en === 'Mephisto: About', en);
        ok('...a language change renames the tab, and a page change follows in that language',
           deAbout === 'Mephisto: Über' && document.title === 'Mephisto: Allgemeine Einstellungen', [deAbout, document.title]);
        const html = fs.readFileSync(ROOT + '/src/options/options.html', 'utf8');
        ok('...the static <title> shown before the script runs carries no English "Options"', /<title>Mephisto<\/title>/.test(html), /<title>[^<]*/.exec(html)?.[0]);
    })();
}
// ---- audit 3.1.343 SHOT-GEN-LIGHT-9: the section nav lights Updates (or the clicked one) at the bottom ----
// ScrollSpy lights the first section crossing 200 px below the top; the short last sections never get
// there, so at the bottom Hotkeys kept the light while Diagnostics and Updates were on screen
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8');
    let fn = null;
    try { fn = declSrc(osrc, 'fixTocAtBottom'); } catch (e) { /* reported below */ }
    const ids = ['engine', 'timing', 'hotkeys', 'diagnostics', 'updates'];
    // section tops on the page; the viewport is 1000 px over a 3000 px page
    const tops = {engine: 0, timing: 1000, hotkeys: 2000, diagnostics: 2500, updates: 2750};
    const root = {scrollTop: 0, scrollHeight: 3000};
    const lit = new Set(['hotkeys']);   // ScrollSpy's light at the bottom
    const links = Object.fromEntries(ids.map(id => [id, {classList: {toggle: (c, on) => on ? lit.add(id) : lit.delete(id)}}]));
    const secs = ids.map(id => ({id, offsetHeight: 200, getBoundingClientRect: () => ({bottom: tops[id] + 200 - root.scrollTop})}));
    const c = vm.createContext({window: {innerHeight: 1000},
        M: {ScrollSpy: {_visibleElements: [{attr: () => 'timing'}]}},
        document: {scrollingElement: root, querySelectorAll: () => secs,
            querySelector: (s) => links[/#([\w-]+)"/.exec(s)?.[1]] || null}});
    if (fn) vm.runInContext('let tocPinned = null, tocOverride = false;\n' + fn + '\nthis.fix = fixTocAtBottom; this.pin = (id) => { tocPinned = id; };', c);
    const run = () => { if (c.fix) c.fix(); return [...lit].join(); };
    root.scrollTop = 2000;
    ok('SHOT-GEN-LIGHT-9: at the bottom of the page the nav lights the last section, Updates, not Hotkeys', run() === 'updates', run());
    c.pin?.('diagnostics');
    ok('...after a nav click on Diagnostics it lights Diagnostics, which the page cannot scroll any higher', run() === 'diagnostics', run());
    c.pin?.('engine');
    ok('...a pin whose section has scrolled off screen yields to the last section', run() === 'updates', run());
    root.scrollTop = 1200;
    ok('...off the bottom the light goes back to ScrollSpy\'s own pick', run() === 'timing', run());
    lit.clear(); lit.add('engine'); root.scrollTop = 0; root.scrollHeight = 900;
    ok('...a page that does not scroll keeps ScrollSpy\'s light', run() === 'engine', run());
}
// ---- SHOT-GEN-LIGHT-9 follow-up: a resize at the bottom outlasts ScrollSpy's 200 ms resize throttle ----
// ScrollSpy's throttled resize pass landed after the one-frame fix and put Hotkeys back, with no scroll to correct it
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const osrc = fs.readFileSync(ROOT + '/src/options/options.js', 'utf8').replace(/^import .*$/m, '');
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));
    const doc = {}, win = {};
    const on = (m) => (t, f) => (m[t] = m[t] || []).push(f);
    const cls = {add() {}, remove() {}, contains: () => false, toggle() {}};
    const ids = ['engine', 'timing', 'hotkeys', 'diagnostics', 'updates'];
    const tops = {engine: 0, timing: 1000, hotkeys: 2000, diagnostics: 2500, updates: 2750};
    const root = {scrollTop: 2000, scrollHeight: 3000};   // at the bottom of a 3000 px page, 1000 px viewport
    const lit = new Set(['hotkeys']);
    const links = Object.fromEntries(ids.map(id => [id, {classList: {toggle: (c, on) => on ? lit.add(id) : lit.delete(id)}}]));
    const secs = ids.map(id => ({id, offsetHeight: 200, getBoundingClientRect: () => ({bottom: tops[id] + 200 - root.scrollTop})}));
    const nav = {id: 'settings/general', tagName: 'A', hash: '#settings/general', classList: cls, dataset: {},
        parentElement: {id: 'nav-mobile', tagName: 'UL', classList: cls}, addEventListener() {}};
    const title = {dataset: {}, innerText: '', textContent: ''};
    let frames = [];
    const flush = () => { const f = frames; frames = []; f.forEach(cb => cb()); };
    const document = {title: '', addEventListener: on(doc), documentElement: {classList: cls}, scrollingElement: root,
        getElementById: (id) => id === 'settings/general' ? nav : id === 'title' ? title : id === 'header' ? {scrollIntoView() {}} : null,
        querySelector: (s) => s === 'head' ? {appendChild() {}} : links[/a\[href="#([\w-]+)"\]/.exec(s)?.[1]] || {innerHTML: ''},
        querySelectorAll: (s) => s === '.scrollspy' ? secs : [],
        getElementsByClassName: () => []};
    const c = vm.createContext({console, setTimeout, clearTimeout, Promise, JSON, Array, location: {hash: '#settings/general'}, document,
        innerHeight: 1000, requestAnimationFrame: (cb) => frames.push(cb),
        M: {Sidenav: {init() {}}, ScrollSpy: {init: () => [], _visibleElements: []}, Tooltip: {init() {}}},
        MephistoConfig: {get: () => null, ready: Promise.resolve(), themeIsDark: () => false},
        chrome: {storage: {onChanged: {addListener() {}}}},
        MephistoI18n: {use: async () => {}, lang: 'en', t: (k, fb) => fb, apply() {}},
        require: async (path, type = 'js') => type === 'html' ? {innerHTML: ''} : type === 'css' ? {} : {title: 'General Settings', page: {onInit() {}}}});
    c.window = c; c.addEventListener = on(win);
    vm.runInContext(osrc, c);
    (async () => {
        doc.DOMContentLoaded.forEach(f => f());
        for (let i = 0; i < 6; i++) await sleep(5);   // the page load resets the nav state
        (win.resize || []).forEach(f => f());
        setTimeout(() => lit.add('hotkeys'), 200);    // ScrollSpy's throttled resize pass relights Hotkeys
        flush();
        const first = [...lit].join();
        await sleep(320);
        flush();
        ok('SHOT-GEN-LIGHT-9: a resize at the bottom lights Updates a frame later', first === 'updates', first);
        ok('...and still after ScrollSpy\'s 200 ms throttled resize pass relit Hotkeys', [...lit].join() === 'updates', [...lit].join());
    })();
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-3: the About picture never runs past its text column ----
// a fixed 500px cap on the 1259px source ran into the sticky contents nav at 820px and off a 600px window
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const css = fs.readFileSync(ROOT + '/src/options/pages/about/about.css', 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = /(?:^|\})\s*img\s*\{([^}]*)\}/.exec(css)?.[1] || '';
    const max = /max-width:\s*([^;]+);/.exec(rule)?.[1].trim();
    // a 500px cap alone, or no cap at all, both let the picture outgrow a column narrower than itself
    const capsAtColumn = /^min\(\s*500px\s*,\s*100%\s*\)$|^min\(\s*100%\s*,\s*500px\s*\)$|^100%$/.test(max || '');
    ok('SHOT-SMALLPAGES-3: the About picture caps at its column width, not a fixed 500px', capsAtColumn, max);
    ok('...and keeps its aspect ratio as it shrinks (height auto)', /height:\s*auto\s*;/.test(rule), rule.trim());
}
// ---- audit 3.1.343 VIS-CSS-27 / SHOT-SMALLPAGES-17: the About page is translated, not English around one translated line ----
// only err.see_readme carried a key, so a German page read English, one German paragraph, English
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const html = fs.readFileSync(ROOT + '/src/options/pages/about/about.html', 'utf8');
    const locDir = path.join(ROOT, 'src/i18n/locales');
    const locs = Object.fromEntries(fs.readdirSync(locDir).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'))]));
    // the words apply() leaves alone: a data-i18n-html block is replaced whole, a data-i18n the text right after its tag
    const untranslated = html.replace(/<(\w+)[^>]*\bdata-i18n-html="[^"]+"[^>]*>[\s\S]*?<\/\1>/g, '')
        .replace(/(<\w+[^>]*\bdata-i18n="[^"]+"[^>]*>)[^<]*/g, '$1')
        .replace(/<[^>]+>/g, ' ').replace(/&\w+;/g, ' ').split(/\s+/).filter(Boolean);
    ok('VIS-CSS-27: every word on the About page sits under a translation key', untranslated.length === 0, untranslated.slice(0, 8));
    const keys = [...new Set([...html.matchAll(/data-i18n(?:-html)?="([^"]+)"/g)].map(m => m[1]))];
    const bad = [];
    for (const [lang, d] of Object.entries(locs)) for (const k of keys) {
        if (typeof d[k] !== 'string' || !d[k].trim()) bad.push(`${lang}:${k} missing`);
        else if (lang !== 'en' && d[k] === locs.en[k]) bad.push(`${lang}:${k} is the English text`);
        // a translation keeps every link of the English
        const hrefs = (s) => [...s.matchAll(/href="([^"]+)"/g)].map(m => m[1]).join();
        if (d[k] && hrefs(d[k]) !== hrefs(locs.en[k] || '')) bad.push(`${lang}:${k} links differ`);
    }
    ok('VIS-CSS-27: ...each of its keys is in all 14 locales, translated, with the English links', keys.length >= 15 && Object.keys(locs).length === 14 && bad.length === 0, [keys.length, bad.slice(0, 5)]);
    const en = keys.map(k => locs.en[k]).join(' ');
    ok('SHOT-SMALLPAGES-17: GitHub is spelled one way and "chess tournament" takes no capital', !/Github|Chess tournament/.test(en + html) && /GitHub: Mephisto/.test(en) && /a chess tournament/.test(en));
}
// ---- audit 3.1.343 VIS-I18N-2: Getting Started and Disclaimers are translated too, the ban warning included ----
// both pages had no key at all, and their page modules never ran apply(), so even keyed text stayed English
// after an in-page navigation (the shell translates the document only before a page is injected)
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const locDir = path.join(ROOT, 'src/i18n/locales');
    const locs = Object.fromEntries(fs.readdirSync(locDir).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'))]));
    // the one English word a locale keeps on purpose: German calls the setting itself "Autoplay"
    const SAME_AS = {'de:gs.autoplay': 'panel.autoplay'};
    for (const page of ['getting-started', 'disclaimers']) {
        const html = fs.readFileSync(ROOT + `/src/options/pages/${page}/${page}.html`, 'utf8');
        const untranslated = html.replace(/<(\w+)[^>]*\bdata-i18n-html="[^"]+"[^>]*>[\s\S]*?<\/\1>/g, '')
            .replace(/(<\w+[^>]*\bdata-i18n="[^"]+"[^>]*>)[^<]*/g, '$1')
            .replace(/<[^>]+>/g, ' ').replace(/&\w+;/g, ' ').split(/\s+/).filter(Boolean);
        ok(`VIS-I18N-2: every word on ${page} sits under a translation key`, untranslated.length === 0, untranslated.slice(0, 8));
        const keys = [...new Set([...html.matchAll(/data-i18n(?:-html)?="([^"]+)"/g)].map(m => m[1]))];
        const hrefs = (s) => [...s.matchAll(/href="([^"]+)"/g)].map(m => m[1]).join();
        const bad = [];
        for (const [lang, d] of Object.entries(locs)) for (const k of keys) {
            if (typeof d[k] !== 'string' || !d[k].trim()) { bad.push(`${lang}:${k} missing`); continue; }
            const same = SAME_AS[`${lang}:${k}`];
            if (lang !== 'en' && d[k] === locs.en[k] && !(same && d[same] === d[k])) bad.push(`${lang}:${k} is the English text`);
            if (hrefs(d[k]) !== hrefs(locs.en[k] || '')) bad.push(`${lang}:${k} links differ`);
        }
        ok(`VIS-I18N-2: ...each ${page} key is in all 14 locales, translated, with the English links`, keys.length >= 9 && Object.keys(locs).length === 14 && bad.length === 0, [keys.length, bad.slice(0, 5)]);
        // the page module, run as options.js loads it: its onInit translates the injected page
        const js = fs.readFileSync(ROOT + `/src/options/pages/${page}/${page}.js`, 'utf8').replace(/^import[^\n]*\n/m, '');
        let mod = null, applied = [];
        const c = vm.createContext({define: (m) => { mod = m; }, document: {id: 'doc'}, MephistoI18n: {apply: (el) => applied.push(el)}});
        vm.runInContext(js, c);
        mod?.page?.onInit?.(() => true);
        ok(`VIS-I18N-2: ...and the ${page} module translates its page when it is injected`, applied.length === 1 && applied[0] === c.document, applied.length);
    }
    const dh = fs.readFileSync(ROOT + '/src/options/pages/disclaimers/disclaimers.html', 'utf8');
    ok('VIS-I18N-2: the account-ban warning is one of the translated lines', /data-i18n-html="disc\.ban_warning"/.test(dh) && Object.values(locs).every(d => /<b>[^<]+<\/b>/.test(d['disc.ban_warning'] || '')));
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-13: an outside link on About / Getting Started / Disclaimers opens a new tab ----
// with no target the click took the options tab itself to lichess or GitHub; a data-i18n-html line rebuilds its
// link from the locale string, so the locales must carry the target too, not just the markup
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const locDir = path.join(ROOT, 'src/i18n/locales');
    const locs = Object.fromEntries(fs.readdirSync(locDir).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'))]));
    const sameTab = (s) => [...s.matchAll(/<a\b[^>]*\bhref="https?:[^>]*>/g)].map(m => m[0]).filter(a => !/\btarget="_blank"/.test(a) || !/\brel="[^"]*\bnoopener\b[^"]*"/.test(a));
    const bad = [];
    let links = 0;
    for (const page of ['about', 'getting-started', 'disclaimers']) {
        const html = fs.readFileSync(ROOT + `/src/options/pages/${page}/${page}.html`, 'utf8');
        links += (html.match(/<a\b[^>]*\bhref="https?:/g) || []).length;
        bad.push(...sameTab(html).map(a => `${page}: ${a}`));
        for (const m of html.matchAll(/data-i18n-html="([^"]+)"/g))
            for (const [lang, d] of Object.entries(locs)) bad.push(...sameTab(d[m[1]] || '').map(a => `${lang}:${m[1]}: ${a}`));
    }
    ok('SHOT-SMALLPAGES-13: every outside link on the three prose pages, markup and all 14 locales, opens in a new tab', links >= 7 && bad.length === 0, [links, bad.slice(0, 4)]);
}
// ---- audit 3.1.343 SHOT-SMALLPAGES-14: Getting Started names the modes the Moves select really offers ----
// it described a "Best Move" default the select never had, left Manual Mode out and called the panel a popup
// window; checked per locale, since each heading must carry the select's own label in that language
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const path = require('path');
    const locDir = path.join(ROOT, 'src/i18n/locales');
    const locs = Object.fromEntries(fs.readdirSync(locDir).filter(f => f.endsWith('.json')).map(f => [f.slice(0, -5), JSON.parse(fs.readFileSync(path.join(locDir, f), 'utf8'))]));
    const gen = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.html', 'utf8');
    const sel = gen.match(/<select id="moves_view">([\s\S]*?)<\/select>/)[1];
    const optKeys = [...sel.matchAll(/data-i18n="([^"]+)"/g)].map(m => m[1]);
    const gs = fs.readFileSync(ROOT + '/src/options/pages/getting-started/getting-started.html', 'utf8');
    const headKeys = [...gs.matchAll(/<h5 data-i18n="([^"]+)"/g)].map(m => m[1]);
    const missing = [];
    for (const [lang, d] of Object.entries(locs)) for (const k of optKeys)
        if (!headKeys.some(h => (d[h] || '').startsWith(d[k]))) missing.push(`${lang}:${k} "${d[k]}"`);
    ok('SHOT-SMALLPAGES-14: every Moves option has a Getting Started heading that starts with its label, in all 14 locales',
       optKeys.length === 5 && Object.keys(locs).length === 14 && missing.length === 0, missing.slice(0, 6));
    const en = [...gs.matchAll(/data-i18n(?:-html)?="(gs\.[^"]+)"/g)].map(m => locs.en[m[1]] || '').join(' ');
    ok('SHOT-SMALLPAGES-14: ...no "Best Move" mode and no popup window in the English guide', !/Best Move|popup window/.test(en + gs), (en + gs).match(/.{0,30}(Best Move|popup window).{0,30}/));
}
// ---- TRICKY-CHIP: the badge filter lists Tricky in chess.com's colour, with a translated hover text saying what it is ----
{
    const {ok, el, general} = G7;
    const els = {live_classify_which: el(), live_classify_which_row: el(), live_classify_checkbox: el({checked: true}), class_on_board_checkbox: el({checked: false})};
    const asked = [];
    const {page} = general({getElementById: (id) => els[id] || null}, {MephistoConfig: {get: () => null, set() {}},
        MephistoI18n: {t: (k, d) => { asked.push(k); return 'Tricky: "a" <b>'; }}});
    page.initClassifyChips();
    const chip = (els.live_classify_which.innerHTML.match(/<button[^>]*data-k="tricky"[^>]*>.*?<\/button>/) || [''])[0];
    ok('TRICKY-CHIP: the tricky chip is on by default, #7a66f4, titled from rv.tip.class_tricky with its markup escaped',
       /class="set-chip on"/.test(chip) && /background:#7a66f4/.test(chip) && chip.includes('title="Tricky: &#34;a&#34; &#60;b&#62;"') && asked.includes('rv.tip.class_tricky'), chip);
    ok('TRICKY-CHIP: ...and no other chip carries a title', (els.live_classify_which.innerHTML.match(/ title="/g) || []).length === 1);
}
// ---- TRICKY-MIGRATE: a badge list saved before Tricky existed gets it once, nothing else turned back on ----
{
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const cs = fs.readFileSync(ROOT + '/src/scripts/config-store.js', 'utf8');
    // storage persists across boots, so a second load sees what the first one wrote
    const boot = async (disk) => {
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => ({...disk}),
            set(o) { Object.assign(disk, o); }, remove(k) { delete disk[k]; }}, onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        return {which: c.MephistoConfig.get('live_classify_which') ?? null, flag: c.MephistoConfig.get('__tricky_badge') ?? null};
    };
    const old = {live_classify_which: JSON.stringify(['brilliant', 'great', 'blunder'])};
    const later = {live_classify_which: JSON.stringify(['brilliant']), __tricky_badge: '1'};
    const has = {live_classify_which: JSON.stringify(['tricky', 'blunder'])};
    const fresh = {}, bad = {live_classify_which: 'x{'}, none = {live_classify_which: '[]'};
    (async () => {
        const a = await boot(old), a2 = await boot(old);
        ok('TRICKY-MIGRATE: an old list gains tricky at the end, every class the user turned off stays off',
           a.which === JSON.stringify(['brilliant', 'great', 'blunder', 'tricky']) && a.flag === '1', a);
        ok('TRICKY-MIGRATE: ...and only once: the next load leaves it as it is', a2.which === a.which && JSON.parse(old.live_classify_which).filter(k => k === 'tricky').length === 1, {a2, disk: old});
        const l = await boot(later);
        ok('TRICKY-MIGRATE: a list saved after the change without tricky (turned off on purpose) stays without it', l.which === JSON.stringify(['brilliant']), l);
        const h = await boot(has);
        ok('TRICKY-MIGRATE: a list that already holds tricky is not doubled', h.which === JSON.stringify(['tricky', 'blunder']) && h.flag === '1', h);
        const f = await boot(fresh), b = await boot(bad);
        ok('TRICKY-MIGRATE: no saved list (every class on) writes none; a corrupt one is left to the readers', f.which === null && f.flag === '1' && b.which === 'x{' && b.flag === '1', {f, b});
        const e = await boot(none);
        ok('TRICKY-MIGRATE: an empty list (every badge turned off) stays empty', e.which === '[]' && e.flag === '1', e);
        // unreadable storage: nothing is known, so nothing is written and the next good load migrates
        const c = vm.createContext({console, location: {protocol: 'https:'}, chrome: {storage: {local: {get: async () => { throw new Error('io'); },
            set() { throw new Error('no write expected'); }, remove() {}}, onChanged: {addListener() {}}}}});
        c.self = c; c.window = c;
        vm.runInContext(cs, c);
        await c.MephistoConfig.ready;
        ok('TRICKY-MIGRATE: an unreadable storage read sets no marker', (c.MephistoConfig.get('__tricky_badge') ?? null) === null);
    })().catch(e => { fails++; console.log('FAIL TRICKY-MIGRATE threw: ' + (e && e.stack || e)); });
}
// ---- audit 3.1.347 BUG-01: Download tables used a `num` that general.js never declared ----
// The checks above handed the run its own `num`, so they passed while the button died on "Reading the file list...".
(async () => {
    const ok = (name, cond, got) => { if (cond) console.log('ok   ' + name); else { fails++; console.log(`FAIL ${name}${got === undefined ? '' : '  (got ' + JSON.stringify(got) + ')'}`); } };
    const gj = fs.readFileSync(ROOT + '/src/options/pages/settings/general/general.js', 'utf8');
    // the whole module's top level, so an undeclared name stays undeclared; only the browser is stubbed
    const run = async (kind, over = {}) => {
        const log = [], els = {}, asked = [];
        const c = vm.createContext({console: {warn() {}, log() {}}, AbortController, setTimeout, clearTimeout, define() {}, Math, Date, String, Promise,
            document: {getElementById: (id) => (els[id] = els[id] || {id, value: '', textContent: '', disabled: false})},
            chrome: {permissions: {request: async () => true}}, confirm: (q) => { asked.push(q); return false; },
            fetch: async () => ({ok: true, text: async () => Array.from({length: 1200}, (_, i) =>
                `<a href="K${i}vK.rtbw">K${i}vK.rtbw</a>   07-Dec-2013 02:14   ${kind === 'big' ? 1e9 : 100}`).join('\n')}),
            MephistoTbStore: {getHandle: async () => ({requestPermission: async () => 'granted',
                getFileHandle: async () => ({getFile: async () => ({size: 100})})})},
            MephistoI18n: {errText: (k, v) => `ERR ${k} ${v?.detail || ''}`, num: (x, d = 0) => x.toFixed(d),
                t: (k, d, v) => d.replace(/\{(\w+)\}/g, (m, x) => (v && x in v ? String(v[x]) : m))}, ...over});
        c.self = c; c.window = c;
        vm.runInContext(['$', 'groupDigits', 'TB_BASE', 'TB_DIRS', 'tbChosenDirs', 'tbParallel', 'tbEta', 'tbPct', 'clockTime', 'tbParseIndex',
            'TB_WAITS', 'TB_STALL_MS', 'tbSleep', 'tbGet', 'tbDownload', 'tbBtn', 'downloadTablebases'].map(n => declSrc(gj, n)).join('\n')
            + (/^const fmtNum = .*$/m.exec(gj)?.[0] || ''), c);
        els.tb_download_men = {value: '345'}; els.tb_download_kind = {value: 'wdl'};
        let threw = null;
        try { await vm.runInContext('downloadTablebases', c)((t, bad) => log.push((bad ? '[BAD] ' : '') + t), () => {}); } catch (e) { threw = String(e); }
        return {last: log[log.length - 1], threw, asked, button: els.tb_download?.textContent, claimed: vm.runInContext('tbDownload.run', c)};
    };
    let r = await run('there');
    ok('BUG-01 (3.1.347): Download tables runs to its summary on the names general.js declares, counts grouped',
       !r.threw && /^Done\. 0 downloaded \(0 MB\), 1'200 already there/.test(r.last), r);
    r = await run('big');
    ok('BUG-01 (3.1.347): ...and asks before a set over 10 GB', !r.threw && r.asked.length === 1 && /1'200 files, about 1'200 GB/.test(r.asked[0]) && /^Cancelled/.test(r.last), r);
    r = await run('big', {confirm: () => { throw new Error('no dialogs here'); }});
    ok('BUG-01 (3.1.347): an unexpected failure ends on an error line, not on "Reading the file list", with the button back',
       !r.threw && /^\[BAD\] ERR MPH-T07 no dialogs here/.test(r.last) && r.claimed === null && r.button === 'Download tables', r);
})().catch(e => { fails++; console.log('FAIL BUG-01 (3.1.347) threw: ' + (e && e.stack || e)); });
