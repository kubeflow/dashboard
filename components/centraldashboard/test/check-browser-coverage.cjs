// Fail CI if a webpack/Babel change silently drops either browser source type.
const assert = require('node:assert/strict');
const report = require('../coverage/public/coverage-summary.json');
for (const extension of ['.js', '.jsx']) {
    const files = Object.entries(report).filter(([name]) => name.endsWith(extension));
    assert.ok(files.some(([, summary]) => summary.statements.covered > 0),
        'No browser statement coverage for ' + extension + ' sources');
}
