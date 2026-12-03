// Entrypoint for Webpack
import '@babel/polyfill';

import './styles.css';

// Uses Webpack specific syntax to require all favicons
// eslint-disable-next-line no-undef
require.context('./assets', false, /favicon/);

async function startDashboard() {
    const root = document.getElementById('dashboard-root');
    if (document.documentElement.dataset.dashboardTheme === 'modern') {
        try {
            const {mountShell} = await import(
                /* webpackChunkName: "modern-dashboard" */
                './react-shell/mount.jsx');
            root.removeAttribute('role');
            mountShell(root);
            return;
        } catch (error) {
            console.error('Unable to load the modern dashboard', error);
        }
    }
    await import(/* webpackChunkName: "legacy-dashboard" */
        './components/main-page.js');
    root.replaceWith(document.createElement('main-page'));
}

startDashboard();
