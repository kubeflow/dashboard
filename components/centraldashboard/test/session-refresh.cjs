const assert = require('node:assert/strict');
const {clickRegistrationAction} = require('./registration-controls.cjs');

async function waitForForm(page, user, namespace) {
    await page.waitForFunction((identity, ns) => {
        const frame = document.querySelector('iframe.cd-app-frame');
        return frame?.getBoundingClientRect().width > 0 &&
            document.querySelector('.cd-logout')?.title === 'Log out (' + identity + ')' &&
            frame?.contentDocument?.querySelector('output')?.textContent === ns;
    }, {}, user, namespace);
    return page.frames().find(frame => new URL(frame.url()).pathname === '/pipeline/');
}

async function testOwnershipChangeDuringLoad(page, origin, scenario) {
    const viewer = {user: 'reviewer@example.org', namespace: 'shared-profile', role: 'viewer'};
    let statusReads = 0;
    let releaseEnvironment;
    const countStatus = request => { if (request.url().includes('/workgroup/exists?')) statusReads++; };
    page.on('request', countStatus);
    try {
        for (const outcome of ['revoked', 'still owned', 'registration disabled', 'status unavailable']) {
            scenario.user = viewer.user;
            scenario.registered = true;
            scenario.registrationFlowAllowed = outcome !== 'registration disabled';
            scenario.memberships = [{...viewer, role: 'owner'}];
            scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
            statusReads = 0;
            const envRequested = page.waitForRequest(request => request.url().endsWith('/workgroup/env-info'));
            const navigation = page.goto(origin + '/manage-users', {waitUntil: 'networkidle0'});
            await envRequested;
            scenario.memberships = [viewer];
            scenario.registered = outcome === 'still owned';
            if (outcome === 'status unavailable') scenario.workgroupStatus = 503;
            releaseEnvironment();
            await navigation;

            assert.equal(statusReads, scenario.registrationFlowAllowed ? 2 : 1);
            if (outcome === 'revoked') {
                await page.waitForSelector('registration-page');
            } else {
                await page.waitForSelector('option[value="shared-profile"]');
                assert.equal(await page.$('manage-users-view-contributor'), null);
                assert.equal(await page.$('registration-page'), null);
            }
            if (outcome === 'status unavailable') {
                await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('workgroup/exists'));
                delete scenario.workgroupStatus;
                await page.click('.cd-error button');
                await page.waitForSelector('registration-page');
            }
        }
    } finally {
        releaseEnvironment?.();
        page.removeListener('request', countStatus);
        delete scenario.environmentGate;
        delete scenario.workgroupStatus;
        delete scenario.registrationFlowAllowed;
        delete scenario.user;
        delete scenario.memberships;
        scenario.registered = true;
    }
}

async function testMultipleBindings(page, origin, scenario) {
    const user = 'reviewer@example.org';
    const binding = (namespace, role) => ({user, namespace, role});
    scenario.user = user;
    scenario.registered = true;
    scenario.registrationFlowAllowed = false;
    scenario.menuStatus = 503;
    scenario.memberships = [binding('lab', 'viewer'), binding('shared', 'viewer'),
        binding('shared', 'contributor'), binding('lab', 'owner'), binding('third', 'viewer')];
    try {
        await page.goto(origin + '/manage-users');
        const summary = 'dashboard-contributor-summary';
        await page.waitForSelector('manage-users-view-contributor');
        assert.deepEqual(await page.$eval(summary, el => [el.ownedNamespaces, el.editNamespaces, el.viewNamespaces]
            .map(rows => rows.map(row => row.namespace))), [['lab'], ['shared'], ['third']]);

        await page.goto(origin + '/_/jupyter/?ns=All+namespaces');
        const output = () => document.querySelector('.cd-app-frame')?.contentDocument?.querySelector('output')?.textContent;
        await page.waitForFunction(output);
        assert.equal(await page.evaluate(output), 'lab,shared,third');
        const options = () => page.$$eval('select option', rows => rows.map(row => row.textContent));
        assert.deepEqual(await options(), ['All namespaces', 'lab (Owner)', 'shared', 'third']);

        // The status response removes all owners. The lab viewer binding
        // still applies even while the detailed membership refresh fails.
        scenario.registered = false;
        scenario.environmentStatus = 503;
        await page.click('.cd-error button');
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
        assert.deepEqual(await options(), ['All namespaces', 'lab', 'shared', 'third']);

        scenario.environmentStatus = 200;
        scenario.memberships = [binding('third', 'viewer'), binding('lab', 'viewer')];
        await page.click('.cd-error button');
        await page.waitForFunction(() => document.querySelector('.cd-app-frame')?.contentDocument
            ?.querySelector('output')?.textContent === 'third,lab');
        assert.deepEqual(await options(), ['All namespaces', 'third', 'lab']);
    } finally {
        delete scenario.user;
        delete scenario.registrationFlowAllowed;
        delete scenario.menuStatus;
        delete scenario.memberships;
        scenario.registered = true;
        scenario.environmentStatus = 200;
    }
}

async function testContributorAccess(page, origin, scenario) {
    const admin = 'admin@example.org';
    const anonymous = 'anonymous@kubeflow.org';
    let overviewRequests = 0;
    const countOverview = request => { if (request.url().endsWith('/workgroup/get-all-namespaces')) overviewRequests++; };
    page.on('request', countOverview);
    function setIdentity(hasAuth) {
        scenario.hasAuth = hasAuth;
        scenario.user = hasAuth ? admin : anonymous;
        scenario.memberships = [{user: scenario.user, namespace: 'shared', role: hasAuth ? 'owner' : 'contributor'}];
    }
    async function expectUnavailable() {
        await page.waitForFunction(() => document.querySelector('.cd-main p')?.textContent.includes('requires multi-user mode'));
        assert.equal(await page.$('dashboard-contributor-summary'), null);
        assert.equal(await page.$('aside a[href^="/manage-users"]'), null);
    }
    try {
        scenario.menuStatus = 503;
        scenario.isClusterAdmin = true;
        setIdentity(false);
        const bookmark = origin + '/manage-users?ns=shared';
        await page.goto(bookmark);
        await expectUnavailable();
        assert.equal(overviewRequests, 0);
        await page.click('.cd-main p a');
        await page.waitForSelector('.dashboard-home');
        assert.equal(new URL(page.url()).searchParams.get('ns'), 'shared');

        setIdentity(true);
        await page.goto(bookmark);
        await page.waitForSelector('manage-users-view-contributor');
        await page.waitForFunction(() => Array.isArray(document.querySelector('dashboard-contributor-summary')?.allNamespaces));
        assert.equal(overviewRequests, 1);
        setIdentity(false);
        await page.click('.cd-error button');
        await expectUnavailable();
        assert.equal(new URL(page.url()).pathname, '/manage-users');
        assert.equal(overviewRequests, 1);
    } finally {
        page.removeListener('request', countOverview);
        delete scenario.isClusterAdmin;
        delete scenario.menuStatus;
        delete scenario.memberships;
        delete scenario.user;
        scenario.hasAuth = true;
    }
}

async function testSessionRefresh(page, origin, scenario) {
    async function retry() {
        await page.waitForSelector('.cd-error button');
        await page.click('.cd-error button');
    }
    const shared = 'shared-team';
    function signIn(user, owner) {
        scenario.user = user;
        scenario.memberships = [{user, namespace: owner, role: 'owner'}, {user, namespace: shared, role: 'contributor'}];
    }
    let releaseEnvironment;
    try {
        // Retry must revisit registration eligibility even after /exists succeeded.
        signIn('alex@first.example', 'first-profile');
        scenario.environmentStatus = 503;
        await page.goto(origin + '/');
        await page.waitForSelector('.cd-error button');
        scenario.environmentStatus = 200;
        scenario.registered = false;
        scenario.memberships = [];
        await retry();
        await page.waitForSelector('registration-page');

        const initialPosts = scenario.profilesCreated;
        scenario.menuStatus = 503;
        scenario.environmentStatus = 503;
        await clickRegistrationAction(page, 'Start Setup');
        await clickRegistrationAction(page, 'Finish');
        await page.waitForSelector('registration-page', {hidden: true});
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
        scenario.environmentStatus = 200;
        // /exists confirmed the new profile even though env-info failed. A
        // subsequent revocation must take effect without a successful env-info.
        scenario.registered = false;
        await retry();
        await page.waitForSelector('registration-page');
        assert.equal(scenario.profilesCreated, initialPosts + 1);

        signIn('alex@first.example', 'first-profile');
        scenario.registered = true;
        await page.goto(origin + '/_/pipeline/?ns=' + shared + '#/experiments/new');
        const first = await waitForForm(page, scenario.user, shared);
        await first.type('textarea', 'first account draft');

        // A failed status refresh supplies no new identity or registration decision.
        scenario.workgroupStatus = 503;
        await retry();
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('workgroup/exists'));
        assert.equal(await first.$eval('textarea', input => input.value), 'first account draft');

        delete scenario.workgroupStatus;
        signIn('alex@second.example', 'second-profile');
        await retry();
        const second = await waitForForm(page, scenario.user, shared);
        assert.equal(await second.$eval('textarea', input => input.value), '');
        await second.type('textarea', 'second account draft');

        // A different short login is known before its full identity and memberships arrive.
        signIn('sam@third.example', 'third-profile');
        scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
        await retry();
        const third = await waitForForm(page, 'sam', '');
        assert.equal(await third.$eval('textarea', input => input.value), '');
        assert.equal(await page.$('option[value="second-profile"]'), null);
        await third.type('textarea', 'same account draft');
        releaseEnvironment();
        await waitForForm(page, scenario.user, shared);
        assert.equal(await third.$eval('textarea', input => input.value), 'same account draft');

        // The account boundary includes the dashboard's own data-backed widgets.
        scenario.activities = async () => [{message: 'Activity for ' + scenario.user, type: 'Normal',
            lastTimestamp: '2026-01-01T00:00:00Z', involvedObject: {name: 'pod'}}];
        const waitForActivity = user => page.waitForFunction(identity => document.querySelector('activity-view')
            ?.activities[0]?.message === 'Activity for ' + identity, {}, user);
        await page.goto(origin + '/activity?ns=' + shared);
        await waitForActivity(scenario.user);
        signIn('sam@fourth.example', 'fourth-profile');
        await retry();
        await waitForActivity(scenario.user);

        // The two separate session endpoints can straddle an account change.
        scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
        await page.goto(origin + '/_/pipeline/?ns=' + shared + '#/experiments/new');
        const pending = await waitForForm(page, 'sam', '');
        await pending.type('textarea', 'draft before memberships arrived');
        scenario.user = 'sam@fifth.example';
        scenario.registered = false;
        scenario.memberships = [];
        releaseEnvironment();
        await page.waitForSelector('registration-page');
        assert.equal(await page.$('iframe.cd-app-frame'), null);

        // A previous backend has no full identity until env-info succeeds.
        scenario.registered = true;
        signIn('sam@fifth.example', 'fifth-profile');
        scenario.omitStatusEmail = true;
        scenario.environmentStatus = 503;
        await page.reload();
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
        assert.equal(await page.$('iframe.cd-app-frame'), null);
        scenario.environmentStatus = 200;
        await retry();
        const verified = await waitForForm(page, scenario.user, shared);
        await verified.type('textarea', 'draft for verified account');
        scenario.environmentStatus = 503;
        await retry();
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
        await page.waitForSelector('iframe.cd-app-frame', {hidden: true});
        assert.equal(await verified.$eval('textarea', input => input.value), 'draft for verified account');
        // Gaining cluster-admin access preserves the running document.
        scenario.isClusterAdmin = true;
        scenario.environmentStatus = 200;
        await retry();
        await waitForForm(page, scenario.user, shared);
        assert.equal(await verified.$eval('textarea', input => input.value), 'draft for verified account');
        // Status may acquire or lose the email field during a rolling update.
        for (const omitEmail of [false, true, false]) {
            scenario.omitStatusEmail = omitEmail;
            const refreshed = page.waitForResponse(response => response.url().endsWith('/workgroup/env-info'));
            await retry();
            await refreshed;
            await waitForForm(page, scenario.user, shared);
            assert.equal(await verified.$eval('textarea', input => input.value), 'draft for verified account');
        }
        // Revoking cluster-wide access retires the app even if all namespace bindings stay the same.
        scenario.isClusterAdmin = false;
        await retry();
        await page.waitForFunction(ns => {
            const doc = document.querySelector('.cd-app-frame')?.contentDocument;
            return doc?.querySelector('output')?.textContent === ns && doc.querySelector('textarea')?.value === '';
        }, {}, shared);
        const member = await waitForForm(page, scenario.user, shared);
        await member.type('textarea', 'member draft');
        scenario.omitStatusEmail = true;
        signIn('sam@sixth.example', 'sixth-profile');
        await retry();
        const switched = await waitForForm(page, scenario.user, shared);
        assert.equal(await switched.$eval('textarea', input => input.value), '');
        assert.ok(member.isDetached());
        scenario.user = 'sam@viewer.example';
        scenario.memberships = [{user: scenario.user, namespace: shared, role: 'viewer'}];
        scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
        await retry();
        await page.waitForSelector('iframe.cd-app-frame', {hidden: true});
        releaseEnvironment();
        await page.waitForSelector('registration-page');

        // The widget's successful creation poll precedes the shell's next
        // status request. The completion belongs only to the account that posted.
        const beforeLegacySetup = scenario.profilesCreated;
        scenario.workgroupStatus = 503;
        await clickRegistrationAction(page, 'Start Setup');
        await clickRegistrationAction(page, 'Finish');
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('workgroup/exists'));
        delete scenario.workgroupStatus;
        scenario.registered = false;
        scenario.memberships = [];
        await retry();
        await page.waitForFunction(identity => document.querySelector('.cd-logout')?.title === 'Log out (' + identity + ')',
            {}, scenario.user);
        // A short status confirms some owner, but this viewer membership still
        // hasn't caught up to the full account's just-created owner profile.
        scenario.registered = true;
        scenario.memberships = [{user: scenario.user, namespace: shared, role: 'viewer'}];
        await retry();
        await page.waitForSelector('select option[value="shared-team"]');
        scenario.user = 'sam@unregistered.example';
        scenario.registered = false;
        scenario.memberships = [];
        await retry();
        await page.waitForSelector('registration-page');
        assert.equal(scenario.profilesCreated, beforeLegacySetup + 1);
        signIn(scenario.user, 'confirmed-profile');
        await clickRegistrationAction(page, 'Start Setup');
        await clickRegistrationAction(page, 'Finish');
        await page.waitForSelector('select option[value="confirmed-profile"]');
        scenario.registered = false;
        scenario.memberships = [];
        await retry();
        await page.waitForSelector('registration-page');
        assert.equal(scenario.profilesCreated, beforeLegacySetup + 2);

        // With registration disabled, /exists still confirms the loss of *all*
        // owner privileges. Other memberships remain usable during an outage.
        scenario.registrationFlowAllowed = false;
        scenario.omitStatusEmail = false;
        signIn('sam@confirmed.example', 'owner-profile');
        scenario.registered = true;
        await page.goto(origin + '/manage-users');
        const editor = 'dashboard-contributor-summary manage-users-view-contributor';
        await page.waitForSelector(editor);
        scenario.registered = false;
        scenario.memberships = [{user: scenario.user, namespace: shared, role: 'contributor'}];
        scenario.environmentStatus = 503;
        await retry();
        await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
        assert.equal(await page.$(editor), null);
        assert.equal(await page.$('option[value="owner-profile"]'), null);
        assert.ok(await page.$('option[value="shared-team"]'));
        assert.equal(await page.$('registration-page'), null);
        scenario.environmentStatus = 200;
        scenario.memberships.push({user: scenario.user, namespace: 'additional', role: 'viewer'});
        await retry();
        await page.waitForSelector('option[value="additional"]');
        assert.equal(await page.$(editor), null);

        // Browser Back can load a new child while an older server is still
        // verifying the account. Remember its handshake and deliver after that.
        scenario.omitStatusEmail = true;
        scenario.registered = true;
        signIn('sam@confirmed.example', 'owner-profile');
        for (const withoutNavigationApi of [false, true]) {
            scenario.withoutNavigationApi = withoutNavigationApi;
            scenario.menuStatus = 200;
            scenario.environmentStatus = 503;
            if (withoutNavigationApi) await page.reload();
            else await page.goto(origin + '/_/pipeline/?ns=' + shared + '#/experiments/new');
            await page.waitForSelector('aside a[href*="/_/jupyter/"]');
            await page.waitForFunction(() => document.querySelector('.cd-error')?.textContent.includes('env-info'));
            scenario.menuStatus = 503;
            scenario.environmentStatus = 200;
            await retry();
            await waitForForm(page, scenario.user, shared);
            await page.click('aside a[href*="/_/jupyter/"]');
            await page.waitForFunction(ns => {
                const doc = document.querySelector('iframe.cd-app-frame')?.contentDocument;
                return doc?.location.pathname === '/jupyter/' && doc.querySelector('output')?.textContent === ns;
            }, {}, shared);
            scenario.environmentGate = new Promise(resolve => { releaseEnvironment = resolve; });
            await retry();
            await page.waitForSelector('iframe.cd-app-frame', {hidden: true});
            await page.evaluate(() => history.back());
            await page.waitForFunction(() => {
                const doc = document.querySelector('iframe.cd-app-frame')?.contentDocument;
                return location.pathname === '/_/pipeline/' && doc?.location.pathname === '/pipeline/' &&
                    doc.body?.dataset.connected === 'true';
            });
            assert.equal(await page.$eval('iframe', iframe => iframe.contentDocument.querySelector('output').textContent), '');
            releaseEnvironment();
            await waitForForm(page, scenario.user, shared);
            assert.equal(new URL(page.url()).pathname, '/_/pipeline/');
        }
    } finally {
        releaseEnvironment?.();
        delete scenario.environmentGate;
        delete scenario.activities;
        delete scenario.isClusterAdmin;
        delete scenario.omitStatusEmail;
        delete scenario.registrationFlowAllowed;
        delete scenario.withoutNavigationApi;
        delete scenario.menuStatus;
        delete scenario.workgroupStatus;
        delete scenario.user;
        delete scenario.memberships;
        scenario.registered = true;
        scenario.environmentStatus = 200;
    }
    await testOwnershipChangeDuringLoad(page, origin, scenario);
    await testMultipleBindings(page, origin, scenario);
    await testContributorAccess(page, origin, scenario);
}

module.exports = {testSessionRefresh};
