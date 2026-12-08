import React, {act} from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Chart} from 'chart.js';
import 'jasmine-ajax';
import Home from './home.jsx';

describe('Modern dashboard home', () => {
    let container;
    let root;
    let list;
    function reply(body, status = 200) {
        return Promise.resolve({ok: status === 200, status,
            json: async () => body});
    }

    async function flushUpdates(update) {
        const previous = window.IS_REACT_ACT_ENVIRONMENT;
        window.IS_REACT_ACT_ENVIRONMENT = true;
        try {
            await act(update);
        } finally {
            window.IS_REACT_ACT_ENVIRONMENT = previous;
        }
    }

    beforeEach(() => {
        jasmine.Ajax.install();
        list = spyOn(window, 'fetch').and.callFake(() => reply({}));
        container = document.createElement('div');
        document.body.appendChild(container);
        root = createRoot(container);
    });

    afterEach(async () => {
        // Let iron-ajax's deferred requests start while Jasmine owns XHR.
        await new Promise((resolve) => setTimeout(resolve, 0));
        flushSync(() => root.unmount());
        container.remove();
        jasmine.Ajax.uninstall();
    });

    function render(props) {
        flushSync(() => root.render(React.createElement(Home, props)));
    }

    it('updates shortcut URLs and isolates resources by namespace', () => {
        const quickLinks = [{
            key: 'training',
            text: 'Training',
            link: '/pipeline/?view=table#/runs',
        }];
        render({quickLinks, namespace: 'team-a'});
        const notebooks = container.querySelector('notebooks-card');
        expect(notebooks.namespace).toBe('team-a');
        expect(container.querySelector('a').getAttribute('href')).toBe(
            '/_/pipeline/?view=table&ns=team-a#/runs');

        render({quickLinks, namespace: 'team-b'});
        const newNotebooks = container.querySelector('notebooks-card');
        expect(newNotebooks).not.toBe(notebooks);
        expect(newNotebooks.namespace).toBe('team-b');
        expect(container.querySelector('a').getAttribute('href')).toBe(
            '/_/pipeline/?view=table&ns=team-b#/runs');
        const runUrl = list.calls.mostRecent().args[0];
        const {pathname, searchParams} = new URL(runUrl, location.origin);
        expect(pathname).toBe('/pipeline/apis/v2/runs');
        expect(searchParams.get('namespace')).toBe('team-b');
    });

    for (const version of ['v2', 'v2beta1', 'v1beta1']) {
        it('renders recent links from ' + version, async () => {
            const legacy = version === 'v1beta1';
            list.and.callFake(raw => {
                const url = new URL(raw, location.origin);
                const [, , , api, type] = url.pathname.split('/');
                if (api !== version) return reply({}, 404);
                const q = url.searchParams;
                expect(q.get('page_size')).toBe('5');
                expect(q.get('sort_by')).toBe('created_at desc');
                if (!legacy) expect(q.get('namespace')).toBe('team-a');
                else if (type === 'runs') {
                    expect(q.get('resource_reference_key.type'))
                        .toBe('NAMESPACE');
                    expect(q.get('resource_reference_key.id'))
                        .toBe('team-a');
                }
                const id = type === 'runs' ? 'run_id' : 'pipeline_id';
                const item = legacy ?
                    {id: '123', name: type, status: 'Succeeded'} :
                    {[id]: '123', display_name: type, state: 'SUCCEEDED'};
                return reply({[type]: [{...item, created_at: '2026-01-01'}]});
            });
            await flushUpdates(async () => render({namespace: 'team-a'}));
            for (const type of ['pipelines', 'runs']) {
                const route = '#/' + type + '/details/123';
                const link = container.querySelector(
                    'a[href$="' + route + '"]');
                expect(link.getAttribute('href'))
                    .toBe('/_/pipeline/?ns=team-a' + route);
                expect(link.textContent).toContain(type);
                expect(link.textContent).toContain('Created');
                if (type === 'runs') {
                    expect(link.querySelector('iron-icon').icon)
                        .toBe('icons:check-circle');
                }
            }
        });
    }

    it('distinguishes a forbidden list from an empty list', async () => {
        list.and.callFake(url =>
            url.includes('/runs?') ? reply({}, 403) : reply({}));
        await flushUpdates(async () => render({namespace: 'All namespaces'}));
        expect(list.calls.count()).toBe(2);
        for (const [url] of list.calls.allArgs()) {
            expect(new URL(url, location.origin).searchParams.has('namespace'))
                .toBeFalse();
        }
        expect(container.textContent)
            .toContain('Error retrieving Pipeline Runs');
        expect(container.textContent).toContain('None Found');
    });

    it('ignores a late response after switching namespaces', async () => {
        let finish;
        list.and.callFake(url =>
            url.includes('/runs?') && url.includes('namespace=team-a') ?
                new Promise(resolve => { finish = resolve; }) : reply({}));
        render({namespace: 'team-a'});
        const {signal} = list.calls.mostRecent().args[1];
        render({namespace: 'team-b'});
        expect(signal.aborted).toBeTrue();
        await flushUpdates(async () => finish(await reply({
            runs: [{run_id: 'stale', display_name: 'Old namespace run'}],
        })));
        expect(container.textContent).not.toContain('Old namespace run');
    });

    it('opens email links only from documentation', () => {
        const email = {key: 'support', text: 'Email support',
            link: 'mailto:support@example.org?subject=Dashboard%20help'};
        render({quickLinks: [email], documentationItems: [email]});
        const [shortcut, documentation] =
            container.querySelectorAll('.home-link');
        expect(shortcut.hasAttribute('href')).toBe(false);
        expect(documentation.getAttribute('href')).toBe(email.link);
    });

    for (const prop of ['quickLinks', 'documentationItems']) {
        it('retains the focused link when ' + prop + ' reorder', () => {
            const notebooks = {key: 'notebooks', text: 'Notebooks',
                link: '/jupyter/'};
            const alias = {key: 'workspaces', text: 'Workspaces',
                link: '/jupyter/'};
            const reports = {key: 'reports', text: 'Reports',
                link: '/reports/'};
            render({[prop]: [notebooks, alias, reports], namespace: 'team-a'});
            const focused = container.querySelector('.home-link');
            focused.focus();
            const href = focused.href;

            render({[prop]: [reports, alias, notebooks], namespace: 'team-a'});
            expect(document.activeElement).toBe(focused);
            expect(document.activeElement.textContent).toBe('Notebooks');
            expect(document.activeElement.href).toBe(href);
        });
    }

    it('keeps only the mounted monitoring charts across home visits', () => {
        const baseline = Object.keys(Chart.instances).length;
        const metrics = {resourceChartsLinkText: 'Monitoring'};
        for (let visit = 0; visit < 3; visit++) {
            render({metrics});
            expect(Object.keys(Chart.instances).length).toBe(baseline + 2);
            flushSync(() => root.render(null));
            expect(Object.keys(Chart.instances).length).toBe(baseline);
        }
    });

    it('shows provider links and resource charts when configured', () => {
        render({});
        expect(container.querySelector('resource-chart')).toBeNull();
        expect(container.textContent).not.toContain('Google Cloud Platform');
        render({
            platformInfo: {
                providerName: 'gce',
                provider: 'gce://test-project/zone/cluster',
            },
            metrics: {
                resourceChartsLink: 'https://monitor.example.com/',
                resourceChartsLinkText: 'Open monitoring',
            },
        });
        const charts = container.querySelectorAll('resource-chart');
        expect(charts.length).toBe(2);
        expect(charts[0].metricUrl).toBe('/api/metrics/node?interval=Last60m');
        expect(charts[1].externalLink).toBe('https://monitor.example.com/');
        expect(container.querySelector('a[href*="project=test-project"]'))
            .not.toBeNull();
    });
});
