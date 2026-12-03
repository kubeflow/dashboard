import React, {useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore} from 'react';
import {flushSync} from 'react-dom';
import '../components/resources/kubeflow-icons.js';
// Both theme bundles register the shared custom elements.
import '../components/iframe-container.js';
import {ALL_NAMESPACES_EVENT, APP_CONNECTED_EVENT, MESSAGE, NAMESPACE_SELECTED_EVENT, PARENT_CONNECTED_EVENT} from '../library.js';
import '../components/activity-view.js';
import '../components/registration-page.js';
import {ALL_NAMESPACES} from '../components/namespace-selector.js';
import Home from './home.jsx';
import Contributors from './contributors.jsx';
import {
    allowsAllNamespaces, changeNamespace, dashboardHref, embeddedUrl,
    namespacedResource, needsNamespace, namespaceRoute, recordFramePush, selectedNamespace, setDashboardNamespace,
} from './navigation.js';
import brand from './kubeflow.svg';
import './shell.css';

const EMPTY = [];
const MEMBERSHIP_ROLES = ['viewer', 'contributor', 'owner'];
const PENDING_LINKS = {};
const UNAVAILABLE_LINKS = {};
// Built-in app roots can use a single namespace even when the menu is unavailable.
const DEFAULT_APP_ROOTS = new Set([
    'jupyter', 'katib', 'kserve-endpoints', 'models', 'pipeline', 'tensorboards', 'volumes',
]);
// These stock routes take the namespace from the dashboard. Other detail
// routes carry their own namespace in the path.
const APP_PAGES = [
    /^\/(?:jupyter|katib)\/new$/,
    /^\/katib\/experiment\/[a-z0-9.-]+\/trial\/[a-z0-9.-]+$/,
    /^\/(?:kserve-endpoints|models)\/(?:new|new-graph|inference-graphs|llm-inference-services)$/,
];
// Paths and query keys owned by the Pipelines UI. Other fields can belong to
// a configured namespace template and need dashboard-links before delivery.
const PIPELINE_VIEWS = [
    [/^\/(?:start|frontend_features|pipelines|shared\/pipelines|experiments|recurringruns|artifacts|executions)?$/, []],
    [/^\/archive\/(?:experiments|runs)$/, []],
    [/^\/runs$/, ['executionRedirect']],
    [/^\/(?:experiments|pipeline_versions)\/new$/, ['pipelineId']],
    [/^\/runs\/new$/, ['pipelineId', 'pipelineVersionId', 'experimentId', 'firstRunInExperiment',
        'cloneFromRun', 'cloneFromRecurringRun', 'fromRun', 'recurring', 'returnTo']],
    [/^\/pipelines\/details(?:\/[^/]+(?:\/version(?:\/[^/]+)?)?)?$/, ['fromRun', 'fromRecurringRun']],
    [/^\/runs\/details\/[^/]+(?:\/execution\/[^/]+)?$/, ['task', 'executionRedirect']],
    [/^\/(?:experiments|recurringrun)\/details\/[^/]+$/, []],
    [/^\/artifacts\/[^/]+(?:\/(?:explorer|lineage))?$/, []],
    [/^\/executions\/[^/]+$/, []],
    [/^\/compare$/, ['runlist']],
];
// Promoted dashboard entries and their native successor share a tab-local ID.
const PENDING_APP = 'centraldashboard/pending-app';
const RETIRED_EDITOR = 'centraldashboard/retired-editor';
const appPredecessors = new WeakMap();
const frameHistories = new WeakMap();
const confirmedDocuments = new WeakSet();
const FRAME_CONFIRM_PATH = '/api/dashboard-frame-confirm';
const unresolvedSwitches = new WeakMap();
const ROUTE_EVENT = 'dashboard-location-changed';
const currentHref = () => window.location.href;

function subscribeToLocation(callback) {
    const events = ['popstate', 'hashchange', ROUTE_EVENT];
    events.forEach(event => window.addEventListener(event, callback));
    return () => events.forEach(event => window.removeEventListener(event, callback));
}

let nextHistoryId = 0;
function historyId() {
    return performance.timeOrigin + ':' + ++nextHistoryId;
}

function currentDashboardEntry() {
    return {
        href: location.href,
        index: history.state?.dashboardIndex || 0,
        key: window.navigation?.currentEntry?.key,
    };
}

function navigate(url, replace = false) {
    const href = new URL(url, location.href).href;
    if (href === location.href) return;
    if (replace) history.replaceState(history.state, '', href);
    else history.pushState({
        dashboardEntry: historyId(), dashboardIndex: (history.state?.dashboardIndex || 0) + 1,
    }, '', href);
    window.dispatchEvent(new Event(ROUTE_EVENT));
}

async function api(path, signal) {
    const response = await fetch('/api/' + path, {signal, headers: {Accept: 'application/json'}});
    // The API returns 405 on clusters without a metrics provider.
    if (path === 'metrics' && response.status === 405) return {};
    if (!response.ok) throw new Error(path + ' returned HTTP ' + response.status);
    return response.json();
}

// Match a disclosure across responses by its header. Duplicate headers can
// still be distinguished by the applications they contain, in any order.
function matchingSection(section, rows) {
    let candidates = rows.filter(row => row.items && row.text === section.text);
    if (candidates.length < 2) return candidates[0];
    const sameIcon = candidates.filter(row => row.icon === section.icon);
    if (sameIcon.length) candidates = sameIcon;
    if (candidates.length === 1) return candidates[0];

    const targets = new Set(section.items.map(child => child.link));
    let best;
    let most = 0;
    for (const candidate of candidates) {
        const overlap = new Set(candidate.items.filter(child => targets.has(child.link)).map(child => child.link)).size;
        if (overlap > most) {
            best = candidate;
            most = overlap;
        } else if (overlap === most) {
            best = undefined;
        }
    }
    return best;
}

// The sidebar, Home cards and route matcher share the same configured links.
function normalizeLinks(entries, allowSections = false, previous = EMPTY) {
    if (!Array.isArray(entries)) return EMPTY;
    const rows = entries.flatMap(entry => {
        if (!entry || (entry.text != null && typeof entry.text !== 'string')) return [];
        const {text, link, type, iframe} = entry;
        const icon = typeof entry.icon === 'string' ? entry.icon : undefined;
        if (allowSections && type === 'section') {
            const items = normalizeLinks(entry.items);
            return items.length ? [{type, text, icon, items}] : [];
        }
        if (typeof link !== 'string' || !link.trim()) return [];
        const desc = typeof entry.desc === 'string' ? entry.desc : undefined;
        return [{text, link, icon, desc, iframe}];
    });
    let nextSection = previous.reduce((next, row) => row.items ? Math.max(next, row.key + 1) : next, 0);
    const occurrences = new Map();
    return rows.map(row => {
        if (row.items) {
            const prior = matchingSection(row, previous);
            const key = prior && matchingSection(prior, rows) === row ? prior.key : nextSection++;
            return {...row, key};
        }
        // Aliases can share a URL, and a menu can even repeat a whole entry.
        const identity = JSON.stringify([row.text, row.link]);
        const count = occurrences.get(identity) || 0;
        occurrences.set(identity, count + 1);
        return {...row, key: count + identity};
    });
}

function matchesStatus(account, status) {
    return account && account.hasAuth === status.hasAuth &&
        (status.email ? account.user === status.email : account.user.split('@')[0] === status.user);
}

// KFAM can return multiple role bindings for one namespace.
function effectiveBindings(bindings) {
    const byNamespace = new Map();
    for (const binding of bindings) {
        const current = byNamespace.get(binding.namespace);
        if (!current || MEMBERSHIP_ROLES.indexOf(binding.role) > MEMBERSHIP_ROLES.indexOf(current.role)) {
            byNamespace.set(binding.namespace, binding);
        }
    }
    return byNamespace;
}

function reducedBinding({namespace, role}, bindings) {
    const current = bindings.get(namespace);
    return !current || MEMBERSHIP_ROLES.indexOf(current.role) < MEMBERSHIP_ROLES.indexOf(role);
}

function useDashboardData() {
    const [{workgroup, access, verifying}, setAccount] = useState({workgroup: null, access: null});
    // env-info adds platform metadata to the permissions used by the embedded app.
    const session = access?.platform ? access : null;
    const completedProfile = useRef(null);
    const [links, setLinks] = useState(PENDING_LINKS);
    const [metrics, setMetrics] = useState({});
    const [errors, setErrors] = useState([]);
    const [revision, setRevision] = useState(0);
    const [restoring, setRestoring] = useState(false);

    useEffect(() => {
        const controller = new AbortController();
        const {signal} = controller;
        async function loadSession(rechecking = false) {
            const status = await api('workgroup/exists?identity=email', signal);
            if (signal.aborted) return;
            if (!matchesStatus(completedProfile.current, status) || (status.email && status.hasAuth && status.hasWorkgroup)) {
                completedProfile.current = null;
            }
            const profileCreated = !!completedProfile.current;
            const checkOwnership = status.hasAuth && status.registrationFlowAllowed;
            const needsProfile = !!status.email && checkOwnership && !status.hasWorkgroup && !profileCreated;
            setAccount(previous => {
                const retained = !needsProfile && matchesStatus(previous.access, status) ? previous.access : null;
                const verified = status.email && status.access;
                let access = verified ? {...retained, ...status.access, user: status.email, hasAuth: status.hasAuth} : retained;
                // A full-identity status from an older server can still rule out ownership.
                if (access && status.email && !status.hasWorkgroup) {
                    const namespaces = status.hasAuth ? access.namespaces.filter(ns => ns.role !== 'owner') : [];
                    access = {...access, namespaces};
                }
                // A short-login check cannot resolve registration until env-info
                // returns. Keep the current form mounted during that check.
                const awaitingSetup = !status.email && retained && previous.workgroup?.needsProfile;
                return {workgroup: {...status, needsProfile: needsProfile || !!awaitingSetup, profileCreated}, access,
                    verifying: !!access && !verified};
            });
            if (needsProfile) {
                setRestoring(false);
                return;
            }
            const environment = {...await api('workgroup/env-info', signal), hasAuth: status.hasAuth};
            if (signal.aborted) return;
            // A login can change between the two requests. Discard the first
            // identity's document and check the second login's registration.
            if (!matchesStatus(environment, status)) {
                completedProfile.current = null;
                setAccount({workgroup: null, access: null});
                if (rechecking) throw new Error('Account changed while loading the dashboard');
                return loadSession(true);
            }
            const ownsProfile = environment.namespaces.some(ns => ns.role === 'owner');
            const profileVisible = status.hasAuth ? ownsProfile : environment.namespaces.length > 0;
            if (completedProfile.current?.user !== environment.user || profileVisible) completedProfile.current = null;
            // With an older backend, use the memberships returned for the full
            // identity instead of a registration decision tied to a short login.
            const stillCompleting = !!completedProfile.current;
            const needsSetup = !status.email && checkOwnership && !stillCompleting && !ownsProfile;
            setAccount(previous => ({workgroup: {...previous.workgroup, needsProfile: needsSetup, profileCreated: stillCompleting},
                access: environment}));
            // The last owner role may disappear between these two reads. Show
            // the latest memberships while confirming the registration decision.
            if (!rechecking && status.email && checkOwnership && status.hasWorkgroup && !ownsProfile) {
                return loadSession(true);
            }
            setRestoring(false);
        }
        loadSession().catch(error => {
            if (!signal.aborted) setErrors(existing => [...existing, error.message]);
        });
        function onPageHide(event) {
            if (!event.persisted) return;
            controller.abort();
            // Hide the document before the browser captures it for Back.
            flushSync(() => setRestoring(true));
        }
        function onPageShow(event) {
            if (!event.persisted) return;
            setErrors([]);
            setRevision(value => value + 1);
        }
        window.addEventListener('pagehide', onPageHide);
        window.addEventListener('pageshow', onPageShow);
        return () => {
            controller.abort();
            window.removeEventListener('pagehide', onPageHide);
            window.removeEventListener('pageshow', onPageShow);
        };
    }, [revision]);

    useEffect(() => {
        const controller = new AbortController();
        const {signal} = controller;
        function receive(request, setter, onError) {
            request.then(result => { if (!signal.aborted) setter(result); })
                .catch(error => {
                    if (signal.aborted) return;
                    onError?.();
                    setErrors(existing => [...existing, error.message]);
                });
        }
        receive(api('dashboard-links', signal), result => setLinks(current => ({
            menuLinks: normalizeLinks(result?.menuLinks, true, current.menuLinks),
            externalLinks: normalizeLinks(result?.externalLinks),
            quickLinks: normalizeLinks(result?.quickLinks),
            documentationItems: normalizeLinks(result?.documentationItems),
        })), () => setLinks(current => current === PENDING_LINKS ? UNAVAILABLE_LINKS : current));
        receive(api('metrics', signal), setMetrics);
        return () => controller.abort();
    }, [revision]);

    function reload() {
        setAccount(previous => previous.access && !previous.workgroup.access ? {...previous, verifying: true} : previous);
        setErrors([]);
        setRevision(value => value + 1);
    }
    function profileCreated() {
        // Keep the completed form dismissed while the environment catches up.
        completedProfile.current = {user: workgroup.email || session.user, hasAuth: workgroup.hasAuth};
        setAccount(previous => ({...previous, access: null,
            workgroup: {...previous.workgroup, hasWorkgroup: true, needsProfile: false, profileCreated: true}}));
        reload();
    }
    const registration = workgroup?.needsProfile || (session && !workgroup.profileCreated &&
        !session.hasAuth && !session.namespaces.length);
    return {session, workgroup, access, restoring, verifying: restoring || !!verifying, registration, profileCreated, links, metrics, errors, reload};
}

function Icon({name}) {
    return <iron-icon icon={name} aria-hidden="true"/>;
}

function MenuItem({item, namespace, active}) {
    return <a href={dashboardHref(item.link, namespace, true)}
        aria-current={active === item ? 'page' : undefined}>
        {item.icon && <Icon name={item.icon}/>}<span>{item.text}</span>
    </a>;
}

function Sidebar({links, namespace, active, home, contributors, session, drawer, closeDrawer, sidebarRef}) {
    return <aside className="cd-sidebar" id="dashboard-navigation" ref={sidebarRef}
        role={drawer ? 'dialog' : undefined} aria-modal={drawer || undefined} aria-label="Dashboard navigation">
        {drawer && <button type="button" className="cd-close" aria-label="Close navigation" onClick={closeDrawer}>
            <Icon name="close"/></button>}
        <a className="cd-brand" href={dashboardHref('/', namespace)}>
            <img alt="" width="28" height="28" src={'data:image/svg+xml,' + encodeURIComponent(brand)}/>
            Kubeflow
        </a>
        <nav aria-label="Main navigation">
            <a href={dashboardHref('/', namespace)} aria-current={home ? 'page' : undefined}>
                <Icon name="home"/>Home
            </a>
            {(links.menuLinks || EMPTY).map(item => item.type === 'section'
                ? <details key={item.key} open={item.items.includes(active)}>
                    <summary><Icon name={item.icon}/>{item.text}</summary>
                    {item.items.map(child =>
                        <MenuItem key={child.key} item={child} namespace={namespace} active={active}/>)}
                </details>
                : <MenuItem key={item.key} item={item} namespace={namespace} active={active}/>)}
            {(links.externalLinks || EMPTY).map(item => item.iframe
                ? <MenuItem key={item.key} item={item} namespace={namespace} active={active}/>
                : <a key={item.key} href={item.link.replaceAll('{ns}', namespace)}
                    target="_blank" rel="noopener noreferrer"><Icon name={item.icon}/>
                    {item.text}<Icon name="launch"/></a>)}
            {session?.hasAuth && <><hr/><a href={dashboardHref('/manage-users', namespace)}
                aria-current={contributors ? 'page' : undefined}>
                <Icon name="kubeflow:account-group"/>Manage Contributors</a></>}
            <hr/>
            <a href="https://github.com/kubeflow/kubeflow" target="_blank" rel="noreferrer">
                GitHub <Icon name="launch"/></a>
            <a href="https://www.kubeflow.org/docs/about/kubeflow/" target="_blank" rel="noreferrer">
                Documentation <Icon name="launch"/></a>
        </nav>
        <footer>build version - {session?.platform?.kubeflowVersion && session.platform.kubeflowVersion !== 'unknown'
            ? session.platform.kubeflowVersion : BUILD_VERSION}</footer>
    </aside>;
}

function rememberedNamespace(user) {
    try { return localStorage.getItem('/centraldashboard/selectedNamespace/' + (user ? '.' + user : '')); }
    catch { return ''; }
}

// Home, the default menu and built-in applications open these routes.
function isBuiltInPage(frame, app) {
    if (frame.search) return false;
    const path = frame.pathname.replace(/\/$/, '');
    if (path !== '/' + app) return !frame.hash && APP_PAGES.some(pattern => pattern.test(path));
    if (!frame.hash) return true;
    if (app !== 'pipeline') return false;
    const fragment = frame.hash.slice(1);
    if (fragment.includes('#')) return false;
    const [view] = fragment.split('?', 1);
    const viewPath = view.replace(/\/$/, '') || '/';
    const route = PIPELINE_VIEWS.find(([pattern]) => pattern.test(viewPath));
    if (!route) return false;
    const query = new URLSearchParams(fragment.slice(view.length));
    return [...query.keys()].every(key => route[1].includes(key));
}

// Resolve a resource bookmark before consulting the saved namespace.
function resourceRoute(route, resource, memberships) {
    const requested = route.searchParams.get('ns');
    if (!memberships.some(item => item.namespace === resource.namespace)) {
        return new URL(dashboardHref(resource.list, requested, true), route);
    }
    if (requested === resource.namespace) return route;
    return setDashboardNamespace(new URL(route), resource.namespace);
}

// Some browsers expose a 204 iframe navigation in Resource Timing even
// when cookies are blocked. Establish that capability on an empty frame
// before starting a navigation that could prompt an actual editor.
function canObserveFrameResponse(endpoint, nonce, signal) {
    if (!window.PerformanceObserver) return Promise.resolve(false);
    return new Promise(resolve => {
        const test = new URL(endpoint);
        test.searchParams.set('check', nonce);
        const frame = document.createElement('iframe');
        frame.hidden = true;
        function stop(observed) {
            clearTimeout(timeout);
            observer.disconnect();
            frame.remove();
            signal.removeEventListener('abort', cancel);
            resolve(observed);
        }
        const cancel = () => stop(false);
        const observer = new PerformanceObserver(list => {
            if (list.getEntries().some(entry => entry.name === test.href &&
                entry.initiatorType === 'iframe' && entry.responseStatus === 204)) stop(true);
        });
        const timeout = setTimeout(cancel, 1500);
        signal.addEventListener('abort', cancel, {once: true});
        observer.observe({type: 'resource'});
        frame.src = test.href;
        document.body.append(frame);
    });
}

// A 204 navigation runs the app's native beforeunload check and keeps its
// Document on both Stay and Leave. Its same-document history can therefore
// be traversed without fetching a notebook service the user is leaving.
function switchApplication(iframe, target, predecessor, controller) {
    const doc = iframe.contentDocument;
    const source = location.href;
    const originalHref = doc.URL;
    const {signal} = controller;
    const current = () => !signal.aborted && iframe.isConnected;
    const active = () => current() && location.href === source && iframe.contentDocument === doc && doc.URL === originalHref;
    const pages = [source];
    for (let step = predecessor; step && !step.evicted; step = step.ancestor) pages.push(step.href);
    pages.reverse();

    function finish(restoreHistory, retiredDocument) {
        if (!current()) return;
        controller.abort();
        if (retiredDocument) {
            retiredDocument.open();
            retiredDocument.close();
        }
        if (restoreHistory) {
            const id = historyId();
            history.replaceState({...history.state, dashboardReopen: pages[0]}, '', pages[0]);
            for (let index = 1; index < pages.length; index++) {
                const last = index === pages.length - 1;
                const state = {dashboardEntry: last ? id : historyId(),
                    dashboardIndex: currentDashboardEntry().index + 1, dashboardReopen: pages[index]};
                if (last) state.dashboardNextApp = id;
                history.pushState(state, '', pages[index]);
            }
            try { sessionStorage.setItem(PENDING_APP, JSON.stringify({id, href: target.href})); }
            catch { /* Storage can be disabled in embedded deployments. */ }
        }
        location.assign(target.href);
    }
    function rewind(onTraversal, extraEntries = 0) {
        const fallback = setTimeout(() => onTraversal(false), 1500);
        signal.addEventListener('abort', () => clearTimeout(fallback), {once: true});
        history.go(1 - pages.length - extraEntries);
    }
    function rewindExitedFrame(extraEntries = 0) {
        function done(restored) {
            if (iframe.contentDocument) confirmedDocuments.add(iframe.contentDocument);
            finish(restored);
        }
        iframe.addEventListener('load', () => done(true), {capture: true, once: true, signal});
        rewind(done, extraEntries);
    }
    function withoutReceipt() {
        if (!active()) return;
        // Older servers and browsers with blocked cookies still use the
        // native confirmation. The app opens even if its predecessor is down.
        iframe.addEventListener('load', () => {
            if (current() && iframe.contentDocument?.URL === 'about:blank' && location.href === source) rewindExitedFrame();
        }, {once: true, signal});
        iframe.contentWindow.location.replace('about:blank');
    }
    const retry = unresolvedSwitches.get(doc) === target.href;
    unresolvedSwitches.delete(doc);
    if (retry) return withoutReceipt();

    const nonce = crypto.getRandomValues(new Uint32Array(4)).join('-');
    const receipt = 'dashboard-frame-confirm-' + nonce;
    const cookiePath = '; Path=/_/; SameSite=Strict';
    const clearReceipt = () => { document.cookie = receipt + '=; Max-Age=0' + cookiePath; };
    let cookiesAvailable = false;
    try {
        // Check access in this document before prompting the editor.
        document.cookie = receipt + '=pending; Max-Age=60' + cookiePath;
        cookiesAvailable = document.cookie.split('; ').includes(receipt + '=pending');
        clearReceipt();
    } catch { /* Third-party cookies can be disabled. */ }
    function leave() {
        if (!active() || confirmedDocuments.has(doc)) return;
        if (cookiesAvailable) clearReceipt();
        unresolvedSwitches.delete(doc);
        confirmedDocuments.add(doc);
        let retired = false;
        signal.addEventListener('abort', () => {
            if (!retired) confirmedDocuments.delete(doc);
        }, {once: true});
        function done(restored) {
            if (!current() || iframe.contentDocument !== doc) return;
            // The original document was allowed to leave. Dispose of it before
            // the top-level navigation so its form is not prompted twice.
            retired = true;
            finish(restored, doc);
        }
        doc.defaultView.addEventListener('popstate', () => done(true), {once: true, capture: true, signal});
        // An old entry may have been evicted by the browser.
        rewind(done);
    }
    const endpoint = new URL(FRAME_CONFIRM_PATH, location.origin);
    const health = new AbortController();
    const timeout = setTimeout(() => health.abort(), 3000);
    signal.addEventListener('abort', () => health.abort(), {once: true});
    fetch(endpoint, {method: 'HEAD', cache: 'no-store', signal: health.signal}).then(async response => {
        if (!active()) return;
        if (response.status !== 204) return withoutReceipt();
        if (!cookiesAvailable && !await canObserveFrameResponse(endpoint, nonce, signal)) return withoutReceipt();
        if (!active()) return;
        endpoint.searchParams.set('id', nonce);
        if (!cookiesAvailable) {
            const observer = new PerformanceObserver(list => {
                if (list.getEntries().some(entry => entry.name === endpoint.href &&
                    entry.initiatorType === 'iframe' && entry.responseStatus === 204)) leave();
            });
            signal.addEventListener('abort', () => observer.disconnect(), {once: true});
            observer.observe({type: 'resource'});
        } else if (window.cookieStore) {
            cookieStore.addEventListener('change', event => {
                if (event.changed.some(cookie => cookie.name === receipt && cookie.value === '1')) leave();
            }, {signal});
        } else {
            // The cookie change event requires a secure context. Bound the
            // remaining observer to one attempt even when the user chose Stay.
            let checks = 0;
            const timer = setInterval(() => {
                if (document.cookie.split('; ').includes(receipt + '=1')) {
                    clearInterval(timer);
                    leave();
                } else if (!active() || ++checks >= 300) {
                    controller.abort();
                }
            }, 100);
            signal.addEventListener('abort', () => clearInterval(timer), {once: true});
        }
        // Staying leaves this document and its form alive. If it later
        // navigates on its own, that departure belongs to the app.
        let attempted = false;
        doc.defaultView.addEventListener('beforeunload', () => {
            if (attempted) controller.abort();
            attempted = true;
        }, {signal});
        // A proxy can return an error document or redirect to sign-in. The
        // form already exited. Retire that response before route observers
        // run so it never becomes a dashboard history entry.
        iframe.addEventListener('load', () => {
            const replacement = iframe.contentDocument;
            if (!current() || replacement === doc) return;
            if (replacement) confirmedDocuments.add(replacement);
            // The src navigation used for Resource Timing only adds a child
            // entry if the server commits a response document instead of 204.
            rewindExitedFrame(cookiesAvailable ? 0 : 1);
        }, {once: true, capture: true, signal});
        // Silence can mean the user chose Stay. Never leave the document on
        // a timer. A new click can use native navigation if no receipt arrived.
        const retryTimer = setTimeout(() => {
            if (active()) unresolvedSwitches.set(doc, target.href);
        }, 5000);
        signal.addEventListener('abort', () => clearTimeout(retryTimer), {once: true});
        if (cookiesAvailable) iframe.contentWindow.location.replace(endpoint.href);
        else iframe.src = endpoint.href;
    }).catch(withoutReceipt).finally(() => clearTimeout(timeout));
}

// Observe both a new child document and same-document SPA navigation.
function observeFrameHistory(iframe, onNavigate, onHistoryEntry, documents) {
    let stopObserving;
    let previousDocument;
    let entryId;
    let opaqueSource;
    let forward = [];
    let sequence = 0;
    const slots = new Map();
    const scopes = new Map();
    function discardSlot(key, position) {
        scopes.delete(key);
        scopes.delete(position);
        slots.delete(key);
    }
    function pruneInventory() {
        const entries = iframe.contentDocument?.defaultView?.navigation?.entries();
        if (entries?.length !== history.length) return;
        // Each readable child entry occupies a distinct joint history step.
        // Accounting for all steps also rules out a hidden cross-origin stop.
        const reachable = new Set(entries.map(entry => entry.id));
        for (const key of scopes.keys()) if (key !== undefined && !reachable.has(key)) scopes.delete(key);
        for (const key of slots.keys()) if (!reachable.has(key)) slots.delete(key);
    }
    frameHistories.set(iframe, {scopes, observeDocument: onLoad});

    function syncEntries(doc, leftDocument, changeType) {
        const navigation = doc?.defaultView?.navigation;
        const current = navigation?.currentEntry;
        const id = current?.id;
        if (!leftDocument && id === entryId) return;
        if (previousDocument !== undefined) onHistoryEntry(previousDocument, leftDocument, entryId ?? opaqueSource, scopes);
        const previous = slots.get(entryId);
        const type = leftDocument ? navigation?.activation?.navigationType : changeType;
        const linked = previous && (!leftDocument || navigation?.activation?.from?.id === entryId);
        let slot;
        if (linked && type === 'replace' && id !== entryId) {
            scopes.delete(entryId);
            slots.delete(entryId);
            slot = previous;
        } else if (linked && type === 'push') {
            // A push discards the forward branch, even across an opaque page.
            // Any entry created by a push after we first saw this surviving
            // slot must be ahead of it. A traversal alone proves no deletion.
            for (const [key, position] of slots) {
                if (!forward.includes(key) && position.pushed <= previous.seen) continue;
                discardSlot(key, position);
            }
        }
        if (id && !slots.has(id)) {
            const seen = ++sequence;
            slots.set(id, slot || {seen, pushed: type === 'push' ? seen : 0});
        }
        // An opaque page can inherit access when it opens from a readable
        // slot. Replacing that slot can leave the opaque page reachable.
        if (!doc && previous) opaqueSource = previous;
        else if (doc) opaqueSource = undefined;
        forward = current ? navigation.entries().slice(current.index + 1).map(entry => entry.id) : [];
        entryId = id;
        pruneInventory();
    }

    function onLoad() {
        const doc = iframe.contentDocument;
        if (doc && doc === previousDocument) return false;
        stopObserving?.();
        stopObserving = undefined;
        syncEntries(doc, true);
        previousDocument = doc?.URL === 'about:blank' ? undefined : doc;
        if (doc?.location.origin !== location.origin) return;
        const navigation = doc.defaultView.navigation;
        // An active Document exposes entries for its same-origin predecessors.
        // Watch its oldest entry for eviction even if other frames consume
        // some joint history steps. A restored Document can expose a different
        // same-origin segment, so end each watch on pagehide.
        let firstEntry;
        let entryWatch;
        function watchOldest() {
            const first = navigation?.entries()[0];
            if (!first || (first === firstEntry && !entryWatch.signal.aborted)) return;
            firstEntry = first;
            if (!entryWatch || entryWatch.signal.aborted) {
                const controller = entryWatch = new AbortController();
                doc.defaultView.addEventListener('pagehide', () => controller.abort(), {once: true, signal: controller.signal});
            }
            const id = first.id;
            first.addEventListener('dispose', () => {
                if (iframe.contentDocument !== doc) return;
                scopes.delete(id);
                const evicted = slots.get(id);
                // A linked replacement or branch already removed that ID.
                // Evicting a pushed stop also evicts every stop known to
                // precede its creation, even across an opaque page.
                if (evicted) {
                    for (const [key, position] of slots) {
                        if (position.seen < evicted.pushed) discardSlot(key, position);
                    }
                    if (!scopes.has(evicted)) slots.delete(id);
                }
                pruneInventory();
            }, {once: true, signal: entryWatch.signal});
        }
        const predecessors = appPredecessors.get(doc)?.entries || new Map();
        let href;
        let lastEntry;
        function rememberPush(previous, ancestor) {
            if (!navigation?.currentEntry) onHistoryEntry(doc, false, undefined, scopes);
            lastEntry = childEntry(doc);
            recordFramePush(predecessors, lastEntry, previous, ancestor, history.length);
        }
        const childHistory = doc.defaultView.history;
        function observeMethod(name, onCommit) {
            let original;
            const inherited = !Object.hasOwn(childHistory, name);
            function observed(...args) {
                const previous = location.href;
                const ancestor = predecessors.get(childEntry(doc));
                const result = original.apply(this, args);
                if (iframe.contentDocument === doc) {
                    // Older browsers identify a native anchor by URL. A router
                    // can reuse it for a different entry via the History API.
                    if (!navigation) documents.get(doc)?.redirect?.forget(doc.URL);
                    onCommit(previous, ancestor);
                }
                return result;
            }
            try {
                original = childHistory[name];
                if (typeof original !== 'function' || !Reflect.set(childHistory, name, observed) ||
                    childHistory[name] !== observed) return;
            } catch { return; } // A child can protect its History object.
            return () => {
                try {
                    if (childHistory[name] !== observed) return;
                    if (inherited) Reflect.deleteProperty(childHistory, name);
                    else Reflect.set(childHistory, name, original);
                } catch { /* The app can also protect its History object after startup. */ }
            };
        }
        // A push can replace a forward branch without increasing history
        // length. A replace can publish a new state without changing the URL.
        let stopPush;
        let length = history.length;
        function onChange(event) {
            // A child-only history traversal never emits popstate on the shell.
            const traversed = event?.navigationType === 'traverse' || event?.type === 'popstate' ||
                event?.type === 'back_forward';
            if (iframe.contentDocument !== doc) return;
            syncEntries(doc, false, event?.navigationType);
            watchOldest();
            const entry = childEntry(doc);
            if (doc.location.href === href && entry === lastEntry && !traversed) return;
            if (event?.navigationType === 'push' || (event?.type === 'hashchange' && href) ||
                (!stopPush && !traversed && href && history.length > length)) {
                rememberPush(location.href, predecessors.get(lastEntry));
            } else if (href && !traversed && predecessors.has(lastEntry) && !predecessors.has(entry)) {
                // A SPA can normalize the just-pushed address with replaceState.
                // It is still the same history stop with the same predecessor.
                predecessors.set(entry, predecessors.get(lastEntry));
                predecessors.delete(lastEntry);
            }
            lastEntry = entry;
            length = history.length;
            href = doc.location.href;
            onNavigate(href.slice(location.origin.length), traversed);
        }
        stopPush = observeMethod('pushState', rememberPush);
        const stopReplace = observeMethod('replaceState', () => onChange({navigationType: 'replace'}));
        appPredecessors.set(doc, {
            entries: predecessors,
            current() {
                // A shell click can follow a silent SPA replacement before
                // the fallback observer has polled its new state or URL.
                onChange();
                return predecessors.get(lastEntry);
            },
        });
        onChange(doc.defaultView.performance.getEntriesByType('navigation')[0]);
        if (navigation) {
            navigation.addEventListener('currententrychange', onChange);
            stopObserving = () => navigation.removeEventListener('currententrychange', onChange);
        } else {
            const child = doc.defaultView;
            // After a redirect, this WindowProxy can point to another origin.
            const listeners = new AbortController();
            const options = {signal: listeners.signal};
            doc.addEventListener('click', onChange, options);
            child.addEventListener('hashchange', onChange, options);
            child.addEventListener('popstate', onChange, options);
            const timer = window.setInterval(onChange, 200);
            stopObserving = () => {
                window.clearInterval(timer);
                listeners.abort();
            };
        }
        const stopListening = stopObserving;
        stopObserving = () => {
            entryWatch?.abort();
            stopListening();
            stopPush?.();
            stopReplace?.();
        };
        return true;
    }
    iframe.addEventListener('load', onLoad);
    onLoad();
    return () => {
        iframe.removeEventListener('load', onLoad);
        frameHistories.delete(iframe);
        stopObserving?.();
    };
}

// A toolbar selection alone does not scope a custom app. Use a delivered
// selection or a namespace bound by the application's route.
function frameScope(state, doc, record) {
    if (record?.namespace) return record.namespace;
    if (record?.routeNamespace) return record.routeNamespace;
    const redirect = record?.redirect?.scope();
    if (redirect) return redirect;
    if (!doc || doc.URL === state.href) return state.routeNamespace;
    return undefined;
}

function frameAccessChange(previous, next, doc, record, revoked, historyScopes) {
    if (previous.isClusterAdmin && !next.isClusterAdmin) return 'reload';
    if (previous.namespace && previous.namespace !== next.namespace && (revoked || !next.namespace)) return 'reload';
    if (previous.namespaces === next.namespaces) return;
    const remaining = effectiveBindings(next.namespaces);
    const reduced = previous.namespaces.filter(member => reducedBinding(member, remaining));
    if (!reduced.length) return;
    const scope = frameScope(previous, doc, record);
    // A connected live list can apply a removal by message. A cached list or
    // a role downgrade needs a new document before the workspace is revealed.
    const canNarrow = !previous.restoring && !next.restoring && next.namespace === ALL_NAMESPACES &&
        doc && record?.namespace === ALL_NAMESPACES && setDashboardNamespace(new URL(doc.URL)).href === next.href;
    const historical = Array.from(historyScopes?.values() || []);
    if (reduced.some(member => historical.some(names => names.has(member.namespace)) || !scope || scope === member.namespace ||
        (scope === ALL_NAMESPACES && (!canNarrow || remaining.has(member.namespace))))) return 'reload';
    if (!record?.namespace && !record?.routeNamespace && record?.redirect?.atAnchor()) return 'checkResponses';
}

function FramedApplication({src, namespace, routeNamespace, retainedNamespace, namespaces, isClusterAdmin,
    deferStart, verifying, restoring, onTraverse}) {
    const [reopened, setReopened] = useState(0);
    useLayoutEffect(() => {
        let leftByBack = false;
        let forwardEntry;
        function onSwap({activation}) {
            // pageswap runs only after the browser confirms the departure.
            // WebKit can expose the destination URL and key with index -1.
            if (!activation?.entry) return;
            const {entry, from, navigationType} = activation;
            if (navigationType === 'push') forwardEntry = {key: entry.key, url: entry.url};
            const knownForward = forwardEntry && (entry.url === forwardEntry.url || (entry.key && entry.key === forwardEntry.key));
            const previous = document.referrer && document.referrer !== location.origin + '/' ? document.referrer : null;
            leftByBack = navigationType === 'traverse' && (entry.index >= 0 && from?.index >= 0 ?
                entry.index < from.index : !knownForward && (!previous || entry.url?.split('#')[0] === previous));
        }
        function onShow(event) {
            let reopenEditor = leftByBack;
            leftByBack = false;
            if (event?.persisted && history.state?.dashboardReopen === location.href) {
                window.dispatchEvent(new Event(ROUTE_EVENT));
                const actual = frame.current?.contentDocument?.URL;
                const expected = embeddedUrl(new URL(location.href))?.href;
                if (actual && actual !== expected) setReopened(count => count + 1);
            }
            try {
                // Returning to the previous dashboard confirms the editor was
                // left. A later Forward must reopen that editor, even from cache.
                if (history.state?.dashboardNextApp) sessionStorage.setItem(RETIRED_EDITOR + '/' + history.state.dashboardNextApp, '1');
                const id = history.state?.dashboardLaunchedApp;
                if (id && sessionStorage.getItem(RETIRED_EDITOR + '/' + id)) {
                    sessionStorage.removeItem(RETIRED_EDITOR + '/' + id);
                    reopenEditor = true;
                }
            } catch { /* Storage can be disabled in embedded deployments. */ }
            if (reopenEditor && event?.persisted && frame.current?.contentDocument === null) setReopened(count => count + 1);
        }
        try {
            const launch = JSON.parse(sessionStorage.getItem(PENDING_APP));
            if (launch?.href === location.href) {
                sessionStorage.removeItem(PENDING_APP);
                history.replaceState({...history.state, dashboardLaunchedApp: launch.id}, '');
            }
        } catch { /* Storage can be disabled in embedded deployments. */ }
        onShow();
        window.addEventListener('pageswap', onSwap);
        window.addEventListener('pageshow', onShow);
        return () => {
            window.removeEventListener('pageswap', onSwap);
            window.removeEventListener('pageshow', onShow);
        };
    }, []);
    const href = src?.href || 'about:blank';
    const frame = useRef(null);
    const [documents] = useState(() => new WeakMap());
    const [documentState, setDocumentState] = useState(() => ({
        href: !src || deferStart ? null : href, namespace, namespaces, key: 0,
        isClusterAdmin, restoring, routeNamespace,
    }));
    const cut = documentState.accessCut;
    useLayoutEffect(() => {
        if (cut) cut.redirect.checkResponses(cut.at, () => {
            if (frame.current === cut.iframe) setReopened(count => count + 1);
        });
    }, [cut]);
    // A missing selection can defer a new document. An already-open unscoped
    // document keeps its form state while the menu or memberships recover.
    if ((!src || deferStart) && documentState.href === null) return null;
    // During a menu outage the child can keep a tenant it already received
    // while the outer URL and current memberships still confirm that tenant.
    const lastTenant = documentState.namespace;
    const revoked = lastTenant && lastTenant !== ALL_NAMESPACES &&
        !namespaces.some(membership => membership.namespace === lastTenant);
    const tenant = !src ? (revoked ? undefined : lastTenant) : namespace ??
        (lastTenant === retainedNamespace ? retainedNamespace : undefined);
    if (documentState.href !== href || lastTenant !== tenant || documentState.namespaces !== namespaces ||
        documentState.isClusterAdmin !== isClusterAdmin || documentState.restoring !== restoring ||
        documentState.routeNamespace !== routeNamespace) {
        // A revoked tenant's draft must be cleared before its replacement
        // receives a namespace, even when both use the same URL.
        const doc = frame.current?.contentDocument;
        const record = documents.get(doc || frame.current);
        const next = {href, namespace: tenant, routeNamespace, namespaces, isClusterAdmin, restoring};
        const change = frameAccessChange(documentState, next, doc, record, revoked, frameHistories.get(frame.current)?.scopes);
        const accessCut = change === 'checkResponses' ?
            {redirect: record.redirect, iframe: frame.current, at: doc.defaultView.performance.now()} : undefined;
        setDocumentState({...next, accessCut, key: change === 'reload' ? documentState.key + 1 : documentState.key});
    }
    // Keep the document and its browser history if the app is already at the
    // requested URL. A shell-initiated switch still replaces the old tenant.
    const recordNavigation = page => {
        const resource = namespacedResource(new URL(page).pathname);
        const denied = resource && !verifying && !namespaces.some(member => member.namespace === resource.namespace);
        setDocumentState(current => {
            // When the parent already displays the collection, canonicalizing a
            // revoked child detail to the same URL cannot trigger another load.
            if (denied) return {...current, href: page, key: current.key + 1};
            return current.href === page ? current : {...current, href: page};
        });
    };
    const recordHistoryScope = (doc, leftDocument, entryId, scopes) => {
        const iframe = frame.current;
        const scope = frameScope(documentState, doc, documents.get(doc || iframe));
        if (leftDocument) {
            // A cross-origin editor can inherit the scope of the app that opened it.
            // A direct redirect from about:blank has only the requested URL as evidence.
            if (iframe.contentDocument === null) documents.set(iframe, {routeNamespace: scope});
            else documents.delete(iframe);
        } else if (scope === ALL_NAMESPACES && documents.get(doc)?.namespace === ALL_NAMESPACES) {
            // History within the same connected list receives its live namespace update.
            return;
        }
        // Entries with neither an ID nor a readable source retain their evidence.
        const names = scopes.get(entryId) || new Set();
        if (scope && scope !== ALL_NAMESPACES) names.add(scope);
        else for (const member of documentState.namespaces) names.add(member.namespace);
        scopes.set(entryId, names);
    };
    return <FrameDocument key={documentState.key + ':' + reopened} frame={frame} documents={documents}
        href={href} namespace={src ? tenant : undefined} routeNamespace={routeNamespace} namespaces={namespaces}
        verifying={verifying} recordNavigation={recordNavigation} onHistoryEntry={recordHistoryScope} onTraverse={onTraverse}/>;
}

function childEntry(doc) {
    // Child keys can survive a replace, and Angular IDs restart in a new
    // document. The dashboard owns its entry ID and leaves the app's state intact.
    const id = doc.defaultView.history.state?.navigationId;
    const entry = doc.defaultView.navigation?.currentEntry?.key ?? (Number.isInteger(id) ? id : '');
    return [history.state?.dashboardEntry, entry, doc.location.href].join('|');
}

function markFrameEntry(contextId) {
    if (history.state?.dashboardFrame !== contextId) {
        history.replaceState({...history.state, dashboardFrame: contextId}, '');
    }
}

// A native Back/Forward can move the dashboard and its iframe independently.
// When a form requests confirmation, keep its history entry and draft visible
// until the browser has actually unloaded it.
function traverseFrame(iframe, source, contextId, targetHref, listeners = new AbortController()) {
    const destination = currentDashboardEntry();
    const hasFrameEntry = history.state?.dashboardFrame === contextId && history.state?.dashboardReopen !== location.href;
    const oldDocument = iframe.contentDocument;
    if (targetHref !== 'about:blank') {
        iframe.addEventListener('load', () => {
            if (location.href === destination.href && iframe.contentDocument?.URL === 'about:blank') {
                iframe.contentWindow.location.replace(targetHref);
            }
        }, {once: true});
    }
    let unloadedOnRestore = false;
    function reopen(entry) {
        if (!oldDocument && entry.index < source.index) {
            // A child that already unloaded when the source was restored can
            // traverse back normally. After a delayed unload the joint history
            // may already be at the destination. Replace it to preserve Forward.
            if (!window.navigation && unloadedOnRestore) history.go(entry.index - source.index);
            else location.replace(entry.href);
        } else navigate(entry.href);
    }
    function returnTo(entry, confirmed = false) {
        if (window.navigation && entry.key) {
            const traversal = window.navigation.traverseTo(entry.key);
            traversal.committed.catch(error => {
                // A child traversal can remove a forward entry. Reopen its
                // destination only after the original form has really unloaded.
                if (confirmed && error.name === 'InvalidStateError' && location.href === source.href) reopen(entry);
            });
            traversal.finished.catch(() => {});
        } else if (confirmed && hasFrameEntry && (targetHref !== 'about:blank' || entry.index > source.index)) {
            // Without entry keys, a cross-app unload can move the joint history
            // cursor independently. Use the confirmed link instead of overshooting.
            reopen(entry);
        } else {
            const offset = entry.index - (history.state?.dashboardIndex || 0);
            if (offset) history.go(offset);
            else navigate(entry.href);
        }
    }
    function guard() {
        let unloaded = false;
        let restored = false;
        function finish() {
            // The iframe can load before or after the parent returns to
            // its original entry. Leave completes only when both have happened.
            const doc = iframe.contentDocument;
            if (oldDocument ? doc !== oldDocument : doc?.URL === 'about:blank' || doc?.URL === targetHref) unloaded = true;
            if (unloaded && restored && iframe.isConnected && location.href === source.href) {
                // The redirected document has left. Revisiting this entry must
                // reopen its app if the browser only restores the parent URL.
                if (!oldDocument) history.replaceState({...history.state, dashboardFrame: null}, '');
                listeners.abort();
                returnTo(destination, true);
            }
        }
        iframe.addEventListener('load', finish, {once: true, signal: listeners.signal});
        window.addEventListener('popstate', () => {
            const doc = iframe.contentDocument;
            unloadedOnRestore = !oldDocument && (doc?.URL === 'about:blank' || doc?.URL === targetHref);
            restored = true;
            if (!oldDocument && !hasFrameEntry && location.href === source.href) iframe.contentWindow.location.replace(targetHref);
            else finish();
        }, {once: true, signal: listeners.signal});
        // A subsequent attempt after Stay can choose another destination.
        oldDocument?.defaultView.addEventListener('beforeunload', () => listeners.abort(), {once: true});
        returnTo(source);
    }
    // A redirected app can request confirmation on another origin. Restore
    // the visible entry first because only its eventual load is observable.
    if (!oldDocument) {
        guard();
        return;
    }
    oldDocument.defaultView.addEventListener('beforeunload', event => {
        if (event.defaultPrevented || event.returnValue) guard();
    }, {once: true});
    // The browser restores a previously committed child document itself.
    if (!hasFrameEntry) iframe.contentWindow.location.replace(targetHref);
}

// A redirected editor keeps its launch scope across a browser jump to a
// target in the same document. An app can also use fragments for its router.
function scopedRedirect(doc, namespace) {
    const href = setDashboardNamespace(new URL(doc.URL)).href;
    const navigation = doc.defaultView.navigation;
    const anchors = navigation ? new WeakMap() : new Map();
    const entry = () => navigation?.currentEntry || doc.URL;
    let revision = 0;
    let changes;
    let resources;
    let accessCut;
    let editor;
    let visible = null; // null identifies the original redirected URL.
    let click;
    function changed(records) {
        if (records.some(record => !editor?.contains(record.target))) revision++;
    }
    function received(entries) {
        if (!entries.length) return;
        revision++;
        // An in-flight request may still deliver data from the old grants
        // after the unchanged anchor view passed its access check.
        if (accessCut && entries.some(entry => entry.startTime <= accessCut.at)) {
            queueMicrotask(accessCut.retire);
            accessCut = undefined;
        }
    }
    function viewRevision() {
        if (changes) changed(changes.takeRecords());
        if (resources) received(resources.takeRecords());
        return revision;
    }
    const scope = () => visible === null || visible === viewRevision() ? namespace : undefined;
    doc.addEventListener('click', event => {
        click = undefined;
        if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !scope()) return;
        const link = event.composedPath().find(node => node instanceof doc.defaultView.HTMLAnchorElement);
        if (!link || link.hasAttribute('download') || (link.target && link.target !== '_self') ||
            !link.href.includes('#') || link.href.split('#')[0] !== doc.URL.split('#')[0]) return;
        let name;
        try { name = decodeURIComponent(link.hash.slice(1)); } catch { return; }
        if (name) {
            const target = doc.getElementById(name) ||
                Array.from(doc.getElementsByName(name)).find(node => node.localName === 'a');
            // A hidden :target panel can reveal a different view.
            if (target ? !target.getClientRects().length : name.toLowerCase() !== 'top') return;
        }
        // A native hashchange can also render an application view. Reuse
        // this evidence only while the contents of the document are unchanged.
        if (!changes) {
            // A component can render separately fetched data into a shadow
            // tree or a form value without a mutation on the document.
            const Observer = doc.defaultView.PerformanceObserver;
            if (!Observer?.supportedEntryTypes?.includes('resource')) return;
            resources = new Observer(list => received(list.getEntries()));
            resources.observe({entryTypes: ['resource']});
            changes = new MutationObserver(changed);
            changes.observe(doc, {subtree: true, childList: true, characterData: true, attributes: true});
            // A controlled input can reflect typing into its DOM. Only the
            // edit to the control itself belongs to the user's input event.
            doc.addEventListener('beforeinput', input => {
                const field = input.target;
                if (!input.isTrusted || !(field.matches?.('input, textarea') || field.isContentEditable)) return;
                viewRevision();
                editor = field;
                setTimeout(() => { viewRevision(); editor = undefined; }, 0);
            }, true);
        }
        click = {event, link, href: link.href, revision: viewRevision()};
    }, true);
    function commit() {
        if (click && !click.event.defaultPrevented && doc.URL === click.href) {
            anchors.set(entry(), click.revision);
        }
        click = undefined;
    }
    if (navigation) {
        navigation.addEventListener('navigate', event => {
            if (!event.hashChange || event.navigationType === 'traverse' || event.sourceElement !== click?.link) click = undefined;
        });
        navigation.addEventListener('currententrychange', commit, true);
    } else {
        doc.defaultView.addEventListener('popstate', commit, true);
        doc.defaultView.addEventListener('hashchange', commit, true);
    }
    return {
        scope,
        atAnchor() { return visible != null; },
        checkResponses(at, retire) {
            accessCut = {at, retire};
            if (!scope()) retire();
        },
        show(url) { visible = url === href ? null : anchors.get(entry()); },
        forget(url) { anchors.delete(url); },
    };
}

function FrameDocument({frame, documents, routeNamespace, href, namespace, namespaces, verifying, recordNavigation, onHistoryEntry, onTraverse}) {
    const [selections] = useState(() => new Map());
    const [departing] = useState(() => new WeakSet());
    const lastTarget = useRef({});
    const pendingLaunch = useRef(null);
    const lastVisible = useRef(null);
    const externalTraversal = useRef(null);
    const [contextId] = useState(historyId);
    const recordLaunch = useEffectEvent(() => {
        const launch = pendingLaunch.current;
        const doc = frame.current.contentDocument;
        if (!launch || (doc && doc === launch.from)) return;
        pendingLaunch.current = null;
        // The original URL belongs to the request. The browser reports the
        // redirect count and final response URL on the resulting Document.
        const response = doc?.defaultView.performance.getEntriesByType('navigation')[0];
        if (launch.href !== href || !response?.redirectCount || response.type !== 'navigate') return;
        const final = new URL(response.name);
        if (final.origin !== location.origin || final.href.split('#')[0] !== doc.URL.split('#')[0]) return;
        const record = documents.get(doc) || {};
        record.redirect = scopedRedirect(doc, launch.namespace);
        record.routeNamespace = launch.namespace;
        documents.set(doc, record);
    });
    const rememberVisible = useEffectEvent(() => {
        const doc = frame.current?.contentDocument;
        if (doc?.location.origin === location.origin && location.pathname.startsWith('/_/') &&
            setDashboardNamespace(new URL(doc.URL)).href === href) {
            const record = documents.get(doc) || {};
            record.routeNamespace = routeNamespace;
            record.redirect?.show(href);
            documents.set(doc, record);
            lastVisible.current = currentDashboardEntry();
            markFrameEntry(contextId);
        }
    });
    useLayoutEffect(() => { rememberVisible(); });
    useLayoutEffect(() => {
        const iframe = frame.current;
        const markBlank = () => {
            recordLaunch();
            if (iframe.contentDocument?.URL === 'about:blank') markFrameEntry(contextId);
        };
        iframe.addEventListener('load', markBlank);
        return () => iframe.removeEventListener('load', markBlank);
    }, [contextId]);
    const syncPage = useEffectEvent((page, traversed) => {
        if (!location.pathname.startsWith('/_/')) return;
        recordLaunch();
        const doc = frame.current.contentDocument;
        if (confirmedDocuments.has(doc) || doc.location.pathname === FRAME_CONFIRM_PATH) return;
        const childHref = setDashboardNamespace(new URL(doc.location.href)).href;
        // The next app can load while the browser temporarily restores the
        // editor's parent entry. Keep that entry's original address for Back.
        const traversal = externalTraversal.current;
        if (traversal?.source === location.href && traversal.target === childHref) return;
        recordNavigation(childHref);
        if (traversed) onTraverse();
        const url = new URL('/_' + page, location.origin);
        // Child-only Back/Forward can revisit a list that was showing All
        // namespaces before its row opened a namespace-specific detail.
        const previous = traversed ? selections.get(childEntry(doc)) : undefined;
        if (!traversed && !verifying && namespace && doc.location.href === href) selections.set(childEntry(doc), namespace);
        const parentNamespace = (verifying ? undefined : previous ?? namespace) ?? new URL(location.href).searchParams.get('ns');
        navigate(setDashboardNamespace(url, parentNamespace), true);
        rememberVisible();
    });
    const rememberHistoryScope = useEffectEvent(onHistoryEntry);
    useLayoutEffect(() => observeFrameHistory(frame.current, syncPage, rememberHistoryScope, documents), [frame, documents]);

    useLayoutEffect(() => {
        const iframe = frame.current;
        function sendNamespace() {
            const doc = iframe.contentDocument;
            const last = documents.get(doc);
            if (verifying || !namespace || !doc) return;
            // A new document can connect before its load event updates the
            // dashboard route. Only deliver the selection resolved for this URL.
            if (setDashboardNamespace(new URL(doc.location.href)).href !== href) return;
            selections.set(childEntry(doc), namespace);
            if (!last?.connected) return;
            const all = namespace === ALL_NAMESPACES;
            const names = all ? namespaces.map(ns => ns.namespace).filter(name => name !== ALL_NAMESPACES) : [];
            if (last.namespace === namespace &&
                (!all || (names.length === last.names.size && names.every(name => last.names.has(name))))) return;
            last.namespace = namespace;
            last.names = new Set(names);
            iframe.contentWindow.postMessage({type: all ? ALL_NAMESPACES_EVENT : NAMESPACE_SELECTED_EVENT,
                value: all ? names : namespace}, location.origin);
        }
        function connect(event) {
            const doc = iframe.contentDocument;
            if (event.data?.type !== APP_CONNECTED_EVENT || event.origin !== location.origin ||
                doc?.location.origin !== location.origin) return;
            // The client library also connects a same-origin popup through its opener.
            if (event.source !== iframe.contentWindow && event.source?.opener !== iframe.contentWindow) return;
            const record = documents.get(doc);
            documents.set(doc, {routeNamespace: record?.routeNamespace, redirect: record?.redirect, connected: true});
            iframe.contentWindow.postMessage({type: PARENT_CONNECTED_EVENT, value: null}, location.origin);
            // A child can be ready while its images are still loading. A late
            // handshake from the page we just navigated away from must not undo
            // the user's sidebar navigation.
            const child = setDashboardNamespace(new URL(doc.location.href));
            if (child.href === href) departing.delete(doc);
            if (!departing.has(doc)) {
                const observed = frameHistories.get(iframe)?.observeDocument();
                if (child.href === href) rememberVisible();
                else if (!observed) {
                    const traversal = doc.defaultView.performance.getEntriesByType('navigation')[0]?.type === 'back_forward';
                    syncPage(child.href.slice(location.origin.length), traversal);
                }
            }
            sendNamespace();
        }
        window.addEventListener(MESSAGE, connect);
        sendNamespace();
        return () => window.removeEventListener(MESSAGE, connect);
    }, [documents, departing, href, namespace, namespaces, selections, verifying]);

    useLayoutEffect(() => {
        const iframe = frame.current;
        const doc = iframe.contentDocument;
        // A new namespace can re-open an app after it followed an external link.
        // A live same-origin SPA owns its URL until the shell requests another one.
        const previous = lastTarget.current;
        if (previous.href === href && previous.namespace === namespace) return;
        lastTarget.current = {href, namespace, entry: currentDashboardEntry()};
        if (externalTraversal.current?.source === location.href) return;
        externalTraversal.current?.listeners.abort();
        externalTraversal.current = null;
        if (href === 'about:blank' && doc?.URL === href) markFrameEntry(contextId);
        if (!doc || (previous.href !== href && doc.location.href !== href)) {
            if (doc) departing.add(doc);
            // An HTTP redirect can bypass every readable app document.
            // The previous requested entry still identifies the external editor.
            const source = !doc && previous.href !== 'about:blank' ? previous.entry : lastVisible.current;
            const crossDocumentTraversal = source && source.index !== currentDashboardEntry().index;
            if (source && (href === 'about:blank' || crossDocumentTraversal) && doc?.URL !== 'about:blank') {
                if (!doc) externalTraversal.current = {source: source.href, target: href, listeners: new AbortController()};
                traverseFrame(iframe, source, contextId, href, externalTraversal.current?.listeners);
                return;
            }
            // A fragment-only switch would retain the old tenant's live form.
            const reload = doc && previous.namespace && previous.namespace !== namespace &&
                doc.location.href.split('#')[0] === href.split('#')[0];
            pendingLaunch.current = routeNamespace && doc?.URL.split('#')[0] !== href.split('#')[0] ?
                {href, namespace: routeNamespace, from: doc} : null;
            iframe.contentWindow.location.replace(href);
            if (reload) iframe.contentWindow.location.reload();
        }
    }, [contextId, departing, href, namespace, routeNamespace]);
    return <iframe ref={frame} hidden={href === 'about:blank'} className={href === 'about:blank' ? undefined : 'cd-app-frame'}
        title="Kubeflow application"/>;
}

export default function DashboardShell() {
    const {verifying, errors, reload, ...data} = useDashboardData();
    const problems = errors.length > 0 && <div className="cd-error" role="alert">
        {errors.join('. ')}. <button type="button" onClick={reload}>Retry</button></div>;
    // Keep drafts out of view until env-info confirms the account. A browser
    // history traversal can still load a child and send its one-time handshake.
    return <>{verifying && (problems || <p role="status">Loading dashboard…</p>)}
        <div hidden={verifying} inert={verifying}>
            <DashboardView {...data} verifying={verifying} problems={!verifying && problems}/>
        </div></>;
}

function DashboardView({session, workgroup, access, verifying, restoring, registration, profileCreated, links, metrics, problems}) {
    const accountKey = JSON.stringify([workgroup?.hasAuth, workgroup?.email || access?.user]);
    const href = useSyncExternalStore(subscribeToLocation, currentHref);
    const route = new URL(href);
    const bindings = access?.namespaces || EMPTY;
    const frameNamespaces = useMemo(() => Array.from(effectiveBindings(bindings).values()), [bindings]);
    const namespaces = session ? frameNamespaces : EMPTY;
    const requestedFrame = embeddedUrl(route);
    const resource = namespacedResource(requestedFrame?.pathname);
    const appRoute = resource && session ? resourceRoute(route, resource, namespaces) : route;
    const selected = selectedNamespace(appRoute, namespaces, rememberedNamespace(session?.user));
    const menuItems = [...(links.menuLinks || EMPTY), ...(links.externalLinks || EMPTY).filter(link => link.iframe)];
    const {item, scope, href: resolvedHref, namespace} = namespaceRoute(
        menuItems, appRoute, selected, namespaces, links.quickLinks || EMPTY);
    const [drawer, setDrawer] = useState(false);
    const toggle = useRef(null);
    const sidebarRef = useRef(null);
    useEffect(() => {
        if (!drawer) return;
        const dismiss = () => setDrawer(false);
        window.addEventListener('popstate', dismiss);
        return () => window.removeEventListener('popstate', dismiss);
    }, [drawer]);
    useEffect(() => {
        if (!drawer || verifying) return;
        const narrow = window.matchMedia('(max-width: 1100px)');
        if (!narrow.matches) {
            setDrawer(false);
            return;
        }
        const sidebar = sidebarRef.current;
        const close = sidebar.querySelector('.cd-close');
        close.focus();
        function onKeyDown(event) {
            if (event.defaultPrevented) return;
            if (event.key === 'Escape') {
                event.preventDefault();
                setDrawer(false);
                return;
            }
            if (event.key !== 'Tab') return;
            const controls = Array.from(sidebar.querySelectorAll('a[href], button, summary'))
                .filter(el => el.getClientRects().length);
            const last = controls[controls.length - 1];
            // A pointer click or a menu refresh can move focus to the body.
            const outside = !sidebar.contains(document.activeElement);
            if (event.shiftKey && (document.activeElement === close || outside)) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && (document.activeElement === last || outside)) {
                event.preventDefault();
                close.focus();
            }
        }
        function onResize(event) { if (!event.matches) setDrawer(false); }
        narrow.addEventListener('change', onResize);
        document.addEventListener('keydown', onKeyDown);
        return () => {
            narrow.removeEventListener('change', onResize);
            document.removeEventListener('keydown', onKeyDown);
            if (toggle.current?.getClientRects().length) toggle.current.focus();
        };
    }, [drawer, verifying]);
    const path = route.pathname === '/index.html' ? '/' : route.pathname.replace(/\/$/, '') || '/';
    const home = path === '/' || path === '/activity';
    const contributors = path === '/manage-users';
    const app = requestedFrame?.pathname.split('/')[1];
    const builtIn = Boolean(resource) || DEFAULT_APP_ROOTS.has(app);
    const pendingLinks = Boolean(requestedFrame) && links === PENDING_LINKS;
    const missingLinks = Boolean(requestedFrame) && links === UNAVAILABLE_LINKS;
    const knownPage = (resource && (app === 'notebook' || (!requestedFrame.search && !requestedFrame.hash))) ||
        (builtIn && isBuiltInPage(requestedFrame, app));
    const unknownPage = missingLinks && !knownPage;
    const needsLinks = pendingLinks || unknownPage;
    const requestedNamespace = route.searchParams.get('ns');
    // Removing a revoked tenant unmounts its document before we clear the URL.
    const revokedSelection = unknownPage && session && requestedNamespace && requestedNamespace !== selected;
    // A stock resource can always leave for its collection. The current
    // document still waits for the menu to interpret any extra tenant fields.
    const canSwitchNamespace = !needsLinks || (unknownPage && resource && !revokedSelection);
    const waitForFrame = pendingLinks || (missingLinks && !builtIn) || revokedSelection ||
        ((scope || resource) && !session);
    let canonicalHref = resolvedHref;
    if (needsLinks) {
        canonicalHref = resource ? appRoute.href : revokedSelection ? setDashboardNamespace(new URL(route)).href : href;
    }
    // Canonicalizing the dashboard's own ?ns must preserve the running app.
    const frame = requestedFrame && session && !verifying && canonicalHref !== href ?
        embeddedUrl(new URL(canonicalHref)) : requestedFrame;
    const nestedMissing = !home && !contributors && !frame && window.self !== window.top;
    const user = session?.user || workgroup?.user || '';
    // Older servers supply complete frame permissions only through env-info.
    const canOpenFrame = session || (access && (workgroup.hasWorkgroup || workgroup.hasAuth));

    useEffect(() => {
        if (path === '/logout') window.top.location.href = '/logout';
    }, [path]);

    useEffect(() => {
        if (!session || registration || verifying) return;
        if (!needsLinks && namespace && namespace !== ALL_NAMESPACES) {
            try { localStorage.setItem('/centraldashboard/selectedNamespace/' + (user ? '.' + user : ''), namespace); }
            catch { /* Storage can be disabled in embedded deployments. */ }
        }
        if (canonicalHref !== href) navigate(canonicalHref, true);
    }, [session, registration, verifying, user, namespace, needsLinks, canonicalHref, href]);

    const pendingNavigation = useRef(null);
    useEffect(() => () => pendingNavigation.current?.abort(), []);
    function openDashboardRoute(target, iframe) {
        pendingNavigation.current?.abort();
        const doc = iframe?.contentDocument;
        const next = embeddedUrl(target);
        if (iframe && !doc) {
            if (target.href === location.href && next) iframe.contentWindow.location.replace(next.href);
            else location.assign(target.href);
            return;
        }
        if (doc && doc.URL !== 'about:blank') {
            // A route change within the same app and namespace keeps the running
            // SPA. An editor can cancel beforeunload, so publish other routes
            // only after the document exits.
            const current = setDashboardNamespace(new URL(doc.URL));
            const sameResource = next && current.pathname === next.pathname && current.search === next.search;
            const sameNamespace = target.searchParams.get('ns') === namespace;
            if (!next || (current.href !== next.href && (!sameResource || !sameNamespace))) {
                const predecessor = next && appPredecessors.get(doc)?.current();
                const source = location.href;
                const switchesApp = predecessor && (current.pathname.split('/')[1] !== next.pathname.split('/')[1] ||
                    namespaceRoute(menuItems, target, target.searchParams.get('ns') || namespace,
                        namespaces, links.quickLinks || EMPTY).item !== item);
                const controller = new AbortController();
                pendingNavigation.current = controller;
                if (switchesApp) {
                    switchApplication(iframe, target, predecessor, controller);
                    return;
                }
                iframe.addEventListener('load', () => {
                    pendingNavigation.current = null;
                    if (iframe.isConnected && iframe.contentDocument?.URL === 'about:blank' && location.href === source) {
                        navigate(target);
                    }
                }, {once: true, signal: controller.signal});
                iframe.contentWindow.location.replace('about:blank');
                return;
            }
        }
        navigate(target);
    }
    function onClick(event) {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey ||
            event.altKey || event.shiftKey) return;
        const anchor = event.nativeEvent.composedPath().find(node => node instanceof HTMLAnchorElement);
        if (!anchor || anchor.hasAttribute('download') || (anchor.target && anchor.target !== '_self') ||
            anchor.origin !== location.origin) return;
        if (!['/', '/activity', '/manage-users'].includes(anchor.pathname) &&
            !anchor.pathname.startsWith('/_/')) return;
        const iframe = event.currentTarget.querySelector('.cd-app-frame');
        // The browser can honor a cross-origin editor's unsaved-changes dialog.
        if (iframe && !iframe.contentDocument && !anchor.pathname.startsWith('/_/')) return;
        event.preventDefault();
        setDrawer(false);
        openDashboardRoute(new URL(anchor.href), iframe);
    }
    function closeDrawer() {
        setDrawer(false);
    }
    function selectNamespace(event) {
        const selected = event.target.value;
        const target = changeNamespace(route, scope, selected);
        // A configured {ns} detail link can explicitly name a counterpart in
        // the new namespace. Otherwise leave the resource and show its list.
        const next = resource && namespacedResource(embeddedUrl(target)?.pathname)?.namespace !== selected ?
            new URL(dashboardHref(resource.list, selected, true), route) : target;
        openDashboardRoute(next, event.currentTarget.closest('.cd-shell').querySelector('.cd-app-frame'));
    }
    if (registration || nestedMissing) {
        // Dismiss this shell's drawer before its navigation unmounts.
        if (drawer) setDrawer(false);
        return registration ? <registration-page key={accountKey} userDetails={user.split('@')[0]} onflowcomplete={profileCreated}/> :
            <p role="status">Page not found: {path}</p>;
    }

    const pendingNamespace = needsNamespace(frame || route, missingLinks ? null : menuItems, links.quickLinks);
    const showApp = !waitForFrame && frame && !pendingNamespace && canOpenFrame;
    return <div className={'cd-shell' + (drawer ? ' cd-drawer-open' : '')} onClick={onClick}>
        <Sidebar links={links} namespace={namespace} active={item} home={home}
            contributors={contributors} session={session} drawer={drawer} closeDrawer={closeDrawer} sidebarRef={sidebarRef}/>
        {drawer && <button type="button" className="cd-backdrop" tabIndex={-1} aria-hidden="true" onClick={closeDrawer}/>}
        <div className="cd-workspace" inert={drawer}>
            <header className="cd-toolbar">
                <button type="button" className="cd-menu" aria-label="Toggle navigation" ref={toggle}
                    aria-controls="dashboard-navigation" aria-expanded={drawer}
                    onClick={() => setDrawer(!drawer)}><Icon name="menu"/></button>
                <Icon name="kubeflow:namespace"/>
                <label>Namespace<select aria-label="Namespace" disabled={contributors || !namespaces.length || !canSwitchNamespace}
                    value={contributors ? ALL_NAMESPACES : namespace}
                    onChange={selectNamespace}>
                    {(!namespace && !contributors) && <option value="">{namespaces.length ? 'Select namespace' : 'No namespaces'}</option>}
                    <option disabled={!allowsAllNamespaces(route)}>{ALL_NAMESPACES}</option>
                    {namespaces.map(ns => <option value={ns.namespace} key={ns.namespace}
                        disabled={ns.disabled}>{ns.namespace}{ns.role === 'owner' ? ' (Owner)' : ''}</option>)}
                </select></label>
                <a className="cd-logout" href={session?.platform?.logoutUrl || '/logout'} target="_top"
                    aria-label="Log out" title={'Log out' + (user ? ' (' + user + ')' : '')}><Icon name="kubeflow:logout"/></a>
            </header>
            <main key={accountKey} className="cd-main">
                {problems}
                {home && <><header className="cd-title"><h1>Central Dashboard</h1></header>
                    <nav className="cd-tabs" aria-label="Dashboard views">
                        <a href={dashboardHref('/', namespace)} aria-current={path === '/' ? 'page' : undefined}>Dashboard</a>
                        <a href={dashboardHref('/activity', namespace)} aria-current={path === '/activity' ? 'page' : undefined}>Activity</a>
                    </nav></>}
                {(showApp || ((home || contributors) && session)) &&
                    <FramedApplication src={showApp ? frame : null} namespace={session && !needsLinks ? namespace : undefined}
                        routeNamespace={namespacedResource(frame?.pathname)?.namespace || (scope ? namespace : undefined)}
                        restoring={restoring} retainedNamespace={unknownPage && session ? requestedNamespace : undefined}
                        deferStart={unknownPage && (!session || !requestedNamespace)}
                        namespaces={frameNamespaces} isClusterAdmin={access.isClusterAdmin} verifying={verifying} onTraverse={closeDrawer}/>}
                {waitForFrame ? (!problems && <p role="status">Loading application…</p>) : showApp ? null :
                    !session ? (!problems && <p role="status">Loading dashboard…</p>) :
                    path === '/' ? <Home namespace={namespace} platformInfo={session.platform}
                        quickLinks={links.quickLinks || EMPTY} documentationItems={links.documentationItems || EMPTY}
                        metrics={metrics}/> :
                    path === '/activity' ? <activity-view key={namespace} namespace={namespace}/> :
                    contributors && session.hasAuth ? <Contributors user={user} namespaces={namespaces}
                        isClusterAdmin={session.isClusterAdmin}/> :
                    contributors ? <p>Managing contributors requires multi-user mode.{' '}
                        <a href={dashboardHref('/', namespace)}>Return to dashboard</a></p> :
                    <p role="status">{pendingNamespace ?
                        'Select a namespace to open this application.' : 'Page not found: ' + path}</p>}
            </main>
        </div>
    </div>;
}
