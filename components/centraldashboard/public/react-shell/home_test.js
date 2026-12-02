import React from 'react';
import {flushSync} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {Chart} from 'chart.js';
import 'jasmine-ajax';
import Home from './home.jsx';

describe('Modern dashboard home', () => {
    let container;
    let root;

    beforeEach(() => {
        jasmine.Ajax.install();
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
        const runs = container.querySelector('[artifact-type="runs"]');
        expect(runs.listPipelinesUrl)
            .toContain('resource_reference_key.id=team-b');
    });

    it('opens documentation email links without embedding them as shortcuts', () => {
        const email = {key: 'support', text: 'Email support',
            link: 'mailto:support@example.org?subject=Dashboard%20help'};
        render({quickLinks: [email], documentationItems: [email]});
        const [shortcut, documentation] = container.querySelectorAll('.home-link');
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
