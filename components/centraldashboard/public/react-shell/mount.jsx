import React from 'react';
import {createRoot} from 'react-dom/client';
import DashboardShell from './DashboardShell.jsx';

export function mountShell(container) {
    createRoot(container).render(<DashboardShell/>);
}
