// README pictures, taken from the REAL unpacked extension in Chrome for Testing.
//
//   node test/screenshots.mjs [--out docs] [--only analysis-lines,hotkeys] [--chrome <path>] [--headless]
//                             [--tetrarch <its folder>] [--trapdoor <engine binary>]
//
// puppeteer must be resolvable, the same way test/run-harness.js finds it (NODE_PATH works: it is
// loaded through createRequire). Headed by default; CI passes --headless, with no virtual display
// (.github/workflows/screenshots.yml). Output names are the README's docs/*.png.
// About 3-6 min: 10-30 s per panel shot, and the review shot analyses a whole game.
//
// The pages behind the panel are stand-ins (shot-pages.mjs): no site is contacted. four-player and trap-door need
// their engine, which is not in this repo: without its option such a shot is left out. puzzle-database also writes
// the clip (.mp4 and .gif), which needs ffmpeg.
//
// How the panel is found: it lives in a CLOSED shadow root under an anonymous <div>, which page JS
// cannot enter, but CDP DOM.getDocument {pierce: true} walks closed roots too. It is opened with the
// toolbar button (triggerAction), which also gives the extension the tab for reading the screen.
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {analysis, canvasBoard, fourPlayer, puzzleCsv, puzzles, video} from './shot-pages.mjs';

const require = createRequire(import.meta.url);
let puppeteer;
try { puppeteer = require('puppeteer'); }
catch (e) { console.error('screenshots: puppeteer not resolvable -- set NODE_PATH to a node_modules that has it'); process.exit(2); }
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Settings every shot starts from. Values are JSON strings, as config-store.js stores them. One
// thread keeps a CI runner (and a laptop) responsive; the two flags are first-run notices that
// would otherwise sit in the panel. The look is the `theme` key: the fresh profile's onInstalled
// stores "system", which beats the retired dark_mode key and is light in headless Chrome (CI).
const SEED = {threads: 1, rv_threads: 1, theme: 'dark', engine_advised: true, calibrated: true,
              calibrate_pending: false, engine: 'stockfish-19-nnue', multiple_lines: 1, explorer: false,
              // every shot is seeded ON TOP of this, and storage persists between shots: without a
              // base variant, the atomic shot's setting leaked into every shot after it
              variant: 'chess'};
const COLLE = 'rnbqkb1r/ppp1pppp/5n2/3p4/3P4/4PN2/PPP2PPP/RNBQKB1R b KQkq - 0 3';
// What the masters database gave for COLLE. It answers only with a personal token, so the pictures keep the numbers.
const EXPLORER = {opening: {eco: 'D04', name: "Queen's Pawn Game: Colle System"}, moves: [['e7e6', 'e6', 528, 910, 382], ['c7c5', 'c5', 321, 749, 458],
    ['c7c6', 'c6', 183, 322, 227], ['c8f5', 'Bf5', 170, 243, 195], ['g7g6', 'g6', 124, 228, 166]]
    .map(([uci, san, white, draws, black]) => ({uci, san, white, draws, black}))};
// A game made up for the picture: no game of real people stands in the README.
const GAME = `[Event "Example game"]
[Date "2026.12.27"]
[White "Rookwood"]
[Black "Knightley"]
[Result "1-0"]

1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Nf3 Be7 5. Bg5 O-O 6. e3 h6 7. Bxf6 Bxf6 8. Qc2 Nc6 9. a3 Re8 10. Rd1 a6 11. Be2 Rf8
12. b4 Ne7 13. h4 Nf5 14. h5 Kh8 15. g4 Ne7 16. Qc1 dxc4 17. e4 b5 18. g5 hxg5 19. Nxg5 Nd5 20. Nf3 Nxc3 21. Qxc3 a5
22. Kf1 Ba6 23. Ne5 Bxe5 24. h6 g5 25. dxe5 axb4 26. Qf3 f5 27. Rxd8 Raxd8 28. Qh5 bxa3 29. Qxg5 Rd7 30. f4 a2
31. Kf2 Bb7 32. Rd1 Rdf7 33. Bh5 Rg8 34. Rd8 Re8 35. Rxe8+ Rf8 36. Qg7# 1-0
`;
const RING = '1. g4 f5 2. f4 Kf7 3. Kf2 g5 4. d3 b6 5. Nf3 d5 6. e3 Kg6 7. Bd2 c5 8. b3 e6';
const CASTLED = 'r1bq1rk1/pppp1ppp/2n2n2/2b1p3/2B1P3/2NP1N2/PPP2PPP/R1BQK2R w KQ - 5 6';
// `page` is what stands behind the panel, `tab` the tab of the panel that is opened, `act` what is done before the picture
const SHOTS = [
    {name: 'analysis-lines', cfg: {multiple_lines: 5}, page: analysis(CASTLED)},
    {name: 'multiple-lines', cfg: {multiple_lines: 3},
     page: analysis('rnbqkb1r/ppp2ppp/4pn2/3p4/2PP4/2N5/PP2PPPP/R1BQKBNR w KQkq - 2 4')},
    {name: 'maia3', cfg: {engine: 'maia3', maia3_elo: 1500, multiple_lines: 3}, tab: 'engine',
     page: analysis('rnbqkb1r/pp2pppp/3p1n2/8/3NP3/8/PPP2PPP/RNBQKB1R w KQkq - 1 5')},
    {name: 'variants', cfg: {engine: 'fairy-stockfish-14-nnue', variant: 'atomic', multiple_lines: 2}, tab: 'engine',
     page: analysis('rnbqkbnr/ppp1p1pp/5p2/3p4/8/4PN2/PPPP1PPP/RNBQKB1R w KQkq - 0 3', 'atomic', ['Nf3', 'f6', 'e3', 'd5'])},
    {name: 'opening-explorer', height: 700, cfg: {explorer: true, help_mode: true}, tab: 'engine',
     refuse: /Explorer unavailable|Explorer needs a Lichess API token/, page: analysis(COLLE)},
    {name: 'read-from-screen', act: readScreen, width: 1380,
     page: video('r1bqk2r/ppp2ppp/2n5/3np3/2B5/5N2/PPPP1PPP/R1BQR1K1', ['f6', 'd5'])},
    // wider: the eval bar stands between the board and the panel
    {name: 'taketaketake', width: 1255, cfg: {eval_bar: true},
     page: canvasBoard('d4 d5 c4 e6 Nc3 Nf6 Bg5 Be7 e3 O-O Nf3 h6 Bh4 b6 cxd5 Nxd5 Bxe7 Qxe7 Nxd5 exd5 Rc1 Be6 Bd3'.split(' '))},
    // 3 s: after 1 s the last depth it reported (the arrow) and the move it chose could still differ
    {name: 'four-player', cfg: {engine: 'tetrarch-native', multiple_lines: 1, compute_time: 3000}, needs: 'tetrarch',
     page: fourPlayer(['f2-f3', 'b7-c7', 'g13-g12', 'm8-k8', 'g1-f2'])},
    {name: 'puzzle-database', cfg: {puzzle_mode: true, help_mode: true}, act: puzzleClip, page: puzzles()},
    {name: 'trap-door', options: 'analysis', needs: 'trapdoor', act: trapDoor,
     cfg: {theme: 'light', an_engine: 'trapdoor-native', an_variant: 'trapdoor', an_human: '', an_lines: 4, an_time: 8, an_threads: 1}},
    {name: 'game-review', options: 'review', act: review},
    // the custom mix: the other two error models hide the table of shares and thresholds
    {name: 'humanize', cfg: {humanize: true, humanize_match: false, humanize_target_acc: 0}, options: 'settings/general', section: '#humanize'},
    {name: 'hotkeys', options: 'settings/general', section: '#hotkeys'},
];
const SETTLE_MS = 4000;          // after the first move: let the depth climb and the arrows land
const PANEL_TIMEOUT_MS = 120000; // a cold engine plus a first search
const REVIEW_TIMEOUT_MS = 600000;
const VIEWPORT = {width: 1440, height: 900, deviceScaleFactor: 2};
const PANEL_VIEW = {width: 1220, height: 640, deviceScaleFactor: 1.5}, PANEL_W = 560;   // the stand-in's board and the panel beside it

function args(argv) {
    const o = {out: path.join(ROOT, 'docs'), only: null, chrome: undefined, headless: false, tetrarch: '', trapdoor: ''};
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--out') o.out = path.resolve(argv[++i]);
        else if (argv[i] === '--only') o.only = argv[++i].split(',');
        else if (argv[i] === '--chrome') o.chrome = argv[++i];
        else if (argv[i] === '--headless') o.headless = true;
        else if (argv[i] === '--tetrarch' || argv[i] === '--trapdoor') o[argv[i].slice(2)] = path.resolve(argv[++i]);
        else throw new Error(`unknown option ${argv[i]}`);
    }
    return o;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function until(what, fn, timeout, every = 1000) {
    const end = Date.now() + timeout;
    for (;;) {
        const v = await fn().catch(() => null);
        if (v) return v;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(every);
    }
}

// id -> nodeId, walking light DOM, shadow roots (closed ones included) and frames
async function findNode(cdp, id) {
    const {root} = await cdp.send('DOM.getDocument', {depth: -1, pierce: true});
    const stack = [root];
    while (stack.length) {
        const n = stack.pop();
        const a = n.attributes || [];
        for (let i = 0; i < a.length; i += 2) if (a[i] === 'id' && a[i + 1] === id) return n.nodeId;
        stack.push(...(n.children || []), ...(n.shadowRoots || []), ...(n.contentDocument ? [n.contentDocument] : []));
    }
    return null;
}

// what `fn` gives, called on the panel's element `id`; '' while it is not there
async function inPanel(cdp, id, fn) {
    const nodeId = await findNode(cdp, id);
    if (!nodeId) return '';
    const {object} = await cdp.send('DOM.resolveNode', {nodeId});
    const {result} = await cdp.send('Runtime.callFunctionOn', {objectId: object.objectId, returnByValue: true, functionDeclaration: fn});
    return result.value || '';
}
const panelText = (cdp) => inPanel(cdp, 'mephisto-panel-body', 'function () { return this.innerText; }');
// The answer box shows the move alone. The whole sentence is its title, which is empty while it shows a hint.
const answer = (cdp) => inPanel(cdp, 'chess_line_1', 'function () { return this.title; }');
const press = (cdp, id) => inPanel(cdp, id, 'function () { this.click(); }');

// A clean start for every shot: storage persists between them, and one shot's variant leaked into all after it.
const seed = (sw, shot) => sw.evaluate(async (kv, box) => {
    await chrome.storage.local.clear();
    await chrome.storage.local.set({...kv, ...Object.fromEntries(['lichess.org', 'www.chess.com', 'taketaketake.com', 'video.example'].map(h => ['site.box.' + h, box]))});
}, jsonValues({...SEED, ...shot.cfg}), {left: (shot.width || PANEL_VIEW.width) - PANEL_W - 20, top: 20, width: PANEL_W, opacity: 100, dock: 'free'});

async function panelShot({browser, sw, ext}, shot, file) {
    await seed(sw, shot);
    const page = await browser.newPage();
    try {
        await page.setViewport({...PANEL_VIEW, width: shot.width || PANEL_VIEW.width, height: shot.height || PANEL_VIEW.height});
        await page.setRequestInterception(true);
        page.on('request', r => /^(chrome-extension|data|blob):/.test(r.url()) ? r.continue()
            : r.isNavigationRequest() ? r.respond({contentType: 'text/html; charset=utf-8', body: shot.page.html}) : r.abort());
        await page.goto(shot.page.url);
        await page.bringToFront();
        await sleep(1500);
        const cdp = await page.createCDPSession();
        await ext.triggerAction(page);
        await until('the panel', () => findNode(cdp, 'mephisto-panel-body'), 30000);
        const act = shot.act && await shot.act({page, cdp, sw, file});
        await until('an answer in the panel', () => answer(cdp), PANEL_TIMEOUT_MS);
        if (shot.tab) await press(cdp, 'qst_' + shot.tab);
        await sleep(SETTLE_MS);
        if (shot.refuse && shot.refuse.test(await panelText(cdp))) {
            throw new Error(`panel shows ${shot.refuse} - not a usable picture (see the comment on this shot)`);
        }
        await page.mouse.move(1, 1);   // no hover state or tooltip in the picture
        await page.screenshot({path: file});
        const said = await answer(cdp);
        if (typeof act === 'function') await act();
        return said;
    } finally {
        await page.close();
    }
}

// Read Position, then the screen is followed: what the picture shows is the panel's message about the read
async function readScreen({cdp}) {
    await press(cdp, 'snapfen');
    await until('the position off the screen', () => inPanel(cdp, 'setup_fen_input', 'function () { return this.value; }'), PANEL_TIMEOUT_MS);
}

// The picture shows a puzzle the database knows. The clip after it plays them all, one after the other.
async function puzzleClip({page, cdp, sw, file}) {
    return async () => {
        await sw.evaluate((kv) => chrome.storage.local.set(kv), jsonValues({help_mode: false, autoplay: true}));
        await page.reload();
        await sleep(300);
        if (!await findNode(cdp, 'mephisto-panel-body')) throw new Error('the panel did not come back');
        const mp4 = file.replace(/png$/, 'mp4');
        const clip = await page.screencast({path: mp4, format: 'mp4'});
        await until('every puzzle solved', () => page.evaluate(() => window.solved >= 5), PANEL_TIMEOUT_MS, 200);
        await sleep(700);
        await clip.stop();
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', mp4, '-vf',
            'fps=12,scale=960:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none', file.replace(/png$/, 'gif')]);
    };
}

async function trapDoor(page) {
    await page.waitForSelector('#an_load', {visible: true, timeout: 30000});
    await page.$eval('#an_pgn', (el, game) => { el.value = game; }, RING);
    await page.click('#an_load');
    await page.click('#an_last');
    await until('the engine', () => page.$eval('#an_engine_meta', el => /done/.test(el.textContent)), PANEL_TIMEOUT_MS);
    return '.an-boardrow';
}

async function review(page) {
    await page.waitForSelector('#rv_pgn', {visible: true, timeout: 30000});
    await page.$eval('#rv_pgn', (el, game) => { el.value = game; el.dispatchEvent(new Event('input', {bubbles: true})); }, GAME);
    await page.click('#rv_run');
    await until('the review report', () => page.evaluate(() =>
        !document.getElementById('rv-report')?.classList.contains('hidden')
        && /^100%/.test(document.getElementById('rv_progress_text')?.textContent || '')), REVIEW_TIMEOUT_MS, 2000);
    return '#rv-report';
}

// The options page scrolls an INNER container, so a page clip would miss anything below the fold;
// ElementHandle.screenshot scrolls the element itself into view.
async function optionsShot({browser, sw, ext}, shot, file) {
    await seed(sw, shot);
    const page = await browser.newPage();
    try {
        await page.setViewport(VIEWPORT);
        await page.goto(`chrome-extension://${ext.id}/src/options/options.html`, {waitUntil: 'networkidle2'});
        // the router is driven by the nav link, not by a #hash in the address bar
        await page.evaluate((id) => document.querySelector(`#nav-mobile [data-page="${id}"]`).click(), shot.options);
        const section = shot.act ? await shot.act(page) : shot.section;
        if (shot.section) {
            // the page shows one entry of its contents at a time
            await page.waitForSelector(shot.section, {timeout: 30000});
            await page.evaluate((sel) => document.querySelector(`#toc a[href="#${document.querySelector(sel).closest('[data-tab]').dataset.tab}"]`).click(), shot.section);
        }
        const el = await page.waitForSelector(section, {visible: true, timeout: 30000});
        await sleep(1500);
        await page.mouse.move(1, 1);
        // a margin around what is shown, without the edge of what stands above and below it
        await el.evaluate((e) => {
            e.style.padding = '20px'; e.style.margin = '-20px';
            for (let x = e; x !== document.body; x = x.parentElement) for (const s of x.parentElement.children) if (s !== x) s.style.visibility = 'hidden';
        });
        await el.screenshot({path: file});
        return section;
    } finally {
        await page.close();
    }
}

const jsonValues = (o) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));

// The hosts of the two engines that are not bundled, registered in this run's own profile only
function registerHosts(profile, o, extId) {
    const dir = path.join(profile, 'hosts'), hosts = {tetrarch: o.tetrarch, trapdoor: o.trapdoor};
    fs.cpSync(path.join(ROOT, 'native-host'), dir, {recursive: true});
    fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), {recursive: true});
    for (const [name, engine] of Object.entries(hosts)) {
        if (!engine) continue;
        const run = path.join(dir, `${name}-host.py`);
        fs.writeFileSync(path.join(dir, `${name}-path`), engine);
        fs.chmodSync(run, 0o755);
        fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', `com.${name}.host.json`), JSON.stringify({name: `com.${name}.host`,
            description: name, path: run, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`]}));
    }
}

async function main() {
    const o = args(process.argv.slice(2));
    const shots = SHOTS.filter(s => (!o.only || o.only.includes(s.name)) && (!s.needs || o[s.needs] || o.only));
    if (!shots.length) throw new Error(`--only matched nothing; names: ${SHOTS.map(s => s.name).join(', ')}`);
    fs.mkdirSync(o.out, {recursive: true});
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-shots-'));
    const browser = await puppeteer.launch({
        headless: o.headless,
        executablePath: o.chrome,   // undefined -> the Chrome for Testing puppeteer downloaded
        defaultViewport: null,
        pipe: true, enableExtensions: [ROOT], userDataDir: profile,
        args: ['--lang=en-US', '--window-position=40,40', '--window-size=1580,1020'],
    });
    const started = Date.now();
    const results = [];
    try {
        const swTarget = await browser.waitForTarget(t => t.type() === 'service_worker'
            && /\/src\/scripts\/background-script\.js$/.test(t.url()), {timeout: 30000});
        // attached DevTools keep the worker from being stopped for idleness between shots
        const sw = await swTarget.worker();
        const ext = (await browser.extensions()).get(new URL(swTarget.url()).host);
        registerHosts(profile, o, ext.id);
        await sleep(1500);   // onInstalled writes its settings first
        await sw.evaluate(async (explorer, csv) => {
            const real = self.fetch;
            self.fetch = (url, ...a) => {   // nothing leaves the machine: the explorer is answered here, the update check not at all
                const u = String(url?.url || url);
                return /^https:\/\/explorer\./.test(u) ? Promise.resolve(Response.json(explorer))
                    : /^https?:/.test(u) ? Promise.reject(new TypeError('offline')) : real(url, ...a);
            };
            await PuzzleDB.importCsv(new File([csv], 'puzzles.csv')).catch(() => {});
        }, EXPLORER, puzzleCsv());
        const rig = {browser, sw, ext};
        for (const [i, shot] of shots.entries()) {
            const file = path.join(o.out, `${shot.name}.png`);
            const t0 = Date.now();
            try {
                const detail = await (shot.options ? optionsShot : panelShot)(rig, shot, file);
                results.push([shot.name, 'ok']);
                console.log(`[${i + 1}/${shots.length}] ok   ${shot.name}.png  ${((Date.now() - t0) / 1000).toFixed(0)}s  ${detail || ''}`);
            } catch (e) {
                results.push([shot.name, 'FAIL']);
                console.log(`[${i + 1}/${shots.length}] FAIL ${shot.name}.png  ${((Date.now() - t0) / 1000).toFixed(0)}s  ${e.message}`);
            }
        }
    } finally {
        await browser.close();
        fs.rmSync(profile, {recursive: true, force: true});
    }
    const bad = results.filter(r => r[1] !== 'ok');
    console.log(`\n${results.length - bad.length}/${results.length} screenshots in ${o.out}, `
        + `${((Date.now() - started) / 1000).toFixed(0)}s total${bad.length ? `; failed: ${bad.map(r => r[0]).join(', ')}` : ''}`);
    process.exit(bad.length ? 1 : 0);
}

main().catch(e => { console.error('screenshots FATAL', e); process.exit(2); });
