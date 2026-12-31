// Use the disposable staff session in a fresh browser. Never pass Cloudflare
// credentials to Chromium or print the cookie, hand data or staff identity.
const { chromium } = require('playwright-core');
const { existsSync } = require('node:fs');
const assert = require('node:assert/strict');

module.exports = async function consoleCheck(ops, account, player, ticket) {
  assert(
    ops.hostname === '127.0.0.1' ||
      ops.origin === 'https://primo-poker-admin-staging.alabamamike.workers.dev'
  );
  const executablePath = [
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].find(p => existsSync(p));
  const browser = await chromium.launch({ executablePath, env: { PATH: process.env.PATH } });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    const errors = [];
    page.on('pageerror', () => errors.push('Error'));
    if (ops.hostname === '127.0.0.1') {
      // Local Miniflare serves HTTP. Scope this test cookie to the console API.
      await page.route(ops.origin + '/api/admin/**', async route => {
        const response = await route.fetch({
          headers: { cookie: account.cookie },
          maxRedirects: 0,
        });
        await route.fulfill({ response });
      });
    } else
      await page
        .context()
        .addCookies([
          {
            name: '__Host-primo_staff',
            value: account.cookie.split('=')[1],
            url: ops.origin + '/',
            secure: true,
            httpOnly: true,
            sameSite: 'Strict',
          },
        ]);
    await page.goto(ops.origin);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    await click('Live Health');
    await page.getByRole('heading',{name:'Current activity'}).waitFor();
    await page.getByRole('heading',{name:'Wallet safety hold'}).waitFor();
    await page.getByRole('button',{name:'Verify staff mailbox'}).waitFor();
    await page.getByRole('heading',{name:'Build comparison'}).waitFor();
    const [summary]=await Promise.all([page.waitForEvent('download'),click('Download daily summary')]);
    const digest=JSON.parse(require('node:fs').readFileSync(await summary.path(),'utf8'));
    assert.equal(digest.snapshots+digest.missingHours,24);
    assert(!JSON.stringify(digest).includes(player));
    await Promise.all([page.waitForResponse(r=>r.url().endsWith('/admin/operations/live')),
      page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))]);
    console.log('PASS Chromium live health, visibility refresh and aggregate daily download');

    await click('Costs');
    await page.getByRole('heading',{name:'Hosting contribution per active player'}).waitFor();
    await page.getByText('Contribution / player',{exact:true}).waitFor();
    await page.getByText('Budget, invoice and rate settings',{exact:true}).click();
    await page.getByLabel('Attributable poker net revenue USD').waitFor();
    assert(!(await page.locator('#rows').innerText()).includes(player));
    console.log('PASS Chromium per-player cost and attribution controls');

    await click('Economy');
    await page.getByRole('heading',{name:'Reward points and inventory'}).waitFor();
    await page.getByText(/Inventory reconciliation · matched/).waitFor();
    await page.getByText(/Real-money checkout is disabled/).waitFor();
    await click('Grant points');
    await page.getByText('Enter a recipient and 1 to 5,000 points.',{exact:true}).waitFor();
    assert(!(await page.locator('#rows').innerText()).includes(player));
    console.log('PASS Chromium economy reconciliation, revenue separation and grant validation');
    await click('Acquisition');
    await page.getByRole('heading',{name:'Acquisition cohorts'}).waitFor();
    await page.getByRole('heading',{name:'Campaign ledger'}).waitFor();
    await page.getByText('matched',{exact:true}).first().waitFor();
    await click('Create campaign');
    await page.getByText('Enter a campaign code, title and end time.',{exact:true}).waitFor();
    assert(!(await page.locator('#rows').innerText()).includes(player));
    console.log('PASS Chromium acquisition cohorts, ledger and campaign validation');
    await click('Cases');
    await page.locator('#search').fill(ticket);
    await Promise.all([page.waitForResponse(r=>r.url().includes('/cases?')&&r.url().includes(ticket)),click('Refresh')]);
    await click('Hand dispute · reported mismatch');
    await click('Review settlement');
    await page.getByText('Balanced',{exact:true}).waitFor();
    await click('Replay hand');
    await click('Settlement');
    await page.getByText(/^Pot · /).waitFor();
    console.log('PASS Chromium settlement review and hand replay from dispute');
    await click('Analytics');
    await page.getByRole('heading',{name:'Invitation groups'}).waitFor({timeout:30000});
    await page.getByRole('heading',{name:'Monthly active player scenarios'}).waitFor();
    const lastDay=await page.getByLabel('Through UTC').inputValue();
    await page.getByLabel('From UTC').fill(lastDay);
    await click('Apply dates');
    await page.locator('#rows table').first().locator('tbody tr:only-child').waitFor({timeout:30000});
    await page.getByRole('img',{name:/Daily, weekly/}).waitFor();
    const [file]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'CSV',exact:true}).first().click()]);
    assert.match(file.suggestedFilename(),/^Player activity.*[.]csv$/);
    const csv=require('node:fs').readFileSync(await file.path(),'utf8');
    assert(csv.includes('UTC date')&&csv.includes(lastDay)&&!csv.includes(player));
    console.log('PASS Chromium admin analytics chart, date selection and aggregate CSV download');
    await click('Launch Review');
    await page.getByRole('heading',{name:'Public launch assessment'}).waitFor({timeout:30000});
    assert(await page.getByRole('button',{name:'Record ready'}).isDisabled());
    await click('Record hold');
    await page.getByText('Enter a reason for the launch review.',{exact:true}).waitFor();
    const [evidence]=await Promise.all([page.waitForEvent('download'),click('Download evidence')]);
    const report=JSON.parse(require('node:fs').readFileSync(await evidence.path(),'utf8'));
    assert(report.blockers.length && !report.history && !JSON.stringify(report).includes(player));
    console.log('PASS Chromium launch review, disabled approval and aggregate evidence download');
    await click('Launch Controls');
    await page.getByText('Policy history',{exact:true}).waitFor();
    await page.getByLabel('Daily limit').fill('123');
    await click('Add group');
    await click('Start now');
    await click('Clear schedule');
    await click('Publish settings');
    await page.getByText('Enter a reason for the audit log.',{exact:true}).waitFor();
    await click('Integrity');
    await page.getByText('Investigation queue', { exact: true }).waitFor();
    await click('Thresholds');
    await page.getByLabel('Alert score').waitFor();
    await page.locator('#search').fill(player);
    await Promise.all([
      page.waitForResponse(r => r.url().includes('/integrity/review?') && r.url().includes(player)),
      click('Refresh'),
    ]);
    await page.locator('#rows').getByRole('button', { name: player, exact: true }).click();
    await page
      .locator('#detail')
      .getByRole('button', { name: /^Replay / })
      .first()
      .click();
    await page.getByText('Hand replay', { exact: true }).waitFor();
    await click('Next step');
    await page.getByText(/^Action 1 of /).waitFor();
    await click('Settlement');
    await page.locator('#detail').getByText('Net', { exact: true }).waitFor();
    await click('Back to review');
    await page.locator('#detail').getByText('Open private investigation').waitFor();
    assert.equal(errors.length, 0);
    console.log(
      'PASS Chromium investigation queue, thresholds, filtered signals and stepwise staff replay'
    );
  } finally {
    await browser.close();
  }
};
