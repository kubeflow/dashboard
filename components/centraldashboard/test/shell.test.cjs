// Exercise the shipped HTML and bundles. Only cluster APIs and the embedded
// application are fixtures. CHROME_BIN selects a current Chrome executable.
const assert = require('node:assert/strict');
const {once} = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const puppeteer = require('puppeteer');
const {dashboardPage} = require('../dist/dashboard_page');
const {confirmFrameNavigation} = require('../dist/api');
const {clickRegistrationAction, waitForSelectedNamespace} = require('./registration-controls.cjs');
const {testSessionRefresh} = require('./session-refresh.cjs');
const {testFrameRecovery} = require('./frame-recovery.cjs');
const {testFrameHistory} = require('./frame-history.cjs');

const publicDir = path.resolve(__dirname, '../dist/public');
const namespaces = ['kubeflow-user-example-com', 'research-team'];
const user = 'user@example.com';
const created = '2026-11-20T12:00:00Z';
const links = {
    menuLinks: [
        {type: 'item', text: 'Notebooks', icon: 'book', link: '/jupyter/'},
        {type: 'item', text: 'Volumes', icon: 'device:storage', link: '/volumes/'},
        {type: 'item', text: 'Katib Experiments', icon: 'kubeflow:katib', link: '/katib/'},
        {type: 'section', text: 'Pipelines', icon: 'kubeflow:pipeline-centered',
            items: [{type: 'item', text: 'Runs', link: '/pipeline/#/runs'}]},
    ],
    quickLinks: [
        {text: 'Create a new Notebook', desc: 'Kubeflow Notebooks', link: '/jupyter/new'},
        {text: 'Upload a Pipeline', desc: 'Kubeflow Pipelines', link: '/pipeline/#/pipelines'},
        {text: 'View Pipeline Runs', desc: 'Pipelines', link: '/pipeline/#/runs'},
    ],
    documentationItems: [
        {text: 'Kubeflow Website', desc: 'The Kubeflow website', link: 'https://www.kubeflow.org/'},
        {text: 'Kubeflow Pipelines Documentation', desc: 'Documentation for Kubeflow Pipelines', link: 'https://www.kubeflow.org/docs/components/pipelines/'},
        {text: 'Kubeflow Notebooks Documentation', desc: 'Documentation for Kubeflow Notebooks', link: 'https://www.kubeflow.org/docs/components/notebooks/'},
    ],
    externalLinks: [],
};

function serveDashboard(scenario) {
    const app = express();
    const renderPage = dashboardPage(publicDir, scenario.settingsFile);
    const access = () => ({
        isClusterAdmin: !scenario.hasAuth || scenario.isClusterAdmin === true,
        namespaces: scenario.memberships || (scenario.namespaces || namespaces).map(namespace =>
            ({namespace, role: namespace === namespaces[0] ? 'owner' : 'viewer', user: scenario.user || user})),
    });
    app.get('/jupyter/', async (_, res, next) => {
        if (scenario.notebookRequests !== undefined) ++scenario.notebookRequests;
        await scenario.notebookListGate;
        next();
    });
    app.get(['/jupyter/', '/katib/', '/jupyter/writer/'], (req, res, next) => req.path === scenario.appRedirect?.path ?
        res.redirect(scenario.appRedirect.url) : next());
    app.get('/api/dashboard-frame-confirm', (req, res) => {
        // The probe may succeed before the gateway rejects the frame request.
        const response = scenario.confirmationProxy;
        if (req.method === 'GET' && response) return typeof response === 'number' ? res.sendStatus(response) : res.redirect(response);
        return confirmFrameNavigation(req, res);
    });
    app.get('/api/dashboard-settings', (_, res) => {
        ++scenario.settingsRequests;
        res.sendStatus(404);
    });
    app.get('/api/workgroup/exists', async (req, res) => {
        await scenario.workgroupGate;
        res.status((req.query.identity === 'email' && scenario.workgroupStatus) || 200).json({user: (scenario.user || user).split('@')[0],
            email: req.query.identity === 'email' && !scenario.omitStatusEmail ? scenario.user || user : undefined,
            access: req.query.identity === 'email' && !scenario.omitStatusEmail && !scenario.omitStatusAccess ? access() : undefined,
            hasWorkgroup: scenario.registered, hasAuth: scenario.hasAuth,
            registrationFlowAllowed: scenario.registrationFlowAllowed ?? true});
    });
    app.post('/api/workgroup/create', express.json(), (req, res) => {
        if (!req.body.namespace) return res.sendStatus(400);
        ++scenario.profilesCreated;
        scenario.registered = true;
        res.json({});
    });
    app.get('/api/workgroup/env-info', async (_, res) => {
        await scenario.environmentGate;
        res.status(scenario.environmentStatus).json({
            user: scenario.user || user, platform: {kubeflowVersion: 'development', logoutUrl: '/sign-out'},
            ...access(),
        });
    });
    app.get('/api/dashboard-links', async (_, res) => {
        await scenario.menuGate;
        res.status(scenario.menuStatus || 200).json(scenario.links || links);
    });
    app.get('/api/metrics', (_, res) => res.status(scenario.metricsStatus || 405).json({error: 'Operation not supported'}));
    app.post('/click-analytics', (_, res) => res.sendStatus(204));
    app.get('/reports/cluster/', async (_, res) => {
        ++scenario.reportRequests;
        const permissions = access();
        const title = permissions.isClusterAdmin ? 'Cluster report' : permissions.namespaces.map(ns => ns.namespace).join(', ');
        const html = '<h1>' + title + '</h1><textarea></textarea>';
        res.set('Cache-Control', 'no-cache');
        if (scenario.holdReport) {
            const hold = scenario.holdReport;
            delete scenario.holdReport;
            hold.title = title;
            res.type('html').write('<!doctype html>');
            await hold.untilReleased;
            return res.end(html);
        }
        res.send(html);
    });
    app.get('/workbench/:namespace/', (req, res) => res.redirect('/sessions/' + namespaces.indexOf(req.params.namespace)));
    app.get('/sessions/:id', (req, res) => {
        const ns = namespaces[Number(req.params.id)];
        const allowed = access().namespaces.some(member => member.namespace === ns);
        res.status(allowed ? 200 : 403).set('Cache-Control', 'no-cache').send(`
            <output>${allowed ? ns : 'Access removed'}</output><textarea></textarea>
            <a href="#notes">Notes</a><h2 id="notes">Notes</h2><a href="#">Top</a>
            <a href="#report">Report</a><section id="report"></section>
            <a href="#shadow-report">Report in component</a><section id="shadow-report"></section>
            <a href="#handled-report">Report via router</a><section id="handled-report"></section>
            <script>
                document.querySelector('#shadow-report').attachShadow({mode: 'open'});
                async function renderReport() {
                    const section = document.getElementById(location.hash.slice(1));
                    if (section?.localName !== 'section') return;
                    const html = await (await fetch('/reports/cluster/')).text();
                    const report = new DOMParser().parseFromString(html, 'text/html');
                    (section.shadowRoot || section).textContent = report.querySelector('h1').textContent;
                }
                document.querySelector('a[href="#handled-report"]').onclick = event => {
                    event.preventDefault();
                    history.pushState(null, '', '#handled-report');
                    renderReport();
                };
                addEventListener('hashchange', renderReport);
                renderReport();
            </script>`);
    });
    app.get('/api/activities/:namespace', async (req, res) =>
        res.json(scenario.activities ? await scenario.activities(req.params.namespace) : []));
    app.get('/api/workgroup/get-contributors/:namespace', (_, res) => res.json([]));
    app.get('/api/workgroup/get-all-namespaces', (_, res) => scenario.hasAuth ? res.json([]) : res.sendStatus(405));
    app.get('/jupyter/api/namespaces/:namespace/notebooks', (req, res) =>
        res.json({notebooks: [{namespace: req.params.namespace, name: 'demo'}]}));
    app.get('/notebook/:namespace/demo/api/contents', (req, res) => {
        const names = req.params.namespace === namespaces[0] ?
            ['sample-{ns}.ipynb', 'analysis-workbench'] : ['research-workbench'];
        res.json({content: names.map(name => ({name, last_modified: created}))});
    });
    for (const [type, names] of [
        ['pipelines', ['Training pipeline', 'Model evaluation']],
        ['runs', ['training-run-024', 'evaluation-run-012']],
    ]) {
        app.get('/pipeline/apis/v1beta1/' + type, (_, res) => res.json({
            [type]: names.map((name, i) => ({name, id: String(i), created_at: created, status: 'Succeeded'})),
        }));
    }
    app.get('/notebook/:namespace/:server/notebooks/:file', (req, res, next) => {
        if (!scenario.notebookLabRedirect) return next();
        res.redirect(req.path.replace(/\/notebooks\/([^/]+)$/, '/lab/tree/$1'));
    });
    app.get('/editor-preview.svg', async (_, res) => {
        await scenario.editorPreview;
        res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg"/>');
    });
    app.get(['/jupyter/', '/jupyter/new', '/jupyter/notebook/details/:namespace/:name',
        '/notebook/:namespace/:server/notebooks/:file', '/notebook/:namespace/:server/lab/tree/:file', '/pipeline/',
        '/reports/', '/reports/history', '/app/:namespace', '/app/:namespace/detail',
        '/katib/*', '/kserve-endpoints/*', '/models/*'],
        (req, res) => res.send(`<!doctype html>
        <a href="#/details">Details</a><a id="team">Team</a><output></output><textarea aria-label="Draft"></textarea>
        ${scenario.editorPreview && req.path.startsWith('/app/') ? '<img src="/editor-preview.svg">' : ''}
        ${scenario.notebookPreview && req.path === '/jupyter/new' ? '<img src="' + scenario.notebookPreview + '">' : ''}
        ${scenario.notebookRouter && req.path === '/jupyter/' ? `
            <a data-notebook="list" href="/jupyter/">Notebooks</a>
            ${namespaces.map(ns => `<a data-notebook="${ns}" href="/jupyter/notebook/details/${ns}/model">model in ${ns}</a>`).join('')}
            <script>
                let navigationId = 1;
                history.replaceState({navigationId}, '', location.href);
                document.querySelectorAll('[data-notebook]').forEach(link => link.onclick = event => {
                    event.preventDefault();
                    history.pushState({navigationId: ++navigationId}, '', link.href);
                });
            </script>` : ''}
        <script>
        ${scenario.withoutNavigationApi ? "Object.defineProperty(window, 'navigation', {value: undefined});" : ''}
        window.addEventListener('message', ({data}) => {
            if (data.type === 'parent-connected') document.body.dataset.connected = 'true';
            if (data.type === 'all-namespaces') {
                // The Notebook creation form returns to the list on a namespace array.
                if (location.pathname === '/jupyter/new') return location.replace('/jupyter/');
                document.querySelector('output').textContent = data.value.join(',');
            }
            if (data.type === 'namespace-selected') {
                document.querySelector('output').textContent = data.value;
                document.querySelector('#team').href = '#/team/' + data.value;
                (parent.namespaceMessages ||= []).push({url: location.href, namespace: data.value});
            }
        });
        window.parent.postMessage({type:'iframe-connected'}, location.origin);
        </script>`));
    app.get(['/', '/index.html'], renderPage);
    app.use(express.static(publicDir));
    app.get(['/activity', '/manage-users', '/_/*'], renderPage);
    return new Promise(resolve => {
        const server = app.listen(0, '127.0.0.1', () => resolve(server));
    });
}

// Find visible text across Polymer shadow roots and ordinary React nodes.
async function visibleText(page, text) {
    return page.waitForFunction(wanted => {
        function matches(root) {
            for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot && matches(el.shadowRoot)) return true;
                if (el.children.length === 0 && el.textContent.trim() === wanted &&
                    el.getBoundingClientRect().width > 0 && getComputedStyle(el).visibility === 'visible') return true;
            }
            return false;
        }
        return matches(document);
    }, {timeout: 10000}, text);
}

async function assertShellBundle(page, theme) {
    const bundles = await page.evaluate(() => performance.getEntriesByType('resource')
        .map(entry => new URL(entry.name).pathname)
        .filter(pathname => /\/(legacy|modern)-dashboard\.bundle\.js$/.test(pathname)));
    assert.deepEqual(bundles, ['/' + theme + '-dashboard.bundle.js']);
}

function waitForEmbeddedApp(page, url, namespace) {
    return page.waitForFunction((expected, ns) => {
        const frame = document.querySelector('.cd-app-frame');
        return frame?.contentDocument?.location.href === expected &&
            frame.contentDocument.querySelector('output')?.textContent === ns;
    }, {timeout: 10000}, url, namespace);
}

async function testReportDateRange(page, origin, scenario) {
    const [first, second] = namespaces;
    scenario.links = {...links,
        menuLinks: [{text: 'Summary', link: '/reports/?view=summary&sort=asc&tenant={ns}'}],
        quickLinks: [{text: 'Compare', link: '/reports/?view=compare&sort=desc&range={ns}:{ns}'}],
    };
    const initial = '/reports/?view=summary&sort=asc&tenant=' + first;
    await page.goto(origin + '/_' + initial + '&ns=' + first);
    await waitForEmbeddedApp(page, origin + initial, first);
    await page.$eval('.cd-app-frame', el => {
        const child = el.contentWindow;
        const url = new URL(child.location.href);
        url.searchParams.set('sort', 'desc');
        url.searchParams.set('range', '2024:2025');
        child.history.pushState({}, '', url);
    });
    await page.waitForFunction(() => new URL(location.href).searchParams.get('range') === '2024:2025');
    const filtered = '/reports/?view=summary&sort=desc&tenant=' + second + '&range=2024%3A2025';
    await page.select('select[aria-label="Namespace"]', second);
    await waitForEmbeddedApp(page, origin + filtered, second);
    assert.equal(await page.evaluate(() => location.href), origin + '/_' + filtered + '&ns=' + second);
    assert.ok(await page.evaluate(() => window.namespaceMessages.every(({namespace, url}) =>
        new URL(url).searchParams.get('tenant') === namespace)));
    await page.reload();
    await waitForEmbeddedApp(page, origin + filtered, second);
    delete scenario.links;
}

async function testNamespacedLinks(page, origin, scenario) {
    const [first, second] = namespaces;
    scenario.links = {...links, menuLinks: [
        {text: 'Reports', link: '/reports/?tenant={ns}&sort=asc'},
        {text: 'Team app', link: '/app/{ns}'},
        {text: 'Create app', link: '/app/new'},
    ], quickLinks: [
        {text: 'Report history', link: '/reports/history'},
        {text: 'Summary', link: '/reports/?tenant=' + first + '&view=summary'},
    ]};
    const selector = 'select[aria-label="Namespace"]';
    // Verify the child sees the same namespace on both channels.
    const waitForApp = (path, namespace) => waitForEmbeddedApp(page, origin + path, namespace);
    async function assertReportNamespaces() {
        const deliveries = await page.evaluate(() => window.namespaceMessages);
        assert.ok(deliveries.every(({url, namespace}) => new URL(url).searchParams.get('tenant') === namespace),
            JSON.stringify(deliveries));
    }
    async function assertNamespaceWithheld(expected, childPath) {
        await waitForSelectedNamespace(page, expected);
        await page.waitForSelector(selector + ':disabled');
        await page.waitForFunction(url => {
            const frame = document.querySelector('.cd-app-frame');
            return !frame || (frame.contentWindow.location.href === url &&
                frame.contentDocument?.body?.dataset.connected === 'true');
        }, {timeout: 10000}, origin + childPath);
        assert.deepEqual(await page.evaluate(() => window.namespaceMessages || []), []);
    }
    let releaseMenu;
    scenario.menuGate = new Promise(resolve => { releaseMenu = resolve; });
    try {
        await page.goto(origin + '/_/reports/?tenant=' + first +
            '&sort=desc&tag=a&tag=b&ns=' + first + '#history', {waitUntil: 'domcontentloaded'});
        await waitForSelectedNamespace(page, first);
        assert.equal(await page.$('.cd-app-frame'), null);
        assert.equal(await page.$eval('select[aria-label="Namespace"]', el => el.disabled), true);
    } finally {
        releaseMenu();
        delete scenario.menuGate;
    }
    await waitForApp('/reports/?tenant=' + first + '&sort=desc&tag=a&tag=b#history', first);
    await page.waitForSelector('select[aria-label="Namespace"]:enabled');
    await page.select('select[aria-label="Namespace"]', second);
    await waitForApp('/reports/?tenant=' + second + '&sort=desc&tag=a&tag=b#history', second);
    await assertReportNamespaces(); // The summary shortcut's fixed view is absent here.

    // An exact static menu entry takes precedence over the adjacent namespace template.
    await page.click('aside a[href^="/_/app/new?"]');
    await waitForApp('/app/new', second);
    assert.equal(new URL(page.url()).pathname, '/_/app/new');

    // The history shortcut is more specific than the Reports item, which owns the tenant query.
    await page.goto(origin + '/_/reports/history?tenant=' + first + '&ns=' + first);
    await waitForApp('/reports/history?tenant=' + first, first);
    await page.select(selector, second);
    await waitForApp('/reports/history?tenant=' + second, second);
    await assertReportNamespaces();

    // Session metadata is ready before the menu in both cases. With no ?ns,
    // the shell restores the most recent selection and canonicalizes its URL.
    for (const query of ['', '?ns=' + first]) {
        const expected = query ? first : second;
        let release;
        scenario.menuGate = new Promise(resolve => { release = resolve; });
        try {
            await page.goto(origin + '/_/app/{ns}/detail' + query, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(ns =>
                document.querySelector('select[aria-label="Namespace"]')?.value === ns,
            {timeout: 10000}, expected);
        } finally {
            release();
            delete scenario.menuGate;
        }
        await waitForApp('/app/' + expected + '/detail', expected);
        assert.equal(new URL(page.url()).pathname, '/_/app/' + expected + '/detail');
    }
    // A concrete path bookmark identifies its tenant even when the menu arrives
    // after membership. Capture every delivery, including ones before recovery.
    for (const query of ['', '?ns=obsolete']) {
        await page.goto(origin + '/?ns=' + second);
        await waitForSelectedNamespace(page, second);
        let release;
        scenario.menuGate = new Promise(resolve => { release = resolve; });
        const bookmark = origin + '/_/app/' + first + '/detail' + query;
        try {
            await page.goto(bookmark, {waitUntil: 'domcontentloaded'});
            await page.waitForFunction(label => document.querySelector(label)?.options.length >= 3,
                {timeout: 10000}, selector);
            assert.equal(page.url(), bookmark, 'Defer history changes until the menu resolves');
            assert.equal(await page.$('.cd-app-frame'), null);
        } finally {
            release();
            delete scenario.menuGate;
        }
        await waitForApp('/app/' + first + '/detail', first);
        await waitForSelectedNamespace(page, first);
        assert.equal(page.url(), origin + '/_/app/' + first + '/detail?ns=' + first);
        const deliveries = await page.evaluate(() => window.namespaceMessages);
        assert.ok(deliveries.length > 0);
        assert.ok(deliveries.every(({namespace, url}) =>
            namespace === first && url === origin + '/app/' + first + '/detail'), JSON.stringify(deliveries));
    }

    scenario.links = {...links, menuLinks: [{text: 'Team app', link: '/app/{ns}?tenant={ns}'}],
        quickLinks: [{text: 'Team details', link: '/app/{ns}/detail'}]};
    await page.goto(origin + '/_/app/' + first + '/detail?tenant=' + first + '&ns=' + first);
    await waitForApp('/app/' + first + '/detail?tenant=' + first, first);
    await page.select(selector, second);
    await waitForApp('/app/' + second + '/detail?tenant=' + second, second);
    await assertReportNamespaces();

    // A bookmark saved by an older shell can have a stale tenant query.
    const third = 'third-team';
    scenario.namespaces = [...namespaces, third];
    await page.goto(origin + '/_/app/' + second + '/detail?tenant=' + first + '&ns=' + second);
    await waitForApp('/app/' + second + '/detail?tenant=' + second, second);
    await page.select(selector, third);
    await waitForApp('/app/' + third + '/detail?tenant=' + third, third);
    await assertReportNamespaces();
    delete scenario.namespaces;

    // Both templates bind the same path segment even where their filter defaults disagree.
    scenario.links = {...links, menuLinks: [{text: 'Summary', link: '/app/{ns}?view=summary&sort=asc'}],
        quickLinks: [{text: 'Alerts', link: '/app/{ns}/detail?view=alerts&sort=desc'}]};
    const detail = '/detail?view=summary&sort=desc';
    await page.goto(origin + '/_/app/' + first + detail + '&ns=' + first);
    await waitForApp('/app/' + first + detail, first);
    await page.select(selector, second);
    await waitForApp('/app/' + second + detail, second);
    const deliveries = await page.evaluate(() => window.namespaceMessages);
    assert.ok(deliveries.every(({url, namespace}) => new URL(url).pathname === '/app/' + namespace + '/detail'),
        JSON.stringify(deliveries));

    // After replacing the shared part of the pair, resolving the new URL must still preserve the label.
    scenario.links = {...links, menuLinks: [{text: 'Summary',
        link: '/reports/?view=summary&sort=asc&pair={ns}-{ns}&label={ns}-' + first + '#/team/{ns}/{ns}'}],
    quickLinks: [{text: 'Alerts',
        link: '/reports/?view=alerts&sort=desc&pair={ns}-' + first + '&label={ns}#/team/' + first + '/{ns}/detail'}]};
    const partialView = (ns, dashboard = false) => '/reports/?view=summary&sort=desc&pair=' + ns + '-' + first +
        '&label=' + first + '-' + first + (dashboard ? '&ns=' + ns : '') + '#/team/' + first + '/' + ns + '/detail';
    await page.goto(origin + '/_' + partialView(first, true));
    await waitForApp(partialView(first), first);
    await page.select(selector, second);
    await waitForApp(partialView(second), second);
    assert.equal(await page.evaluate(() => location.href), origin + '/_' + partialView(second, true));
    await page.reload();
    await waitForApp(partialView(second), second);
    assert.equal(await page.evaluate(() => location.href), origin + '/_' + partialView(second, true));

    const summary = '/reports/?view=summary&sort=desc&tenant=';
    for (const alerts of [
        '/reports/?view=alerts&tag={ns}',
        '/reports/?view=alerts&sort=desc&tenant={ns}&tag={ns}',
    ]) {
        scenario.links = {...links, menuLinks: [
            {text: 'Summary', link: '/reports/?view=summary&sort=asc&tenant={ns}'},
            {text: 'Alerts', link: alerts},
        ]};
        await page.goto(origin + '/_' + summary + first + '&tag=' + first + '&ns=' + first);
        await waitForApp(summary + first + '&tag=' + first, first);
        await page.select(selector, second);
        await waitForApp(summary + second + '&tag=' + first, second);
        await assertReportNamespaces();
    }

    scenario.links = {...links, quickLinks: [{text: 'Reports', link: '/reports/?tenant={ns}&sort=asc'}]};
    await page.goto(origin + '/?ns=' + first);
    await page.waitForSelector('.home-link[href*="/reports/"]');
    await page.click('.home-link[href*="/reports/"]');
    await waitForApp('/reports/?tenant=' + first + '&sort=asc', first);
    await page.select(selector, second);
    await waitForApp('/reports/?tenant=' + second + '&sort=asc', second);
    await waitForSelectedNamespace(page, second);
    await assertReportNamespaces();
    assert.equal(new URL(page.url()).searchParams.get('tenant'), second);
    assert.equal(new URL(page.url()).searchParams.get('ns'), second);
    scenario.links = {
        menuLinks: [
            null, {type: 'section', text: 'Unconfigured section'}, ...links.menuLinks,
            {type: 'section', text: 'Reports', items: [
                null, {text: 'Missing child URL'}, {text: 'Team history', link: '/reports/history'},
            ]},
        ],
        externalLinks: [
            null, {text: 'Missing URL'}, {text: 'Blank URL', link: '   ', iframe: true},
            {text: 'Team docs', link: 'https://example.com/docs/{ns}'},
            {text: 'Team report', link: '/reports/?tenant={ns}', iframe: true},
        ],
        quickLinks: [null, {text: {label: 'Incomplete'}, link: '/'},
            {text: 'Unusable shortcut', link: 'https://'}, ...links.quickLinks],
        documentationItems: [null, {...links.documentationItems[0], desc: {label: 'Incomplete'}}],
    };
    await page.goto(origin + '/?ns=' + first);
    await page.waitForSelector('.home-link:not([href])');
    await visibleText(page, 'Quick shortcuts');
    const sidebar = await page.$eval('aside', el => el.textContent);
    assert.doesNotMatch(sidebar, /Missing URL|Blank URL|Unconfigured section|Missing child URL/);
    assert.ok(await page.$('.home-link[href="https://www.kubeflow.org/"]'));
    assert.equal(await page.$eval('aside a[href^="https://example.com/docs/"]', el => el.href),
        'https://example.com/docs/' + first);
    await page.click('.home-link[href*="/_/jupyter/new"]');
    await waitForApp('/jupyter/new', first);
    assert.equal(await page.$eval('aside a[aria-current="page"]', el => el.textContent.trim()), 'Notebooks');
    await page.click('aside a[href^="/_/reports/?tenant="]');
    await waitForApp('/reports/?tenant=' + first, first);
    await page.goto(origin + '/_/reports/history?ns=' + first);
    await waitForApp('/reports/history', first);
    assert.equal(await page.$eval('aside details[open] a[aria-current="page"]', el => el.textContent.trim()),
        'Team history');

    scenario.links = {menuLinks: {}, externalLinks: {}, quickLinks: {}, documentationItems: {}};
    await page.goto(origin + '/?ns=' + first);
    await visibleText(page, 'Quick shortcuts');
    assert.equal(await page.$('.home-link'), null);

    // A configuration refresh can remove aliases while keeping a manually opened section.
    const current = {text: 'Current report', link: '/reports/history'};
    const section = {type: 'section', text: 'Reports', items: [current]};
    const retired = {text: 'Retired', link: '/jupyter/'};
    const aliases = [retired, {...retired, text: 'Retired alias'}, retired];
    const katib = {type: 'section', text: 'Experiments', items: [
        {text: 'Katib trials', link: '/katib/'}, {text: 'Katib metrics', link: '/katib/metrics'},
    ]};
    const pipelines = {type: 'section', text: 'Experiments', items: [
        {text: 'Pipeline experiments', link: '/pipeline/#/experiments'},
    ]};
    scenario.environmentStatus = 503;
    scenario.links = {...links, menuLinks: [...aliases, {...section, items: [...aliases, current]}, katib, pipelines],
        externalLinks: [...aliases, current]};
    await page.goto(origin + '/?ns=' + first);
    await visibleText(page, 'Retry');
    await page.waitForSelector('aside a[href*="/katib/metrics"]');
    await page.click('aside summary');
    await page.$eval('aside a[href*="/katib/metrics"]', a => a.closest('details').querySelector('summary').click());
    assert.equal(await page.$$eval('aside a', rows => rows.filter(row => row.textContent.includes('Retired')).length), 9);
    scenario.environmentStatus = 200;
    scenario.links = {...links, menuLinks: [pipelines, section, {...katib, items: [...katib.items].reverse()}],
        externalLinks: [{...current, text: 'Updated report'}]};
    await page.click('.cd-error button');
    await page.waitForFunction(() => document.querySelector('aside').textContent.includes('Updated report'));
    assert.doesNotMatch(await page.$eval('aside', el => el.textContent), /Retired/);
    assert.equal(await page.$eval('aside a[href*="/katib/metrics"]', a => a.closest('details').open), true);
    assert.equal(await page.$eval('aside a[href*="/pipeline/"]', a => a.closest('details').open), false);
    await page.click('aside details[open] a[href*="/reports/history"]');
    await waitForApp('/reports/history', first);
    delete scenario.links;

    scenario.menuStatus = 503;
    async function openBookmark(childPath) {
        // A hash-only change would reuse the preceding dashboard and its namespace.
        await page.goto('about:blank');
        const bookmark = new URL('/_' + childPath, origin);
        bookmark.searchParams.set('ns', second);
        const response = await page.goto(bookmark.href);
        assert.ok(response, 'Expected a fresh dashboard document for ' + childPath);
        await visibleText(page, 'Retry');
    }
    for (const childPath of [
        '/katib/new', '/katib/experiment/tuning.v2/trial/worker-1',
        '/kserve-endpoints/new', '/kserve-endpoints/new-graph', '/kserve-endpoints/inference-graphs',
        '/kserve-endpoints/llm-inference-services', '/models/new',
        '/jupyter/new', '/pipeline/#/experiments/new', '/pipeline/#/pipeline_versions/new?pipelineId=123',
        '/pipeline/#/runs', '/pipeline/#/archive/runs', '/pipeline/#/archive/experiments',
        '/pipeline/#/archive/experiments/', '/pipeline/#/shared/pipelines',
        '/pipeline/#/experiments/details/123', '/pipeline/#/recurringrun/details/123',
        '/pipeline/#/compare?runlist=123,124', '/pipeline/#/artifacts/123/lineage',
        '/pipeline/#/artifacts/123/explorer', '/pipeline/#/executions/123',
        '/pipeline/#/runs?executionRedirect=detail', '/pipeline/#/pipelines/details/?fromRecurringRun=abc',
        '/pipeline/#/pipelines/details/123/version/abc', '/pipeline/#/runs/details/123?task=456',
        '/pipeline/#/runs/details/123/execution/456',
    ]) {
        await openBookmark(childPath);
        await waitForApp(childPath, second);
        await page.waitForSelector(selector + ':enabled');
        if (childPath === '/pipeline/#/experiments/new') {
            // KFP opens a new run after the first experiment has been created.
            const next = '#/runs/new?experimentId=123&firstRunInExperiment=1';
            await page.$eval('.cd-app-frame', (el, hash) => {
                el.contentWindow.location.hash = hash;
            }, next);
            await page.waitForFunction(hash => location.hash === hash, {}, next);
            await page.waitForSelector(selector + ':enabled');
            await page.select(selector, first);
            await waitForApp('/pipeline/' + next, first);
        }
    }
    for (const childPath of ['/katib/experiment/' + first + '/tuning', '/kserve-endpoints/details/' + first + '/model']) {
        await openBookmark(childPath);
        await waitForApp(childPath, first);
        await waitForSelectedNamespace(page, first);
    }
    // Katib links back from Trial Details with ?tab=trials. This can also
    // match a configured ?tab={ns}, so leave for the known collection.
    const experiment = '/katib/experiment/' + first + '/tuning';
    const trialsTab = experiment + '?tab=trials';
    scenario.namespaces = [...namespaces, 'trials'];
    scenario.links = {...links, quickLinks: [{text: 'Experiment tab', link: experiment + '?tab={ns}'}]};
    try {
        await openBookmark(trialsTab);
        await waitForApp(trialsTab, '');
        await waitForSelectedNamespace(page, first);
        await page.waitForSelector(selector + ':enabled');
        await page.select(selector, second);
        await waitForApp('/katib/', second);
        assert.ok(await page.evaluate(url => window.namespaceMessages.every(entry => entry.url !== url), origin + trialsTab));
        delete scenario.menuStatus;
        await page.goto(origin + '/_' + trialsTab + '&ns=' + first);
        await waitForApp(experiment + '?tab=' + first, first);
    } finally {
        delete scenario.namespaces;
        delete scenario.links;
        scenario.menuStatus = 503;
    }
    for (const childPath of [
        '/katib/new?tenant=' + first,
        '/katib/experiment/tuning/trial/worker-1#tenant/' + first,
        '/katib/experiment/tuning/trial/worker-1/' + first,
        '/models/new-graph?tenant=' + first,
        '/jupyter/new?tenant=' + first, '/pipeline/#/experiments/new?tenant=' + first,
        '/pipeline/#/archive/experiments?tenant=' + first, '/pipeline/#/archive/runs/' + first,
        '/pipeline/?tenant=' + first + '#/archive/runs',
        '/pipeline/#/runs/details/123/custom/abc',
        '/pipeline/#/pipelines/details/123/version/abc?tenant=' + first, '/pipeline/#/artifacts/123/custom',
        '/pipeline/#/runs/details/123#tenant/' + first,
    ]) {
        await openBookmark(childPath);
        await assertNamespaceWithheld(second, childPath);
    }
    const report = '/pipeline/#/runs/details/123?tenant=';
    scenario.links = {...links, menuLinks: [...links.menuLinks, {text: 'Run report', link: report + '{ns}'}]};
    await openBookmark(report + first);
    await assertNamespaceWithheld(second, report + first);
    delete scenario.menuStatus;
    await page.click('.cd-error button');
    await waitForApp(report + second, second);
    assert.ok(await page.evaluate(expected => window.namespaceMessages.every(({url}) => url === expected),
        origin + report + second));
    delete scenario.links;
    scenario.menuStatus = 503;
    await openBookmark('/kserve-endpoints/');
    await waitForApp('/kserve-endpoints/', second);
    await page.select(selector, 'All namespaces');
    await waitForApp('/kserve-endpoints/', namespaces.join(','));
    await page.select(selector, first);
    await waitForApp('/kserve-endpoints/', first);
    await openBookmark('/kserve-endpoints/' + first);
    await assertNamespaceWithheld(second, '/kserve-endpoints/' + first);
    await page.goto(origin + '/_/jupyter/?ns=' + first);
    await visibleText(page, 'Retry');
    await waitForApp('/jupyter/', first);
    await page.waitForSelector(selector + ':enabled');
    await page.select(selector, second);
    await waitForApp('/jupyter/', second);
    await waitForSelectedNamespace(page, second);
    assert.equal(page.url(), origin + '/_/jupyter/?ns=' + second);
    const jupyterFrame = page.frames().find(frame => frame.url() === origin + '/jupyter/');
    const draft = 'Jupyter draft during menu outage';
    await jupyterFrame.type('textarea', draft);
    await jupyterFrame.click('a');
    const detailsUrl = origin + '/_/jupyter/?ns=' + second + '#/details';
    await page.waitForFunction(url => location.href === url, {}, detailsUrl);
    await page.waitForSelector(selector + ':disabled');
    await waitForApp('/jupyter/#/details', second);
    assert.equal(await jupyterFrame.$eval('textarea', el => el.value), draft);
    delete scenario.menuStatus;
    await page.click('.cd-error button');
    await page.waitForSelector('.cd-error', {hidden: true});
    await page.waitForSelector('a[href*="/_/volumes/"]');
    await page.waitForSelector(selector + ':enabled');
    await waitForApp('/jupyter/#/details', second);
    assert.equal(page.url(), detailsUrl);
    assert.equal(await jupyterFrame.$eval('textarea', el => el.value), draft);

    scenario.links = {...links, menuLinks: [{text: 'Reports', link: '/reports/?tenant={ns}'}]};
    scenario.menuStatus = 500;
    await page.goto(origin + '/_/reports/?tenant=' + first + '&ns=' + first);
    await visibleText(page, 'Retry');
    await assertNamespaceWithheld(first, '/reports/?tenant=' + first);
    delete scenario.menuStatus;
    await page.click('.cd-error button');
    await page.waitForSelector(selector + ':enabled');
    await waitForApp('/reports/?tenant=' + first, first);
    await page.select(selector, second);
    await waitForApp('/reports/?tenant=' + second, second);
    await assertReportNamespaces();
    delete scenario.links;

    // A child hash change can newly match a scoped menu item without changing documents.
    scenario.links = {...links, menuLinks: [...links.menuLinks,
        {text: 'Team', link: '/jupyter/#/team/{ns}'}]};
    for (const offline of [false, true]) {
        if (offline) scenario.menuStatus = 503;
        await page.goto(origin + '/_/jupyter/?ns=' + first);
        await waitForApp('/jupyter/', first);
        const frame = page.frames().find(frame => frame.url() === origin + '/jupyter/');
        await frame.type('textarea', 'Draft on landing page');
        await frame.click('#team');
        await page.waitForFunction(ns => location.hash === '#/team/' + ns, {}, first);
        if (offline) {
            await page.waitForSelector(selector + ':disabled');
            delete scenario.menuStatus;
            await page.click('.cd-error button');
        }
        await page.waitForSelector('aside a[aria-current="page"][href*="#/team/"]');
        await waitForApp('/jupyter/#/team/' + first, first);
        assert.equal(await frame.$eval('textarea', el => el.value), 'Draft on landing page');
        await page.select(selector, second);
        await waitForApp('/jupyter/#/team/' + second, second);
        assert.equal(await page.$eval('.cd-app-frame', container =>
            container.contentDocument.querySelector('textarea').value), '');
        assert.ok(await page.evaluate(ns => window.namespaceMessages.every(delivery =>
            delivery.namespace !== ns || new URL(delivery.url).hash === '#/team/' + ns), second));
    }
    delete scenario.links;

    // Retry can update memberships while All namespaces remains selected.
    scenario.menuStatus = 503;
    await page.goto(origin + '/_/jupyter/?ns=All%20namespaces');
    await waitForApp('/jupyter/', namespaces.join(','));
    const allFrame = page.frames().find(frame => frame.url() === origin + '/jupyter/');
    const allDraft = 'Draft across membership refresh';
    await allFrame.type('textarea', allDraft);
    await allFrame.click('a');
    await page.waitForFunction(() => location.hash === '#/details');
    await page.waitForSelector(selector + ':disabled');
    await waitForApp('/jupyter/#/details', namespaces.join(','));
    scenario.namespaces = [first, 'new-team'];
    await page.click('.cd-error button');
    await waitForSelectedNamespace(page, 'All namespaces');
    await waitForApp('/jupyter/#/details', scenario.namespaces.join(','));
    const refreshed = await (await page.$('.cd-app-frame')).contentFrame();
    assert.equal(await refreshed.$eval('textarea', el => el.value), '');
    await refreshed.type('textarea', allDraft);
    await visibleText(page, 'Retry');
    delete scenario.menuStatus;
    await page.click('.cd-error button');
    await page.waitForSelector(selector + ':enabled');
    await waitForApp('/jupyter/#/details', scenario.namespaces.join(','));
    assert.equal(await refreshed.$eval('textarea', el => el.value), allDraft);
    delete scenario.namespaces;
}

async function leaveForCachedBack(page, origin) {
    await page.evaluate(() => addEventListener('pageshow', e => { window.cachedApp = e.persisted; }, {once: true}));
    await page.goto(origin + '/activity', {waitUntil: 'networkidle0'});
}

function waitForFrameText(page, selector, expected) {
    return page.waitForFunction((selector, text) => {
        const frame = document.querySelector('.cd-app-frame');
        const element = frame?.contentDocument?.querySelector(selector);
        return frame?.getBoundingClientRect().width > 0 && (element?.shadowRoot || element)?.textContent === text;
    }, {}, selector, expected);
}

async function testStartupPermissions(page, origin, scenario) {
    const report = '/reports/cluster/';
    const draft = 'Unsubmitted changes';
    const loadedNamespaces = 'select option[value="' + namespaces[0] + '"]';
    const errorFrom = api => page.waitForFunction(name => document.querySelector('.cd-error')?.textContent.includes(name), {}, api);
    scenario.links = {...links, menuLinks: [{text: 'Cluster reports', link: report}]};
    try {
        for (const trigger of ['Retry', 'Back']) {
            for (const launch of ['admin', 'member', 'namespace loss', 'unknown', 'rolling admin', 'rolling member']) {
                const admin = launch === 'admin' || launch === 'rolling admin';
                const preserve = launch === 'member' || launch === 'rolling member';
                scenario.reportRequests = 0;
                scenario.namespaces = namespaces;
                scenario.isClusterAdmin = admin || launch === 'unknown';
                scenario.omitStatusAccess = launch === 'unknown';
                scenario.environmentStatus = 503;
                await page.goto(origin + '/_' + report, {waitUntil: 'networkidle0'});
                await errorFrom('env-info');
                if (launch === 'unknown') {
                    assert.equal(await page.$('.cd-app-frame'), null);
                } else {
                    await waitForFrameText(page, 'h1', admin ? 'Cluster report' : namespaces.join(', '));
                    await page.frames().find(frame => frame.url() === origin + report).type('textarea', draft);
                }
                assert.equal(scenario.reportRequests, launch === 'unknown' ? 0 : 1);
                if (launch === 'rolling admin') {
                    // Verify the admin session and leave a menu error available for Retry.
                    scenario.environmentStatus = 200;
                    scenario.menuStatus = 503;
                    await page.click('.cd-error button');
                    await page.waitForSelector(loadedNamespaces);
                    await errorFrom('dashboard-links');
                    delete scenario.menuStatus;
                }
                if (launch.startsWith('rolling')) {
                    scenario.omitStatusAccess = true;
                    scenario.isClusterAdmin = false;
                    scenario.environmentStatus = 503;
                    const failed = page.waitForResponse(r => r.url().endsWith('/workgroup/env-info'));
                    await page.click('.cd-error button');
                    assert.equal((await failed).status(), 503);
                    await errorFrom('env-info');
                    await page.waitForSelector('.cd-app-frame', {hidden: true});
                    assert.equal(scenario.reportRequests, 1);
                }
                if (trigger === 'Back') await leaveForCachedBack(page, origin);
                scenario.isClusterAdmin = false;
                if (launch === 'namespace loss') scenario.namespaces = [namespaces[0]];
                scenario.environmentStatus = 200;
                const verified = page.waitForResponse(r => r.url().endsWith('/workgroup/env-info'));
                if (trigger === 'Retry') await page.click('.cd-error button');
                else await page.evaluate(() => history.back());
                assert.equal((await (await verified).json()).isClusterAdmin, false);
                await page.waitForSelector(loadedNamespaces);
                await waitForFrameText(page, 'h1', scenario.namespaces.join(', '));
                if (trigger === 'Back') assert.equal(await page.evaluate(() => window.cachedApp), true);
                assert.equal(await page.$eval('.cd-app-frame', f => f.contentDocument.querySelector('textarea').value),
                    preserve ? draft : '', trigger + ' from ' + launch);
                assert.equal(scenario.reportRequests, admin || launch === 'namespace loss' ? 2 : 1,
                    trigger + ' from ' + launch);
            }
        }
    } finally {
        delete scenario.links;
        delete scenario.menuStatus;
        delete scenario.omitStatusAccess;
        delete scenario.isClusterAdmin;
        delete scenario.namespaces;
        delete scenario.reportRequests;
        scenario.environmentStatus = 200;
    }
}

async function refreshFrameAccess(page, origin, scenario, trigger, memberships) {
    if (trigger === 'Back') await leaveForCachedBack(page, origin);
    scenario.namespaces = memberships;
    delete scenario.metricsStatus;
    const verified = page.waitForResponse(r => r.url().endsWith('/workgroup/env-info'));
    if (trigger === 'Back') await page.evaluate(() => history.back());
    else await page.click('.cd-error button');
    assert.deepEqual((await (await verified).json()).namespaces.map(ns => ns.namespace), memberships);
    await page.waitForSelector('select option[value="' + namespaces[1] + '"]', {hidden: !memberships.includes(namespaces[1])});
    await page.waitForSelector('.cd-error', {hidden: true});
    if (trigger === 'Back') assert.equal(await page.evaluate(() => window.cachedApp), true);
}

async function testVerifiedFrameAccess(page, origin, scenario) {
    const [owner] = namespaces;
    const report = '/reports/cluster/';
    const draft = 'Draft before refresh';
    scenario.links = {...links, menuLinks: [...links.menuLinks, {text: 'Cluster reports', link: report}]};
    try {
        for (const shortLogin of [false, true]) {
            scenario.omitStatusEmail = shortLogin;
            for (const trigger of ['Retry', 'Back']) {
                // The plain report lists every membership. Only the connected app receives the toolbar selection.
                for (const [scope, removeNamespace, expectedLoads] of [
                    [null, false, 1], [null, true, 2], [owner, true, 2],
                    ['All namespaces', false, 1], ['All namespaces', true, 2],
                ]) {
                    const path = scope ? '/jupyter/' : report;
                    const counter = scope ? 'notebookRequests' : 'reportRequests';
                    const content = members => scope === owner ? owner : members.join(scope ? ',' : ', ');
                    const selector = scope ? 'output' : 'h1';
                    const context = [shortLogin ? 'short login' : 'full access', trigger, scope || 'unscoped', removeNamespace].join(', ');
                    scenario[counter] = 0;
                    scenario.namespaces = namespaces;
                    scenario.metricsStatus = 503;
                    await page.goto(origin + '/_' + path + '?ns=' + encodeURIComponent(scope || owner), {waitUntil: 'networkidle0'});
                    await waitForFrameText(page, selector, content(namespaces));
                    await page.frames().find(frame => frame.url() === origin + path).type('textarea', draft);
                    await refreshFrameAccess(page, origin, scenario, trigger, removeNamespace ? [owner] : namespaces);
                    await waitForFrameText(page, selector, content(scenario.namespaces));
                    assert.equal(await page.$eval('.cd-app-frame', f => f.contentDocument.querySelector('textarea').value),
                        expectedLoads === 1 ? draft : '', context);
                    assert.equal(scenario[counter], expectedLoads, context);
                }
            }
        }
    } finally {
        for (const key of ['links', 'omitStatusEmail', 'namespaces', 'metricsStatus', 'reportRequests', 'notebookRequests']) delete scenario[key];
    }
}

async function testFrameEntryLifetime(page, origin, scenario) {
    const [owner, viewer] = namespaces;
    const report = '/reports/cluster/';
    const app = '/app/' + owner;
    const frame = '.cd-app-frame';
    const reportInHistory = () => page.$eval(frame, (f, path) =>
        f.contentWindow.navigation.entries().some(entry => new URL(entry.url).pathname === path), report);
    const otherServer = await serveDashboard(scenario);
    const guide = 'http://127.0.0.1:' + otherServer.address().port + '/reports/history';
    async function openEditor({opaque, pruned, replace}) {
        const child = await (await page.$(frame)).contentFrame();
        const waitForGuide = () => child.waitForFunction(url => location.href === url, {}, guide);
        if (pruned) await waitForEmbeddedApp(page, origin + app, owner);
        else await waitForFrameText(page, 'h1', namespaces.join(', '));
        if (opaque) {
            await child.evaluate(url => location.assign(url), guide);
            await waitForGuide();
            assert.equal(await page.$eval(frame, f => f.contentDocument), null);
        }
        if (pruned) {
            await child.evaluate(url => location.assign(url), origin + report);
            await waitForFrameText(page, 'h1', namespaces.join(', '));
            await child.evaluate(() => history.back());
            if (opaque) {
                await waitForGuide();
                await child.evaluate(() => history.back());
            }
            await waitForEmbeddedApp(page, origin + app, owner);
            assert.equal(await reportInHistory(), !opaque, 'Forward entries are visible up to the origin boundary');
        }
        const target = pruned ? app + '/detail' : app;
        await child.evaluate((url, replace) => replace ? location.replace(url) : location.assign(url),
            origin + target, replace);
        await waitForEmbeddedApp(page, origin + target, owner);
        assert.equal(await reportInHistory(), !opaque && !pruned && !replace);
    }
    scenario.links = {menuLinks: [{text: 'Report', link: report}, {text: 'Editor', link: '/app/{ns}'},
        {text: 'Workbench', link: '/workbench/{ns}/'}]};
    let releasePreview;
    let releaseReport;
    try {
        for (const shortLogin of [false, true]) {
            scenario.omitStatusEmail = shortLogin;
            for (const trigger of ['Retry', 'Back']) {
                const entries = [
                    {name: 'assign'}, {name: 'replace', replace: true}, {name: 'pruned', pruned: true},
                    {name: 'opaque assign', opaque: true}, {name: 'opaque pruned', opaque: true, pruned: true},
                    {name: 'unscoped redirect', launch: owner}, {name: 'revoked redirect', launch: viewer},
                    {name: 'native heading', launch: owner, fragment: '#notes'}, {name: 'top link', launch: owner, fragment: '#'},
                    {name: 'revoked heading', launch: viewer, fragment: '#notes'},
                    {name: 'hashchange report', launch: owner, fragment: '#report', report: true},
                    {name: 'report finishes after verification', launch: owner, fragment: '#report', report: true,
                        late: true},
                    {name: 'pending report after returning to editor', launch: owner, fragment: '#report',
                        report: true, late: true, returnToEditor: true},
                    {name: 'unchanged access with pending report', launch: owner, fragment: '#report',
                        report: true, late: true, returnToEditor: true, unchanged: true},
                    {name: 'heading with unchanged access', launch: owner, fragment: '#notes', unchanged: true},
                    {name: 'heading after role downgrade', launch: owner, fragment: '#notes', downgrade: true},
                    {name: 'heading with analytics and unchanged access', launch: owner, fragment: '#notes',
                        beacon: true, unchanged: true},
                    {name: 'heading with analytics and reduced access', launch: owner, fragment: '#notes',
                        beacon: true},
                    {name: 'shadow report', launch: owner, fragment: '#shadow-report', report: true},
                    {name: 'pushState report', launch: owner, fragment: '#handled-report', report: true},
                    {name: 'reachable history', pushes: 1}, {name: 'evicted history', pushes: 100},
                ];
                if (trigger === 'Retry') entries.push({name: 'loading assign', loading: true},
                    {name: 'loading replace', loading: true, replace: true});
                for (const entry of entries) {
                    const retire = !entry.unchanged;
                    const {launch, loading, fragment, pushes} = entry;
                    const ns = launch || owner;
                    const start = launch ? '/workbench/' + ns + '/' : entry.pruned ? app : report;
                    if (entry.downgrade) scenario.memberships = [
                        {namespace: owner, role: 'owner', user}, {namespace: viewer, role: 'contributor', user},
                    ];
                    const draft = entry.name + ' ' + trigger + (shortLogin ? ' (base)' : ' (current)');
                    scenario.namespaces = namespaces;
                    scenario.metricsStatus = 503;
                    await page.goto(origin + '/_' + start + '?ns=' + ns, {waitUntil: 'networkidle0'});
                    if (loading) scenario.editorPreview = new Promise(resolve => { releasePreview = resolve; });
                    if (!launch) await openEditor(entry);
                    await waitForFrameText(page, 'output', ns);
                    const child = await (await page.$(frame)).contentFrame();
                    await child.type('textarea', draft);
                    await page.$eval(frame, f => { window.editorBeforeRefresh = f.contentWindow; });
                    if (fragment) {
                        let held, started;
                        if (entry.late) {
                            held = {untilReleased: new Promise(resolve => { releaseReport = resolve; })};
                            scenario.holdReport = held;
                            started = page.waitForResponse(response => response.url() === origin + report);
                        }
                        let analytics;
                        if (entry.beacon) {
                            await child.$eval('a[href="#notes"]', a => a.addEventListener('click',
                                () => navigator.sendBeacon('/click-analytics'), {once: true}));
                            analytics = page.waitForResponse(r => r.url() === origin + '/click-analytics');
                        }
                        await child.click('a[href="' + fragment + '"]');
                        await page.waitForFunction(hash => location.href.endsWith(hash), {}, fragment);
                        if (analytics) assert.equal((await analytics).status(), 204, draft);
                        if (entry.late) {
                            await started;
                            assert.equal(held.title, namespaces.join(', '), draft);
                        } else if (entry.report) await waitForFrameText(page, fragment, namespaces.join(', '));
                    }
                    if (entry.returnToEditor) {
                        await child.evaluate(() => history.back());
                        await page.waitForFunction(() => !location.hash);
                    }
                    if (pushes) {
                        for (let step = 1; step <= pushes && await reportInHistory(); ++step) {
                            const hash = '#step-' + step;
                            await child.evaluate(hash => history.pushState(null, '', hash), hash);
                            await page.waitForFunction(hash => location.hash === hash, {}, hash);
                        }
                        assert.equal(await reportInHistory(), pushes === 1, draft);
                    }
                    if (loading) assert.deepEqual(await child.evaluate(() => [document.readyState, document.body.dataset.connected]),
                        ['interactive', 'true'], draft);
                    if (entry.downgrade) scenario.memberships[1].role = 'viewer';
                    await refreshFrameAccess(page, origin, scenario, trigger, entry.unchanged || entry.downgrade ? namespaces : [owner]);
                    delete scenario.memberships;
                    await waitForFrameText(page, 'output', launch === viewer ? 'Access removed' : owner);
                    if (entry.late) {
                        assert.equal(await page.$eval(frame, f => f.contentWindow === window.editorBeforeRefresh), !retire, draft);
                        releaseReport();
                    }
                    if (entry.report && !(entry.returnToEditor && retire)) {
                        await waitForFrameText(page, fragment, entry.unchanged ? namespaces.join(', ') : owner);
                    }
                    if (entry.returnToEditor && retire) assert.equal(await page.$eval(frame,
                        f => f.contentDocument.querySelector('#report').textContent), '', draft);
                    assert.deepEqual(await page.$eval(frame, f => [f.contentWindow === window.editorBeforeRefresh,
                        f.contentDocument.querySelector('textarea').value]), [!retire, retire ? '' : draft], draft);
                    assert.equal(await reportInHistory(), false, draft);
                    if (loading) {
                        releasePreview();
                        delete scenario.editorPreview;
                        await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentDocument?.readyState === 'complete');
                    }
                }
            }
        }
    } finally {
        releasePreview?.();
        delete scenario.editorPreview;
        releaseReport?.();
        delete scenario.holdReport;
        const closed = new Promise(resolve => otherServer.close(resolve));
        otherServer.closeAllConnections();
        await closed;
        for (const key of ['links', 'omitStatusEmail', 'namespaces', 'memberships', 'metricsStatus']) delete scenario[key];
    }
}

async function testUnselectedNamespace(page, origin, scenario) {
    const [owner] = namespaces;
    const selector = 'select[aria-label="Namespace"]';
    for (const lateMembership of [false, true]) {
        // A viewer with no saved selection and a user awaiting metadata both start unscoped.
        scenario.namespaces = lateMembership ? [owner] : ['viewer-only'];
        scenario.environmentStatus = lateMembership ? 503 : 200;
        scenario.menuStatus = 503;
        await page.goto('about:blank');
        await page.goto(origin + '/_/jupyter/');
        await visibleText(page, 'Retry');
        if (!lateMembership) await page.waitForSelector(selector + ' option[value="viewer-only"]');
        await waitForEmbeddedApp(page, origin + '/jupyter/', '');
        const child = page.frames().find(frame => frame.url() === origin + '/jupyter/');
        const draft = 'Draft before namespace selection';
        await child.type('textarea', draft);
        await child.click('a[href="#/details"]');
        await page.waitForFunction(() => location.hash === '#/details');
        await page.waitForSelector(selector + ':disabled');
        if (lateMembership) {
            scenario.environmentStatus = 200;
            await page.click('.cd-error button');
            await waitForSelectedNamespace(page, owner);
            await visibleText(page, 'Retry');
        }
        const detail = origin + '/jupyter/#/details';
        await waitForEmbeddedApp(page, detail, '');
        assert.equal(await child.$eval('textarea', element => element.value), draft);
        delete scenario.menuStatus;
        await page.click('.cd-error button');
        await page.waitForSelector(selector + ':enabled');
        await waitForEmbeddedApp(page, detail, lateMembership ? owner : '');
        assert.equal(await child.$eval('textarea', element => element.value), draft);
    }
    delete scenario.namespaces;
}

async function testRemovedNamespace(page, origin, scenario) {
    const [first, second] = namespaces;
    // A manual change between current memberships keeps the draft. Revocation retires its document.
    scenario.menuStatus = 503;
    const creation = '/pipeline/#/experiments/new';
    await page.goto(origin + '/_/pipeline/?ns=' + first + '#/experiments/new');
    await waitForEmbeddedApp(page, origin + creation, first);
    const form = page.frames().find(frame => frame.url().startsWith(origin + '/pipeline/'));
    const draft = 'Draft in an experiment form';
    await form.type('textarea', draft);
    await page.select('select[aria-label="Namespace"]', second);
    await waitForEmbeddedApp(page, origin + creation, second);
    assert.equal(await form.$eval('textarea', el => el.value), draft);
    await form.evaluate(() => {
        parent.previousForm = document;
        parent.previousFormDeliveries = [];
        window.addEventListener('message', ({data}) => {
            if (data.type === 'namespace-selected') parent.previousFormDeliveries.push(data.value);
        });
    });
    scenario.namespaces = [first];
    await page.click('.cd-error button');
    await waitForEmbeddedApp(page, origin + creation, first);
    assert.ok(await page.$eval('.cd-app-frame', el => {
        const doc = el.contentDocument;
        return doc !== window.previousForm && doc.querySelector('textarea').value === '';
    }));
    assert.ok(!(await page.evaluate(() => window.previousFormDeliveries)).includes(first));
    delete scenario.namespaces;

    for (const remaining of [[], [second]]) {
        scenario.menuStatus = 503;
        await page.goto(origin + '/_/jupyter/?ns=' + first);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        scenario.namespaces = remaining;
        delete scenario.menuStatus;
        await page.click('.cd-error button');
        await page.waitForFunction(() => {
            const frame = document.querySelector('.cd-app-frame');
            const child = frame?.contentDocument;
            return !document.querySelector('.cd-error') && !location.search &&
                document.querySelector('select[aria-label="Namespace"]')?.value === '' &&
                (!frame || (child?.body?.dataset.connected === 'true' && child.querySelector('output')?.textContent === ''));
        }, {timeout: 10000});
        if (remaining.length) {
            await page.select('select[aria-label="Namespace"]', second);
            await waitForEmbeddedApp(page, origin + '/jupyter/', second);
        }
        delete scenario.namespaces;
    }

    // A child route can lose its selected namespace while the menu is still unavailable.
    scenario.menuStatus = 503;
    await page.goto(origin + '/_/jupyter/?ns=' + second);
    await waitForEmbeddedApp(page, origin + '/jupyter/', second);
    const app = page.frames().find(frame => frame.url() === origin + '/jupyter/');
    await app.click('a');
    await waitForEmbeddedApp(page, origin + '/jupyter/#/details', second);
    await page.waitForSelector('select[aria-label="Namespace"]:disabled');
    scenario.namespaces = [first];
    await page.click('.cd-error button');
    await page.waitForFunction((revoked, owner) => {
        const select = document.querySelector('select[aria-label="Namespace"]');
        return select?.value === owner && !Array.from(select.options).some(option => option.value === revoked) &&
            new URL(location.href).searchParams.get('ns') !== revoked &&
            !document.querySelector('.cd-app-frame');
    }, {timeout: 10000}, second, first);
    await visibleText(page, 'Retry');
    delete scenario.menuStatus;
    await page.click('.cd-error button');
    await page.waitForSelector('.cd-error', {hidden: true});
    await waitForEmbeddedApp(page, origin + '/jupyter/#/details', first);
    await waitForSelectedNamespace(page, first);
    delete scenario.namespaces;
}

async function testHomeCardRoutes(page, origin, scenario) {
    const [first, second] = namespaces;
    const notebook = '/notebook/' + first + '/demo/notebooks/sample-%7Bns%7D.ipynb';
    scenario.menuStatus = 503;
    for (const [card, name, path, labRedirect = false] of [
        ['section[aria-label="Recent Pipeline Runs"]', 'training-run-024', '/pipeline/#/runs/details/0'],
        ['notebooks-card', 'sample-{ns}.ipynb', notebook],
        ['notebooks-card', 'sample-{ns}.ipynb', notebook.replace('/notebooks/', '/lab/tree/'), true],
    ]) {
        scenario.notebookLabRedirect = labRedirect;
        await page.goto(origin + '/?ns=' + first);
        await visibleText(page, 'Retry');
        await visibleText(page, name);
        await page.$eval(card, el => (el.querySelector('a') || el.shadowRoot.querySelector('iframe-link').shadowRoot.querySelector('a')).click());
        await waitForEmbeddedApp(page, origin + path, first);
        if (labRedirect) assert.equal(new URL(page.url()).pathname, '/_' + path);
    }
    delete scenario.notebookLabRedirect;
    // Follow a JupyterLab heading inside an unsaved document, then open the
    // resulting bookmark. The folder and heading can both contain literal braces.
    const lab = notebook.replace('/notebooks/', '/lab/tree/') + '?file-browser-path=%2Ftemplates%2F%7Bns%7D';
    const heading = '#Deploy-to-{ns}';
    for (const menuStatus of [200, 503]) {
        scenario.menuStatus = menuStatus;
        await page.goto(origin + '/_' + lab);
        await waitForEmbeddedApp(page, origin + lab, first);
        const editor = page.frames().find(frame => frame.url() === origin + lab);
        await editor.type('textarea', 'Unsaved edits');
        await editor.$eval('a', (link, hash) => { link.href = hash; }, heading);
        await editor.click('a');
        await waitForEmbeddedApp(page, origin + lab + heading, first);
        await page.waitForFunction(hash => location.hash === hash, {}, heading);
        assert.equal(await editor.$eval('textarea', field => field.value), 'Unsaved edits');
        await page.reload();
        await waitForEmbeddedApp(page, origin + lab + heading, first);
    }
    delete scenario.menuStatus;

    for (const search of ['', '?ns=' + second]) {
        await page.goto(origin + '/?ns=' + second);
        await waitForSelectedNamespace(page, second);
        await page.goto(origin + '/_' + notebook + search);
        await waitForEmbeddedApp(page, origin + notebook, first);
        await waitForSelectedNamespace(page, first);
        await page.select('select[aria-label="Namespace"]', second);
        await waitForEmbeddedApp(page, origin + '/jupyter/', second);
        const deliveries = await page.evaluate(() => window.namespaceMessages);
        assert.ok(deliveries.every(({url, namespace}) => url !== origin + notebook || namespace === first),
            JSON.stringify(deliveries));
    }
    const unavailable = '/notebook/old-team/demo/notebooks/analysis-workbench';
    await page.goto(origin + '/_' + unavailable + '?ns=' + second);
    await waitForEmbeddedApp(page, origin + '/jupyter/', second);
    assert.ok(await page.evaluate(path => window.namespaceMessages.every(({url}) =>
        new URL(url).pathname !== path), unavailable));
}

async function testResourceDetails(page, origin, scenario) {
    const [first, second] = namespaces;
    const path = '/jupyter/notebook/details/' + second + '/model';
    scenario.notebookRouter = true;
    for (const withoutNavigationApi of [false, true]) {
        scenario.withoutNavigationApi = withoutNavigationApi;
        await page.goto(origin + '/_/jupyter/?ns=All+namespaces');
        await waitForEmbeddedApp(page, origin + '/jupyter/', namespaces.join(','));
        // Stock lists route to the row's namespace and resource name.
        const child = page.frames().find(frame => new URL(frame.url()).pathname === '/jupyter/');
        const detail = owner => '/jupyter/notebook/details/' + owner + '/model';
        for (const [target, owner] of [[second, second], [first, first], ['list', first], [second, second]]) {
            await child.click('[data-notebook="' + target + '"]');
            await waitForEmbeddedApp(page, origin + (target === 'list' ? '/jupyter/' : detail(owner)), owner);
            await waitForSelectedNamespace(page, owner);
        }
        for (const [direction, destination, owner, id] of [
            ['back', '/jupyter/', first, 4], ['back', detail(first), first, 3], ['back', path, second, 2],
            ['back', '/jupyter/', 'All namespaces', 1], ['forward', path, second, 2],
        ]) {
            await page.evaluate(method => history[method](), direction);
            const all = owner === 'All namespaces';
            await waitForEmbeddedApp(page, origin + destination, all ? namespaces.join(',') : owner);
            await waitForSelectedNamespace(page, owner);
            assert.equal(new URL(page.url()).searchParams.get('ns'), owner);
            assert.deepEqual(await child.evaluate(() => history.state), {navigationId: id});
        }
    }
    delete scenario.withoutNavigationApi;
    delete scenario.notebookRouter;
    await page.select('select[aria-label="Namespace"]', first);
    await waitForEmbeddedApp(page, origin + '/jupyter/', first);

    try {
        scenario.links = {...links, quickLinks: [{text: 'Shared model', link: '/jupyter/notebook/details/{ns}/model'}]};
        await page.goto(origin + '/_' + path + '?ns=' + first);
        await waitForEmbeddedApp(page, origin + path, second);
        await page.select('select[aria-label="Namespace"]', first);
        await waitForEmbeddedApp(page, origin + '/jupyter/notebook/details/' + first + '/model', first);

        const shared = '/jupyter/notebook/details/' + first + '/';
        scenario.links = {...links, quickLinks: [{text: 'Team Notebook', link: shared + '{ns}?tenant={ns}'}]};
        await page.goto(origin + '/?ns=' + second);
        const shortcut = '.home-link[href^="/_' + shared + second + '?"]';
        await page.waitForSelector(shortcut);
        await page.click(shortcut);
        await waitForEmbeddedApp(page, origin + shared + second + '?tenant=' + first, first);
        await waitForSelectedNamespace(page, first);
        await page.goto(origin + '/_' + shared + second + '?tenant=' + second + '&ns=' + second);
        await waitForEmbeddedApp(page, origin + shared + second + '?tenant=' + first, first);
        await page.select('select[aria-label="Namespace"]', second);
        await waitForEmbeddedApp(page, origin + '/jupyter/', second);

        scenario.menuStatus = 503;
        const graph = '/models/edit-graph/' + second + '/model';
        await page.goto(origin + '/_' + graph + '?ns=' + first);
        await waitForEmbeddedApp(page, origin + graph, second);
        await waitForSelectedNamespace(page, second);
        scenario.namespaces = [first];
        await page.click('.cd-error button');
        await waitForEmbeddedApp(page, origin + '/models/inference-graphs', first);
        await waitForSelectedNamespace(page, first);
        assert.ok(await page.evaluate((detail, owner) => window.namespaceMessages.every(message =>
            new URL(message.url).pathname !== detail || message.namespace === owner), graph, second));
    } finally {
        delete scenario.links;
        delete scenario.namespaces;
        delete scenario.menuStatus;
    }
}

async function testAppHistory(page, origin) {
    const [ns] = namespaces;
    await page.goto(origin + '/_/jupyter/?ns=' + ns);
    await waitForEmbeddedApp(page, origin + '/jupyter/', ns);
    const app = page.frames().find(frame => frame.url() === origin + '/jupyter/');
    const draft = 'Notebook draft before navigation';
    await app.type('textarea', draft);
    for (const [method, term] of [['pushState', 'new notebook'], ['replaceState', 'saved draft']]) {
        const path = '/jupyter/new?q=' + encodeURIComponent(term);
        await app.evaluate((method, path) => setTimeout(() => history[method]({path}, '', path), 0), method, path);
        await page.waitForFunction(expected => location.href === expected, {timeout: 10000},
            origin + '/_' + path + '&ns=' + ns);
        await waitForEmbeddedApp(page, origin + path, ns);
        assert.equal(await app.evaluate(() => history.state?.path), path);
        assert.equal(await app.$eval('textarea', el => el.value), draft);
    }
    await page.reload();
    await waitForEmbeddedApp(page, origin + '/jupyter/new?q=saved%20draft', ns);
    await page.click('aside a[href^="/_/jupyter/"]');
    await waitForEmbeddedApp(page, origin + '/jupyter/', ns);
}

async function testActivityNamespaceChange(page, origin, scenario) {
    const [first, second] = namespaces;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    scenario.activities = async namespace => {
        if (namespace === first) await gate;
        return [{message: 'Event from ' + namespace, type: 'Normal', lastTimestamp: created,
            involvedObject: {name: 'pod'}}];
    };
    try {
        await page.goto(origin + '/activity?ns=' + first, {waitUntil: 'domcontentloaded'});
        await page.waitForFunction(() => document.querySelector('activity-view')?.$.ajax.lastRequest);
        const oldRequest = await page.evaluateHandle(() => document.querySelector('activity-view').$.ajax.lastRequest);
        await page.select('select[aria-label="Namespace"]', second);
        await visibleText(page, 'Event from ' + second);
        release();
        await page.evaluate(request => request.completes.then(() => true, () => false), oldRequest);
        assert.deepEqual(await page.$eval('activity-view', view => view.activities.map(event => event.message)),
            ['Event from ' + second]);
        await oldRequest.dispose();
    } finally {
        release();
        delete scenario.activities;
    }
}

async function testHashAndAppListNamespaces(page, origin, scenario) {
    const [first, second] = namespaces;
    const selector = 'select[aria-label="Namespace"]';
    const report = '/reports/#/summary?workspace={ns}';
    const mounts = ['/models/', '/kserve-endpoints/', '/jupyter/'];
    scenario.links = {...links, menuLinks: [{text: 'Reports', link: report},
        ...mounts.map(mount => ({text: 'Create at ' + mount, link: mount + 'new'}))]};
    try {
        for (const mount of mounts) {
            await page.goto(origin + '/_' + mount + '?ns=All+namespaces');
            await waitForEmbeddedApp(page, origin + mount, namespaces.join(','));
            await waitForSelectedNamespace(page, 'All namespaces');
            await page.click('aside a[href^="/_' + mount + 'new?"]');
            await page.waitForFunction(members => members.includes(document.querySelector('select')?.value),
                {}, namespaces);
            const owner = await page.$eval(selector, el => el.value);
            await waitForEmbeddedApp(page, origin + mount + 'new', owner);
            assert.ok(await page.$eval(selector, el => [...el.options].find(option => option.value === 'All namespaces').disabled));
            await page.evaluate(() => history.back());
            await waitForEmbeddedApp(page, origin + mount, namespaces.join(','));
            await waitForSelectedNamespace(page, 'All namespaces');
        }
        await page.select(selector, first);
        await page.click('aside a[href*="/reports/"]');
        await waitForEmbeddedApp(page, origin + report.replace('{ns}', first), first);
        const child = page.frames().find(frame => new URL(frame.url()).pathname === '/reports/');
        const fragment = '#/summary/42?sort=display%20name&workspace=';
        await child.evaluate(hash => history.pushState(null, '', hash), fragment + first);
        await page.waitForFunction(hash => location.hash === hash, {}, fragment + first);
        await child.type('textarea', 'Private draft');
        await child.evaluate(() => window.addEventListener('beforeunload', event => {
            event.preventDefault();
            event.returnValue = true;
        }));
        for (const leave of [false, true]) {
            const decision = once(page, 'dialog', {signal: AbortSignal.timeout(5000)})
                .then(([dialog]) => leave ? dialog.accept() : dialog.dismiss());
            await Promise.all([decision, page.select(selector, second)]);
            if (!leave) {
                await waitForEmbeddedApp(page, origin + '/reports/' + fragment + first, first);
                assert.equal(await page.$eval(selector, el => el.value), first);
                assert.equal(await child.$eval('textarea', el => el.value), 'Private draft');
            }
        }
        await waitForEmbeddedApp(page, origin + '/reports/' + fragment + second, second);
        assert.equal(await page.$eval('iframe', frame => frame.contentDocument.querySelector('textarea').value), '');
        await page.evaluate(() => history.back());
        await waitForEmbeddedApp(page, origin + '/reports/' + fragment + first, first);
        await page.evaluate(() => history.back());
        await waitForEmbeddedApp(page, origin + report.replace('{ns}', first), first);
        await page.evaluate(() => history.forward());
        await waitForEmbeddedApp(page, origin + '/reports/' + fragment + first, first);
        await page.evaluate(() => history.forward());
        await waitForEmbeddedApp(page, origin + '/reports/' + fragment + second, second);
        assert.equal(new URL(page.url()).hash, fragment + second);
        await page.reload();
        await waitForEmbeddedApp(page, origin + '/reports/' + fragment + second, second);
    } finally {
        delete scenario.links;
    }
}

async function testDrawerKeyboard(page, origin, scenario) {
    scenario.environmentStatus = 503;
    const toggle = '.cd-menu';
    async function expectClosed() {
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('.cd-workspace').inert &&
            document.activeElement === document.querySelector('.cd-menu'));
    }
    async function traverseWithDrawer(direction, field, expected) {
        await page.click(toggle);
        await page.evaluate(method => history[method](), direction);
        await page.waitForFunction((field, expected, button) => location[field] === expected &&
            !document.querySelector('.cd-workspace').inert && document.activeElement === document.querySelector(button),
        {}, field, expected, toggle);
    }
    let release;
    try {
        await page.setViewport({width: 390, height: 844});
        await page.goto(origin + '/');
        await page.waitForSelector('.cd-error button');
        await page.click(toggle);
        await page.click('aside footer');
        assert.ok(await page.evaluate(() => document.activeElement === document.body));
        await expectClosed();

        scenario.menuGate = new Promise(resolve => { release = resolve; });
        scenario.environmentStatus = 200;
        await page.click('.cd-error button');
        await page.click(toggle);
        await page.focus('aside a[href*="/volumes/"]');
        scenario.links = {...links, menuLinks: []};
        release();
        await page.waitForSelector('aside a[href*="/volumes/"]', {hidden: true});
        await expectClosed();

        await page.click(toggle);
        await page.click('aside footer');
        await page.keyboard.down('Shift');
        await page.keyboard.press('Tab');
        await page.keyboard.up('Shift');
        assert.equal(await page.evaluate(() => document.activeElement.textContent.trim()), 'Documentation');
        await page.keyboard.press('Tab');
        assert.ok(await page.evaluate(() => document.activeElement.matches('.cd-close')));
        await expectClosed();

        // Resolving a default namespace should leave an open drawer usable.
        scenario.environmentGate = new Promise(resolve => { release = resolve; });
        await page.goto(origin + '/?ns=unavailable');
        await page.click(toggle);
        release();
        await page.waitForFunction(() => {
            const selected = document.querySelector('select')?.value;
            return selected && new URL(location.href).searchParams.get('ns') === selected;
        });
        assert.equal(await page.$eval(toggle, el => el.getAttribute('aria-expanded')), 'true');
        await expectClosed();
        await page.click('.cd-tabs a[href^="/activity"]');
        await page.waitForSelector('activity-view');

        await traverseWithDrawer('back', 'pathname', '/');
        await traverseWithDrawer('forward', 'pathname', '/activity');

        // Same-document history for an embedded app belongs to its window.
        for (const fallback of [false, true]) {
            scenario.withoutNavigationApi = fallback;
            await page.goto(origin + '/_/pipeline/?ns=research-team#/runs');
            await waitForEmbeddedApp(page, origin + '/pipeline/#/runs', 'research-team');
            const child = page.frames().find(frame => new URL(frame.url()).pathname === '/pipeline/');
            await child.click('a[href="#/details"]');
            await page.waitForFunction(() => location.hash === '#/details');
            await traverseWithDrawer('back', 'hash', '#/runs');
            await traverseWithDrawer('forward', 'hash', '#/details');
        }

        await page.goto(origin + '/_/reports/?ns=research-team');
        await waitForEmbeddedApp(page, origin + '/reports/', 'research-team');
        const reports = page.frames().find(frame => new URL(frame.url()).pathname === '/reports/');
        await reports.evaluate(() => location.assign('/reports/history'));
        await page.waitForFunction(() => location.pathname === '/_/reports/history');
        await traverseWithDrawer('back', 'pathname', '/_/reports/');
        await traverseWithDrawer('forward', 'pathname', '/_/reports/history');

        // Widening the window must release the workspace even while the drawer's page is cached.
        for (const whileAway of [false, true]) {
            await page.setViewport({width: 840, height: 800});
            await page.goto(origin + '/activity?ns=research-team', {waitUntil: 'networkidle0'});
            await page.click(toggle);
            await page.waitForSelector('.cd-workspace[inert]');
            if (whileAway) {
                await page.evaluate(() => addEventListener('pageshow', event => {
                    window.cachedDrawer = event.persisted;
                }, {once: true}));
                await page.goto(origin + '/manage-users', {waitUntil: 'networkidle0'});
            }
            await page.setViewport({width: 1440, height: 900});
            if (whileAway) {
                await page.evaluate(() => history.back());
                await page.waitForSelector('activity-view', {visible: true});
                assert.equal(await page.evaluate(() => window.cachedDrawer), true);
            }
            await page.waitForSelector('.cd-workspace:not([inert])');
            await page.click('.cd-tabs a[href^="/?"]');
            await page.waitForSelector('.home-links', {visible: true});
        }
    } finally {
        release?.();
        delete scenario.withoutNavigationApi;
        delete scenario.environmentGate;
        delete scenario.menuGate;
        delete scenario.links;
        scenario.environmentStatus = 200;
        await page.setViewport({width: 1440, height: 900});
    }
}

async function testContributorDrafts(page, origin, scenario) {
    const owners = names => names.map(namespace => ({user: scenario.user, namespace, role: 'owner'}));
    const editorState = (namespace, email = '') => [namespace, email, '/api/workgroup/add-contributor/' + namespace];
    const rows = 'dashboard-contributor-summary manage-users-view-contributor';
    scenario.menuStatus = 503;
    try {
        for (const trigger of ['Retry', 'Back']) {
            scenario.user = user;
            scenario.memberships = owners(['alpha', 'beta']);
            await page.goto(origin + '/manage-users', {waitUntil: 'networkidle0'});
            await page.waitForSelector(rows);
            for (const editor of await page.$$(rows)) {
                const namespace = await editor.evaluate(row => row.ownedNamespace.namespace);
                const input = await editor.evaluateHandle(row =>
                    row.shadowRoot.querySelector('md2-input').shadowRoot.querySelector('input'));
                await input.type(namespace + '@example.org');
            }
            async function refresh(names, identity = user) {
                if (trigger === 'Back') {
                    await page.evaluate(() => addEventListener('pageshow', event => {
                        window.cachedContributors = event.persisted;
                    }, {once: true}));
                    await page.goto(origin + '/activity', {waitUntil: 'networkidle0'});
                }
                scenario.user = identity;
                scenario.memberships = owners(names);
                const checked = page.waitForResponse(res => res.url().endsWith('/workgroup/env-info'));
                if (trigger === 'Retry') await page.click('.cd-error button');
                else await page.evaluate(() => history.back());
                await checked;
                await page.waitForFunction((expected, account, selector) => {
                    const options = document.querySelector('select[aria-label="Namespace"]')?.options;
                    return document.querySelector('.cd-error') && document.querySelector(selector)?.getBoundingClientRect().width &&
                        document.querySelector('.cd-logout')?.title === 'Log out (' + account + ')' &&
                        [...options].filter(option => !option.disabled).map(option => option.value).join() === expected;
                }, {}, names.join(), identity, rows);
                if (trigger === 'Back') assert.equal(await page.evaluate(() => window.cachedContributors), true);
                return page.$$eval(rows, editors => editors.map(row => [
                    row.ownedNamespace.namespace,
                    row.shadowRoot.querySelector('md2-input').shadowRoot.querySelector('input').value,
                    row.$.AddContribAjax.url,
                ]));
            }
            const beta = editorState('beta', 'beta@example.org');
            assert.deepEqual(await refresh(['beta', 'alpha']), [editorState('alpha', 'alpha@example.org'), beta], trigger);
            assert.deepEqual(await refresh(['added', 'beta']), [editorState('added'), beta], trigger);
            assert.deepEqual(await refresh(['alpha', 'beta']), [editorState('alpha'), beta], trigger);
            assert.deepEqual(await refresh(['alpha', 'beta'], 'user@other.example'),
                [editorState('alpha'), editorState('beta')], trigger);
        }
    } finally {
        delete scenario.user;
        delete scenario.memberships;
        delete scenario.menuStatus;
    }
}

async function main() {
    const chrome = process.env.CHROME_BIN;
    assert.ok(chrome, 'Set CHROME_BIN to a current Chrome executable before running npm run test-shell.');
    assert.ok(fs.existsSync(path.join(publicDir, 'index.html')), 'Build the frontend bundle first');
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-theme-'));
    const settingsFile = path.join(configDir, 'settings.json');
    const scenario = {settingsFile, settingsRequests: 0, registered: true, hasAuth: true,
        environmentStatus: 200, profilesCreated: 0};
    const server = await serveDashboard(scenario);
    let browser;
    try {
        // The cache tests require a real persisted page even on busy CI runners.
        // Keep Chrome from evicting the test entry on host memory pressure.
        browser = await puppeteer.launch({executablePath: chrome, headless: true,
            args: ['--disable-features=BFCachePerformanceManagerPolicy']});
        const origin = 'http://127.0.0.1:' + server.address().port;
        const page = await browser.newPage();
        await page.setViewport({width: 1440, height: 900});
        const url = origin + '/?ns=' + namespaces[0];
        for (const theme of ['legacy', 'modern']) {
            const override = theme === 'legacy' ? 'modern' : 'legacy';
            fs.writeFileSync(settingsFile, JSON.stringify({theme}));
            const documentResponse = await page.goto(url + '&theme=' + override);
            assert.equal(documentResponse.headers()['cache-control'], 'no-store');
            await visibleText(page, 'analysis-workbench');
            await visibleText(page, 'Training pipeline');
            await visibleText(page, 'training-run-024');
            assert.equal(await page.$('main-page') !== null, theme === 'legacy');
            await assertShellBundle(page, theme);
            assert.equal(await page.$('.cd-error'), null, 'Metrics are optional');
            if (process.argv.includes('--screenshots')) {
                const output = path.resolve(__dirname, '../docs/themes');
                fs.mkdirSync(output, {recursive: true});
                await page.evaluate(() => document.fonts.ready);
                await page.screenshot({path: path.join(output, theme + '.png')});
            }
            if (theme === 'modern') {
                await page.select('select[aria-label="Namespace"]', namespaces[1]);
                await visibleText(page, 'research-workbench');
                assert.equal(new URL(page.url()).searchParams.get('ns'), namespaces[1]);
                assert.equal(await page.$eval('a[aria-label="Log out"]', el => el.pathname), '/sign-out');
                await page.goBack();
                await visibleText(page, 'analysis-workbench');
                assert.equal(new URL(page.url()).searchParams.get('ns'), namespaces[0]);
                await page.goForward();
                await visibleText(page, 'research-workbench');
                await page.click('a[href^="/activity"]');
            } else {
                await page.goto(origin + '/activity?ns=' + namespaces[1]);
            }
            await visibleText(page, 'No activities for namespace ' + namespaces[1]);
            if (theme === 'modern') {
                await page.setViewport({width: 390, height: 844});
                await page.click('button[aria-label="Toggle navigation"]');
                await page.click('a[href^="/manage-users"]');
                assert.equal(await page.$eval('button[aria-label="Toggle navigation"]',
                    el => el.getAttribute('aria-expanded')), 'false');
                assert.equal(await page.evaluate(() =>
                    document.documentElement.scrollWidth <= window.innerWidth), true);
                await visibleText(page, 'Account Information');
                const layout = await page.$eval('dashboard-contributor-summary', view => ({
                    width: view.clientWidth,
                    contentWidth: view.scrollWidth,
                    headingBottom: view.shadowRoot.querySelector('.page-title').getBoundingClientRect().bottom,
                    formTop: view.shadowRoot.querySelector('#Main-Content').getBoundingClientRect().top,
                }));
                assert.equal(layout.width, 390);
                assert.equal(layout.contentWidth, layout.width, 'Contributor form should fit the mobile viewport');
                assert.ok(layout.formTop >= layout.headingBottom, 'Contributor form should follow the title');
                await page.setViewport({width: 1440, height: 900});
            } else {
                await page.goto(origin + '/manage-users?ns=' + namespaces[1]);
            }
            await visibleText(page, 'Account Information');
            await visibleText(page, user);
            const memberships = await page.evaluate(() => {
                const root = document.querySelector('main-page')?.shadowRoot || document;
                const view = root.querySelector('manage-users-view, dashboard-contributor-summary');
                return [view.ownedNamespaces, view.viewNamespaces].map(rows => rows.map(ns => ns.namespace));
            });
            assert.deepEqual(memberships, [[namespaces[0]], [namespaces[1]]]);
            await Promise.all([
                page.waitForResponse(response => response.url() === origin + '/jupyter/'),
                page.goto(origin + '/_/jupyter/?ns=' + namespaces[1]),
            ]);
            await page.waitForFunction(() => {
                const root = document.querySelector('main-page')?.shadowRoot || document;
                const iframe = root.querySelector('.cd-app-frame') ||
                    root.querySelector('iframe-container')?.shadowRoot.querySelector('iframe');
                return iframe?.contentDocument?.querySelector('output');
            });
            const iframe = page.frames().find(frame => frame.url() === origin + '/jupyter/');
            assert.ok(iframe, 'Expected a real same-origin embedded application');
            await iframe.waitForFunction(expected => document.querySelector('output').textContent === expected,
                {timeout: 10000}, namespaces[1]);
            await iframe.click('a');
            await page.waitForFunction(() => location.hash === '#/details');
            if (theme === 'modern') {
                for (const hasAuth of [true, false]) {
                    scenario.hasAuth = hasAuth;
                    scenario.environmentStatus = 503;
                    const requestedNamespace = hasAuth ? namespaces[1] : null;
                    await page.goto(origin + '/_/jupyter/' + (requestedNamespace ? '?ns=' + requestedNamespace : ''));
                    await visibleText(page, 'Retry');
                    await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentDocument?.body?.dataset.connected === 'true');
                    const degradedFrame = page.frames().find(frame => frame.url() === origin + '/jupyter/');
                    assert.equal(await degradedFrame.$eval('output', output => output.textContent), '');
                    await degradedFrame.click('a');
                    await page.waitForFunction(() => location.hash === '#/details');
                    assert.equal(new URL(page.url()).searchParams.get('ns'), requestedNamespace);
                    await degradedFrame.type('textarea', 'Unsaved draft');

                    scenario.environmentStatus = 200;
                    await page.click('.cd-error button');
                    await degradedFrame.waitForFunction(expected => document.querySelector('output').textContent === expected,
                        {timeout: 10000}, namespaces[1]);
                    assert.equal(await degradedFrame.$eval('textarea', el => el.value), 'Unsaved draft');
                    assert.equal(new URL(page.url()).searchParams.get('ns'), namespaces[1]);
                    assert.equal(await page.$('.cd-error'), null);
                }
                scenario.hasAuth = true;
            }
            scenario.registered = false;
            let releaseWorkgroup;
            scenario.workgroupGate = new Promise(resolve => { releaseWorkgroup = resolve; });
            await page.goto(url);
            if (theme === 'modern') {
                await page.setViewport({width: 390, height: 844});
                await page.click('.cd-menu');
                await page.waitForSelector('.cd-workspace[inert]');
            }
            const start = clickRegistrationAction(page, 'Start Setup');
            releaseWorkgroup();
            delete scenario.workgroupGate;
            await start;
            const beforeFinish = scenario.profilesCreated;
            if (theme === 'modern') scenario.environmentStatus = 503;
            await clickRegistrationAction(page, 'Finish');
            await page.waitForFunction(() => {
                const root = document.querySelector('main-page')?.shadowRoot || document;
                return !root.querySelector('registration-page')?.getBoundingClientRect().width;
            });
            if (theme === 'modern') {
                await visibleText(page, 'Retry');
                assert.equal(await page.$eval('.cd-workspace', el => el.inert), false,
                    'Finishing registration must dismiss the previous dashboard drawer');
                assert.equal(await page.$('registration-page'), null);
                assert.equal(scenario.profilesCreated, beforeFinish + 1);
                scenario.environmentStatus = 200;
                await page.click('.cd-error button');
                await visibleText(page, 'Quick shortcuts');
                assert.equal(await page.$('.cd-error'), null);
                assert.equal(scenario.profilesCreated, beforeFinish + 1, 'Retry must only refresh metadata');
                await page.setViewport({width: 1440, height: 900});
            }
            await waitForSelectedNamespace(page, namespaces[0]);
            assert.ok(scenario.registered, 'Registration must create the profile and reload the session');
        }
        await testReportDateRange(page, origin, scenario);
        await testNamespacedLinks(page, origin, scenario);
        await testStartupPermissions(page, origin, scenario);
        await testVerifiedFrameAccess(page, origin, scenario);
        await testFrameEntryLifetime(page, origin, scenario);
        await testUnselectedNamespace(page, origin, scenario);
        await testRemovedNamespace(page, origin, scenario);
        await testHomeCardRoutes(page, origin, scenario);
        await testResourceDetails(page, origin, scenario);
        await testFrameHistory(page, origin, namespaces, waitForEmbeddedApp, scenario);
        for (const withoutNavigationApi of [false, true]) {
            scenario.withoutNavigationApi = withoutNavigationApi;
            await testAppHistory(page, origin);
        }
        delete scenario.withoutNavigationApi;
        await testActivityNamespaceChange(page, origin, scenario);
        await testContributorDrafts(page, origin, scenario);
        await testDrawerKeyboard(page, origin, scenario);
        await testHashAndAppListNamespaces(page, origin, scenario);
        await testSessionRefresh(page, origin, scenario);
        await testFrameRecovery(page, origin, namespaces, waitForEmbeddedApp, scenario);
        // Direct HTML requests must also pick up mounted settings on every navigation.
        await page.goto(origin + '/index.html?ns=' + namespaces[1] + '&view=compact#summary');
        await visibleText(page, 'research-workbench');
        const homeUrl = new URL(await page.evaluate(() => location.href));
        assert.equal(homeUrl.searchParams.get('ns'), namespaces[1]);
        assert.equal(homeUrl.searchParams.get('view'), 'compact');
        assert.equal(homeUrl.hash, '#summary');
        await assertShellBundle(page, 'modern');
        for (const contents of ['{}', '{"theme":"unknown"}', 'invalid JSON', null]) {
            if (contents === null) fs.unlinkSync(settingsFile);
            else fs.writeFileSync(settingsFile, contents);
            await page.goto(origin + '/index.html');
            await page.waitForSelector('main-page');
            await assertShellBundle(page, 'legacy');
        }
        assert.equal(scenario.settingsRequests, 0, 'Themes must be selected before HTML reaches the browser');
        console.log('Production bundle passed both theme, route, iframe, registration and fallback checks.');
    } finally {
        if (browser) await browser.close();
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        await closed;
        fs.rmSync(configDir, {recursive: true, force: true});
    }
}

main().catch(error => {console.error(error); process.exitCode = 1;});
