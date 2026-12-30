// CSV / PDF export of reports for the admin. Takes Incident.toAdminView() objects.
// Internal notes, history and chat are never exported; an anonymous reporter is never named.
const PDFDocument = require('pdfkit');

const TZ = 'Asia/Kolkata';
const COLUMNS = [
  ['Reference', (r) => r.id],
  ['Title', (r) => r.title],
  ['Category', (r) => r.category],
  ['Priority', (r) => r.priority || 'Normal'],
  ['Status', (r) => r.status],
  ['Location', (r) => r.location],
  ['Incident date', (r) => r.date],
  ['Submitted', (r) => (r.createdAt ? new Date(r.createdAt).toLocaleString('en-IN', { timeZone: TZ }) : '')],
  ['Reporter', (r) => (r.anon ? 'Identity withheld' : r.who || 'Not available')],
  ['Assigned staff', (r) => r.assignee || 'Not assigned'],
  ['Outcome', (r) => r.outcome],
];

// A cell starting with = + - @ would run as a formula in Excel, so it gets a leading quote.
const cell = (v) => {
  let s = String(v ?? '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
};

// The BOM makes Excel read Hindi and other non-English text correctly.
const buildCsv = (reports) =>
  '\uFEFF' + [COLUMNS.map(([h]) => cell(h)), ...reports.map((r) => COLUMNS.map(([, get]) => cell(get(r))))]
    .map((row) => row.join(','))
    .join('\r\n');

// One block per report (easier to read than an 11-column table). Built-in PDF fonts cover English only.
const buildPdf = (reports) =>
  new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(18).fillColor('#12274a').text('SENTRA - Incident reports');
    doc.font('Helvetica').fontSize(9).fillColor('#596884')
      .text(`Generated ${new Date().toLocaleString('en-IN', { timeZone: TZ })} | ${reports.length} report(s) | Confidential`);

    for (const r of reports) {
      doc.moveDown(1.2);
      if (doc.y > 680) doc.addPage();
      doc.font('Helvetica-Bold').fontSize(12).fillColor('#12274a').text(`${r.id}  ${r.title || ''}`);
      doc.fontSize(10).fillColor('#000000');
      for (const [label, get] of COLUMNS.slice(2)) {
        doc.font('Helvetica-Bold').text(label + ': ', { continued: true }).font('Helvetica').text(String(get(r) || '-'));
      }
    }
    doc.end();
  });

module.exports = { buildCsv, buildPdf };
