const assert = require('node:assert/strict');
const {once} = require('node:events');

async function testUnsavedForm(page, origin, owner, waitForApp) {
    for (const action of ['home', 'app', 'back', 'backToApp', 'forwardToApp']) {
        const otherApp = action === 'backToApp' || action === 'forwardToApp';
        await page.goto(origin + (otherApp ? '/_/katib/' : '/') + '?ns=' + owner);
        if (otherApp) await waitForApp(page, origin + '/katib/', owner);
        const notebooks = 'aside a[href^="/_/jupyter/"]';
        await page.waitForSelector(notebooks, {visible: true});
        await page.click(notebooks);
        await waitForApp(page, origin + '/jupyter/', owner);
        let form = page.frames().find(frame => new URL(frame.url()).pathname === '/jupyter/');
        await form.evaluate(() => history.replaceState({navigationId: 1}, '', '/jupyter/new'));
        await page.waitForFunction(() => location.pathname === '/_/jupyter/new');
        if (action === 'forwardToApp') {
            await page.click('aside a[href^="/_/katib/"]');
            await waitForApp(page, origin + '/katib/', owner);
            await page.evaluate(() => history.back());
            await waitForApp(page, origin + '/jupyter/new', owner);
            form = page.frames().find(frame => new URL(frame.url()).pathname === '/jupyter/new');
        }
        await form.type('textarea', 'unsaved form');
        await form.evaluate(() => window.addEventListener('beforeunload', event => {
            event.preventDefault();
            event.returnValue = true;
        }));
        const entry = await page.evaluate(() => window.navigation?.currentEntry?.key);
        for (const leave of [false, true]) {
            const decision = once(page, 'dialog', {signal: AbortSignal.timeout(5000)})
                .then(([dialog]) => leave ? dialog.accept() : dialog.dismiss());
            const click = action === 'home' ? 'aside a[href^="/?"]' : 'aside a[href^="/_/katib/"]';
            let navigation;
            if (action === 'forwardToApp') navigation = page.evaluate(() => history.forward());
            else if (action === 'back' || action === 'backToApp') navigation = page.evaluate(() => history.back());
            else navigation = page.click(click);
            await Promise.all([decision, navigation]);
            if (leave && (action === 'app' || otherApp)) {
                await waitForApp(page, origin + '/katib/', owner);
            } else if (leave) {
                await page.waitForFunction(() => {
                    const frame = document.querySelector('main > iframe');
                    return location.pathname === '/' && (!frame || (frame.hidden && frame.contentDocument?.URL === 'about:blank'));
                });
            } else {
                await page.waitForFunction(key => {
                    const frame = document.querySelector('.cd-app-frame');
                    return location.pathname === '/_/jupyter/new' && (!key || window.navigation.currentEntry.key === key) &&
                        frame?.getBoundingClientRect().width > 0 && frame.contentDocument.querySelector('textarea')?.value === 'unsaved form';
                }, {}, entry);
            }
        }
    }
}

async function testReportHistory(page, origin, [owner, viewer], scenario, waitForApp) {
    const report = '/reports/cluster/';
    try {
        for (const link of ['/app/{ns}', '/jupyter/']) {
            const editor = link.replace('{ns}', owner);
            scenario.links = {menuLinks: [{text: 'Report', link: report}, {text: 'Editor', link}]};
            scenario.namespaces = [owner, viewer];
            scenario.metricsStatus = 503;
            await page.goto(origin + '/_' + report + '?ns=' + owner, {waitUntil: 'networkidle0'});
            const child = page.frames().find(frame => frame.url() === origin + report);
            assert.equal(await child.$eval('h1', el => el.textContent), [owner, viewer].join(', '));
            // The report SPA keeps its list in memory while displaying a scoped editor.
            await child.evaluate((path, namespace, connect) => {
                const heading = document.querySelector('h1');
                const all = heading.textContent;
                window.onpopstate = () => { heading.textContent = all; };
                history.pushState({}, '', path);
                if (connect) {
                    window.onmessage = ({data}) => {
                        if (data.type === 'namespace-selected') heading.textContent = data.value;
                    };
                    parent.postMessage({type: 'iframe-connected'}, location.origin);
                } else heading.textContent = namespace;
            }, editor, owner, link === '/jupyter/');
            await page.waitForFunction((path, ns) => location.pathname === '/_' + path &&
                document.querySelector('.cd-app-frame')?.contentDocument?.querySelector('h1')?.textContent === ns,
            {}, editor, owner);

            scenario.namespaces = [owner];
            delete scenario.metricsStatus;
            await page.click('.cd-error button');
            await waitForApp(page, origin + editor, owner);
            assert.ok(child.isDetached(), 'Retire the browsing context that retained the previous report');
            const entries = await page.$eval('.cd-app-frame', frame => frame.contentWindow.navigation.entries()
                .map(entry => new URL(entry.url).pathname));
            assert.ok(!entries.includes(report), 'The previous global report must be unreachable in the child history');
        }
    } finally {
        delete scenario.links;
        delete scenario.metricsStatus;
        delete scenario.namespaces;
    }
}

async function testFrameHistory(page, origin, namespaces, waitForApp, scenario) {
    await testReportHistory(page, origin, namespaces, scenario, waitForApp);
    const [owner, viewer] = namespaces;
    const list = '/jupyter/';
    const detail = '/jupyter/notebook/details/' + viewer + '/model';
    const all = namespaces.join(',');
    async function openDetail() {
        await page.goto(origin + '/_' + list + '?ns=All+namespaces');
        await waitForApp(page, origin + list, all);
        const frame = page.frames().find(child => new URL(child.url()).pathname === list);
        await frame.click('[data-notebook="' + viewer + '"]');
        await waitForApp(page, origin + detail, viewer);
    }
    async function traverse(direction, path, namespace) {
        await page.evaluate(method => history[method](), direction);
        await waitForApp(page, origin + path, namespace);
        assert.equal(new URL(page.url()).pathname, '/_' + path);
        assert.equal(new URL(page.url()).searchParams.get('ns'), namespace === all ? 'All namespaces' : namespace);
    }
    async function openHome() {
        await page.click('aside a[href^="/?"]');
        await page.waitForFunction(() => location.pathname === '/' &&
            document.querySelector('main > iframe[hidden]')?.contentDocument?.URL === 'about:blank');
    }
    try {
        scenario.notebookRouter = true;
        for (const fallback of [false, true]) {
            scenario.withoutNavigationApi = fallback;
            for (const home of [true, false]) {
                await openDetail();
                if (home) await openHome();
                else {
                    await page.select('select', owner);
                    await waitForApp(page, origin + list, owner);
                }
                await traverse('back', detail, viewer);
                await traverse('back', list, all);
                await traverse('forward', detail, viewer);
                if (home) {
                    await page.evaluate(() => history.forward());
                    await page.waitForFunction(() => location.pathname === '/' &&
                        document.querySelector('main > iframe[hidden]')?.contentDocument?.URL === 'about:blank');
                } else await traverse('forward', list, owner);
            }
        }

        delete scenario.withoutNavigationApi;
        await testUnsavedForm(page, origin, owner, waitForApp);

        // A parked browsing context may contain history belonging to a removed member.
        scenario.menuStatus = 503;
        await openDetail();
        await page.$eval('iframe', frame => {
            frame.contentDocument.querySelector('textarea').value = 'retired draft';
            window.previousAppWindow = frame.contentWindow;
        });
        await openHome();
        scenario.namespaces = [owner];
        await page.click('.cd-error button');
        await page.waitForFunction(removed => !Array.from(document.querySelector('select').options)
            .some(option => option.value === removed), {}, viewer);
        const requests = [];
        const onRequest = request => requests.push(new URL(request.url()).pathname);
        page.on('request', onRequest);
        try {
            await traverse('back', list, owner);
            assert.ok(!requests.includes(detail));
            assert.ok(await page.$eval('iframe', frame => window.previousAppWindow !== frame.contentWindow &&
                frame.contentDocument.querySelector('textarea').value === ''));
        } finally {
            page.removeListener('request', onRequest);
        }

        // A live detail can also own child history from a different tenant.
        // Exercise both a Retry and a return from the browser's page cache.
        for (const cached of [false, true]) {
            delete scenario.namespaces;
            await openDetail();
            await page.$eval('.cd-app-frame', frame => frame.contentDocument.querySelector('[data-notebook="list"]').click());
            await waitForApp(page, origin + list, viewer);
            await page.select('select', owner);
            await waitForApp(page, origin + list, owner);
            await page.$eval('.cd-app-frame', (frame, ns) =>
                frame.contentDocument.querySelector('[data-notebook="' + ns + '"]').click(), owner);
            const current = '/jupyter/notebook/details/' + owner + '/model';
            await waitForApp(page, origin + current, owner);
            await page.$eval('.cd-app-frame', frame => {
                window.oldNotebookContext = frame.contentWindow;
                frame.contentDocument.querySelector('textarea').value = 'Draft in the active namespace';
                window.addEventListener('pageshow', event => { window.cachedNotebook = event.persisted; }, {once: true});
            });
            if (cached) await page.goto(origin + '/activity', {waitUntil: 'networkidle0'});
            scenario.namespaces = [owner];
            if (cached) await page.evaluate(() => history.back());
            else await page.click('.cd-error button');
            await page.waitForFunction(removed => !document.querySelector('option[value="' + removed + '"]') &&
                document.querySelector('.cd-app-frame')?.contentWindow !== window.oldNotebookContext, {}, viewer);
            await waitForApp(page, origin + current, owner);
            assert.equal(await page.$eval('.cd-app-frame', frame => frame.contentDocument.querySelector('textarea').value), '');
            if (cached) assert.equal(await page.evaluate(() => window.cachedNotebook), true);
        }

        // A stale list link can still address the retired detail when the
        // canonical dashboard URL already points to the allowed list.
        await page.goto(origin + '/_' + list + '?ns=' + owner);
        await waitForApp(page, origin + list, owner);
        await page.$eval('.cd-app-frame', (frame, name) => {
            window.oldNotebookContext = frame.contentWindow;
            frame.contentDocument.querySelector('[data-notebook="' + name + '"]').click();
        }, viewer);
        await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentWindow !== window.oldNotebookContext);
        await waitForApp(page, origin + list, owner);
        assert.equal(new URL(page.url()).pathname, '/_' + list);
    } finally {
        delete scenario.notebookRouter;
        delete scenario.withoutNavigationApi;
        delete scenario.menuStatus;
        delete scenario.namespaces;
    }
}

module.exports = {testFrameHistory};
