// Logic checks: the colours and text sizes (src/theme.css).
// Run alone with: node test/logic/theme.test.js
const {fs, vm, ROOT, ok, eq, theme, contrast, themedPanelCss, declSrc, workerSource, reviewSource, analysisSource} = require('./harness');

const read = (p) => fs.readFileSync(ROOT + '/' + p, 'utf8');
const plain = (css) => css.replace(/\/\*[\s\S]*?\*\//g, '');
const panelCssList = /const PANEL_CSS = \[([^\]]*)\]/.exec(workerSource())?.[1] || 'materialize';
const css = plain(read('src/theme.css')), {light, dark} = theme();

// ---- contrast: text 4.5:1, the edge of a control 3:1, on the page and on the raised columns ----
for (const [name, t] of Object.entries({light, dark})) {
    for (const [what, min] of [['text', 7], ['dim', 7], ['mute', 4.5], ['on', 4.5], ['warn', 4.5], ['bad', 4.5], ['ctl', 3]]) {
        const got = ['bg', 'raised'].map(b => +contrast(t[what], t[b]).toFixed(2));
        ok(`${name}: --mp-${what} is ${min}:1 or more on the page and on a raised column`, got.every(r => r >= min), got);
    }
    const on = {go: contrast(t['go-text'], t.go), soft: contrast(t.text, t['on-soft']), hair: contrast(t.mute, t.hair)};
    ok(`${name}: the main button's text, text on a chosen thing and grey text on the row under the mouse are 4.5:1 or more`,
       Object.values(on).every(r => r >= 4.5), on);
    ok(`${name}: grey text stays clearly weaker than text (2:1), so an empty box does not read as filled in`, contrast(t.text, t.mute) >= 2);
}
eq('both themes name the same colours', Object.keys(dark).sort(), Object.keys(light).sort());
ok('each theme states its scheme, so scrollbars and select lists follow it', /:root, :host \{[^}]*color-scheme: light;/.test(css)
   && /html\.dark, :root:has\(> body\.mephisto-dark\), body\.mephisto-dark, :host > \.mephisto-dark \{[^}]*color-scheme: dark;/.test(css));

// ---- one list: nobody else sets one of these names, and everything that is drawn starts from it ----
{
    const walk = (d) => fs.readdirSync(ROOT + '/' + d, {withFileTypes: true}).flatMap(e => e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]);
    const files = walk('src').filter(f => /\.(css|js|html)$/.test(f) && f !== 'src/theme.css');
    const names = new RegExp(`--mp-(?:${Object.keys(light).join('|')})\\s*:`);
    eq('no other file sets one of the colours', files.filter(f => names.test(plain(read(f)))), []);
    const used = new Set(files.flatMap(f => [...plain(read(f)).matchAll(/var\((--(?:mp|fs)-[\w-]+)\)/g)].map(m => m[1])));
    const has = new Set([...css.matchAll(/(--[\w-]+):/g)].map(m => m[1]));
    eq('...and no file asks for one that is not there', [...used].filter(n => !has.has(n)), []);
    for (const [page, own] of [['src/options/options.html', 'options.css'], ['src/popup/popup.html', 'popup.css']]) {
        const links = [...read(page).matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1]);
        const at = ['/src/theme.css', '/src/ui/base.css', own].map(l => links.indexOf(l));
        ok(`${page} loads the colours, the plain controls, then ${own}`, at[0] >= 0 && at[1] > at[0] && at[2] > at[1], links);
    }
}
// ---- the panel in a page: the worker moves the selectors into the shadow root ----
{
    const shadow = plain(themedPanelCss());
    ok('in the page both themes land on the panel and its frame, and the host element itself is not styled',
       /:host > \*\s*\{[^}]*--mp-bg:\s*#ffffff[^}]*color-scheme: light;/.test(shadow)
       && /#mephisto-panel-body\.mephisto-dark, :host > \.mephisto-dark\s*\{[^}]*--mp-bg:\s*#16171b[^}]*color-scheme: dark;/.test(shadow)
       && !/:host(?!\s*>)/.test(shadow));
}
// ---- no heading level is skipped, and nothing slides for a reader who asked for less motion ----
{
    const dir = 'src/options/pages/', skipped = [];
    for (const f of ['about/about', 'analysis/analysis', 'disclaimers/disclaimers', 'getting-started/getting-started', 'review/review', 'settings/general/general', 'settings/appearance/appearance']) {
        let last = 1;   // the page title of options.html
        for (const [, n] of read(`${dir}${f}.html`).matchAll(/<h([1-6])\b/g)) { if (+n > last + 1) skipped.push(`${f}: h${last} to h${n}`); last = +n; }
    }
    eq('HEADINGS: every options page goes down one level at a time', skipped, []);
    ok('MOTION: the shared sheet stops every transition under prefers-reduced-motion', /@media \(prefers-reduced-motion: reduce\) \{ \*, ::before, ::after \{ transition: none !important; \} \}/.test(read('src/ui/base.css')));
}
// ---- the plain controls (src/ui/base.css) ----
{
    const base = plain(read('src/ui/base.css')), shadow = plain(themedPanelCss()), sheets = ['src/options/options.css', 'src/popup/popup.css'];
    ok('every element of the panel states its own box sizing: a site\'s `* {box-sizing: content-box}` stops at the root, an inherited one does not',
       /(^|\})\s*\*, \*::before, \*::after \{ box-sizing: border-box; \}/.test(shadow));
    ok('one ring for the keyboard focus, for every control', /:focus-visible \{ outline: 2px solid var\(--mp-on\); outline-offset: 2px; \}/.test(base));
    const off = sheets.concat('src/options/pages/review/review.css', 'src/options/pages/analysis/analysis.css').flatMap(f =>
        [...plain(read(f)).matchAll(/([^{}]+)\{([^{}]*outline:\s*(?:none|0)\b[^{}]*)\}/g)].filter(m => !/border-color|box-shadow/.test(m[2])).map(m => m[1].trim()));
    eq('...and no sheet takes it away without another sign', off, []);
    const popup = read('src/popup/popup.html');
    ok('the panel uses nothing of Materialize', !/materialize|waves-|class="[^"]*(?<![\w-])btn\b/.test(popup) && !/materialize/.test(panelCssList));
}
// ---- the sheets of the two big pages stay loaded under every other page ----
{
    const own = {'review/review.css': /rv|ccr/, 'analysis/analysis.css': /\ban[-_]/};
    // the commas inside :is() and :not() do not end a selector
    const strays = Object.entries(own).flatMap(([f, name]) => [...plain(read('src/options/pages/' + f)).matchAll(/([^{}]+)\{/g)]
        .flatMap(m => m[1].split(/,(?![^(]*\))/)).map(s => s.trim()).filter(s => !s.startsWith('@') && !name.test(s)));
    eq('SHEETS: every rule of Game Review\'s and Analysis\'s sheet names something of its page', strays, []);
}
// ---- one scale of text sizes, two kinds of corner ----
{
    // twenty sizes and ten radii stood side by side, some half a pixel apart. A piece in a pocket and the letters of
    // a drawn board are pictures; a corner of 2px or less belongs to a mark, not to a box.
    const files = fs.readdirSync(ROOT + '/src/options', {recursive: true}).filter(f => f.endsWith('.css'));
    const off = files.flatMap(f => [...plain(read('src/options/' + f)).matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap(([, sel, body]) => [
        ...[...body.matchAll(/(?:^|[\s;])font(?:-size)?:[^;]*?([\d.]+)px/g)].filter(([d, n]) => !/var\(--fs-/.test(d) && n >= 1 && !/user-select: none/.test(body)),
        ...[...body.matchAll(/border-radius:([^;]+)/g)].filter(([, r]) => r.match(/[\d.]+px/g)?.some(v => parseFloat(v) > 2 && v !== '4px' && v !== '999px')),
    ].map(m => `${f} ${sel.trim()}: ${m[0].trim()}`)));
    eq('SIZES: the options pages write every text size from the list and round a box by 4px or fully', off, []);
}
// ---- the bar of a narrow window ----
{
    // the board of Appearance stuck under it, so its top row could not be seen
    const sheets = fs.readdirSync(ROOT + '/src/options', {recursive: true}).filter(f => f.endsWith('.css')).map(f => plain(read('src/options/' + f))).join('\n');
    const stuck = [...sheets.matchAll(/([^{}]+)\{([^{}]*position: sticky[^{}]*)\}/g)].filter(([, , body]) => !/bottom: 0/.test(body)).map(([, sel, body]) => [sel.trim(), /[\s;]top: ([^;]+)/.exec(body)?.[1] || 'the bar']);
    eq('BAR: what sticks to the top of an options page sticks below the bar', Object.fromEntries(stuck), {'#options_notice': 'var(--bar-h)', '#look_preview': 'var(--bar-h)', '#nav-mobile': 'the bar'});
    ok('BAR: ...whose height is set where the sidebar becomes one, with and without the contents line',
       /:root \{ --bar-h: 0px; \}/.test(sheets) && /@media \(max-width: 760px\) \{\s*#nav-mobile \{ position: sticky;[\s\S]*:root \{ --bar-h: 45px; \}\s*:root:has\(#toc\) \{ --bar-h: 82px; \}/.test(sheets));
}
// ---- the switch and the main button of the options pages ----
{
    const opt = plain(read('src/options/options.css')), rule = (sel) => opt.split(sel + ' {')[1]?.split('}')[0] ?? '';
    const px = (r, k) => +new RegExp(`(?:^|[\\s;])${k}: (\\d+)px`).exec(r)?.[1];
    const box = rule('label.set-tgl'), knob = rule('label.set-tgl::before'), on = rule('.set-cb:checked + label.set-tgl::before');
    ok('SWITCH: 36 by 20, and the knob ends as far from the right edge as it starts from the left', px(box, 'width') === 36 && px(box, 'height') === 20
       && +/translateX\((\d+)px\)/.exec(on)?.[1] === 36 - 2 - px(knob, 'width') - 2 * px(knob, 'left'), [box, knob, on]);
    ok('SWITCH: on and off differ without colour too, and keep their colours in a high-contrast theme', /translateX/.test(on) && /forced-color-adjust: none/.test(box));
    ok('SWITCH: the checkbox itself stays in the page for the keyboard, and shows its ring on the switch',
       !/display: none|visibility: hidden/.test(rule('.set-cb')) && /outline: 2px solid var\(--mp-on\)/.test(rule('.set-cb:focus-visible + label.set-tgl')));
    ok('MAIN BUTTON: filled, in the colours whose contrast is checked above', /background: var\(--mp-go\); color: var\(--mp-go-text\)/.test(rule('button.set-btn-go')));
    const pages = ['review/review', 'analysis/analysis'].map(p => (read(`src/options/pages/${p}.html`).match(/<button[^>]*set-btn-go/g) || []).length);
    ok('MAIN BUTTON: Analyse game and the engine match have one', pages.every(n => n >= 1), pages);
}
// ---- the text fields of the options pages ----
{
    // the browser gives a field 20 letters whatever its column is, so one without a width stands narrower than the lists around it
    const pages = fs.readdirSync(ROOT + '/src/options/pages', {recursive: true}).filter(f => f.endsWith('.html')).map(f => read('src/options/pages/' + f));
    const sheets = fs.readdirSync(ROOT + '/src/options', {recursive: true}).filter(f => f.endsWith('.css')).map(f => plain(read('src/options/' + f))).join('\n');
    const sized = new Set([...sheets.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, , body]) => /(?:^|[\s;])width:/.test(body)).flatMap(([, sel]) => sel.match(/[#.][\w-]+(?=\s*(?:,|$))/g) || []));
    const fields = pages.flatMap(h => h.match(/<input[^>]*type="(?:text|password)"[^>]*>/g) || []), at = (f, k) => new RegExp(` ${k}="([^"]*)"`).exec(f)?.[1] ?? '';
    eq('FIELDS: every text field has a width of ours', [fields.length > 5, fields.filter(f => !['#' + at(f, 'id'), ...at(f, 'class').split(' ').map(c => '.' + c)].some(n => sized.has(n))).map(f => at(f, 'id'))], [true, []]);
}
// ---- the sliders of the options pages ----
{
    // each took what its value and unit left, so three sliders under each other began and ended at three places
    const track = plain(read('src/options/options.css')).split('.set-ctl input[type=range] {')[1]?.split('}')[0] ?? '';
    ok('SLIDERS: a track begins at the start of the column, and its length does not depend on the unit beside it', /width: calc\(100% - \d+px\); margin: 0 auto 0 0;/.test(track), track);
}
// ---- icons ----
{
    // the icon font came from a font server, so opening Settings told that server so; without a network the icons were words
    const files = fs.readdirSync(ROOT + '/src/options', {recursive: true}).filter(f => /\.(html|css|js)$/.test(f)).map(f => 'src/options/' + f);
    eq('ICONS: no page asks for the icon font, or for any other', files.concat('src/popup/popup.html', 'src/popup/popup.css').filter(f => /material-icons|fonts\.g(?:static|oogleapis)|@font-face/.test(read(f))), []);
    const drawn = plain(read('src/options/options.css')).match(/--icon: url\("data:image\/svg\+xml,[^"]+"\)/g) || [];
    ok('ICONS: info, Advanced and search are drawn in the sheet, in the colour of the text', drawn.length === 3 && /\{ background: currentColor; mask: var\(--icon\)/.test(plain(read('src/options/options.css'))), drawn.length);
}
// ---- an exported file follows the reader's system ----
{
    const rs = reviewSource();
    ok('both exports start from it', /EXPORT_CSS = \['\/src\/theme\.css', /.test(rs) && /AN_EXPORT_CSS = \['\/src\/theme\.css', /.test(analysisSource()));
    const out = vm.runInNewContext(`const EXPORT_RESET = ''; ${declSrc(rs, 'exportCss')}; exportCss(sheets)`, {sheets: [read('src/theme.css'), '.x {}']});
    const block = out.slice(out.indexOf('@media (prefers-color-scheme: dark) {'));
    ok('an exported report takes the dark colours from it in a dark system, scrollbars too',
       /html:root[^{]*\{[^}]*--mp-bg:\s*#16171b[^}]*--mp-ctl:\s*#6e727b[^}]*\}/.test(block) && /color-scheme: dark;/.test(block), block.slice(0, 120));
}
