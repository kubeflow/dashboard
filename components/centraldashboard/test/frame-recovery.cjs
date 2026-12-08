const assert = require('node:assert/strict');
const {once} = require('node:events');
const http = require('node:http');
const {testCachedSession} = require('./cached-session.cjs');

// The notebook list and its detail share a browser document. A redirected
// editor is a separate app, so each Back or Forward must restore both routes.
async function testNotebookEditorHistory(page, origin, namespaces, waitForApp, scenario, guide) {
    const [owner, viewer] = namespaces;
    const ownerDetail = '/jupyter/notebook/details/' + owner + '/model';
    const detail = '/jupyter/notebook/details/' + viewer + '/model';
    // The browser may replace the dashboard document during Back or Forward.
    async function waitAcrossDocuments(check) {
        try { await check(); } catch (error) {
            if (!error.message.includes('Inspected target navigated or closed') &&
                !error.message.includes('Execution context was destroyed')) throw error;
            await check();
        }
    }
    const app = async (path, selection) => {
        await waitAcrossDocuments(() => waitForApp(page, origin + path, selection === 'All namespaces' ? namespaces.join(',') : selection));
        const outer = new URL(page.url());
        outer.searchParams.delete('ns');
        assert.equal(outer.pathname + outer.search, '/_' + path);
        assert.equal(await page.$eval('select', picker => picker.value), selection);
    };
    let editorPath;
    async function editorDraft(expected) {
        await waitAcrossDocuments(() => page.waitForFunction(path => location.pathname === '/_' + path &&
            document.querySelector('.cd-app-frame')?.contentDocument === null &&
            document.querySelector('.cd-app-frame').getBoundingClientRect().width > 0, {}, editorPath));
        const value = await page.$eval('.cd-app-frame', (frame, guideOrigin) => new Promise(resolve => {
            const channel = new MessageChannel();
            const timer = setTimeout(() => { channel.port1.close(); resolve(null); }, 2000);
            channel.port1.onmessage = event => {
                clearTimeout(timer);
                channel.port1.close();
                resolve(event.data);
            };
            frame.contentWindow.postMessage('read-draft', guideOrigin, [channel.port2]);
        }), new URL(guide).origin);
        assert.equal(value, expected);
    }
    const priorLinks = scenario.links;
    scenario.notebookRouter = true;
    scenario.links = {menuLinks: [
        {text: 'Notebooks', link: '/jupyter/'}, {text: 'Editor', link: '/jupyter/writer/'},
        {text: 'Katib', link: '/katib/'},
    ]};
    try {
        const proxyLogin = new URL('/sign-in', guide).href;
        for (const [fallback, guarded, proxyResponse] of [
            [false, false], [false, true], [false, true, 503], [false, true, proxyLogin],
            [true, false], [true, true],
        ]) {
            scenario.confirmationProxy = proxyResponse;
            if (fallback && !guarded) {
                // Apply the restrictions to every document in this test tab.
                await page.evaluateOnNewDocument(() => {
                    Object.defineProperty(window, 'navigation', {value: undefined});
                    Object.defineProperty(window, 'cookieStore', {value: undefined});
                    Object.defineProperty(window, 'sessionStorage', {get() { throw new DOMException('Disabled', 'SecurityError'); }});
                    if (window !== top) Object.freeze(history);
                });
            }
            editorPath = guarded ? '/jupyter/writer/' : '/katib/';
            scenario.appRedirect = {path: editorPath, url: guide};
            await page.goto(origin + '/_/jupyter/?ns=All+namespaces');
            await app('/jupyter/', 'All namespaces');
            const notebooks = page.frames().find(frame => frame.url() === origin + '/jupyter/');
            await notebooks.click('[data-notebook="' + owner + '"]');
            await app(ownerDetail, owner);
            await notebooks.click('[data-notebook="' + viewer + '"]');
            await app(detail, viewer);
            const currentDetail = guarded ? detail + '?panel=notes' : detail;
            if (guarded) {
                await notebooks.evaluate(() => history.replaceState(history.state, '', '?panel=notes'));
                await page.waitForFunction(() => new URL(location.href).searchParams.get('panel') === 'notes');
                await app(currentDetail, viewer);
                // Router state can be finalized while leaving the iframe, in
                // the same interaction that activates the dashboard link.
                await notebooks.evaluate(() => {
                    document.querySelector('textarea').focus();
                    window.addEventListener('blur', () => history.replaceState(
                        {navigationId: history.state.navigationId + 1}, '', location.href), {once: true});
                });
            }
            // A slow notebook service must not block switching to a healthy
            // app. Release the list only after the redirected editor is ready.
            let resumeList;
            scenario.notebookListGate = new Promise(resolve => { resumeList = resolve; });
            try {
                const editorLink = 'aside a[href^="/_' + editorPath + '"]';
                if (guarded) {
                    await notebooks.type('textarea', 'notebook draft');
                    await notebooks.evaluate(() => {
                        window.onbeforeunload = event => { event.preventDefault(); event.returnValue = true; };
                    });
                    for (const leave of [false, true]) {
                        const decision = once(page, 'dialog', {signal: AbortSignal.timeout(5000)})
                            .then(([dialog]) => leave ? dialog.accept() : dialog.dismiss());
                        await Promise.all([decision, page.click(editorLink)]);
                        if (!leave) {
                            await app(currentDetail, viewer);
                            assert.equal(await notebooks.$eval('textarea', input => input.value), 'notebook draft');
                        }
                    }
                } else await page.click(editorLink);
                await editorDraft('');
            } finally {
                delete scenario.notebookListGate;
                resumeList();
            }
            const editor = page.frames().find(frame => frame.url() === guide);
            await editor.type('textarea', 'draft to discard');
            if (guarded) {
                await editor.evaluate(() => {
                    window.onbeforeunload = event => { event.preventDefault(); event.returnValue = true; };
                });
                for (const leave of [false, true]) {
                    const decision = once(page, 'dialog', {signal: AbortSignal.timeout(5000)})
                        .then(([dialog]) => leave ? dialog.accept() : dialog.dismiss());
                    await Promise.all([decision, page.evaluate(() => history.back())]);
                    if (!leave) await editorDraft('draft to discard');
                }
            } else await page.evaluate(() => history.back());
            await app(currentDetail, viewer);
            await page.evaluate(() => history.back());
            await app(ownerDetail, owner);
            await page.evaluate(() => history.back());
            await app('/jupyter/', 'All namespaces');
            await page.evaluate(() => history.forward());
            await app(ownerDetail, owner);
            await page.evaluate(() => history.forward());
            await app(currentDetail, viewer);
            await page.evaluate(() => history.forward());
            await editorDraft('');
        }
    } finally {
        scenario.links = priorLinks;
        delete scenario.appRedirect;
        delete scenario.confirmationProxy;
        delete scenario.notebookRouter;
    }
}

async function testFrameRecovery(page, origin, namespaces, waitForEmbeddedApp, scenario) {
    const [first, second] = namespaces;
    let releasePreview;
    const preview = new Promise(resolve => { releasePreview = resolve; });
    const docs = http.createServer(async (req, res) => {
        if (req.url === '/preview.svg') {
            await preview;
            res.setHeader('Content-Type', 'image/svg+xml');
            return res.end('<svg xmlns="http://www.w3.org/2000/svg"/>');
        }
        res.setHeader('Content-Type', 'text/html');
        res.end('<textarea></textarea><a href="' + origin + '/jupyter/new">Return to Notebooks</a>' +
            '<script>window.onmessage = e => { if (e.data === "read-draft") ' +
            'e.ports[0].postMessage(document.querySelector("textarea").value); };</script>');
    });
    await new Promise(resolve => docs.listen(0, '127.0.0.1', resolve));
    const guide = 'http://127.0.0.1:' + docs.address().port + '/guide';
    const errors = [];
    const onError = error => errors.push(error.message);
    page.on('pageerror', onError);
    async function openGuide() {
        await page.$eval('.cd-app-frame', (iframe, url) => iframe.contentWindow.location.assign(url), guide);
        await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentDocument === null);
    }
    try {
        await page.goto(origin + '/_/pipeline/?ns=' + first + '#/runs');
        await waitForEmbeddedApp(page, origin + '/pipeline/#/runs', first);
        const notebooks = 'aside a[href^="/_/jupyter/"]';
        await openGuide();
        await page.click(notebooks);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        await openGuide();
        await page.click(notebooks);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        await openGuide();
        await page.select('select[aria-label="Namespace"]', second);
        await waitForEmbeddedApp(page, origin + '/jupyter/', second);
        await openGuide();
        const external = page.frames().find(frame => frame.url() === guide);
        await external.click('a');
        await waitForEmbeddedApp(page, origin + '/jupyter/new', second);
        await page.waitForFunction(() => location.pathname === '/_/jupyter/new');

        // Leaving a redirected editor can traverse to either Home or another app.
        // Stay must preserve the same draft; a second attempt can then choose Leave.
        for (const [start, direction, action, httpRedirect] of [
            ['/', 'back', 'leave'], ['/_/katib/', 'back', 'leave'], ['/_/katib/', 'forward', 'leave'],
            ['/_/katib/', 'back', 'view'], ['/_/katib/', 'forward', 'view'], ['/_/katib/', 'back', 'save'],
            ['/', 'back', 'leave', 'native'], ['/_/katib/', 'back', 'leave', 'native'], ['/_/katib/', 'back', 'view', 'native'],
            ['/_/katib/', 'back', 'leave', 'fallback'], ['/_/katib/', 'back', 'view', 'fallback'],
        ]) {
            await page.goto(origin + start + '?ns=' + first);
            if (start !== '/') await waitForEmbeddedApp(page, origin + '/katib/', first);
            if (httpRedirect === 'fallback') {
                await page.evaluate(() => { Object.defineProperty(window, 'navigation', {value: undefined}); });
            }
            await page.waitForSelector(notebooks);
            // A redirect response can bypass the same-origin document entirely.
            if (httpRedirect) scenario.appRedirect = {path: '/jupyter/', url: guide};
            await page.click(notebooks);
            if (!httpRedirect) await waitForEmbeddedApp(page, origin + '/jupyter/', first);
            if (direction === 'forward') {
                await page.click('aside a[href^="/_/katib/"]');
                await waitForEmbeddedApp(page, origin + '/katib/', first);
                await page.evaluate(() => history.back());
                await waitForEmbeddedApp(page, origin + '/jupyter/', first);
            }
            if (!httpRedirect) {
                await page.$eval('.cd-app-frame', (iframe, url) => iframe.contentWindow.location.replace(url), guide);
            }
            await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentDocument === null);
            const editor = page.frames().find(frame => frame.url() === guide);
            await editor.waitForSelector('textarea');
            const draft = action !== 'view';
            if (draft) {
                await editor.type('textarea', 'external draft');
                await editor.evaluate(() => {
                    window.onbeforeunload = event => {
                        event.preventDefault();
                        event.returnValue = true;
                    };
                });
            } else {
                await editor.click('textarea');
            }
            for (const leave of draft ? [false, true] : [true]) {
                const decision = draft && once(page, 'dialog', {signal: AbortSignal.timeout(5000)})
                    .then(([dialog]) => leave ? dialog.accept() : dialog.dismiss());
                await Promise.all([decision, page.evaluate(method => history[method](), direction)]);
                if (!leave) {
                    await page.waitForFunction(() => location.pathname === '/_/jupyter/' &&
                        document.querySelector('.cd-app-frame')?.getBoundingClientRect().width > 0);
                    assert.equal(await editor.$eval('textarea', input => input.value), 'external draft');
                    if (action === 'save') {
                        await editor.evaluate(url => {
                            window.onbeforeunload = null;
                            location.assign(url);
                        }, origin + '/jupyter/');
                        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
                        assert.equal(new URL(page.url()).pathname, '/_/jupyter/');
                        break;
                    }
                } else if (start === '/') {
                    await page.waitForFunction(() => location.pathname === '/' &&
                        document.querySelector('iframe[hidden]')?.contentDocument?.URL === 'about:blank');
                } else {
                    // Puppeteer can start polling the departing dashboard just as Chrome
                    // replaces it with the confirmed destination. Resume in that document.
                    const waitForKatib = () => waitForEmbeddedApp(page, origin + '/katib/', first);
                    await waitForKatib().catch(error => {
                        if (!error.message.includes('Inspected target navigated or closed')) throw error;
                        return waitForKatib();
                    });
                    assert.equal(new URL(page.url()).pathname, '/_/katib/');
                }
            }
            // Both directions must still reopen the original dashboard app
            // when the separate-origin page leaves without prompting.
            if (httpRedirect || !draft) {
                await page.evaluate(method => history[method](), direction === 'back' ? 'forward' : 'back');
                if (httpRedirect) {
                    await page.waitForFunction(() => location.pathname === '/_/jupyter/' &&
                        document.querySelector('.cd-app-frame')?.contentDocument === null);
                    const reopened = page.frames().find(frame => frame.url() === guide);
                    assert.equal(await reopened.$eval('textarea', field => field.value), '');
                } else {
                    await waitForEmbeddedApp(page, origin + '/jupyter/', first);
                    assert.equal(new URL(page.url()).pathname, '/_/jupyter/');
                }
            }
            delete scenario.appRedirect;
        }

        const notebookPage = await page.browser().newPage();
        try {
            await notebookPage.setViewport(page.viewport());
            await testNotebookEditorHistory(notebookPage, origin, namespaces, waitForEmbeddedApp, scenario, guide);
        } finally {
            await notebookPage.close();
        }

        // Retry can reduce the rights of an editor while the dashboard stays open.
        // A namespace selection does not acknowledge that earlier responses were discarded.
        for (const [scope, view, change, reset] of [
            ['All namespaces', 'list', 'remove', true], ['All namespaces', 'list', 'downgrade', true],
            ['All namespaces', 'editor', 'add', false], ['All namespaces', 'editor', 'remove', true],
            ['All namespaces', 'editor', 'downgrade', true], [first, 'editor', 'remove', true],
            ['All namespaces', 'returned list', 'remove', true],
        ]) {
            const all = scope === 'All namespaces';
            const member = (namespace, role) => ({namespace, role, user: 'user@example.com'});
            scenario.memberships = [member(first, 'owner'), member(second, 'contributor')];
            scenario.menuStatus = 503;
            await page.goto(origin + '/_/jupyter/?ns=' + encodeURIComponent(scope));
            await waitForEmbeddedApp(page, origin + '/jupyter/', all ? namespaces.join(',') : scope);
            await page.waitForSelector('.cd-error button');
            if (view !== 'list') {
                await openGuide();
                const editor = page.frames().find(entry => entry.url() === guide);
                await editor.waitForSelector('textarea');
                if (view === 'returned list') {
                    await editor.evaluate(url => location.assign(url), origin + '/jupyter/');
                    await waitForEmbeddedApp(page, origin + '/jupyter/', namespaces.join(','));
                }
            }
            const current = view === 'editor' ? guide : origin + '/jupyter/';
            const active = page.frames().find(entry => entry.url() === current);
            await active.type('textarea', 'active draft');
            if (change === 'remove') scenario.memberships.pop();
            if (change === 'add') scenario.memberships.push(member('another-team', 'viewer'));
            if (change === 'downgrade') scenario.memberships[1] = member(second, 'viewer');
            await page.click('.cd-error button');
            if (change !== 'downgrade') {
                await page.waitForFunction((name, exists) =>
                    !!document.querySelector('select option[value="' + name + '"]') === exists, {},
                change === 'remove' ? second : 'another-team', change === 'add');
            }
            if (reset || view === 'list') {
                const expected = all ? scenario.memberships.map(item => item.namespace).join(',') : scope;
                await waitForEmbeddedApp(page, origin + '/jupyter/', expected);
            }
            if (reset) await page.waitForFunction(() =>
                document.querySelector('.cd-app-frame')?.contentDocument?.querySelector('textarea')?.value === '');
            else assert.equal(await active.$eval('textarea', field => field.value), 'active draft');
        }
        delete scenario.memberships;
        delete scenario.menuStatus;

        await testCachedSession(page, origin, namespaces, scenario, guide);

        // A form can ask for its namespace before a slow image finishes loading.
        scenario.notebookPreview = new URL('/preview.svg', guide).href;
        await page.goto(origin + '/_/jupyter/?ns=' + first);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        await page.select('select', 'All namespaces');
        await waitForEmbeddedApp(page, origin + '/jupyter/', namespaces.join(','));
        const app = await page.$('.cd-app-frame');
        await app.evaluate(iframe => iframe.contentWindow.location.assign('/jupyter/new'));
        await page.waitForFunction(() => {
            const doc = document.querySelector('.cd-app-frame')?.contentDocument;
            return doc?.location.pathname === '/jupyter/new' && doc.body?.dataset.connected === 'true';
        }, {timeout: 5000});
        await waitForEmbeddedApp(page, origin + '/jupyter/new', first);
        assert.ok(await app.evaluate(iframe => iframe.isConnected));
        assert.equal(new URL(page.url()).pathname, '/_/jupyter/new');
        releasePreview();
        await page.waitForFunction(() => document.querySelector('.cd-app-frame').contentDocument.readyState === 'complete');
        await page.evaluate(() => history.back());
        await waitForEmbeddedApp(page, origin + '/jupyter/', namespaces.join(','));
        await page.evaluate(() => history.forward());
        await waitForEmbeddedApp(page, origin + '/jupyter/new', first);

        // A refreshed identity unmounts the frame while its last document is
        // on another origin. The fallback history listener must detach there.
        scenario.withoutNavigationApi = true;
        scenario.menuStatus = 503;
        await page.goto(origin + '/_/jupyter/?ns=' + first);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        await openGuide();
        scenario.user = 'next-account@example.org';
        await page.click('.cd-error button');
        await page.waitForFunction(identity => document.querySelector('.cd-logout')?.title === 'Log out (' + identity + ')',
            {}, scenario.user);
        await waitForEmbeddedApp(page, origin + '/jupyter/', first);
        assert.deepEqual(errors, []);
    } finally {
        releasePreview();
        delete scenario.memberships;
        delete scenario.notebookPreview;
        delete scenario.appRedirect;
        delete scenario.withoutNavigationApi;
        delete scenario.menuStatus;
        delete scenario.user;
        page.removeListener('pageerror', onError);
        docs.closeAllConnections();
        await new Promise(resolve => docs.close(resolve));
    }
}

module.exports = {testFrameRecovery};
