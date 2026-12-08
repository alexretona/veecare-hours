/* A requestable cutoff never re-bills days an earlier invoice covers.
 *
 * 2026-12-08: April's twice-a-month cutoffs were moved from 9th-23rd /
 * 24th-8th to the 5th/20th (start Nov 21). Her first new cutoff, Nov 21 -
 * Dec 5, overlapped invoice #109 (Nov 9 - 23); requested whole it would have
 * billed Nov 21 - 23 twice. It now starts the day after: Nov 24 - Dec 5. */
const { JSDOM } = require('jsdom');
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '..', 'demo.html'), 'utf8');
const w = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, url: 'https://example.test/' }).window;
const results = [];
const check = (n, g, wnt) => results.push({ n, ok: JSON.stringify(g) === JSON.stringify(wnt), g, wnt });
const tick = (ms = 80) => new Promise(r => setTimeout(r, ms));
const inv = (id, uid, a, b, wf) => w.invoiceFromRow({ id, invoice_no: id, user_id: uid, period_start: a, period_end: b, invoice_date: b, rate: 100, workflow: wf || 'acknowledged' });

setTimeout(async () => {
  try {
    const D = w.eval('D');
    const u = D.users.find(x => x.role === 'employee' && !x.terminatedAt);
    w.demoViewAs(u.id);
    await tick(300);
    w.eval("today = () => '2026-12-08'");
    u.cycleFrequency = 'semimonthly'; u.cycleAnchor = '2026-11-21';
    D.entries.length = 0; D.leaves.length = 0; D.holidays.length = 0; D.invoices.length = 0;
    D.invoices.push(inv('109', u.id, '2026-11-09', '2026-11-23'));
    const panel = () => w.document.getElementById('emp-request-panel');
    const text = () => panel().textContent.replace(/\s+/g, ' ');

    const c = w.empRequestableCutoff();
    check('1. requestable cutoff starts Nov 24, not Nov 21', [c.start, c.end], ['2026-11-24', '2026-12-05']);
    check('2. and knows why', [c.fullStart, c.trimmedBy && c.trimmedBy.invoiceNo, !!c.fullyInvoiced], ['2026-11-21', '109', false]);
    w.renderEmpRequestPanel();
    check('3. panel offers Nov 24 - Dec 5 with a request button', /Nov 24 – .*Dec 5/.test(text()) && !!panel().querySelector('button'), true);
    check('4. and says Nov 21 - 23 are on #109', /Nov 21 – .*Nov 23 are already on invoice #109/.test(text()), true);
    check('5. no "next cutoff" line just because the start moved', /next invoice|ends today/.test(text()), false);

    w.requestInvoice();
    await tick();
    check('6. the hours step covers Nov 24 - Dec 5', [w.eval('EMP_HOURS.start'), w.eval('EMP_HOURS.end')], ['2026-11-24', '2026-12-05']);
    w.closeEmpHoursModal && w.closeEmpHoursModal();

    // once requested, it is not offered again
    D.invoices.push(inv('111', u.id, '2026-11-24', '2026-12-05', 'requested'));
    w.renderEmpRequestPanel();
    check('7. after requesting: awaiting review, no button', /awaiting admin review/.test(text()) && !panel().querySelector('button'), true);

    // a cutoff an invoice covers completely is "already invoiced", not requestable
    D.invoices.length = 0;
    D.invoices.push(inv('X', u.id, '2026-11-15', '2026-12-05'));
    w.renderEmpRequestPanel();
    check('8. fully covered cutoff: already has an invoice, no button', /Nov 21 – .*Dec 5.*already has an invoice/.test(text()) && !panel().querySelector('button'), true);

    // no overlap: unchanged
    D.invoices.length = 0;
    D.invoices.push(inv('P', u.id, '2026-11-06', '2026-11-20'));
    const c2 = w.empRequestableCutoff();
    check('9. no overlap: the full cutoff, unmarked', [c2.start, c2.end, !!c2.trimmedBy], ['2026-11-21', '2026-12-05', false]);

    // Jona's case: bi-weekly, #081 Oct 6 - 19 against Oct 19 - 30
    w.eval("today = () => '2026-11-03'");
    u.cycleFrequency = 'biweekly'; u.cycleAnchor = '2026-07-27';
    D.invoices.length = 0;
    D.invoices.push(inv('081', u.id, '2026-10-06', '2026-10-19'));
    const c3 = w.empRequestableCutoff();
    check('10. Jona: Oct 19 is not billed twice (Oct 20 - 30)', [c3.start, c3.end], ['2026-10-20', '2026-10-30']);
  } catch (e) { results.push({ n: 'EXCEPTION', ok: false, g: e.message + '\n' + e.stack, wnt: '' }); }
  let bad = 0;
  for (const r of results) { if (r.ok) console.log('  PASS  ' + r.n); else { bad++; console.log('  FAIL  ' + r.n + '\n        got  ' + JSON.stringify(r.g) + '\n        want ' + JSON.stringify(r.wnt)); } }
  console.log('\n' + (results.length - bad) + '/' + results.length + ' passed'); process.exit(bad ? 1 : 0);
}, 700);
