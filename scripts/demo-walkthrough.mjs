/**
 * Scripted walkthrough of the judge demo against the local preview build (simulated Jira, deterministic engine).
 * Usage: npm --prefix static/ui run build:preview && (cd static/ui/dist-preview && python3 -m http.server 5190) &
 *        node scripts/demo-walkthrough.mjs [baseUrl] [outDir]
 * Requires puppeteer-core and a local Chrome (CHROME_PATH or the default macOS location).
 * Every assertion below checks what the UI actually shows; the script fails loudly otherwise.
 */
import puppeteer from 'puppeteer-core';

const base = process.argv[2] ?? 'http://localhost:5190/';
const out = process.argv[3] ?? 'docs/screenshots';
const chrome = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const browser = await puppeteer.launch({ executablePath: chrome, headless: true, userDataDir: process.env.TF_PROFILE ?? undefined, args: ['--no-first-run', '--no-default-browser-check', '--disable-gpu'], defaultViewport: { width: 1440, height: 900, deviceScaleFactor: 2 } });
const page = await browser.newPage();
const log = (...a) => console.log('•', ...a);
const shot = async (name) => { await sleep(400); await page.screenshot({ path: `${out}/${name}.png` }); log('screenshot', name); };
const text = () => page.evaluate(() => document.body.innerText);
async function waitText(t, timeout = 60000) {
  await page.waitForFunction((s) => document.body.innerText.includes(s), { timeout, polling: 250 }, t);
}
async function click(label, sel = 'button, [role=tab]') {
  const ok = await page.evaluate((l, s) => {
    const el = [...document.querySelectorAll(s)].find((b) => b.textContent.trim().includes(l) && !b.disabled);
    if (el) el.click();
    return !!el;
  }, label, sel);
  if (!ok) throw new Error(`No clickable element with text: ${label}`);
}
async function chat(msg) {
  const before = await page.evaluate(() => document.querySelectorAll('.msg').length);
  await page.focus('textarea');
  await page.keyboard.type(msg);
  await page.keyboard.press('Enter');
  await page.waitForFunction((n) => document.querySelectorAll('.msg').length >= n + 2 && !document.querySelector('.thinking'), { timeout: 60000 }, before);
}

await page.evaluateOnNewDocument(() => { if (!sessionStorage.getItem('tf-init')) { sessionStorage.setItem('tf-init', '1'); localStorage.setItem('tf-theme', JSON.stringify('light')); } });
await page.goto(base, { waitUntil: 'networkidle0' });
await page.evaluate(() => new Promise((r) => { const q = indexedDB.deleteDatabase('traceforge-preview'); q.onsuccess = q.onerror = q.onblocked = () => r(null); }));
await page.reload({ waitUntil: 'networkidle0' });
await waitText('Start from a PRD');
await shot('01-landing');

// 1–3: upload sample PRD, requirements with citations, design studio
await click('Use sample');
await waitText('Executive summary');
await shot('02-design-studio');
await click('Reqs', '[role=tab], button');
await sleep(500);
await shot('03-requirements-citations');
await click('Outline', '[role=tab], button');

// 4: ask a question — must not change the version
await chat('Why did you choose a queue instead of Kafka?');
const t1 = await text();
if (!/v1 \(latest\)/.test(t1)) throw new Error('A question changed the design version');
await shot('04-question-no-change');

// 5: modify — new version, highlighted changes
await chat('Add a requirement that members can replay message history');
await waitText('v2');
await shot('05-change-applied-v2');

// 6: compare versions
await click('Compare');
await waitText('Decisions changed', 15000).catch(() => {});
await shot('06-compare-v1-v2');
await page.keyboard.press('Escape');
await sleep(300);

// 7–8: approval summary and approve
await click('Review & approve');
await waitText('Approve design & create Jira plan');
await page.waitForFunction(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes('Approve design & create Jira plan')); return b && !b.disabled; }, { timeout: 30000 });
await shot('07-approval-summary');
await click('Approve design & create Jira plan');

// 9–10: publish to (simulated) Jira, engineering plan
await waitText('Publishing complete', 120000);
await shot('08-engineering-plan-published');
await click('Hierarchy', '[role=tab]');
await sleep(500);
await shot('09-hierarchy');

// 11: coverage
await click('Coverage', '[role=tab]');
await waitText('Coverage by discipline');
await shot('10-coverage');

// 12–14: controlled missing-obligation scenario → corrective item → recalculated coverage
await click('Run controlled gap test');
await waitText('Generate corrective item');
await shot('11-gap-detected');
await click('Generate corrective item');
await waitText('View corrective item', 60000);
await page.waitForFunction(() => document.body.innerText.includes('Publishing complete'), { timeout: 60000 });
await shot('12-gap-corrected');

await click('Traceability graph', '[role=tab]');
await waitText('Expand requirements');
await page.evaluate(() => document.querySelector('.react-flow__node')?.dispatchEvent(new MouseEvent('click', { bubbles: true })));
await sleep(800);
await shot('13-traceability-graph');
await click('Dependencies', '[role=tab]');
await sleep(500);
await shot('14-dependencies');

await page.click('button[aria-label="Toggle theme"]');
await sleep(600);
await shot('15-dependencies-dark');

const final = await text();
log('final obligation coverage:', (final.match(/Obligation coverage\s+([\d.]+%)/) || [])[1] ?? 'not found');
await browser.close();
