const moduleMap = {};

export async function require(path, type = 'js') {
    switch (type) {
        case 'js': return requirejs(path);
        case 'css': return requirecss(path);
        case 'html': return requirehtml(path);
        default: return undefined;
    }
}

export function define(module) {
    moduleMap.latest = module;
}

async function requirejs(path) {
    if (moduleMap[path]) return moduleMap[path];
    // cache the in-flight promise: a module URL evaluates once, so A -> B -> A would load with no define()
    const pending = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.id = `${path}-script`;
        script.src = `${path}.js`;
        script.type = 'module';
        script.className = 'page-script';
        script.setAttribute('async', '');
        script.setAttribute('defer', '');
        const fail = (message) => {
            script.remove();
            reject(new Error(`${path}.js ${message}`));
        };
        // A module that throws at top level still fires 'load', so an unchecked `latest` would be the
        // previous page's. define() and 'load' run in one task, so clearing here eats no other define.
        moduleMap.latest = undefined;
        script.onload = () => {
            const module = moduleMap.latest;
            moduleMap.latest = undefined;
            if (module === undefined) return fail('ran but did not define a page module (it threw before define?)');
            resolve(module);
        };
        script.onerror = () => fail('failed to load (the file or one of its imports is missing)');
        document.body.appendChild(script);
    });
    moduleMap[path] = pending;
    pending.catch(() => { if (moduleMap[path] === pending) delete moduleMap[path]; });
    return pending;
}

async function requirecss(path) {
    return Object.assign(document.createElement('link'), {
        id: `${path}-stylesheet`,
        rel: 'stylesheet',
        href: `${path}.css`,
        className: 'page-stylesheet',
    });
}

async function requirehtml(path) {
    const body = document.createElement('div');
    body.id = `${path}-body`;
    body.innerHTML = await fetch(`${path}.html`).then(response => response.text());
    body.className = 'page-body';
    return body;
}
