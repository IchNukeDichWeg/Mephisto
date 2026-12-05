// ONE writer for onnxruntime-web's environment, imported by every module that creates a session
// (vision.js, maia.js, maia2.js, maia3.js). The wasm backend initialises ONCE per document, at the first
// InferenceSession.create, with whatever env values are set at that moment. If each engine file set
// its own numThreads, the thread count would depend on which feature the user touched first (a Maia
// engine opened before the first screen read would pin the recogniser to one thread and lose the
// measured 1109ms -> 620ms speedup). An ES module evaluates once however many times it is imported,
// so this file is order-independent by construction.
//
// Thread count. Guarded on crossOriginIsolated: without SharedArrayBuffer anything above 1 fails to
// INITIALISE, and an engine that will not start is far worse than a slow one. Maia's forward pass is
// a few ms either way; the recogniser is the component this materially changes (measured 1.8x from
// one thread to four).
//
// MEASURED on the position model, 7 fresh reads each, 10-core M-series Mac, otherwise idle:
//
//     threads   2      4       5      6      8
//     model   754ms  635ms   610ms  589ms  704ms
//
// Eight is WORSE than four: past the physical cores the threads fight each other.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';

ort.env.wasm.wasmPaths = '/lib/ort/';
// A BUDGET, not the fastest count. The numbers above are ONE read in isolation; following a board
// runs that read over and over, and six threads held for as long as it follows is half a machine to
// watch something that changes every few seconds. So the ceiling is a COUNT OF CORES: two threads
// read in ~754ms against ~589ms at six, barely slower per read for a third of the cores.
const VISION_THREADS = 2;
const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
ort.env.wasm.numThreads = isolated ? VISION_THREADS : 1;
ort.env.wasm.proxy = false;

// THE THREAD COUNT IS READ ONCE PER DOCUMENT, at the FIRST InferenceSession.create. With the count
// fixed above at import nothing is left to wait for, but every session creator still awaits this, so
// a setting that needs an await can be added here without touching them.
function readyEnv() {
    return Promise.resolve();
}

export { ort, readyEnv, VISION_THREADS };
