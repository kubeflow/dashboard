import {RequestHandler} from 'express';

const namespaceName = /^[a-z0-9](?:[-a-z0-9]{0,61}[a-z0-9])?$/;

export function auditActivity(action: string, enabled: boolean): RequestHandler {
    return (req, res, next) => {
        if (enabled) {
            const user = req.user.hasAuth ? req.user.email : undefined;
            const namespace = req.params.namespace;
            res.once('finish', () => {
                console.info(JSON.stringify({
                    event_type: 'audit',
                    component: 'centraldashboard',
                    timestamp: new Date().toISOString(),
                    action,
                    user,
                    namespace: namespace && namespaceName.test(namespace) ? namespace : undefined,
                    status: res.statusCode < 400 ? 'success' : 'failure',
                    status_code: res.statusCode,
                }));
            });
        }
        next();
    };
}
