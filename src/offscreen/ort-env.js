// ONE writer for onnxruntime-web's environment, imported by every module that creates a session. The
// wasm backend reads it once, at the first InferenceSession.create, so settings made per module would
// depend on which feature the user touched first.
import * as ort from '/lib/ort/ort.wasm.bundle.min.mjs';

ort.env.wasm.wasmPaths = '/lib/ort/';
// Position model, 7 fresh reads each, 10-core M-series: 2 threads 754ms, 4 635ms, 5 610ms, 6 589ms,
// 8 704ms. Two is a budget, not the fastest: a followed board is read over and over. Above 1 needs
// SharedArrayBuffer (cross-origin isolation) or the backend fails to initialise.
const isolated = typeof crossOriginIsolated !== 'undefined' && crossOriginIsolated;
ort.env.wasm.numThreads = isolated ? 2 : 1;
ort.env.wasm.proxy = false;
