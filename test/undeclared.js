// NAMES THAT NOBODY DECLARES. A call of a function no file has throws only when its line runs, `node --check`
// does not see it, and the logic checks can hide it: they run a function cut out of its file in a made-up
// world, and a world that supplies the missing name makes the check pass. (The General page called a num()
// that no file had, through four releases and a green suite.) This reads every file of src/ in each of the
// pages it is loaded into, and lists every name that neither the file, nor another script of that page, nor
// the browser there declares.
//
//   node --expose-internals test/undeclared.js     (run by test/logic/tooling.test.js)
//
// The parser is the acorn that every node carries; the flag is what makes it reachable.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// What the browser gives a script, by the kind of place it runs in. The names are the ones the source uses,
// so a browser API used for the first time is reported once: add it here, to the places that really have it.
// Window properties with everyday names (name, status, event, length, open, close, top, parent, find, print
// ...) stay out on purpose: a bare one is nearly always a forgotten declaration. Write window.open there.
const words = (...lines) => lines.join(' ').split(' ');
const LANGUAGE = vm.runInNewContext('Object.getOwnPropertyNames(globalThis)');   // from a bare context: none of node's own
const EVERYWHERE = words('self console navigator location performance crypto caches indexedDB crossOriginIsolated',
    'setTimeout clearTimeout setInterval clearInterval queueMicrotask addEventListener fetch atob btoa createImageBitmap',
    'URL URLSearchParams Blob Response TextEncoder TextDecoder TextDecoderStream DecompressionStream TransformStream',
    'AbortController AbortSignal Event CustomEvent DOMException DOMRect WebSocket OffscreenCanvas');
const PAGE = words('window document history localStorage sessionStorage innerHeight innerWidth scrollY scrollTo matchMedia getComputedStyle requestAnimationFrame',
    'alert confirm showDirectoryPicker Element Option MutationObserver ResizeObserver ClipboardItem XMLHttpRequest Worker');
const WORKER = words('importScripts');   // the service worker
const EXTENSION = words('chrome');       // not in the page's own world, nor in a sandboxed page

// Uses that are right although the place lacks the name, each with its reason.
const KNOWN = {
    // the folder picker needs a click on a page; the worker loads the file to read the state and start an update
    'src/scripts/updater.js showDirectoryPicker (service worker)': true,
    // the kept puzzle totals: only the options page counts, and a place without localStorage counts each time
    'src/scripts/puzzle-db.js localStorage (service worker)': true,
};

// Every name a pattern binds
function bound(pattern, out = []) {
    if (!pattern) return out;
    if (pattern.type === 'Identifier') out.push(pattern.name);
    else if (pattern.type === 'ObjectPattern') pattern.properties.forEach(p => bound(p.type === 'RestElement' ? p.argument : p.value, out));
    else if (pattern.type === 'ArrayPattern') pattern.elements.forEach(e => bound(e, out));
    else if (pattern.type === 'AssignmentPattern') bound(pattern.left, out);
    else if (pattern.type === 'RestElement') bound(pattern.argument, out);
    return out;
}
const isFunction = (n) => /^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type);
const children = (n) => Object.entries(n).filter(([k, v]) => k !== 'loc' && v && typeof v === 'object').flatMap(([, v]) => v).filter(c => c && c.type);

// The names a list of statements declares for its own block ...
function declared(body, scope = new Set()) {
    for (let s of body) {
        if (/^Export(Named|Default)Declaration$/.test(s.type) && s.declaration) s = s.declaration;
        if (s.type === 'VariableDeclaration') s.declarations.forEach(d => bound(d.id).forEach(n => scope.add(n)));
        else if (/^(Function|Class)Declaration$/.test(s.type) && s.id) scope.add(s.id.name);
        else if (s.type === 'ImportDeclaration') s.specifiers.forEach(i => scope.add(i.local.name));
    }
    return scope;
}
// ... and the `var`s anywhere below, which belong to the whole function
function hoisted(node, scope) {
    if (node.type === 'VariableDeclaration' && node.kind === 'var') node.declarations.forEach(d => bound(d.id).forEach(n => scope.add(n)));
    for (const c of children(node)) if (!isFunction(c)) hoisted(c, scope);
    return scope;
}

// free(ast): [{name, line}] for each use of a name the code itself does not declare. A function that asks
// `typeof x` first knows that x may be missing, so its uses of x are left out. `skip`: nodes that run elsewhere;
// `written` gets the names among them that the code assigns.
function free(root, skip = new Set(), written = new Set()) {
    const out = [], asked = new Map([[root, new Set()]]);
    let fn = [root];   // the functions around the node, innermost first
    const inside = (n, go) => { const was = fn; asked.set(n, new Set()); fn = [n, ...fn.filter(f => f !== root)]; go(); fn = was; };
    const all = (list, scopes) => list.forEach(n => n && visit(n, scopes));
    const writes = (target, scopes) => bound(target).forEach(n => scopes.some(s => s.has(n)) || written.add(n));
    function visit(n, scopes) {
        if (skip.has(n)) return;
        switch (n.type) {
        case 'Program': return all(n.body, [hoisted(n, declared(n.body)), ...scopes]);
        case 'BlockStatement': case 'StaticBlock': return all(n.body, [declared(n.body), ...scopes]);
        case 'SwitchStatement': {
            visit(n.discriminant, scopes);
            const inner = [declared(n.cases.flatMap(c => c.consequent)), ...scopes];
            return n.cases.forEach(c => all([c.test, ...c.consequent], inner));
        }
        case 'AssignmentExpression': writes(n.left, scopes); break;
        case 'UpdateExpression': writes(n.argument, scopes); break;
        case 'ForStatement': case 'ForInStatement': case 'ForOfStatement':
            if (n.left) writes(n.left, scopes);
            return all(children(n), [declared([n.init || n.left].filter(Boolean)), ...scopes]);
        case 'CatchClause': return all([n.param, n.body], [new Set(bound(n.param)), ...scopes]);
        case 'FunctionDeclaration': case 'FunctionExpression': case 'ArrowFunctionExpression': {
            const own = new Set(n.params.flatMap(p => bound(p)));
            if (n.type !== 'ArrowFunctionExpression') own.add('arguments');
            if (n.type === 'FunctionExpression' && n.id) own.add(n.id.name);
            hoisted(n.body, own);
            return inside(n, () => all([...n.params, n.body], [own, ...scopes]));
        }
        case 'ClassDeclaration': case 'ClassExpression':
            return all([n.superClass, n.body], n.id ? [new Set([n.id.name]), ...scopes] : scopes);
        case 'MemberExpression': return all([n.object, n.computed && n.property], scopes);
        case 'Property': case 'MethodDefinition': case 'PropertyDefinition': return all([n.computed && n.key, n.value], scopes);
        case 'UnaryExpression': 
            if (n.operator !== 'typeof' || n.argument.type !== 'Identifier') break;
            return void asked.get(fn[0]).add(n.argument.name);
        case 'LabeledStatement': return visit(n.body, scopes);
        case 'ExportNamedDeclaration': return all([n.declaration], scopes);
        case 'ImportDeclaration': case 'BreakStatement': case 'ContinueStatement': case 'MetaProperty': return;
        case 'Identifier':
            if (!scopes.some(s => s.has(n.name))) out.push({name: n.name, line: n.loc.start.line, fn});
            return;
        }
        all(children(n), scopes);
    }
    visit(root, []);
    return out.filter(u => !u.fn.some(f => asked.get(f).has(u.name))).map(({name, line}) => ({name, line}));
}

const walk = (n, see) => { see(n); children(n).forEach(c => walk(c, see)); };
const property = (o, key) => o?.type === 'ObjectExpression' && o.properties.find(p => p.key?.name === key)?.value;

const parsed = new Map();   // each text is parsed once, however many places load it

// scan(acorn, {read, files}): the list of findings, as `file:line name (where it runs)`. `read(file)` gives a file's
// text, so a check can hand in a changed one; `files` are all the .js files of src/.
function scan(acorn, {read, files}) {
    const manifest = JSON.parse(read('manifest.json'));
    function parse(file, module) {
        const text = read(file), key = `${file} ${module} ${text}`;
        if (!parsed.has(key)) {
            const ast = acorn.parse(text, {ecmaVersion: 'latest', sourceType: module ? 'module' : 'script', locations: true});
            const assigned = new Set(), injected = [], imports = [], self = new Set(['self', 'window', 'globalThis']);
            walk(ast, (n) => {
                // self.X = ... makes X a name of the whole page, also as root.X in (function (root) {...})(self)
                if (n.type === 'CallExpression' && n.callee.type === 'FunctionExpression') n.arguments.forEach((a, i) => {
                    // (self), or (typeof self !== 'undefined' ? self : this)
                    if ((a.type === 'ConditionalExpression' ? a.consequent : a).name === 'self' && n.callee.params[i]) self.add(n.callee.params[i].name);
                });
                const to = n.type === 'AssignmentExpression' && n.left.type === 'MemberExpression' && !n.left.computed && n.left;
                if (to && self.has(to.object.name)) assigned.add(to.property.name);
                if (n.type === 'ImportDeclaration' || n.type === 'ImportExpression') imports.push(n);
                // executeScript({func}) sends that function's text to a page: this file's names do not go with it
                if (n.type === 'CallExpression' && n.callee.property?.name === 'executeScript') {
                    let func = property(n.arguments[0], 'func');
                    if (func?.type === 'Identifier') {
                        const {name} = func;
                        func = ast.body.flatMap(d => d.type === 'VariableDeclaration' ? d.declarations.map(v => v.id.name === name && v.init)
                            : d.type === 'FunctionDeclaration' && d.id.name === name && d).find(Boolean);
                    }
                    if (func) injected.push({func, main: property(n.arguments[0], 'world')?.value === 'MAIN'});
                }
            });
            parsed.set(key, {ast, imports, injected, uses: free(ast, new Set(injected.map(i => i.func))),
                gives: new Set([...hoisted(ast, declared(ast.body)), ...assigned]), assigned});
        }
        return parsed.get(key);
    }
    const exportsOf = (file) => new Set(parse(file, true).ast.body.flatMap(n => n.type === 'ExportDefaultDeclaration' ? ['default']
        : n.type !== 'ExportNamedDeclaration' ? [] : n.declaration ? [...declared([n.declaration])] : n.specifiers.map(x => x.exported.name)));

    const seen = new Set(), found = [], sent = [];
    // where: what the finding says; has: the browser's names there; scripts: classic, sharing one scope;
    // modules: with one scope each, over the scripts'
    function check({where, has, scripts, modules = [], sends = []}) {   // sends: loaded there too, but as functions for a page
        const queue = [...modules], graph = new Set();
        const base = new Set([...LANGUAGE, ...EVERYWHERE, ...has]);
        for (const f of [...scripts, ...sends]) for (const n of parse(f, false).gives) base.add(n);
        const follow = (file, node) => {
            const from = node.source.value;
            if (!from) return;   // a computed import: an engine of lib/
            const to = path.posix.join('/', from.startsWith('/') ? '' : path.posix.dirname(file), from).slice(1);
            if (!to.startsWith('src/')) return;
            queue.push(to);
            for (const i of node.specifiers ?? []) if (i.type === 'ImportSpecifier' && !exportsOf(to).has(i.imported.name)) {
                found.push(`${file}:${i.loc.start.line} ${i.imported.name} (not exported by ${to})`);
            }
        };
        const uses = (file, module) => {
            seen.add(file);
            for (const {name, line} of parse(file, module).uses) {
                if (!base.has(name) && !KNOWN[`${file} ${name} (${where})`]) found.push(`${file}:${line} ${name} (${where})`);
            }
            parse(file, module).imports.forEach(n => follow(file, n));
            sent.push(...parse(file, module).injected.map(i => ({...i, file})));
        };
        scripts.filter(f => f.startsWith('src/')).forEach(f => uses(f, false));
        for (let m; (m = queue.shift());) if (!graph.has(m)) {
            graph.add(m);
            for (const n of parse(m, true).assigned) base.add(n);
            uses(m, true);
        }
        return base;
    }

    const quoted = (list) => [...list.matchAll(/'\/?([^']+\.js)'/g)].map(m => m[1]);
    // the content scripts, and the classifier the worker adds to them on demand: they run without the panel's scripts,
    // which come on demand too
    const [page0, ...others] = manifest.content_scripts;
    const alone = {where: 'content script', has: [...PAGE, ...EXTENSION], scripts: [...page0.js, 'src/scripts/classify-core.js']};
    check(alone);
    const beside = check({...alone, scripts: [...alone.scripts, ...quoted(read('src/scripts/panel-files.js'))]});
    for (const c of others) {
        const main = c.world === 'MAIN';
        check({where: main ? 'page world' : 'content script', has: main ? PAGE : [...PAGE, ...EXTENSION], scripts: c.js});
    }
    // the service worker, what it imports, and the probes it registers
    const worker = manifest.background.service_worker, source = read(worker);
    const imported = [...source.matchAll(/^importScripts\(([^)]*)\)/gm)].flatMap(m => quoted(m[1])), probe = (f) => /-probe\.js$/.test(f);
    check({where: 'service worker', has: [...WORKER, ...EXTENSION], scripts: [...imported.filter(f => !probe(f)), worker], sends: imported.filter(probe)});
    const registered = [...source.matchAll(/\bjs: \[('[^\]]*)\]/g)].flatMap(m => quoted(m[1]));
    for (const f of [...registered, ...imported.filter(probe)]) check({where: 'page world', has: PAGE, scripts: [f]});
    // the extension's own pages; the options page also loads the module of each of its pages by name
    const html = ['src/popup/popup.html', 'src/offscreen/offscreen.html', manifest.options_ui.page, ...manifest.sandbox.pages];
    for (const file of html) {
        const tags = [...read(file).matchAll(/<script([^>]*)src="([^"]+)"/g)].map(m => ({module: /type="module"/.test(m[1]),
            file: path.posix.join('/', m[2].startsWith('/') ? '' : path.posix.dirname(file), m[2]).slice(1)}));
        check({where: path.basename(file), has: manifest.sandbox.pages.includes(file) ? PAGE : [...PAGE, ...EXTENSION],
            scripts: tags.filter(t => !t.module).map(t => t.file),
            modules: [...tags.filter(t => t.module).map(t => t.file), ...(file === manifest.options_ui.page
                ? files.filter(f => /^src\/options\/pages\/.*?([^/]+)\/\1\.js$/.test(f)) : [])]});
    }
    // the functions sent to a tab see that tab's names, not those of the file they are written in
    const page = new Set([...LANGUAGE, ...EVERYWHERE, ...PAGE]);
    for (const {func, main, file} of sent) for (const {name, line} of free(func)) {
        if (!(main ? page : beside).has(name)) found.push(`${file}:${line} ${name} (${main ? 'sent to the page' : 'sent to the content script'})`);
    }
    for (const f of files) if (!seen.has(f)) found.push(`${f}:1 - (no page, worker or content script known here loads this file)`);
    return [...new Set(found)];
}

// sharedWrites(acorn, {read}): the page scripts share one scope, so any of them can assign another's `let`, and
// neither file shows it. Each case, as `name of owner < the file that writes it`.
function sharedWrites(acorn, {read}) {
    const scripts = JSON.parse(read('manifest.json')).content_scripts[0].js.map(file => {
        const ast = acorn.parse(read(file), {ecmaVersion: 'latest', locations: true}), written = new Set();
        free(ast, new Set(), written);
        return {name: path.posix.basename(file), written, lets: [...declared(ast.body.filter(s => s.kind === 'let'))]};
    });
    return scripts.flatMap(owner => owner.lets.flatMap(n => scripts.filter(f => f.written.has(n)).map(f => `${n} of ${owner.name} < ${f.name}`)));
}

const ROOT = path.resolve(__dirname, '..');
const tree = (root = ROOT) => ({
    read: (f) => fs.readFileSync(path.join(root, f), 'utf8'),
    files: fs.readdirSync(path.join(root, 'src'), {recursive: true}).filter(f => f.endsWith('.js')).map(f => 'src/' + f.split(path.sep).join('/')).sort(),
});
// needs node --expose-internals
const parser = () => require('internal/deps/acorn/acorn/dist/acorn');

module.exports = {scan, sharedWrites, tree, parser};

if (require.main === module) {
    const found = scan(parser(), tree());
    console.log(found.length ? found.join('\n') : 'every name in src/ is declared');
    process.exitCode = found.length ? 1 : 0;
}
