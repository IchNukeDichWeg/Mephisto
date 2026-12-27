// Runs real functions of the extension against made-up surroundings, for the logic shards.
const vm = require('vm'), {declSrc, source} = require('./panel-source');

// fakeWorld(src): world(names, state) compiles the named declarations of `src` with `state` as their globals and
// returns them; `popup.NAME`, as a panel part reads popup.js's state, is that state. A name that is neither declared nor in state is a no-op that logs its call in state.log; typos()
// lists those the source declares nowhere, and blanks() those it declares as a plain value (state the test forgot).
function fakeWorld(src) {
    const decls = (names) => names.map(n => declSrc(src, n)).join('\n');
    // finding a declaration parses its way down the source, so each set of names is compiled once
    const built = {}, stubbed = new Set();
    const compile = (names) => built[names] ||= new Function('S', `with (S) { ${decls(names)}
        return {${names.filter(n => new RegExp(`(function\\*?\\s+${n}\\s*\\(|(const|let|var)\\s+${n}\\s*=)`).test(src)).join(',')}}; }`);
    const word = x => typeof x === 'string' ? x : typeof x === 'function' ? 'fn' : x?.logName ?? JSON.stringify(x);
    function world(names, state) {
        const log = state.log ||= [];
        const S = new Proxy(state, {has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => k === Symbol.unscopables ? undefined : k in t ? t[k] : k === 'popup' ? S
            : stubbed.add(k) && ((...a) => { log.push([k, ...a.map(word)].join(' ').trim()); })});
        return compile(names)(S);
    }
    const missing = (re) => [...stubbed].filter(n => !re(n).test(src));
    return {world, decls,
        typos: () => missing(n => new RegExp(`(function\\*?|const|let|var|class)\\s+${n}\\b|[{,]\\s*${n}\\s*[,}:=]`)),
        blanks: () => missing(n => new RegExp(`function\\*?\\s+${n}\\s*\\(|(const|let)\\s+${n}\\s*=\\s*(async\\s*)?(\\([^)]*\\)|\\w+)\\s*=>`))};
}

// Timers on a clock of their own: run(ms) fires what falls due in order, letting promises settle in between, so a
// move with seconds of thinking in it is checked to the millisecond and at once.
function fakeClock(start = 1e6) {
    let t = start, id = 0; const due = new Map(), settle = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)); };
    const setTimeout = (f, ms, again) => { due.set(++id, {at: t + Math.max(0, ms || 0), f, again}); return id; };
    return {now: () => t, at: () => t - start, setTimeout, clearTimeout: (i) => { due.delete(i); },
        setInterval: (f, ms) => setTimeout(f, ms, ms),
        after: (ms, get) => new Promise((r, no) => setTimeout(() => { try { r(get()); } catch (e) { no(e); } }, ms)),   // what a load that takes ms gives
        sleep: (ms) => { t += ms; for (const d of due.values()) d.at += ms; },   // the computer sleeps: the time goes on, no timer runs
        left: () => [...due.values()].map(d => d.at - t).sort((a, b) => a - b),
        async run(ms = 1e7) {
            const end = t + ms;
            for (let steps = 0; ; steps++) {
                await settle();
                const [key, next] = [...due].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] ?? [];
                if (!next || next.at > end) break;
                if (steps > 3000) throw new Error('fakeClock: the timers never end');
                t = next.at; if (next.again) next.at += next.again; else due.delete(key);
                next.f();
            }
            if (ms < 1e7) t = end;
        }};
}
// The whole offscreen document, the host of every engine, on a clock of its own. `load(path)` gives what a dynamic
// import finds; `open(name, init)` is a page that opens an engine, and `heard(message, name)` what it hears.
function offscreenHost(load, {heard = () => {}, ...extra} = {}) {
    const clock = fakeClock(), {setTimeout, clearTimeout} = clock;
    let listener, connect, closed = null;
    const c = vm.createContext({console: {log() {}, warn() {}, error() {}}, Date: {now: clock.now}, setTimeout, clearTimeout, setInterval: clock.setInterval, clearInterval: clearTimeout,
        window: {close() { closed ??= clock.now(); }}, __imp: async (path) => load(path),
        chrome: {runtime: {sendMessage: m => heard(m), onMessage: {addListener: (f) => listener = f}, onConnect: {addListener: (f) => connect = f}}}, ...extra});
    vm.runInContext(source('src/offscreen/offscreen.js').replace(/\bimport\(/g, '__imp('), c);
    return {c, clock, advance: clock.run, now: clock.now, closedAt: () => closed,
        open(name, init, prefix = 'mephisto-engine:') {
            let get = () => {}, bye = () => {}, up = true;
            connect({name: prefix + name, onMessage: {addListener: f => get = f}, onDisconnect: {addListener: f => bye = f},
                postMessage: m => { heard(up ? m : {kind: 'after the end'}, name); if (!up) throw new Error('Attempting to use a disconnected port object'); }});
            get({init});
            return {uci: line => get({uci: line}), close() { up = false; bye(); }};
        },
        ask: (m) => new Promise(r => listener(m, {}, r)),
        run: (code) => vm.runInContext(code, c)};
}
// chrome.runtime.connect as an engine's page uses it: on(port, message) gets what the page posts, null when it closes
// the port; port.id is the engine's name, port.say(message) what the host answers, port.die() the end of the host.
const enginePorts = (on) => ({name}) => {
    const hears = [], byes = [], port = {id: name.replace('mephisto-engine:', ''), open: true, say: m => { if (port.open) for (const f of hears) f(m); },
        onMessage: {addListener: f => hears.push(f)}, onDisconnect: {addListener: f => byes.push(f)}, die: (heard = true) => { port.open = false; if (heard) for (const f of byes) f(); },
        postMessage: m => { if (!port.open) throw new Error('Attempting to use a disconnected port object'); on(port, m); },
        disconnect: () => { if (port.open) { port.open = false; on(port, null); } }};
    return port;
};
// An engine build as the host drives it; `over` is what this one does of its own
const fakeEngine = (over) => ({uci() {}, getRecommendedNnue: () => null, setNnueBuffer() {}, ...over});
// sections(): part(name, f) runs an async block and fails the shard when it throws; stuck() lists the parts that never
// ended. One waiting on a promise nobody settles would otherwise just stop, and the shard would pass without its checks.
function sections() {
    const open = new Set();
    return {stuck: () => [...open], part(name, f) {
        open.add(name);
        return f().finally(() => open.delete(name)).catch(e => { fails++; console.log(`FAIL ${name} threw: ` + (e && e.stack || e)); });
    }};
}
module.exports = {fakeWorld, fakeClock, offscreenHost, enginePorts, fakeEngine, sections};
