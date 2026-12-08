import {
    ALL_NAMESPACES, ALL_NAMESPACES_ALLOWED_LIST,
} from '../components/namespace-selector.js';

function queryFields(url) {
    // URL.search is empty for both a missing query and a trailing '?'.
    const [resource] = url.href.split('#', 1);
    const query = resource.indexOf('?');
    return query < 0 ? [] : resource.slice(query + 1).split('&');
}

function writeQuery(url, fields) {
    // Assigning URL.search = '?' drops the empty query marker in Chrome.
    const [resource] = url.href.split(/[?#]/, 1);
    const hash = url.href.indexOf('#');
    const fragment = hash < 0 ? '' : url.href.slice(hash);
    url.href = resource + (fields.length ? '?' + fields.join('&') : '') +
        fragment;
}

/*
 * Hash routers have their own query string and can have a trailing anchor.
 * Keep raw fields so switching tenants preserves app-owned URL bytes.
 */
function routeParts(url) {
    const innerAnchor = url.hash.indexOf('#', 1);
    const route = innerAnchor < 0 ? url.hash : url.hash.slice(0, innerAnchor);
    const anchor = innerAnchor < 0 ? '' : url.hash.slice(innerAnchor);
    const query = route.indexOf('?');
    const hash = (query < 0 ? route : route.slice(0, query)) + anchor;
    const hashFields = query < 0 ? [] : route.slice(query + 1).split('&');
    const fields = queryFields(url);
    function entries(raw, fragment) {
        return raw.flatMap((field, index) => Array.from(
            new URLSearchParams('?' + field), ([key, value]) =>
                ({key, value, fragment, index,
                    name: (fragment ? '#' : '?') + key})));
    }
    return {hash, fields, hashFields,
        params: [...entries(fields, false), ...entries(hashFields, true)]};
}

/*
 * The shell owns ns. Rewriting the whole search via URLSearchParams also
 * re-encodes unrelated app fields, making the iframe reload a live SPA.
 */
export function setDashboardNamespace(url, namespace) {
    const fields = [];
    let replacement = namespace ?
        new URLSearchParams({ns: namespace}).toString() : '';
    for (const field of queryFields(url)) {
        if (new URLSearchParams('?' + field).has('ns')) {
            if (replacement) fields.push(replacement);
            replacement = '';
        } else {
            fields.push(field);
        }
    }
    if (replacement) fields.push(replacement);
    writeQuery(url, fields);
    return url;
}

export function embeddedUrl(route) {
    if (!route.pathname.startsWith('/_/')) return null;
    const url = new URL(route);
    url.pathname = route.pathname.slice(2);
    return setDashboardNamespace(url);
}

const substitute = (text, ns) => text.replaceAll('{ns}', ns || '{ns}');

// The shell embeds same-origin HTTP(S) applications.
function embeddedTarget(link, origin, namespace) {
    if (typeof link !== 'string' || !link.trim()) return null;
    try {
        const url = new URL(substitute(link, namespace), origin);
        return ['http:', 'https:'].includes(url.protocol) &&
            url.origin === origin ? url : null;
    } catch {
        return null;
    }
}

export function dashboardHref(link, namespace, embedded = false) {
    const origin = window.location.origin;
    const target = embedded ? embeddedTarget(link, origin, namespace) :
        new URL(substitute(link, namespace), origin);
    if (!target) return undefined;
    if (embedded) target.pathname = '/_' + target.pathname;
    if (namespace) setDashboardNamespace(target, namespace);
    const suffix = target.href.search(/[?#]/);
    return target.pathname + (suffix < 0 ? '' : target.href.slice(suffix));
}

// These stock detail views fetch a named resource using the namespace in the
// path. Switching namespace returns to the collection because the same name
// can identify a different resource in another namespace.
const RESOURCE_LISTS = new Map([
    ['jupyter/notebook/details', ''],
    ['volumes/volume/details', ''],
    ['katib/experiment', ''],
    ['kserve-endpoints/details', ''],
    ['kserve-endpoints/llm-details', 'llm-inference-services'],
    ['kserve-endpoints/graph-details', 'inference-graphs'],
    ['kserve-endpoints/edit-graph', 'inference-graphs'],
]);

const NOTEBOOK_SERVER_PATH = /^\/notebook\/([a-z0-9-]+)\/[^/]+(?=\/|$)/;

export function namespacedResource(pathname) {
    const server = pathname?.match(NOTEBOOK_SERVER_PATH);
    if (server) return {namespace: server[1], list: '/jupyter/'};
    const detail = pathname?.match(
        /^\/([^/]+)\/(.+)\/([a-z0-9-]+)\/[^/]+\/?$/);
    if (!detail) return null;
    const [, app, view, namespace] = detail;
    const root = app === 'models' ? 'kserve-endpoints' : app;
    const list = RESOURCE_LISTS.get(root + '/' + view);
    if (list === undefined) return null;
    return {namespace, list: '/' + app + '/' + list};
}

export function allowsAllNamespaces(route) {
    const [, shell, application, ...segments] = route.pathname.split('/');
    if (shell !== '_') return false;
    const view = segments.join('/').replace(/\/$/, '');
    if (application === 'models' || application === 'kserve-endpoints') {
        // The three KServe lists accept arrays. Editors require one namespace.
        return ['', 'inference-graphs', 'llm-inference-services']
            .includes(view);
    }
    return view === '' && ALL_NAMESPACES_ALLOWED_LIST.includes(application);
}

export function selectedNamespace(route, namespaces, previous) {
    const names = namespaces.map(({namespace}) => namespace);
    const requested = route.searchParams.get('ns');
    if (requested === ALL_NAMESPACES && allowsAllNamespaces(route)) {
        return requested;
    }
    if (names.includes(requested)) return requested;
    if (names.includes(previous)) return previous;
    return namespaces.find(({role}) => role === 'owner')?.namespace ||
        (names.includes('kubeflow') ? 'kubeflow' : '');
}

/*
 * A deep link can reach the shell before either memberships or links load.
 * Inside a notebook server, paths, filters and section links belong to the
 * app. The configured link matcher resolves any explicit namespace slots.
 */
const NAMESPACE_MARKER = /\{ns\}|%7Bns%7D/i;

export function needsNamespace(route, items = [], quickLinks = []) {
    const appPath = route.pathname.replace(/^\/_\//, '/');
    const server = appPath.match(NOTEBOOK_SERVER_PATH)?.[0];
    const suffix = route.search + route.hash;
    if (!server) return NAMESPACE_MARKER.test(appPath + suffix);
    if (NAMESPACE_MARKER.test(server)) return true;
    if (!NAMESPACE_MARKER.test(appPath.slice(server.length) + suffix)) {
        return false;
    }
    if (items) {
        return unresolvedNotebookSlot(embeddedUrl(route) || route,
            items, quickLinks);
    }

    /*
     * Without the menu only stock notebook arguments and document anchors
     * are known. An unresolved custom tenant field must wait for its template.
     */
    if (!NAMESPACE_MARKER.test(suffix)) return false;
    const page = appPath.slice(server.length);
    if (!/^\/(?:lab|notebooks)(?:\/|$)/.test(page)) return true;
    return [...route.searchParams].some(([key, value]) =>
        NAMESPACE_MARKER.test(key) ||
        (!['file-browser-path', 'clone'].includes(key) &&
            NAMESPACE_MARKER.test(value))) ||
        (route.hash.startsWith('#/') && NAMESPACE_MARKER.test(route.hash));
}

/*
 * Match a configured component against the actual URL. Each component keeps
 * its own old namespace because older bookmarks can disagree across components.
 */
function matchComponent(pattern, actual, end, preferred) {
    const marker = /%7Bns%7D|\{ns\}/gi;
    const parts = pattern.split(marker);
    const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const [prefix, ...suffixes] = parts.map(literal);
    const capture = '([a-z0-9-]{1,63}|All(?:%20| )namespaces|' +
        '%7[Bb]ns%7[Dd]|\\{ns\\})';
    const parse = (group) => new RegExp('^' + prefix + suffixes.map(
        (suffix, i) => group(i) + suffix).join('') + end).exec(actual);
    let match = parse((i) => i === 0 ? capture : '(\\1)');
    if (!match && suffixes.length > 1) {
        match = parse(() => capture);
        if (!match) return null;
        /*
         * After a partial rewrite, {ns}-{ns} can be "team-red-team".
         * Either end could be the selected "team". Let the competing template
         * confirm the position using the literals on both sides of each slot.
         */
        const slots = [...pattern.matchAll(marker)].map((token, i) => ({
            marker: token[0],
            before: new RegExp('^' + prefix + suffixes.slice(0, i).map(
                (suffix) => capture + suffix).join('') + '$'),
            after: new RegExp('^' + suffixes.slice(i).join(capture) + end),
        }));
        const matchingSlot = ({offset, length}) => slots.find((slot) =>
            slot.before.test(actual.slice(0, offset)) &&
            slot.after.test(actual.slice(offset + length)));
        const bindings = [];
        if (preferred) {
            const spelling = preferred === ALL_NAMESPACES &&
                actual.includes('All%20namespaces') ?
                'All%20namespaces' : preferred;
            for (const token of actual.matchAll(new RegExp(literal(spelling),
                'g'))) {
                const binding = {offset: token.index, length: spelling.length,
                    namespace: preferred};
                const slot = matchingSlot(binding);
                if (slot) bindings.push({...binding, marker: slot.marker});
            }
        }
        return {text: match[0], namespace: bindings[0]?.namespace ?? match[1],
            bindings, hasBinding: matchingSlot, partial: true};
    }
    if (!match) return null;
    // Use actual URL positions so menus can agree on individual occurrences.
    const bindings = [];
    let delta = 0;
    for (const token of pattern.matchAll(marker)) {
        const value = match[bindings.length + 1];
        const length = value.length;
        let namespace = value === 'All%20namespaces' ? ALL_NAMESPACES : value;
        if (/^(?:%7Bns%7D|\{ns\})$/i.test(value)) namespace = '';
        bindings.push({offset: token.index + delta, length, marker: token[0],
            namespace});
        delta += length - token[0].length;
    }
    const hasBinding = ({offset, length}) => bindings.some((binding) =>
        binding.offset === offset && binding.length === length);
    return {text: match[0], namespace: bindings[0]?.namespace, bindings,
        hasBinding, partial: false};
}

function matchQueryField(field, actual, preferred) {
    if (field.fragment !== actual.fragment) return null;
    const key = matchComponent(field.key, actual.key, '$', preferred);
    const value = key && matchComponent(field.value, actual.value, '$',
        preferred);
    return value && {key, value};
}

function queryMatches(field, entries, preferred, known) {
    const matches = [];
    for (const [index, actual] of entries.entries()) {
        const pair = matchQueryField(field, actual, preferred);
        if (!pair) continue;
        const {key: k, value: v} = pair;
        // A template like ?{ns}={ns} must not claim ?sort=desc.
        if (k.namespace !== undefined && v.namespace !== undefined &&
            k.namespace !== v.namespace) continue;
        const namespace = k.namespace ?? v.namespace;
        const partial = k.partial || v.partial;
        let rank = 0;
        if (partial) rank = 3;
        else if (namespace !== undefined && namespace !== preferred) {
            rank = known.has(namespace) ? 1 : 2;
        }
        matches.push({key: k, value: v, index, rank,
            namespace: partial ? undefined : namespace});
    }
    return matches.sort((a, b) => a.rank - b.rank);
}

/*
 * Reserve exact filters first. A bookmark can reorder a repeated query key,
 * and every configured placeholder needs a distinct field of its own.
 */
function assignQueryFields(config, tenant) {
    const fields = config.map(({scoped, choices}) => ({scoped,
        choices: !scoped || tenant === undefined ? choices :
            choices.filter(({namespace}) => namespace === tenant),
    }));
    const owners = new Map();
    function assign(field, visited) {
        let match = field.choices.find(({index}) => !owners.has(index));
        if (!match) {
            /*
             * A broad placeholder may have taken the only field a more
             * specific placeholder can use. Move it to a compatible field.
             */
            match = field.choices.find(({index}) => {
                const owner = owners.get(index);
                if (!owner.scoped || visited.has(index)) return false;
                visited.add(index);
                return assign(owner, visited);
            });
        }
        if (!match) return false;
        owners.set(match.index, field);
        field.match = match;
        return true;
    }
    for (const field of fields) {
        if (!field.scoped) assign(field, new Set());
    }
    for (const field of fields) {
        if (field.scoped && !assign(field, new Set())) return null;
    }
    return fields.filter((field) => field.match).map((field) => field.match);
}

function matchQuery(template, embedded, preferred, known) {
    const fields = template.params.map((field) => ({
        scoped: /%7Bns%7D|\{ns\}/i.test(field.key + '=' + field.value),
        choices: queryMatches(field, embedded.params, preferred, known),
    }));
    const scoped = fields.filter((field) => field.scoped);
    if (scoped.length > 1) {
        /*
         * A generated link uses one tenant throughout. Try those complete
         * bindings before repairing slots from an inconsistent old bookmark.
         */
        const tenants = new Set(scoped[0].choices.map((c) => c.namespace));
        tenants.delete(undefined);
        for (const tenant of tenants) {
            const matches = assignQueryFields(fields, tenant);
            if (matches) return matches;
        }
    }
    return assignQueryFields(fields);
}

function compareCoverage(a, b) {
    const length = (match) => match.path.text.length + match.hash.text.length;
    // Prefer a complete match when the visited path and field counts tie.
    return length(b) - length(a) || b.params.length - a.params.length ||
        a.template.params.length - b.template.params.length;
}

function bestMatch(matches) {
    return matches.reduce((best, match) => {
        if (!best) return match;
        const order = compareCoverage(match, best);
        return order < 0 || (order === 0 && !match.scoped && best.scoped) ?
            match : best;
    }, null);
}

/*
 * A literal /app/new owns that path even if /app/{ns} matches "new".
 * A scoped template still applies if its tenant also appears in a path,
 * fragment, or query parameter that the literal does not specify.
 */
function coversNamespaceTemplate(literal, scoped) {
    if (literal.params.length !== literal.template.params.length) {
        return false;
    }
    if (scoped.path.namespace !== undefined &&
        literal.path.text.length < scoped.path.text.length) return false;
    if (scoped.hash.namespace !== undefined &&
        literal.hash.text.length < scoped.hash.text.length) return false;
    const claimed = new Set(literal.params.map((param) => param.index));
    return scoped.params.every(({key, value, index}) =>
        (key.namespace === undefined && value.namespace === undefined) ||
        claimed.has(index));
}

function components(path, hash, params) {
    return [path, hash, ...params.flatMap(({key, value}) => [key, value])];
}

function namespaceNames(path, hash, params) {
    return components(path, hash, params)
        .flatMap((part) => part.bindings.map(({namespace}) => namespace));
}

// Read the same URL component from any matching menu or shortcut.
function filterScope(match, keep) {
    function filter(partOf) {
        const part = partOf(match);
        const bindings = part.bindings.filter((binding) =>
            keep(binding, partOf));
        return {...part, bindings, namespace: bindings[0]?.namespace};
    }
    const path = filter((other) => other.path);
    const hash = filter((other) => other.hash);
    const params = match.params.map(({index}) => {
        const pair = (other) => other.params.find((p) => p.index === index);
        return {index, key: filter((other) => pair(other)?.key),
            value: filter((other) => pair(other)?.value)};
    });
    return {...match, path, hash, params,
        names: namespaceNames(path, hash, params)};
}

/*
 * A date range can match {ns}:{ns}. In a conflict, each repeated component
 * needs either one known namespace throughout or a slot shared with the peer.
 */
function confirmsRepeats(match, peer, known) {
    const confirmed = (part, other) =>
        (!part.partial && (part.bindings.length < 2 ||
            known.has(part.namespace))) ||
        other?.bindings.some((binding) => part.hasBinding(binding));
    return confirmed(match.path, peer.path) &&
        confirmed(match.hash, peer.hash) &&
        match.params.every(({index, key, value}) => {
            const other = peer.params.find((pair) => pair.index === index);
            return confirmed(key, other?.key) && confirmed(value, other?.value);
        });
}

/*
 * A child can change a configured filter. When view and sort point to
 * different menus, keep only the bindings the competing menus agree on.
 */
function scopesForView(scoped, embedded, known) {
    const owners = new Map();
    for (const match of scoped) {
        for (const {key, value, index} of match.params) {
            if (key.namespace === undefined && value.namespace === undefined) {
                const {name} = embedded.params[index];
                if (!owners.has(name)) owners.set(name, new Set());
                owners.get(name).add(match);
            }
        }
    }
    const rivals = new Map(scoped.map((match) => [match, new Set()]));
    const disputed = new Set();
    const confirmed = new Set();
    for (const match of scoped) {
        for (const {name, value} of match.template.params) {
            if (value.includes('{ns}') || embedded.params.some((field) =>
                field.name === name && field.value === value)) continue;
            for (const owner of owners.get(name) || []) {
                if (owner === match) continue;
                disputed.add(match).add(owner);
                const valid = confirmsRepeats(match, owner, known);
                const validOwner = confirmsRepeats(owner, match, known);
                if (valid) confirmed.add(match);
                if (validOwner) confirmed.add(owner);
                if (valid && validOwner) rivals.get(match).add(owner);
            }
        }
    }
    const rejected = new Set([...disputed].filter((m) => !confirmed.has(m)));
    const scopes = scoped.flatMap((match) => {
        if (rejected.has(match)) return [];
        const competing = rivals.get(match);
        /*
         * A template with divergent repeats can confirm a shared position
         * across competing views. It cannot independently claim a field.
         */
        if (!competing.size) return match.partial ? [] : [match];
        const scope = filterScope(match, (binding, partOf) =>
            Array.from(competing).every((other) =>
                partOf(other)?.hasBinding(binding)));
        return scope.names.length ? [scope] : [];
    });
    return {scopes, rejected};
}

/*
 * /reports/{ns} and /reports/team-{ns}/summary can both match team-red.
 * Within the text matched by the preferred template, only its placeholders
 * may change. Other aliases can still bind additional query fields or text
 * beyond a parent path or fragment.
 */
function resolveOverlaps(scopes, requested, known) {
    if (scopes.length < 2) return scopes;
    const describes = (match, test) => Number(match.names.every(test));
    const literalLength = ({path, hash, params}) =>
        components(path, hash, params).reduce((total, part) =>
            total + part.text.length - part.bindings.reduce((length, binding) =>
                length + binding.length, 0), 0);
    const ordered = [...scopes].sort((a, b) =>
        describes(b, (ns) => ns === requested) -
        describes(a, (ns) => ns === requested) ||
        compareCoverage(a, b) ||
        describes(b, (ns) => known.has(ns)) -
        describes(a, (ns) => known.has(ns)) ||
        literalLength(b) - literalLength(a));
    const accepted = [];
    let overlaps = false;
    for (const match of ordered) {
        const scope = filterScope(match, (binding, partOf) =>
            accepted.every((other) => {
                const part = partOf(other);
                return !part || binding.offset >= part.text.length ||
                    part.bindings.some((prior) =>
                        prior.offset === binding.offset &&
                        prior.length === binding.length);
            }));
        if (scope.names.length < match.names.length) overlaps = true;
        if (scope.names.length) accepted.push(scope);
    }
    return overlaps ? accepted : scopes;
}

function matchView(item, embedded, actual, namespace) {
    const target = embeddedTarget(item?.link, embedded.origin);
    if (!target) return null;
    const path = matchComponent(target.pathname.replace(/\/$/, ''),
        embedded.pathname, '(?=/|$)', namespace);
    if (!path) return null;
    const template = routeParts(target);
    let hashPattern = template.hash;
    let hashEnd = '';
    if (hashPattern.includes('#', 1)) {
        // An explicit document anchor identifies a particular destination.
        hashEnd = '$';
    } else if (hashPattern) {
        // The app can drill into a child view while retaining its filters.
        hashPattern = hashPattern.replace(/\/$/, '');
        hashEnd = '(?=[/#]|$)';
    }
    const hash = matchComponent(hashPattern, actual.hash, hashEnd,
        namespace);
    if (!hash) return null;
    return {path, hash, template};
}

function unresolvedNotebookSlot(embedded, items, quickLinks) {
    const actual = routeParts(embedded);
    const unresolved = (part) => [...part.text.matchAll(
        /%7Bns%7D|\{ns\}/gi)].some((token) => part.hasBinding({
        offset: token.index, length: token[0].length,
    }));
    return [...items.flatMap((entry) => entry.items || [entry]),
        ...quickLinks].some((item) => {
        const view = matchView(item, embedded, actual, '');
        if (!view) return false;
        if (unresolved(view.path) || unresolved(view.hash)) return true;
        return view.template.params.some((field) => actual.params.some(
            (entry) => {
                const pair = matchQueryField(field, entry, '');
                return pair && (unresolved(pair.key) || unresolved(pair.value));
            }));
    });
}

function matchItems(items, quickLinks, route, namespace, namespaces) {
    const embedded = embeddedUrl(route);
    if (!embedded) return {};
    const actual = routeParts(embedded);
    const menu = new Set(items.flatMap((entry) => entry.items || [entry]));
    const known = new Set(namespaces.map((member) => member.namespace));
    known.add(namespace);
    const matches = [];
    for (const item of [...menu, ...quickLinks]) {
        const view = matchView(item, embedded, actual, namespace);
        if (!view) continue;
        const {path, hash, template} = view;
        const params = matchQuery(template, actual,
            (path.partial ? undefined : path.namespace) ??
            (hash.partial ? undefined : hash.namespace) ?? namespace, known);
        if (!params) continue;
        const names = namespaceNames(path, hash, params);
        const partial = path.partial || hash.partial ||
            params.some(({key, value}) => key.partial || value.partial);
        // A link to a literal fragment filter only names that filtered view.
        if (!names.length && !partial && template.hashFields.length &&
            params.filter(({index}) => actual.params[index].fragment).length <
            template.params.filter((field) => field.fragment).length) continue;
        matches.push({item, template, path, hash, params, names, partial,
            scoped: partial || names.length > 0});
    }
    const literals = matches.filter((match) => !match.scoped);
    const candidates = matches.filter((match) => match.scoped &&
        !literals.some((literal) => coversNamespaceTemplate(literal, match)));
    const {scopes, rejected} = scopesForView(candidates, actual, known);
    const requested = route.searchParams.get('ns');
    const scoped = resolveOverlaps(scopes,
        requested === namespace ? requested : undefined, known);
    const structural = scoped.filter(({path, hash}) =>
        path.namespace !== undefined || hash.namespace !== undefined);
    const previous = (bestMatch(structural) || bestMatch(scoped))?.names[0];
    const accepted = new Set(scoped.map((match) => match.item));
    // Highlight the owner of ambiguous bindings when it is a menu entry.
    const owner = scoped !== scopes && scoped.find((m) => menu.has(m.item));
    const active = bestMatch(matches.filter((match) => menu.has(match.item) &&
        !rejected.has(match) && (!match.partial || accepted.has(match.item)) &&
        (!owner || match.item === owner.item ||
            !scopes.some((other) => other.item === match.item))));
    const scope = scoped.length ? scoped : undefined;
    return {item: active?.item, scope, previous};
}

/*
 * A menu and a shortcut can bind the same occurrence. Apply each position
 * once, preserving literal copies of the old name.
 */
function bindComponent(edits, bindings, selected, encoded = false) {
    const replacement = encoded ? encodeURIComponent(selected) : selected;
    for (const {offset, length, marker, namespace} of bindings) {
        if (namespace !== selected) {
            edits.set(offset, {length, after: replacement || marker});
        }
    }
}

function applyEdits(value, edits) {
    // Work backwards so changing the name's length leaves all offsets valid.
    for (const [offset, {length, after}] of [...edits].sort(([a], [b]) =>
        b - a)) {
        value = value.slice(0, offset) + after + value.slice(offset + length);
    }
    return value;
}

/*
 * Bindings are offsets in decoded form fields. Keep the original spelling
 * of all other characters, including percent escapes and '+' for spaces.
 */
function applyQueryEdits(raw, edits) {
    if (!edits.size) return raw;
    let offset = 0;
    let end = 0;
    /*
     * A run of escaped non-ASCII bytes may encode a multibyte character.
     * Namespace bindings start and end on ASCII character boundaries.
     */
    return raw.replace(/(?:%[89a-f][\da-f])+|%[\da-f]{2}|[\s\S]/giu,
        (token) => {
            const start = offset;
            offset += token.length === 1 ? 1 :
                new URLSearchParams('v=' + token).get('v').length;
            const edit = edits.get(start);
            if (edit) {
                end = start + edit.length;
                return encodeURIComponent(edit.after);
            }
            return start < end ? '' : token;
        });
}

export function changeNamespace(route, scope, selected, keepResource = false) {
    const url = new URL(route);
    if (scope) {
        const pathEdits = new Map();
        const hashEdits = new Map();
        const parts = routeParts(url);
        const embeddedEntries = parts.params.filter((entry) =>
            entry.fragment || entry.key !== 'ns').map((entry) =>
            ({...entry, keys: new Map(), values: new Map()}));
        for (const {path, hash, params} of scope) {
            // A configured shortcut can use {ns} in the resource name. Once
            // opened, retain its concrete path while resolving the toolbar.
            const bindings = keepResource ? path.bindings.filter((binding) =>
                !binding.namespace || binding.namespace === ALL_NAMESPACES) :
                path.bindings;
            bindComponent(pathEdits, bindings, selected, true);
            bindComponent(hashEdits, hash.bindings, selected, true);
            for (const {key, value, index} of params) {
                const entry = embeddedEntries[index];
                bindComponent(entry.keys, key.bindings, selected);
                bindComponent(entry.values, value.bindings, selected);
            }
        }
        url.pathname = '/_' + applyEdits(url.pathname.slice(2), pathEdits);
        for (const entry of embeddedEntries) {
            if (!entry.keys.size && !entry.values.size) continue;
            const fields = entry.fragment ? parts.hashFields : parts.fields;
            const field = fields[entry.index];
            const equals = field.indexOf('=');
            const key = equals < 0 ? field : field.slice(0, equals);
            fields[entry.index] = applyQueryEdits(key, entry.keys) +
                (equals < 0 ? '' : '=' +
                 applyQueryEdits(field.slice(equals + 1), entry.values));
        }
        const hash = applyEdits(parts.hash, hashEdits);
        const anchor = hash.indexOf('#', 1);
        const before = anchor < 0 ? hash : hash.slice(0, anchor);
        const after = anchor < 0 ? '' : hash.slice(anchor);
        const fragment = before + (parts.hashFields.length ?
            '?' + parts.hashFields.join('&') : '') + after;
        if (fragment !== url.hash) url.hash = fragment;
        writeQuery(url, parts.fields);
    }
    return setDashboardNamespace(url, selected);
}

/*
 * Recompute when either memberships or configured menu links arrive. A
 * placeholder can still be unresolved even when the shell already has ?ns=.
 */
export function namespaceRoute(items, route, selected, namespaces = [],
    quickLinks = []) {
    const requested = route.searchParams.get('ns') || '';
    /*
     * Prefer unbound query and fragment slots before trying a concrete
     * duplicate, including when the notebook also contains literal markers.
     */
    const appPath = route.pathname.replace(/^\/_\//, '/');
    const path = appPath.match(NOTEBOOK_SERVER_PATH)?.[0] ?? appPath;
    const pending = NAMESPACE_MARKER.test(path + route.search + route.hash);
    const {item, scope, previous} = matchItems(items, quickLinks, route,
        pending ? '' : selected, namespaces);
    const permitBookmark = previous === ALL_NAMESPACES ?
        allowsAllNamespaces(route) :
        namespaces.some(({namespace}) => namespace === previous);
    /*
     * selectedNamespace has already validated ?ns. A concrete bookmark
     * takes precedence over the remembered/default namespace.
     */
    const namespace = scope && (!requested || requested !== selected) &&
        permitBookmark ? previous : selected;
    const update = requested !== namespace ||
        scope?.some((match) => match.names.some((ns) => ns !== namespace));
    const href = update ? changeNamespace(route, scope, namespace,
        Boolean(namespacedResource(embeddedUrl(route)?.pathname))).href :
        route.href;
    return {item, scope, href, namespace};
}

/*
 * A native push selects the end of joint history, including when it branches
 * after Back. Only length - 1 older stops can still be reached from this one.
 */
export function recordFramePush(entries, key, href, ancestor, length) {
    const capacity = length - 1;
    if (!capacity) {
        entries.clear();
        return;
    }
    const record = {href, ancestor};
    entries.set(key, record);
    const live = new Set([record]);
    let oldest = record;
    while (live.size < capacity && oldest.ancestor &&
        !oldest.ancestor.evicted) {
        oldest = oldest.ancestor;
        live.add(oldest);
    }
    const expired = oldest.ancestor;
    oldest.ancestor = undefined;
    if (!expired && entries.size <= capacity) return;
    // An earlier branch may still refer to a now-evicted ancestor.
    for (let entry = expired; entry; entry = entry.ancestor) {
        entry.evicted = true;
    }
    for (const [entryKey, entry] of entries) {
        if (entry.evicted || (entries.size > capacity && !live.has(entry))) {
            entries.delete(entryKey);
        }
    }
}
