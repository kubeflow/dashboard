import React from 'react';
import '../components/resources/kubeflow-icons.js';
import '../components/notebooks-card.js';
import '../components/pipelines-card.js';
import '../components/resource-chart.js';
import {getGCPData} from '../components/resources/cloud-platform-data.js';
import {dashboardHref} from './navigation.js';
import './home.css';

// Links come from the administrator's dashboard configuration. Shortcuts open
// inside the Dashboard and keep the active namespace and application fragment.
function linkTarget(link, namespace, embedded, allowEmail) {
    if (embedded) return dashboardHref(link, namespace, true);
    if (typeof link !== 'string' || !link.trim()) return undefined;
    try {
        const url = new URL(link, window.location.origin);
        if (allowEmail && url.protocol === 'mailto:') return url.href;
        return ['http:', 'https:'].includes(url.protocol) ? url.href : undefined;
    } catch {
        return undefined;
    }
}

function LinksCard({title, items, namespace, embedded = false, allowEmail = false, logo}) {
    return <section className="home-links">
        <h2>{logo && <img alt="" width="24" height="24" src={logo}/>} {title}</h2>
        {items.map(({key, text, desc, link}) => {
            const href = linkTarget(link, namespace, embedded, allowEmail);
            return <a key={key} className="home-link" href={href}
                target={embedded ? undefined : '_blank'}
                rel={embedded ? undefined : 'noopener noreferrer'}>
                {embedded && <iron-icon icon="kubeflow:bolt" aria-hidden="true"/>}
                <span>{text}{desc && <small>{desc}</small>}</span>
                {!embedded && <iron-icon icon="open-in-new" aria-hidden="true"/>}
            </a>;
        })}
    </section>;
}

export default function Home({namespace, platformInfo, quickLinks = [],
    documentationItems = [], metrics}) {
    const platform = platformInfo?.providerName === 'gce' ?
        getGCPData(platformInfo.provider?.split('/')[2] || '') : null;
    return <div className="dashboard-home">
        <div className="home-column">
            <LinksCard title="Quick shortcuts" items={quickLinks}
                embedded namespace={namespace}/>
            {metrics?.resourceChartsLinkText && <>
                <resource-chart data-theme="modern" header-text="Cluster CPU Utilization"
                    metric="node" interval="Last60m" external-link={metrics.resourceChartsLink}
                    external-link-text={metrics.resourceChartsLinkText}/>
                <resource-chart data-theme="modern" header-text="Pod CPU Utilization"
                    metric="podcpu" interval="Last60m" external-link={metrics.resourceChartsLink}
                    external-link-text={metrics.resourceChartsLinkText}/>
            </>}
        </div>
        <div className="home-column" key={namespace}>
            <notebooks-card data-theme="modern" namespace={namespace}/>
            <pipelines-card data-theme="modern" heading="Recent Pipelines"
                artifact-type="pipelines" namespace={namespace}/>
            <pipelines-card data-theme="modern" heading="Recent Pipeline Runs"
                artifact-type="runs" namespace={namespace}/>
        </div>
        <div className="home-column">
            {platform && <LinksCard title={platform.title} logo={platform.logo}
                items={platform.links.map(({headerText, secondaryText, link}) =>
                    ({key: link, text: headerText, desc: secondaryText, link}))}/>}
            <LinksCard title="Documentation" items={documentationItems} allowEmail/>
        </div>
    </div>;
}
