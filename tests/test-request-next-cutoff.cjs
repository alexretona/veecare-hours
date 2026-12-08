/* The employee invoice panel must say when the next cutoff opens.
 *
 * 2026-12-08: April (twice a month, anchor the 9th: 9-23 / 24-8) opened My
 * invoices on Dec 8, the last day of Nov 24 - Dec 8, before her shift. It
 * said only "Your last completed cutoff (Nov 9 - Nov 23) already has an
 * invoice" - no button, no hint that Nov 24 - Dec 8 opens once she clocks out
 * that day. HR reported it as "cannot generate invoice". */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'demo.html'), 'utf8');
const w = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://example.test/' }).window;
const results = [];
const check = (n, g, wnt) => results.push({ n, ok: JSON.stringify(g) === JSON.stringify(wnt), g, wnt });
const tick = (ms = 80) => new Promise(r => setTimeout(r, ms));

setTimeout(async () => {
  try {
    const D = w.eval('D');
    const u = D.users.find(x => x.role === 'employee' && !x.terminatedAt);
    w.demoViewAs(u.id);
    await tick(300);
    u.cycleFrequency = 'semimonthly'; u.cycleAnchor = '2026-11-09';
    D.entries.length = 0; D.leaves.length = 0; D.holidays.length = 0; D.invoices.length = 0;
    D.invoices.push(w.invoiceFromRow({ id: 'i109', invoice_no: '109', user_id: u.id, period_start: '2026-11-09', period_end: '2026-11-23', invoice_date: '2026-11-24', rate: 100, workflow: 'acknowledged' }));
    const panel = () => w.document.getElementById('emp-request-panel');
    const text = () => panel().textContent.replace(/\s+/g, ' ');
    const render = d => { w.eval(`today = () => '${d}'`); w.renderEmpRequestPanel(); };

    // Dec 8, before her shift: the moment HR reported
    render('2026-12-08');
    check('1. still says Nov 9 - 23 is invoiced', /Nov 9 – .*Nov 23.*already has an invoice/.test(text()), true);
    check('2. says the current cutoff ends today', /Nov 24 – .*Dec 8.*ends today/.test(text()), true);
    check('3. and that it opens once she clocks out', /as soon as you clock out/.test(text()), true);
    check('4. no request button yet', !!panel().querySelector('button'), false);

    // mid-cutoff
    render('2026-12-03');
    check('5. mid-cutoff: names the next invoice period', /next invoice is for .*Nov 24 – .*Dec 8/.test(text()), true);

    // clocked in on Dec 8 (open shift): the existing message
    D.entries.push({ id: 'o1', userId: u.id, date: '2026-12-08', status: 'in-progress', clockIn: '2026-12-08T12:02:52Z', clockOut: null, pauses: [], lunchStart: null, lunchEnd: null });
    render('2026-12-08');
    check('6. during the last shift: ready as soon as you clock out', /ready to invoice as soon as you clock out/.test(text()), true);

    // clocked out on Dec 8
    Object.assign(D.entries[0], { status: 'completed', clockOut: '2026-12-08T16:30:00Z' });
    render('2026-12-08');
    check('7. after clocking out: the button appears for Nov 24 - Dec 8',
      !!panel().querySelector('button') && /Nov 24 – .*Dec 8.*you can request/.test(text()), true);

    // an employee with no earlier invoice is unaffected (no "next" line)
    D.invoices.length = 0; D.entries.length = 0;
    render('2026-12-08');
    check('8. no invoice on the previous cutoff: offers it, no "next" line', /you can request/.test(text()) && !/ends today/.test(text()), true);
  } catch (e) { results.push({ n: 'EXCEPTION', ok: false, g: e.message + '\n' + e.stack, wnt: '' }); }
  let bad = 0;
  for (const r of results) { if (r.ok) console.log('  PASS  ' + r.n); else { bad++; console.log('  FAIL  ' + r.n + '\n        got  ' + JSON.stringify(r.g) + '\n        want ' + JSON.stringify(r.wnt)); } }
  console.log('\n' + (results.length - bad) + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
}, 700);
