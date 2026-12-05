const assert = require('node:assert/strict');
const {clickRegistrationAction} = require('./registration-controls.cjs');

async function testCachedRegistration(page, origin, scenario) {
    const first = 'sam@first.example';
    const next = 'sam@second.example';
    try {
        scenario.registered = false;
        scenario.memberships = [];
        for (const legacy of [false, true]) {
            scenario.omitStatusEmail = legacy;
            for (const identity of [first, next]) {
                scenario.user = first;
                await page.goto(origin + '/', {waitUntil: 'networkidle0'});
                await clickRegistrationAction(page, 'Start Setup');
                await page.evaluate(() => {
                    const input = document.querySelector('registration-page').shadowRoot.querySelector('#Namespace')
                        .shadowRoot.querySelector('input');
                    input.focus();
                    input.select();
                });
                await page.keyboard.type('custom-first-profile');
                await page.evaluate(() => addEventListener('pageshow', e => { window.cachedSetup = e.persisted; }, {once: true}));
                await page.goto(origin + '/activity', {waitUntil: 'networkidle0'});
                scenario.user = identity;
                const checked = page.waitForResponse(res => res.url().includes(legacy ? '/workgroup/env-info' : '/workgroup/exists?'));
                await page.evaluate(() => history.back());
                await checked;
                const setup = await page.waitForSelector('registration-page', {visible: true});
                assert.deepEqual(await setup.evaluate(form => [window.cachedSetup, form.page, form.namespaceName]),
                    identity === first ? [true, 1, 'custom-first-profile'] : [true, 0, 'sam']);
            }
        }
    } finally {
        scenario.registered = true;
        delete scenario.omitStatusEmail;
        delete scenario.memberships;
        delete scenario.user;
    }
}

async function testCachedSession(page, origin, [first, second], scenario, editorUrl) {
    let releaseEnvironment;
    const user = 'editor@first.example';
    const draft = 'Draft before a native dashboard navigation';
    try {
        for (const change of ['none', 'membership', 'account', 'role', 'other membership', 'other membership after connection',
            'admin granted', 'admin revoked']) {
            scenario.user = user;
            scenario.isClusterAdmin = change === 'admin revoked';
            scenario.omitStatusEmail = change === 'account';
            const connected = change === 'other membership after connection';
            scenario.appRedirect = connected ? undefined : {path: '/jupyter/', url: editorUrl};
            scenario.memberships = [{namespace: first, role: 'owner', user}, {namespace: second, role: 'contributor', user}];
            if (change.startsWith('other membership')) scenario.memberships.push({namespace: 'another-team', role: 'viewer', user});
            const selected = change === 'role' ? 'All namespaces' : second;
            // Finish the initial document load so Chrome can cache it.
            await page.goto(origin + '/_/jupyter/?ns=' + encodeURIComponent(selected), {waitUntil: 'networkidle0'});
            if (connected) {
                const notebook = page.frames().find(frame => frame.url() === origin + '/jupyter/');
                await notebook.waitForFunction(ns => document.querySelector('output')?.textContent === ns, {}, selected);
                await notebook.evaluate(url => location.assign(url), editorUrl);
            }
            await page.waitForFunction(ns => document.querySelector('select')?.value === ns &&
                document.querySelector('.cd-app-frame')?.contentDocument === null, {}, selected);
            await page.frames().find(frame => frame.url() === editorUrl).type('textarea', draft);
            await page.evaluate(() => {
                window.addEventListener('pageshow', event => {
                    window.editorRestore = {cached: event.persisted, hidden: !!document.querySelector('[hidden][inert] .cd-app-frame')};
                }, {once: true});
            });
            if (change === 'membership' || change.startsWith('other membership')) scenario.memberships.pop();
            if (change === 'role') scenario.memberships[1].role = 'viewer';
            scenario.isClusterAdmin = change === 'admin granted';
            if (change === 'account') {
                scenario.user = 'editor@second.example';
                scenario.memberships = scenario.memberships.map(ns => ({...ns, user: scenario.user}));
            }
            await page.click('aside a[href^="/?"]');
            await page.waitForSelector('.dashboard-home', {visible: true});
            scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
            if (change === 'none') scenario.environmentStatus = 503;
            const request = page.waitForRequest(req => req.url().endsWith('/workgroup/env-info'));
            await page.evaluate(() => history.back());
            await request;
            assert.deepEqual(await page.evaluate(() => window.editorRestore), {cached: true, hidden: true});
            assert.ok(await page.evaluate(() => !document.querySelector('.cd-app-frame')?.getBoundingClientRect().width));
            releaseEnvironment();
            delete scenario.environmentGate;
            if (change === 'none') {
                await page.waitForSelector('.cd-error button', {visible: true});
                assert.ok(await page.$('[hidden][inert] .cd-app-frame'));
                scenario.environmentStatus = 200;
                await page.click('.cd-error button');
            }
            if (connected) {
                // Reopening the original notebook route discards its external editor.
                await page.waitForFunction(ns => {
                    const doc = document.querySelector('.cd-app-frame')?.contentDocument;
                    return doc?.querySelector('output')?.textContent === ns && doc.querySelector('textarea').value === '';
                }, {}, selected);
                continue;
            }
            const expected = change === 'membership' ? first : selected;
            await page.waitForFunction((ns, identity) => document.querySelector('select')?.value === ns &&
                document.querySelector('.cd-logout')?.title === 'Log out (' + identity + ')' &&
                !!document.querySelector('.cd-app-frame')?.getBoundingClientRect().width &&
                document.querySelector('.cd-app-frame').contentDocument === null, {}, expected, scenario.user);
            // Puppeteer does not reattach child Frame handles after a cached
            // restore. Ask the live editor itself whether the old draft remains.
            const value = await page.$eval('.cd-app-frame', (frame, url) => new Promise((resolve, reject) => {
                const channel = new MessageChannel();
                const timer = setTimeout(() => reject(new Error('Editor did not respond after Back')), 5000);
                channel.port1.onmessage = event => {
                    clearTimeout(timer);
                    channel.port1.close();
                    resolve(event.data);
                };
                frame.contentWindow.postMessage('read-draft', new URL(url).origin, [channel.port2]);
            }), editorUrl);
            const retainsDraft = change === 'none' || change === 'admin granted';
            assert.equal(value, retainsDraft ? draft : '', change);
        }
    } finally {
        releaseEnvironment?.();
        delete scenario.environmentGate;
        delete scenario.omitStatusEmail;
        delete scenario.appRedirect;
        delete scenario.memberships;
        delete scenario.isClusterAdmin;
        delete scenario.user;
        scenario.environmentStatus = 200;
    }
    await testCachedRegistration(page, origin, scenario);
}

module.exports = {testCachedSession};
