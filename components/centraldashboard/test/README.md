# Kubeflow End-to-End Testing
This folder contains all the end-to-end tests for Kubeflow Central-Dashboard

## How it works
The goal of the test in [`e2e.test.ts`](./e2e.test.ts) is to run through the IAP flow with a successful first time registration. Steps:
- Environmental Dependencies:
  - `CHROME_BIN` must point to an installed, current Chrome executable. For example, on Linux use `export CHROME_BIN="$(command -v google-chrome)"`.
  - `'KF_HOST'`, `'CLIENT_ID'`, `'SERVICE_ACCOUNT_EMAIL'`, `'SERVICE_ACCOUNT_KEY'`
- Launch Browser (with Puppeteer), fetch auth tokens, enforce headers, and navigate to `KF_HOST`
- Check the HTTP response, then wait for the visible Start Setup control in the configured shell. The test account must be eligible for first-time registration.
- Proceed with the registration flow, validate that the namespace matches the `SERVICE_ACCOUNT_EMAIL`'s ldap when we finish the flow
- Clear the profile binding we just created and end the test

## Running
### Setup
As with all node projects, if you've never run or setup central-dashboard, or recently updated it, then please run at CDash Root:
```shell
npm i
```

### Invoke Test
From the CDash Root level, run:
```shell
npm run test-e2e
```

## Developer

### Stacks
The test suite is built with the combination of ***NodeJS***, ***Puppeteer***, and ***Jasmine***.

Stack | Description
--- | ---
| [NodeJS](https://nodejs.org/en/) | Node.js is a JavaScript runtime built on Chrome's V8 JavaScript engine.
| [Puppeteer](https://pptr.dev/) | A chrome based test-driving framework (maintained by the Google Chrome team)
| [Jasmine](https://jasmine.github.io/) | Jasmine is a behavior-driven development framework for testing JavaScript code

### Open Questions:
- > How is puppeteer different from selenium?
  - Puppeteer is faster than selenium
  - It only supports Google Chrome (unlike Selenium)
  - Maintained directly by Google Chrome team
