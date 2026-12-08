import 'jasmine';

import {Credentials, JWT} from 'google-auth-library';
import {launch} from 'puppeteer';
import request from 'request';

const {clickRegistrationAction, waitForSelectedNamespace} = require('./registration-controls.cjs');


/**
 * Look here to see setup instructions for Environment Setup for Cluster Auth:
 *   https://cloud.google.com/kubernetes-engine/docs/tutorials/authenticating-to-cloud-platform
 * 
 * Use Scope: Owner
 */ 
const ORIGINAL_TIMEOUT = jasmine.DEFAULT_TIMEOUT_INTERVAL;
const {
    CHROME_BIN,
    KF_HOST,   // The url to your cluster, usually: https://<cluster>.endpoints.<project>.cloud.goog/
    CLIENT_ID, // This is the CLIENT_ID token used to create the cluster (used in http://deploy.kubeflow.cloud/)
    SERVICE_ACCOUNT_EMAIL, // The email address for the service account you created <name>@<project>.iam.gserviceaccount.com
    SERVICE_ACCOUNT_KEY,   // Should be a JSON file downloaded from cloud console service accounts
} = process.env;

['CHROME_BIN', 'KF_HOST', 'CLIENT_ID', 'SERVICE_ACCOUNT_EMAIL', 'SERVICE_ACCOUNT_KEY'].forEach(envVar => {
    if (!process.env[envVar]) {console.log(`${envVar} environment variable must be set`);process.exit(1);}
});
if (!/^https:\/\/\S+/.test(KF_HOST)) {console.log('Invalid HOST url provided, must be like https://*');process.exit(1);}
const HOST = KF_HOST.replace(/\/$/, '');

function getAuth(): Promise<Credentials> {
    const client = new JWT({
        keyFile: SERVICE_ACCOUNT_KEY,
        additionalClaims: {target_audience: CLIENT_ID}
    });
    return client.authorize();
}

/**
 * A helper function that allows you to clear the service-user account
 *  created with the tests below
 * @param credentials The credential OAuth token generated via `getAuth()`
 */
async function clearServiceUser(credentials: Credentials) {
    const body = await new Promise((res, rej) => request.delete(`${HOST}/api/workgroup/nuke-self`, {
        headers: {Authorization: `Bearer ${credentials.id_token}`},
    }, (err, resp, body) =>
        err || resp.statusCode >= 400? rej(err || body) : res(body)
    ));
    console.log('    Cleared service-user profile:', body);
}

describe('Kubeflow Dashboard Tests', () => {
    beforeEach(() => {
        jasmine.DEFAULT_TIMEOUT_INTERVAL = 100000;
    });

    afterEach(() => {
        jasmine.DEFAULT_TIMEOUT_INTERVAL = ORIGINAL_TIMEOUT;
    });

    xit('Will clear possible test remnants', async () => {
        const credentials = await getAuth();
        await clearServiceUser(credentials);
    });
    it('Should allow the user to register on first access', async () => {
        const credentials = await getAuth();
        const browser = await launch({executablePath: CHROME_BIN});
        try {
            const page = await browser.newPage();
            await page.setExtraHTTPHeaders({Authorization: `Bearer ${credentials.id_token}`});
            const response = await page.goto(HOST);
            if (!response || !response.ok()) {
                throw new Error(`Dashboard returned HTTP ${response ? response.status() : 'unknown'}`);
            }
            await clickRegistrationAction(page, 'Start Setup');
            await clickRegistrationAction(page, 'Finish');
            await waitForSelectedNamespace(page, SERVICE_ACCOUNT_EMAIL.split('@')[0]);
            await clearServiceUser(credentials);
        } finally {
            await browser.close();
        }
    });
});
