// The `findings` scenario's UI checks: what the extension API cannot read or do. Drives a VS Code window through Playwright
// (harness.launchVSCode) on the recorded npm fixture against the mock server: the status bar summary, the sidebar,
// the hover of a Vulnerability, and applying its Update from the link in that hover.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const h = require('./harness');

const TIMEOUT = 30_000;

async function run() {
  const vs = await h.launchVSCode({ fixture: 'npm', name: 'findings-ui' });
  const { page } = vs;
  page.setDefaultTimeout(TIMEOUT);
  try {
    await h.openFile(page, 'package.json');

    // status bar summary of the active package.json
    const status = page.locator('.statusbar-item', { hasText: 'vulnerable' });
    await status.waitFor();
    assert.match((await status.innerText()).trim(), /^2 vulnerable · 4 updates$/);

    // the sidebar: the Pkg Guard view with the project's Needs attention group
    await page.locator('.activitybar .action-item a[aria-label^="Pkg Guard"], .activitybar .action-item [aria-label^="Pkg Guard"]').first().click();
    const attention = page.locator('.monaco-list-row', { hasText: 'Needs attention' });
    await attention.waitFor();
    assert.match(await attention.innerText(), /1 vulnerable · 1 transitive · 1 deprecated/);

    // the hover of the lodash line's inline hint: the vulnerability summary table and the Fix as a link
    const hover = await h.hoverInlineHint(page, '"lodash"', 'Update lodash to 4.18.1');
    const text = await hover.innerText();
    assert.match(text, /lodash 4\.17\.20/);
    assert.match(text, /4 vulnerabilities \(4 direct\)/);
    assert.match(text, /lodash\s+4\s+4\.17\.20 → 4\.18\.0/);
    assert.match(text, /GHSA-35jh-r3h4-6jhm/);

    // applying the Update from the hover link edits the document (installAfterFix is "never", so nothing installs)
    await hover.locator('a', { hasText: 'Update lodash to 4.18.1 (fixes 4 advisories)' }).click();
    await page.locator('.monaco-editor .view-line', { hasText: '"lodash": "4.18.1"' }).waitFor();
    await page.locator('.tab.active.dirty').waitFor();

    assert.deepStrictEqual(vs.mock.misses, [], 'every request was answered from the recordings');
    assert.ok(vs.mock.requests.includes('POST /osv/v1/querybatch'), 'the scan asked the mock server');
  } catch (e) {
    const shot = path.join(h.failuresDir, 'findings-ui.png');
    fs.mkdirSync(h.failuresDir, { recursive: true });
    await page.screenshot({ path: shot }).then(
      () => console.error(`Screenshot of the failure: ${shot}`),
      (err) => console.error(`No screenshot of the failure: ${err.message}`),
    );
    h.keepLogs(vs.work, 'findings-ui');
    throw e;
  } finally {
    await vs.close();
  }
}

module.exports = { run };

if (require.main === module) {
  run().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
