import {
    changeNamespace, dashboardHref, embeddedUrl, namespaceRoute,
    namespacedResource, needsNamespace, recordFramePush, selectedNamespace,
} from './navigation.js';
import {ALL_NAMESPACES} from '../components/namespace-selector.js';

describe('Modern dashboard navigation', () => {
    const url = (path) => new URL(path, window.location.origin);
    const namespaces = [
        {namespace: 'first', role: 'owner'},
        {namespace: 'second', role: 'viewer'},
    ];

    it('keeps recent routes when capped history branches after Back', () => {
        const entries = new Map();
        recordFramePush(entries, 'first', '/list', undefined, 2);
        recordFramePush(entries, 'second', '/first', entries.get('first'), 3);
        recordFramePush(entries, 'third', '/second', entries.get('second'), 3);
        expect(entries.has('first')).toBe(false);
        expect(entries.get('third').ancestor.href).toBe('/first');
        expect(entries.get('third').ancestor.ancestor).toBeUndefined();

        recordFramePush(entries, 'alternative', '/second',
            entries.get('second'), 3);
        expect(entries.has('third')).toBe(false);
        expect(entries.get('alternative').ancestor.href).toBe('/first');
        expect(entries.get('alternative').ancestor.ancestor).toBeUndefined();
    });

    it('preserves embedded route fragments and isolates the ns query', () => {
        const href = dashboardHref('/pipeline/?foo=1#/runs', 'first', true);
        expect(href).toBe('/_/pipeline/?foo=1&ns=first#/runs');
        const frame = embeddedUrl(url(href));
        expect(frame.href).toBe(url('/pipeline/?foo=1#/runs').href);
        expect(embeddedUrl(url('/activity'))).toBeNull();
    });

    it('preserves raw app queries across dashboard namespace edits', () => {
        const suffixes = ['?q=blue%20team&flag&q=blue+team&&escape=%2f~&#view',
            '?', '?#'];
        for (const suffix of suffixes) {
            const child = '/reports/details' + suffix;
            const parent = url(dashboardHref(child, 'first', true));
            expect(embeddedUrl(parent).href).toBe(url(child).href);
            const changed = changeNamespace(parent, undefined, 'second');
            expect(embeddedUrl(changed).href).toBe(url(child).href);
        }
        const bookmark = url('/_/reports/?q=blue%20team&%6e%73=old&flag' +
            '&ns=first');
        expect(embeddedUrl(bookmark).href)
            .toBe(url('/reports/?q=blue%20team&flag').href);
    });

    it('selects a permitted namespace from the URL or user preference', () => {
        expect(selectedNamespace(url('/?ns=second'), namespaces, 'first'))
            .toBe('second');
        expect(selectedNamespace(url('/?ns=invalid'), namespaces, 'second'))
            .toBe('second');
        expect(selectedNamespace(url('/'), namespaces, 'stale')).toBe('first');
        const all = '?ns=' + encodeURIComponent(ALL_NAMESPACES);
        expect(selectedNamespace(url('/_/models/' + all), namespaces))
            .toBe(ALL_NAMESPACES);
        expect(selectedNamespace(url('/_/pipeline/' + all), namespaces))
            .toBe('first');
    });

    it('allows All namespaces on both KServe mounts only for list pages',
        () => {
            for (const root of ['kserve-endpoints', 'models']) {
                const base = '/_/' + root + '/';
                const all = '?ns=' + encodeURIComponent(ALL_NAMESPACES);
                for (const [view, next] of [
                    ['', 'new'], ['inference-graphs/', 'new-graph'],
                    ['llm-inference-services', 'details/second/model'],
                    ['', 'custom'],
                ]) {
                    const list = url(base + view + all);
                    expect(selectedNamespace(list, namespaces, 'second'))
                        .toBe(ALL_NAMESPACES);
                    const page = url(base + next + all);
                    const ns = selectedNamespace(page, namespaces, 'second');
                    expect(ns).toBe('second');
                    expect(namespaceRoute([], page, ns, namespaces).href)
                        .toBe(url(base + next + '?ns=second').href);
                    expect(selectedNamespace(list, namespaces, ns))
                        .toBe(ALL_NAMESPACES);
                }
            }
        });

    it('uses one namespace on stock creation and detail routes', () => {
        const all = '?ns=All+namespaces';
        for (const [app, views] of [
            ['jupyter', ['new', 'notebook/details/second/demo']],
            ['volumes', ['volume/details/second/demo']],
            ['katib', ['new', 'experiment/second/demo',
                'experiment/demo/trial/demo-1']],
            ['tensorboards', []],
        ]) {
            const root = '/_/' + app;
            for (const slash of ['', '/']) {
                expect(selectedNamespace(url(root + slash + all), namespaces))
                    .toBe(ALL_NAMESPACES);
            }
            for (const view of views) {
                const page = url(root + '/' + view + all);
                const ns = selectedNamespace(page, namespaces, 'second');
                expect(ns).toBe('second');
                expect(namespaceRoute([], page, ns, namespaces).href)
                    .toBe(url(root + '/' + view + '?ns=second').href);
            }
        }
    });

    it('resolves the owning namespace and list for stock resources', () => {
        for (const [path, list] of [
            ['/notebook/team/server/lab/tree/report.ipynb', '/jupyter/'],
            ['/jupyter/notebook/details/team/model', '/jupyter/'],
            ['/volumes/volume/details/team/data/', '/volumes/'],
            ['/katib/experiment/team/tuning', '/katib/'],
        ]) {
            expect(namespacedResource(path)).toEqual({namespace: 'team', list});
        }
        for (const app of ['/models/', '/kserve-endpoints/']) {
            for (const [view, list] of [['details', ''],
                ['edit-graph', 'inference-graphs'],
                ['graph-details', 'inference-graphs'],
                ['llm-details', 'llm-inference-services']]) {
                expect(namespacedResource(app + view + '/team/model'))
                    .toEqual({namespace: 'team', list: app + list});
            }
        }
        for (const path of ['/katib/experiment/demo/trial/worker',
            '/jupyter/new', '/reports/details/team/model',
            '/models/details/team/model/custom']) {
            expect(namespacedResource(path)).toBeNull();
        }
    });

    it('selects the most specific configured child route', () => {
        const runs = {link: '/pipeline/#/runs'};
        const links = [{link: '/pipeline/'}, {items: [runs]}];
        expect(namespaceRoute(links, url('/_/pipeline/#/runs/details/1'),
            'first').item)
            .toBe(runs);
    });

    it('retains a concrete resource name when normalizing a shortcut', () => {
        const path = '/jupyter/notebook/details/first/';
        const link = {link: path + '{ns}?tenant={ns}'};
        const cases = [['second', 'second'], ['{ns}', 'first'],
            [ALL_NAMESPACES, 'first']];
        for (const [name, result] of cases) {
            const route = url('/_' + path + name + '?tenant=second&ns=first');
            const expected = url('/_' + path + result +
                '?tenant=first&ns=first');
            expect(namespaceRoute([link], route, 'first', namespaces).href)
                .toBe(expected.href);
        }
    });

    it('updates query templates and preserves unrelated entries', () => {
        const generic = {link: '/reports/'};
        const other = {link: '/reports/?workspace={ns}'};
        const scoped = {link: '/reports/?tenant={ns}&tag=team-{ns}&sort=asc'};
        const route = url('/_/reports/details?tenant=red&tag=team-red' +
            '&tag=team-red&tag=other&sort=desc&filter=red' +
            '&q=blue%20team&flag&ns=red#details');
        const {item, scope} = namespaceRoute([generic, other, scoped], route,
            'red');
        expect(item).toBe(scoped);
        const next = changeNamespace(route, scope, 'blue');
        expect(embeddedUrl(next).href).toBe(url('/reports/details?tenant=blue' +
            '&tag=team-blue&tag=team-red&tag=other&sort=desc&filter=red' +
            '&q=blue%20team&flag#details').href);
        expect(next.searchParams.get('ns')).toBe('blue');
    });

    it('preserves literal filters when a bookmark reorders a repeated key',
        () => {
            for (const query of ['tag=archived&tag=second',
                'tag=second&tag=archived']) {
                for (const config of ['tag={ns}&tag=archived',
                    'tag=archived&tag={ns}']) {
                    const links = [{link: '/reports/?' + config}];
                    const saved = url('/_/reports/?' + query);
                    const restored = namespaceRoute(links, saved, 'first',
                        namespaces);
                    expect(restored.namespace).toBe('second');
                    expect(embeddedUrl(new URL(restored.href)).search)
                        .toBe('?' + query);
                    const next = changeNamespace(saved, restored.scope,
                        'first');
                    expect(embeddedUrl(next).search)
                        .toBe('?' + query.replace('second', 'first'));
                    expect(namespaceRoute(links, next, 'first', namespaces)
                        .href).toBe(next.href);
                }
            }
        });

    it('keeps distinct dynamic slots when a broader one also matches', () => {
        const links = [{link: '/reports/?tag={ns}&tag=team-{ns}'}];
        const saved = url('/_/reports/?tag=team-old&tag=old');
        const restored = namespaceRoute(links, saved, 'first', namespaces);
        expect(embeddedUrl(new URL(restored.href)).search)
            .toBe('?tag=team-first&tag=first');
    });

    it('restores the tenant that fits every configured query slot', () => {
        const members = ['green', 'red', 'team-red'].map((namespace) =>
            ({namespace}));
        for (const config of ['tag={ns}&tag=team-{ns}',
            'tag=team-{ns}&tag={ns}']) {
            const links = [{link: '/reports/?' + config}];
            for (const values of [['team-red', 'red', 'team-archive'],
                ['team-archive', 'team-red', 'red']]) {
                const query = (ns) => values.map((tag) => 'tag=' +
                    tag.replace('red', ns)).join('&');
                let route = url('/_/reports/?' + query('red'));
                let resolved = namespaceRoute(links, route, 'green', members);
                expect(resolved.namespace).toBe('red');
                for (const next of ['green', 'red']) {
                    route = changeNamespace(new URL(resolved.href),
                        resolved.scope, next);
                    expect(embeddedUrl(route).search).toBe('?' + query(next));
                    resolved = namespaceRoute(links, route, next, members);
                    expect(resolved.href).toBe(route.href);
                }
            }
        }
    });

    it('prefers a bookmark membership over unrelated values for the same key',
        () => {
            const links = [{link: '/reports/?tag={ns}'}];
            const saved = url('/_/reports/?tag=archived&tag=second');
            const result = namespaceRoute(links, saved, 'first', namespaces);
            expect(result.namespace).toBe('second');
            expect(embeddedUrl(new URL(result.href)).search).toBe(saved.search);
        });

    it('preserves literal app routes regardless of configuration order', () => {
        const scoped = {link: '/app/{ns}'};
        const create = {link: '/app/new'};
        for (const entries of [[scoped, create], [create, scoped]]) {
            const route = url('/_/app/new?ns=first');
            const result = namespaceRoute(entries, route, 'first', namespaces);
            expect(result.item).toBe(create);
            expect(result.scope).toBeUndefined();
            expect(result.href).toBe(route.href);
            expect(changeNamespace(route, result.scope, 'second').href)
                .toBe(url('/_/app/new?ns=second').href);
        }
    });

    it('preserves explicitly configured literal fragments and queries', () => {
        for (const [template, literal] of [
            ['/app/#/{ns}', '/app/#/new'],
            ['/app/?tenant={ns}', '/app/?tenant=new'],
        ]) {
            const route = url(dashboardHref(literal, 'first', true));
            const entry = {link: literal};
            const result = namespaceRoute([{link: template}, entry], route,
                'first', namespaces);
            expect(result.item).toBe(entry);
            expect(result.scope).toBeUndefined();
            expect(result.href).toBe(route.href);
        }
    });

    it('uses the parent tenant template on a plain child shortcut', () => {
        const scoped = {link: '/reports/?tenant={ns}'};
        const history = {link: '/reports/history'};
        const route = url('/_/reports/history?tenant=first&ns=first#details');
        const result = namespaceRoute([scoped], route, 'first', namespaces,
            [history]);
        expect(result.item).toBe(scoped);
        const next = changeNamespace(route, result.scope, 'second');
        expect(next.href).toBe(
            url('/_/reports/history?tenant=second&ns=second#details').href);
    });

    it('keeps a template until a literal covers every namespace use', () => {
        const app = {link: '/app/{ns}?tenant={ns}'};
        const route = url('/_/app/first/history?tenant=first&ns=first#detail');
        const history = {link: '/app/first/history'};
        const partial = namespaceRoute([app], route, 'first', namespaces,
            [history]);
        const next = changeNamespace(route, partial.scope, 'second');
        expect(next.href).toBe(url('/_/app/second/history?tenant=second' +
            '&ns=second#detail').href);

        const fixed = {link: '/app/first/history?tenant=first'};
        const complete = namespaceRoute([app], route, 'first', namespaces,
            [fixed]);
        expect(complete.scope).toBeUndefined();
    });

    it('lets a shortcut define a scope while highlighting its menu app', () => {
        const menu = {link: '/jupyter/'};
        const shortcut = {link: '/jupyter/new?tenant={ns}'};
        const route = url('/_/jupyter/new?tenant=second');
        const result = namespaceRoute([menu], route, 'first', namespaces,
            [shortcut]);
        expect(result.item).toBe(menu);
        expect(changeNamespace(route, result.scope, 'first').search)
            .toBe('?tenant=first&ns=first');
        expect(result.namespace).toBe('second');
        expect(result.href).toBe(url('/_/jupyter/new?tenant=second&ns=second')
            .href);
    });

    it('ignores unusable embedded links for display and routing', () => {
        const menu = {link: '/app/'};
        const route = url('/_/app/first?ns=second');
        for (const link of ['http://', 'https://external.example/app/{ns}',
            'blob:' + window.location.origin + '/app/{ns}', 'about:blank',
            '', null]) {
            expect(dashboardHref(link, 'first', true)).toBeUndefined();
            const result = namespaceRoute([menu], route, 'second', namespaces,
                [{link}]);
            expect(result.item).toBe(menu);
            expect(result.scope).toBeUndefined();
            expect(result.href).toBe(route.href);
        }
    });

    it('selects the permitted bookmark namespace ahead of a preference', () => {
        const template = {link: '/app/{ns}'};
        for (const query of ['?sort=date', '?ns=obsolete&sort=date']) {
            const bookmark = url('/_/app/second/detail' + query + '#chart');
            const fallback = selectedNamespace(bookmark, namespaces, 'first');
            const resolved = namespaceRoute([template], bookmark, fallback,
                namespaces);
            const canonical = new URL(resolved.href);
            expect(resolved.namespace).toBe('second');
            expect(canonical.searchParams.get('ns')).toBe('second');
            expect(embeddedUrl(canonical).href)
                .toBe(url('/app/second/detail?sort=date#chart').href);
        }
    });

    it('rewrites expired or explicitly overridden bookmark namespaces', () => {
        const template = {link: '/app/{ns}'};
        const paths = ['/app/obsolete/detail', '/app/second/detail?ns=first'];
        for (const path of paths) {
            const bookmark = url('/_' + path);
            const fallback = selectedNamespace(bookmark, namespaces, 'first');
            const resolved = namespaceRoute([template], bookmark, fallback,
                namespaces);
            expect(resolved.namespace).toBe('first');
            expect(resolved.href)
                .toBe(url('/_/app/first/detail?ns=first').href);
        }
    });

    it('recognizes scoped query and fragment bookmarks', () => {
        const cases = [
            ['/reports/?tenant=team-{ns}', '/reports/?tenant=team-second'],
            ['/reports/?{ns}-key={ns}', '/reports/?second-key=second'],
            ['/reports/#/{ns}/list', '/reports/#/second/list/detail'],
            ['/reports/{ns}-{ns}', '/reports/second-second/detail'],
        ];
        for (const [link, embedded] of cases) {
            const template = {link};
            const bookmark = url('/_' + embedded);
            const resolved = namespaceRoute([{link: '/reports/'}, template],
                bookmark, 'first', namespaces);
            expect(resolved.namespace).toBe('second');
            expect(resolved.item).toBe(template);
            expect(embeddedUrl(new URL(resolved.href)).href)
                .toBe(url(embedded).href);
        }
    });

    it('binds hash query fields after app navigation and reload', () => {
        const menu = {link: '/reports/#/summary?workspace={ns}'};
        const before = '/_/reports/?workspace=outer&ns=';
        for (const query of ['workspace={ns}&sort=name',
            'sort=name&workspace={ns}']) {
            const page = (ns) => url(before + ns + '#/summary?' +
                query.replace('{ns}', ns) + '&note=a%20b&&flag#top');
            const result = namespaceRoute([menu], page('first'), 'first',
                namespaces);
            expect(result.item).toBe(menu);
            const next = changeNamespace(page('first'), result.scope, 'second');
            expect(next.href).toBe(page('second').href);
            expect(namespaceRoute([menu], next, 'second', namespaces).href)
                .toBe(next.href);
            const saved = url('/_/reports/#/summary?' +
                query.replace('{ns}', 'second'));
            expect(namespaceRoute([menu], saved, 'first', namespaces).namespace)
                .toBe('second');
        }
        const other = url('/_/reports/?workspace=first&ns=first' +
            '#/summary-other?workspace=first');
        expect(namespaceRoute([menu], other, 'first', namespaces).scope)
            .toBeUndefined();
    });

    it('scopes a hash route to its own segment and descendants', () => {
        for (const slash of ['', '/']) {
            const menu = {link: '/reports/#/reports' + slash +
                '?workspace={ns}'};
            const page = (view, ns) => url('/_/reports/?workspace=outer&ns=' +
                ns + '#' + view + '?note=a%20b&workspace=' + ns + '#summary');
            for (const view of ['/reports', '/reports/', '/reports/42']) {
                const current = page(view, 'first');
                const {scope} = namespaceRoute([menu], current, 'first');
                const next = changeNamespace(current, scope, 'second');
                expect(next.href).toBe(page(view, 'second').href);
                expect(namespaceRoute([menu], next, 'second').href)
                    .toBe(next.href);
            }
            for (const view of ['/reports-old', '/reports.v2', '/reporting']) {
                const other = page(view, 'first');
                expect(namespaceRoute([menu], other, 'first').scope)
                    .toBeUndefined();
            }
        }
        for (const prefix of ['#/', '#!/', '#']) {
            const menu = {link: '/reports/?workspace={ns}' + prefix +
                'reports'};
            const page = (ns, suffix) => url('/_/reports/?workspace=' + ns +
                '&ns=' + ns + prefix + 'reports' + suffix);
            const detail = page('first', '/42');
            const {scope} = namespaceRoute([menu], detail, 'first');
            expect(changeNamespace(detail, scope, 'second').href)
                .toBe(page('second', '/42').href);
            const other = page('first', '-old');
            expect(namespaceRoute([menu], other, 'first').scope)
                .toBeUndefined();
        }

        const anchored = {link: '/reports/#/records?workspace={ns}#chart'};
        const point = url('/_/reports/#/records?workspace=first#chart');
        const {scope} = namespaceRoute([anchored], point, 'first');
        expect(changeNamespace(point, scope, 'second').hash)
            .toBe('#/records?workspace=second#chart');
        point.hash += '-settings';
        expect(namespaceRoute([anchored], point, 'first').scope)
            .toBeUndefined();
    });

    it('keeps hash and outer fields distinct across configured links', () => {
        const outer = {link: '/reports/?workspace={ns}#/summary'};
        const inner = {link: '/reports/#/summary?ns={ns}&tag=archived' +
            '&tag=data%2f%C3%A9%20{ns}'};
        const href = (ns) => url('/_/reports/?workspace=' + ns + '&ns=' + ns +
            '#/summary?tag=data%2f%C3%A9%20' + ns + '&ns=' + ns +
            '&workspace=literal&tag=archived#chart');
        const result = namespaceRoute([outer], href('first'), 'first',
            namespaces, [inner]);
        const next = changeNamespace(href('first'), result.scope, 'second');
        expect(next.href).toBe(href('second').href);
        expect(namespaceRoute([outer], next, 'second', namespaces, [inner])
            .href).toBe(next.href);
    });

    it('matches literal hash filters after reordering and rejects other views',
        () => {
            const archived = {link: '/app/#/records?mode=archived'};
            const page = (mode) => url('/_/app/#/records?sort=id&mode=' + mode);
            expect(namespaceRoute([archived], page('archived'), 'first').item)
                .toBe(archived);
            expect(namespaceRoute([archived], page('current'), 'first').item)
                .toBeUndefined();
        });

    it('resolves a deep link when menu links arrive after memberships', () => {
        const unresolved = url('/_/app/{ns}/detail?sort=date#chart');
        const links = [{link: '/app/{ns}'}];
        const earlySession = namespaceRoute([], unresolved, 'blue');
        expect(new URL(earlySession.href).searchParams.get('ns')).toBe('blue');
        const lateMenu = namespaceRoute(links, new URL(earlySession.href),
            'blue');
        const earlyMenu = namespaceRoute(links, unresolved, 'blue');
        expect(lateMenu.href).toBe(earlyMenu.href);
        expect(lateMenu.href).toBe(url('/_/app/blue/detail?sort=date&ns=blue' +
            '#chart').href);
        expect(lateMenu.item).toBe(links[0]);
        expect(namespaceRoute(links, new URL(lateMenu.href), 'blue').href)
            .toBe(lateMenu.href);
    });

    it('recognizes unresolved query and fragment templates', () => {
        expect(needsNamespace(url('/_/reports/?tenant={ns}'))).toBe(true);
        expect(needsNamespace(url('/_/reports/#/{ns}'))).toBe(true);
        const template = {link: '/reports/#/{ns}'};
        const encoded = url('/_/reports/?ns=blue#/%7Bns%7D/detail');
        expect(namespaceRoute([template], encoded, 'blue').href)
            .toBe(url('/_/reports/?ns=blue#/blue/detail').href);
    });

    it('preserves notebook filenames while resolving configured slots', () => {
        const base = '/notebook/first/server/notebooks/';
        const file = 'dir/sample-%7bns%7d.ipynb';
        const scoped = {link: base + '?tenant={ns}'};
        const page = url('/_' + base + file + '?tenant=%7Bns%7D&ns=first');
        const resolved = namespaceRoute([scoped], page, 'first', namespaces);
        expect(resolved.href).toBe(url('/_' + base + file +
            '?tenant=first&ns=first').href);
        expect(needsNamespace(embeddedUrl(new URL(resolved.href)))).toBe(false);

        const shortcut = {link: base + 'report-{ns}.ipynb'};
        const bookmark = url('/_' + shortcut.link);
        expect(namespaceRoute([shortcut], bookmark, 'first', namespaces).href)
            .toBe(url('/_' + base + 'report-first.ipynb?ns=first').href);
        expect(needsNamespace(url('/_/notebook/{ns}/server/notebooks/file')))
            .toBe(true);
        expect(needsNamespace(url('/_/notebook/first/{ns}/lab/tree/file')))
            .toBe(true);
    });

    it('preserves notebook query data and heading links', () => {
        const base = '/notebook/first/server/lab/tree/report.ipynb';
        const data = '?file-browser-path=%2Ftemplates%2F%7bns%7d';
        const heading = '#Deploy-to-{ns}';
        const page = url('/_' + base + data + '&tenant=%7Bns%7D' + heading);
        const link = {link: base + '?tenant={ns}'};
        const resolved = namespaceRoute([link], page, 'first', namespaces);
        expect(resolved.href).toBe(url('/_' + base + data +
            '&tenant=first&ns=first' + heading).href);
        expect(needsNamespace(embeddedUrl(new URL(resolved.href)), null))
            .toBe(false);
        // Unrecognized fields wait for configuration during an outage.
        expect(needsNamespace(page, null)).toBe(true);
        const configuredHeading = {link: base + heading};
        expect(namespaceRoute([configuredHeading], url('/_' + base + heading),
            'first', namespaces).href)
            .toBe(url('/_' + base + '?ns=first#Deploy-to-first').href);

        const duplicate = url('/_' + base + '?tenant=first&tenant=%7Bns%7D');
        const bound = namespaceRoute([link], duplicate, 'first', namespaces);
        expect(new URL(bound.href).searchParams.getAll('tenant'))
            .toEqual(['first', 'first']);
        const menu = [{link: base + '?view=summary&sort=asc&left={ns}'}];
        const quick = [{link: base + '?view=alerts&sort=desc&right={ns}'}];
        const conflict = url('/_' + base + '?view=summary&sort=desc' +
            '&left=%7Bns%7D&right=%7Bns%7D');
        const mixed = namespaceRoute(menu, conflict, 'first', namespaces,
            quick);
        expect(needsNamespace(embeddedUrl(new URL(mixed.href)), menu, quick))
            .toBe(true);
        const dynamic = [{link: base + '?{ns}={ns}'}];
        expect(needsNamespace(url('/_' + base + '?first=%7Bns%7D'), dynamic))
            .toBe(true);
        expect(needsNamespace(url('/_' + base + '?notes=Report-{ns}'), dynamic))
            .toBe(false);
    });

    it('updates a namespaced deep link without losing its child route', () => {
        const entry = {link: '/app/{ns}'};
        const route = url('/_/app/first/details?sort=date&ns=first#info');
        const resolved = namespaceRoute([entry], route, 'first');
        expect(resolved.item).toBe(entry);
        expect(changeNamespace(route, resolved.scope, 'second').href)
            .toBe(url('/_/app/second/details?sort=date&ns=second#info').href);

        const noSelection = url('/_/app/{ns}');
        const pending = namespaceRoute([entry], noSelection, '');
        expect(pending.item).toBe(entry);
        expect(changeNamespace(noSelection, pending.scope, 'first').href)
            .toBe(url('/_/app/first?ns=first').href);
    });

    it('only lets a literal shortcut override its exact filters', () => {
        const menu = [{link: '/reports/?tenant={ns}'}];
        const shortcuts = [{link: '/reports/?tenant=first&view=summary'}];
        for (const extra of ['', '&view=details', '&view=summary']) {
            const route = url('/_/reports/?tenant=first' + extra + '&ns=first');
            const {scope} = namespaceRoute(menu, route, 'first', namespaces,
                shortcuts);
            const next = changeNamespace(route, scope, 'second');
            const expected = extra === '&view=summary' ? 'first' : 'second';
            expect(next.searchParams.get('tenant')).toBe(expected);
            expect(next.searchParams.get('ns')).toBe('second');
        }
    });

    it('updates overlapping scopes on selection and bookmark load', () => {
        const menu = [{link: '/app/{ns}?tenant={ns}&tag={ns}&sort=asc'}];
        const shortcuts = [{link: '/app/{ns}/detail?tag={ns}#/team/{ns}'}];
        const page = '/_/app/first/detail/first?tenant=first&tag=first' +
            '&tag=first&note=first&sort=desc';
        const expected = url('/_/app/second/detail/first?tenant=second' +
            '&tag=second&tag=first&note=first&sort=desc&ns=second' +
            '#/team/second/first');
        const route = url(page + '&ns=first#/team/first/first');
        const {scope} = namespaceRoute(menu, route, 'first', namespaces,
            shortcuts);
        expect(changeNamespace(route, scope, 'second').href)
            .toBe(expected.href);
        const bookmark = url(page + '&ns=second#/team/first/first');
        expect(namespaceRoute(menu, bookmark, 'second', namespaces, shortcuts)
            .href).toBe(expected.href);
    });

    it('preserves fixed text when scoped links bind overlapping characters',
        () => {
            const examples = [
                ['/reports/{ns}', '/reports/team-{ns}/summary'],
                ['/reports/#{ns}', '/reports/#team-{ns}/summary'],
                ['/reports/?space={ns}',
                    '/reports/?space=team-{ns}&view=summary'],
                ['/reports/?{ns}=space',
                    '/reports/?{ns}-team=space&view=summary'],
            ];
            for (const [generic, specific] of examples) {
                const broad = {link: generic};
                const team = {link: specific};
                for (const entries of [[broad, team], [team, broad]]) {
                    const href = (ns) => url(dashboardHref(specific, ns, true));
                    let route = href('first');
                    for (const next of ['second', 'first']) {
                        const result = namespaceRoute(entries, route,
                            route.searchParams.get('ns'), namespaces);
                        expect(result.item).toBe(team);
                        expect(result.href).toBe(route.href);
                        route = changeNamespace(route, result.scope, next);
                        expect(route.href).toBe(href(next).href);
                    }
                    const bookmark = url('/_' +
                        specific.replace('{ns}', 'second'));
                    const restored = namespaceRoute(entries, bookmark, 'first',
                        namespaces);
                    expect(restored.href).toBe(href('second').href);
                    expect(restored.namespace).toBe('second');
                }
            }
        });

    it('uses the explicit tenant to distinguish otherwise identical aliases',
        () => {
            const members = ['red', 'team-red', 'blue'].map((namespace) =>
                ({namespace}));
            const bare = {link: '/reports/{ns}'};
            const team = {link: '/reports/team-{ns}'};
            for (const entries of [[bare, team], [team, bare]]) {
                for (const [item, ns] of [[bare, 'team-red'], [team, 'red']]) {
                    const route = url(dashboardHref(item.link, ns, true));
                    const resolved = namespaceRoute(entries, route, ns,
                        members);
                    expect(resolved.href).toBe(route.href);
                    expect(resolved.item).toBe(item);
                    expect(changeNamespace(route, resolved.scope, 'blue').href)
                        .toBe(url(dashboardHref(item.link, 'blue', true)).href);
                }
            }
        });

    it('highlights the scope that owns a bookmarked child path', () => {
        const parent = {link: '/reports/{ns}'};
        const team = {link: '/reports/team-{ns}/summary'};
        const members = ['team-red', 'red', 'blue'].map((namespace) =>
            ({namespace}));
        const child = url('/_/reports/team-red/summary?ns=team-red');
        const result = namespaceRoute([team, parent], child, 'team-red',
            members);
        expect(result.item).toBe(parent);
        expect(result.href).toBe(child.href);
        expect(changeNamespace(child, result.scope, 'blue').href)
            .toBe(url('/_/reports/blue/summary?ns=blue').href);
    });

    it('preserves literal copies of a tenant in a more specific route', () => {
        const parent = {link: '/reports/{ns}-{ns}'};
        const summary = {link: '/reports/{ns}-first/summary'};
        const route = url(dashboardHref(summary.link, 'first', true));
        const result = namespaceRoute([parent, summary], route, 'first',
            namespaces);
        expect(result.item).toBe(summary);
        expect(changeNamespace(route, result.scope, 'second').href)
            .toBe(url(dashboardHref(summary.link, 'second', true)).href);
    });

    it('highlights the alias whose literal filters are present', () => {
        const reports = {link: '/reports/?space={ns}'};
        const summary = {link: reports.link + '&view=summary'};
        for (const item of [reports, summary]) {
            const route = url(dashboardHref(item.link, 'first', true));
            expect(namespaceRoute([summary, reports], route, 'first',
                namespaces).item).toBe(item);
        }
    });

    it('keeps independent fields from an overlapping parent template', () => {
        const parent = {link: '/reports/{ns}?tenant={ns}'};
        const team = {link: '/reports/team-{ns}/summary'};
        const path = (ns) => '/reports/team-' + ns + '/summary';
        const route = url('/_' + path('first') + '?tenant=expired&ns=first');
        const canonical = namespaceRoute([parent], route, 'first', namespaces,
            [team]);
        expect(canonical.item).toBe(parent);
        const clean = url('/_' + path('first') + '?tenant=first&ns=first');
        expect(canonical.href).toBe(clean.href);
        const {scope} = namespaceRoute([parent], clean, 'first', namespaces,
            [team]);
        expect(changeNamespace(clean, scope, 'second').href)
            .toBe(url('/_' + path('second') + '?tenant=second&ns=second').href);
    });

    it('keeps query values owned by another configured view', () => {
        const links = [{link: '/reports/?view=summary&tenant={ns}&sort=asc'},
            {link: '/reports/?view=alerts&tag={ns}'}];
        for (const sort of ['', '&sort=asc', '&sort=desc']) {
            const route = url('/_/reports/?view=summary&tenant=first' +
                '&tag=first' + sort);
            const {scope} = namespaceRoute(links, route, 'first', namespaces);
            const next = changeNamespace(route, scope, 'second');
            expect(next.search).toBe('?view=summary&tenant=second&tag=first' +
                sort + '&ns=second');
        }
    });

    it('keeps shared tenant bindings when view and sort match different menus',
        () => {
            const summary = {link: '/reports/?view=summary&sort=asc' +
                '&tenant={ns}&group={ns}'};
            const alerts = {link: '/reports/?view=alerts&sort=desc' +
                '&tenant={ns}&tag={ns}'};
            for (const links of [[summary, alerts], [alerts, summary]]) {
                for (const [view, sort, group, tag] of [
                    ['summary', 'desc', 'first', 'first'],
                    ['alerts', 'asc', 'first', 'first'],
                    ['summary', 'asc', 'second', 'first'],
                    ['alerts', 'desc', 'first', 'second'],
                ]) {
                    const path = '/_/reports/?view=' + view + '&sort=' + sort;
                    const route = url(path + '&tenant=first&group=first' +
                        '&tag=first&ns=first');
                    const {scope} = namespaceRoute(links, route, 'first');
                    const expected = url(path + '&tenant=second&group=' +
                        group + '&tag=' + tag + '&ns=second').href;
                    expect(changeNamespace(route, scope, 'second').href)
                        .toBe(expected);
                    route.searchParams.set('ns', 'second');
                    expect(namespaceRoute(links, route, 'second').href)
                        .toBe(expected);
                }
            }
        });

    it('keeps the shared path segment of competing menu and shortcut routes',
        () => {
            const menu = [{link: '/app/{ns}?view=summary&sort=asc'}];
            const quick = [{link: '/app/{ns}/detail?view=alerts&sort=desc'}];
            const page = '/detail?view=summary&sort=desc&ns=';
            const route = url('/_/app/first' + page + 'first');
            const expected = url('/_/app/second' + page + 'second').href;
            const {scope} = namespaceRoute(menu, route, 'first', namespaces,
                quick);
            expect(changeNamespace(route, scope, 'second').href).toBe(expected);
            const bookmark = url('/_/app/first' + page + 'second');
            expect(namespaceRoute(menu, bookmark, 'second', namespaces, quick)
                .href).toBe(expected);
        });

    it('only replaces the shared occurrence in a partially bound component',
        () => {
            const menu = [{link: '/app/?view=summary&sort=asc' +
                '&pair={ns}-{ns}&label={ns}-first#/team/{ns}/{ns}'}];
            const quick = [{link: '/app/?view=alerts&sort=desc' +
                '&pair={ns}-first&label={ns}#/team/first/{ns}/detail'},
            {link: '/app/?view=compare&sort=desc&range={ns}:{ns}'}];
            const base = '/_/app/?view=summary&sort=desc&pair=';
            const members = [...namespaces, {namespace: 'third-team'}];
            const expected = (ns) => url(base + ns +
                '-first&label=first-first&range=2024:2025&ns=' + ns +
                '#/team/first/' + ns + '/detail');
            let route = expected('first');
            for (const next of ['second', 'third-team', 'first']) {
                const {item, scope} = namespaceRoute(menu, route,
                    route.searchParams.get('ns'), members, quick);
                expect(item).toBe(menu[0]);
                const switched = changeNamespace(route, scope, next);
                expect(switched.href).toBe(expected(next).href);
                route = new URL(switched.href);
                expect(namespaceRoute(menu, route, next, members, quick)
                    .href).toBe(route.href);
            }
        });

    it('agrees on namespace boundaries for overlapping tenant names', () => {
        const menu = [{link: '/reports/?view=summary&sort=asc&pair={ns}-{ns}' +
            '#/team/{ns}/{ns}'}];
        for (const names of [
            ['team', 'team-blue', 'team-blue-east'],
            ['team-red', 'team', 'red'],
        ]) {
            const [original] = names;
            const members = names.map((namespace) => ({namespace}));
            const quick = [{link: '/reports/?view=alerts&sort=desc&pair=' +
                original + '-{ns}#/team/' + original + '/{ns}/detail'}];
            const expected = (ns) => url('/_/reports/?view=summary&sort=desc' +
                '&pair=' + original + '-' + ns + '&ns=' + ns +
                '#/team/' + original + '/' + ns + '/detail');
            let route = expected(original);
            for (const next of [...names.slice(1), original]) {
                const {scope} = namespaceRoute(menu, route,
                    route.searchParams.get('ns'), members, quick);
                route = changeNamespace(route, scope, next);
                expect(route.href).toBe(expected(next).href);
                expect(namespaceRoute(menu, new URL(route.href), next, members,
                    quick).href).toBe(route.href);
            }
        }
    });

    it('requires a competing view to accept divergent repeated placeholders',
        () => {
            const menu = [{link: '/reports/?pair={ns}-{ns}'}];
            const route = url('/_/reports/?pair=second-first&ns=second');
            const {href, scope, item} = namespaceRoute(menu, route, 'second');
            expect(href).toBe(route.href);
            expect(scope).toBeUndefined();
            expect(item).toBeUndefined();
        });

    it('ignores unrelated repeated filters when switching tenants', () => {
        const summary = {link: '/reports/?view=summary&sort=asc&tenant={ns}' +
            '&group={ns}'};
        const compare = {link: '/reports/?view=compare&sort=desc&range=' +
            '{ns}:{ns}'};
        for (const range of ['2024:2025', 'first:2025', '2024:2024']) {
            for (const [menu, quick] of [
                [[summary], [compare]],
                [[{link: compare.link + '&tenant={ns}'}, summary], []],
                [[{link: '/reports/?sort=desc&range={ns}:{ns}'}, summary], []],
            ]) {
                const expected = (ns) => url('/_/reports/?view=summary&sort=' +
                    'desc&tenant=' + ns + '&group=' + ns + '&range=' + range +
                    '&ns=' + ns);
                let route = expected('first');
                for (const next of ['second', 'first']) {
                    const resolved = namespaceRoute(menu, route,
                        route.searchParams.get('ns'), namespaces, quick);
                    expect(resolved.item).toBe(summary);
                    route = changeNamespace(route, resolved.scope, next);
                    expect(route.href).toBe(expected(next).href);
                    expect(namespaceRoute(menu, new URL(route.href), next,
                        namespaces, quick).href).toBe(route.href);
                }
            }
        }
    });

    it('still repairs an unambiguous bookmark with a repeated old tenant',
        () => {
            const links = [{link: '/reports/?range={ns}:{ns}'}];
            const route = url('/_/reports/?range=old:old&ns=first');
            const {href} = namespaceRoute(links, route, 'first', namespaces);
            expect(embeddedUrl(new URL(href)).searchParams.get('range'))
                .toBe('first:first');
        });

    it('repairs stale tenant bindings in previously saved bookmarks', () => {
        const menu = [{link: '/app/{ns}?tenant={ns}&tag=team-{ns}'}];
        const shortcuts = [{link: '/app/{ns}/detail#/team/{ns}'}];
        for (const suffix of ['', '&ns=expired', '&ns=second', '&ns=first']) {
            const route = url('/_/app/second/detail?tenant=first' +
                '&tag=team-expired&tag=team-extra' + suffix + '#/team/first');
            const selected = selectedNamespace(route, namespaces, 'first');
            const resolved = namespaceRoute(menu, route, selected, namespaces,
                shortcuts);
            const expected = suffix === '&ns=first' ? 'first' : 'second';
            const href = (ns) => url('/_/app/' + ns + '/detail?tenant=' + ns +
                '&tag=team-' + ns + '&tag=team-extra&ns=' + ns +
                '#/team/' + ns);
            expect(resolved.namespace).toBe(expected);
            expect(resolved.href).toBe(href(expected).href);
            const canonical = namespaceRoute(menu, href(expected), expected,
                namespaces, shortcuts);
            expect(canonical.href).toBe(resolved.href);
            expect(changeNamespace(href(expected), canonical.scope, 'third')
                .href).toBe(href('third').href);
        }
    });

    it('leaves unrelated query pairs outside a dynamic key/value template',
        () => {
            const links = [{link: '/reports/?{ns}={ns}'}];
            const route = url('/_/reports/?sort=desc&first=first&ns=first');
            const {scope} = namespaceRoute(links, route, 'first', namespaces);
            expect(changeNamespace(route, scope, 'second').search)
                .toBe('?sort=desc&second=second&ns=second');
            const other = url('/_/reports/?sort=desc&ns=first');
            expect(namespaceRoute(links, other, 'first', namespaces).scope)
                .toBeUndefined();
        });
});
