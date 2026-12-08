// Poll the selected registration step across both shell layouts. Puppeteer
// serializes this callback into the page, including before custom elements load.
async function clickRegistrationAction(page, label) {
    const handle = await page.waitForFunction(text => {
        const root = document.querySelector('main-page')?.shadowRoot || document;
        const registration = root.querySelector('registration-page');
        const buttons = registration?.shadowRoot?.querySelectorAll(
            'neon-animatable.iron-selected paper-button:not([disabled])');
        return Array.from(buttons || []).find(button =>
            button.textContent.trim() === text && button.getBoundingClientRect().width > 0 &&
            getComputedStyle(button).visibility === 'visible');
    }, {}, label);
    try {
        await page.evaluate(button => button.click(), handle);
    } finally {
        await handle.dispose();
    }
}

async function waitForSelectedNamespace(page, expected) {
    await page.waitForFunction(namespace => {
        const legacy = document.querySelector('main-page')?.shadowRoot;
        const selector = legacy?.querySelector('#NamespaceSelector')?.shadowRoot;
        const modern = document.querySelector('select[aria-label="Namespace"]');
        const selected = selector?.querySelector('#SelectedNamespace .text')?.textContent.trim()
            || modern?.value;
        return selected === namespace;
    }, {}, expected);
}

module.exports = {clickRegistrationAction, waitForSelectedNamespace};
