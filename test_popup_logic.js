// The logic suite. Runs every shard in test/logic in parallel, one child process each, and prints:
// each shard's ok/FAIL lines (other tools count the ^ok lines), a crashed or hung shard as a FAIL with
// its stderr, how many checks this machine could not run, and last "all passed" or "N FAILED", exiting 1 on any failure.
//
//   node test_popup_logic.js [name-filter] [--jobs N] [--timeout SECONDS] [--times] [--list]
//
// name-filter runs only the shards whose name contains it. Shards run alone too:
//   node test/logic/<name>.test.js
const {spawn} = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const USAGE = 'usage: node test_popup_logic.js [name-filter] [--jobs N] [--timeout SECONDS] [--times] [--list]';

// Wall-clock seconds for one whole shard. A busy machine must not fail the suite: a shard of 33 s of work
// took 90 s at a load of 50, and its children have 300 s each (CHILD_LIMIT_MS in test/logic/harness.js).
// A block that only waits for ever does not need this limit: the harness reports it at once.
const SHARD_LIMIT_S = 600;

function parseArgs(argv) {
    const opts = {filter: '', jobs: os.availableParallelism(), timeout: SHARD_LIMIT_S, times: false, list: false};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        const value = () => {
            const v = Number(argv[++i]);
            if (!Number.isFinite(v) || v <= 0) throw new Error(`${a} needs a positive number`);
            return v;
        };
        if (a === '--jobs') {
            opts.jobs = Math.floor(value());
            if (opts.jobs < 1) throw new Error('--jobs needs a whole number of at least 1');
        }
        else if (a === '--timeout') opts.timeout = value();
        else if (a === '--times') opts.times = true;
        else if (a === '--list') opts.list = true;
        else if (a.startsWith('-') || opts.filter) throw new Error(`unknown argument ${a}`);
        else opts.filter = a;
    }
    return opts;
}

function runShard(file, timeoutMs) {
    return new Promise((resolve) => {
        const started = performance.now();
        const child = spawn(process.execPath, [file], {stdio: ['ignore', 'pipe', 'pipe']});
        const out = [], err = [];
        child.stdout.on('data', (d) => out.push(d));
        child.stderr.on('data', (d) => err.push(d));
        let hung = false;
        // The pipes are closed too: a grandchild that inherited them would otherwise hold 'close' open.
        const timer = setTimeout(() => {
            hung = true;
            child.kill('SIGKILL');
            child.stdout.destroy();
            child.stderr.destroy();
        }, timeoutMs);
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            resolve({code, signal, hung, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString(),
                seconds: (performance.now() - started) / 1000, limit: timeoutMs / 1000});
        });
    });
}

// A shard's verdict is its last line; anything else (no line, a crash, a timeout) is one failure.
function verdict(r, name) {
    const lines = r.stdout.replace(/\n$/, '').split('\n');
    const last = lines.at(-1);
    const m = /^(?:all passed|(\d+) FAILED)$/.exec(last);
    if (m && !r.hung && r.code === (m[1] ? 1 : 0)) {
        // A FAIL line that never reached the shard's counter still fails the run.
        const counted = Number(m[1] ?? 0), seen = lines.slice(0, -1).filter(l => l.startsWith('FAIL')).length;
        const crash = seen > counted ? `FAIL shard ${name} printed ${seen} FAIL lines but counted ${counted}` : null;
        return {body: lines.slice(0, -1), fails: Math.max(counted, seen), crash};
    }
    const why = r.hung ? `did not finish within ${r.limit} s`
        : `exited with ${r.signal ?? `code ${r.code}`} and no verdict line`;
    return {body: m ? lines.slice(0, -1) : lines, fails: Number(m?.[1] ?? 0) + 1, crash: `FAIL shard ${name} ${why}`};
}

async function main() {
    let opts;
    try { opts = parseArgs(process.argv.slice(2)); }
    catch (e) { console.error(e.message + '\n' + USAGE); process.exit(2); }
    const dir = path.join(__dirname, 'test', 'logic');
    if (!fs.existsSync(dir)) { console.error(`no test/logic folder beside ${__filename}`); process.exit(2); }
    const shards = fs.readdirSync(dir).filter(f => f.endsWith('.test.js')).sort()
        .map(f => ({name: f.slice(0, -'.test.js'.length), file: path.join(dir, f)}))
        .filter(s => s.name.includes(opts.filter));
    if (!shards.length) { console.error(`no shard in test/logic matches "${opts.filter}"`); process.exit(2); }
    if (opts.list) { for (const s of shards) console.log(s.name); return; }

    // Biggest first, so a long shard does not start last when there are more shards than workers.
    const queue = [...shards].sort((a, b) => fs.statSync(b.file).size - fs.statSync(a.file).size);
    const results = new Map();
    let printed = 0, failures = 0, skipped = 0;
    // Output keeps shard order whatever order they finish in, so two runs read the same.
    const flush = () => {
        while (printed < shards.length && results.has(shards[printed].name)) {
            const s = shards[printed++], r = results.get(s.name), v = verdict(r, s.name);
            failures += v.fails;
            skipped += v.body.filter(l => l.startsWith('skip ')).length;
            if (v.body.length && v.body.join('')) process.stdout.write(v.body.join('\n') + '\n');
            if (v.crash) {
                console.log(v.crash);
                if (r.stderr.trim()) console.log(r.stderr.trimEnd().replace(/^/gm, '       '));
            } else if (r.stderr.trim()) process.stderr.write(r.stderr);
        }
    };
    const worker = async () => {
        for (let s; (s = queue.shift());) {
            results.set(s.name, await runShard(s.file, opts.timeout * 1000));
            flush();
        }
    };
    await Promise.all(Array.from({length: Math.min(opts.jobs, shards.length)}, worker));
    if (printed !== shards.length) {
        console.log(`FAIL runner: ${shards.length - printed} of ${shards.length} shards gave no result`);
        failures++;
    }
    if (opts.times) {
        for (const s of [...shards].sort((a, b) => results.get(b.name).seconds - results.get(a.name).seconds))
            console.log(`# ${s.name.padEnd(16)} ${results.get(s.name).seconds.toFixed(2).padStart(6)} s`);
    }
    if (skipped) console.log(`${skipped} skipped`);
    console.log(failures ? `${failures} FAILED` : 'all passed');
    process.exitCode = failures ? 1 : 0;
}

main();
