import {EventEmitter} from 'events';
import {Request, Response} from 'express';
import {auditActivity} from './audit_activity';

describe('activity audit logging', () => {
    let req: Request;
    let res: Response;
    let responseEvents: EventEmitter;
    let next: jasmine.Spy;
    let log: jasmine.Spy;

    beforeEach(() => {
        req = {
            params: {namespace: 'team-one'},
            user: {email: 'operator@example.com', hasAuth: true},
            headers: {authorization: 'private-token', cookie: 'private-cookie'},
            body: {contributor: 'private-body'},
            originalUrl: '/workgroup/add-contributor/team-one?token=private-url',
        } as Request;
        responseEvents = new EventEmitter();
        res = Object.assign(responseEvents, {statusCode: 200}) as unknown as Response;
        next = jasmine.createSpy('next');
        log = spyOn(console, 'info');
    });

    it('records a completed operation and omits request data', () => {
        auditActivity('add_contributor', true)(req, res, next);
        expect(next).toHaveBeenCalledTimes(1);
        expect(log).not.toHaveBeenCalled();
        res.statusCode = 403;
        responseEvents.emit('finish');
        responseEvents.emit('finish');

        expect(log).toHaveBeenCalledTimes(1);
        const output = log.calls.mostRecent().args[0];
        expect(JSON.parse(output)).toEqual({
            event_type: 'audit',
            component: 'centraldashboard',
            timestamp: jasmine.any(String),
            action: 'add_contributor',
            user: 'operator@example.com',
            namespace: 'team-one',
            status: 'failure',
            status_code: 403,
        });
        expect(output).not.toContain('private-');
    });

    it('omits synthetic identities and invalid namespace values', () => {
        req.user.hasAuth = false;
        req.params.namespace = 'invalid/namespace';

        auditActivity('create_profile', true)(req, res, next);
        responseEvents.emit('finish');

        const event = JSON.parse(log.calls.mostRecent().args[0]);
        expect(event.user).toBeUndefined();
        expect(event.namespace).toBeUndefined();
        expect(event.status).toBe('success');
    });

    it('does not emit events when disabled', () => {
        auditActivity('dashboard_access', false)(req, res, next);
        responseEvents.emit('finish');

        expect(next).toHaveBeenCalledTimes(1);
        expect(log).not.toHaveBeenCalled();
    });
});
