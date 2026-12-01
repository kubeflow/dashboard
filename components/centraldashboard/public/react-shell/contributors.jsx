import React from 'react';
import {ManageUsersView} from '../components/manage-users-view.js';

// Keep the existing account, membership and cluster-admin views. The modern
// shell supplies the editors through a slot so each draft belongs to its owned namespace.
class ContributorSummary extends ManageUsersView {
    static get template() {
        const template = super.template;
        const editors = template.content.querySelector('template[if="[[ownedNamespaces.length]]"]');
        editors.replaceWith(document.createElement('slot'));
        return template;
    }
}
customElements.define('dashboard-contributor-summary', ContributorSummary);

export default function Contributors({user, namespaces, isClusterAdmin}) {
    // A membership response can reorder profiles while someone is typing.
    const owned = namespaces.filter(ns => ns.role === 'owner')
        .sort((a, b) => a.namespace.localeCompare(b.namespace));
    return <dashboard-contributor-summary user={user}
        hasNamespaces={!!namespaces.length} isClusterAdmin={isClusterAdmin} ownedNamespaces={owned}
        editNamespaces={namespaces.filter(ns => ns.role === 'contributor')}
        viewNamespaces={namespaces.filter(ns => ns.role === 'viewer')}>
        {owned.map(ns => <article key={ns.namespace}>
            <manage-users-view-contributor ownedNamespace={ns}/>
        </article>)}
    </dashboard-contributor-summary>;
}
