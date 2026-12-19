// Runs real functions of the extension against made-up surroundings, for the logic shards.
const {declSrc} = require('./panel-source');

// fakeWorld(src): world(names, state) compiles the named declarations of `src` with `state` as their globals and
// returns them. A name that is neither declared nor in state is a no-op that logs its call in state.log; typos()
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
        const S = new Proxy(state, {has: (t, k) => typeof k === 'string' && (k in t || !(k in globalThis)), get: (t, k) => k === Symbol.unscopables ? undefined : k in t ? t[k]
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
    return {now: () => t, at: () => t - start, setTimeout: (f, ms) => { due.set(++id, {at: t + Math.max(0, ms || 0), f}); return id; }, clearTimeout: (i) => { due.delete(i); },
        left: () => [...due.values()].map(d => d.at - t).sort((a, b) => a - b),
        async run(ms = 1e7) {
            const end = t + ms;
            for (let steps = 0; ; steps++) {
                await settle();
                const [key, next] = [...due].sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0] ?? [];
                if (!next || next.at > end) break;
                if (steps > 3000) throw new Error('fakeClock: the timers never end');
                due.delete(key); t = next.at; next.f();
            }
            if (ms < 1e7) t = end;
        }};
}
// sections(): part(name, f) runs an async block and fails the shard when it throws; stuck() lists the parts that never
// ended. One waiting on a promise nobody settles would otherwise just stop, and the shard would pass without its checks.
function sections() {
    const open = new Set();
    return {stuck: () => [...open], part(name, f) {
        open.add(name);
        return f().finally(() => open.delete(name)).catch(e => { fails++; console.log(`FAIL ${name} threw: ` + (e && e.stack || e)); });
    }};
}
module.exports = {fakeWorld, fakeClock, sections};
