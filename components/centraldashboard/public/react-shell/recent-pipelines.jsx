import React, {useEffect, useState} from 'react';
import {ALL_NAMESPACES} from '../components/namespace-selector.js';
import {dashboardHref} from './navigation.js';

async function listRecent(type, namespace, signal) {
    for (const version of ['v2', 'v2beta1', 'v1beta1']) {
        const query = new URLSearchParams({page_size: '5', sort_by: 'created_at desc'});
        const legacy = version === 'v1beta1';
        if (namespace && namespace !== ALL_NAMESPACES) {
            if (!legacy) query.set('namespace', namespace);
            else if (type === 'runs') {
                query.set('resource_reference_key.type', 'NAMESPACE');
                query.set('resource_reference_key.id', namespace);
            }
        }
        const response = await fetch(`/pipeline/apis/${version}/${type}?${query}`, {
            signal, headers: {Accept: 'application/json'},
        });
        // Try an older list endpoint only when this one does not exist.
        if (response.status === 404 && !legacy) continue;
        if (!response.ok) throw new Error('Pipelines API returned HTTP ' + response.status);
        const data = await response.json();
        return (data[type] || []).slice(0, 5).map(item => ({
            id: legacy ? item.id : item[type === 'runs' ? 'run_id' : 'pipeline_id'],
            name: legacy ? item.name : item.display_name,
            created: item.created_at,
            status: legacy ? item.status : item.state,
        }));
    }
}

function runIcon(status) {
    switch (status?.toUpperCase()) {
    case 'SUCCEEDED': return 'icons:check-circle';
    case 'ERROR':
    case 'FAILED': return 'icons:error';
    default: return 'icons:schedule';
    }
}

export default function RecentPipelines({type, namespace}) {
    const runs = type === 'runs';
    const heading = runs ? 'Recent Pipeline Runs' : 'Recent Pipelines';
    const [{items, message}, setResult] = useState({items: [], message: 'Loading…'});
    useEffect(() => {
        const controller = new AbortController();
        listRecent(type, namespace, controller.signal).then(rows => {
            if (!controller.signal.aborted) setResult({items: rows, message: rows.length ? '' : 'None Found'});
        }).catch(() => {
            if (!controller.signal.aborted) setResult({items: [], message: 'Error retrieving ' + (type === 'runs' ? 'Pipeline Runs' : 'Pipelines')});
        });
        return () => controller.abort();
    }, [type, namespace]);
    // Home keys the resource column by namespace so each request starts with a fresh card.
    return <section className="home-links" aria-label={heading}>
        <h2>{heading}</h2>
        {message && <p role="status">{message}</p>}
        {items.map(({id, name, status, created}) =>
            <a key={id} className="home-link" href={dashboardHref(
                `/pipeline/#/${type}/details/${encodeURIComponent(id)}`, namespace, true)}>
                <iron-icon icon={runs ? runIcon(status) : 'kubeflow:pipeline'} title={runs ? status : undefined}/>
                <span><span>{name}</span>{created && <small>Created {new Date(created).toLocaleString()}</small>}</span>
            </a>)}
    </section>;
}
