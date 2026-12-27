const PDFDocument = require('pdfkit');

// Acknowledgment receipt: reference ID, date and category only. No description, location or files.
// An anonymous report carries no name.
const TIME_ZONE = process.env.PDF_TIME_ZONE || 'Asia/Kolkata';

function buildReceiptPdf(incident, reporterName) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A5', margin: 40 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.font('Helvetica-Bold').fontSize(16).text('SENTRA - Acknowledgment Receipt');
    doc.moveDown();

    const rows = [
      ['Reference ID', incident.referenceId],
      ['Submitted on', new Date(incident.createdAt).toLocaleString('en-IN', { timeZone: TIME_ZONE, dateStyle: 'medium', timeStyle: 'short' })],
      ['Category', incident.category],
      // The built-in font prints Latin letters only.
      ['Reported by', incident.anonymous ? 'Anonymous' : String(reporterName || '').replace(/[^\x20-\x7E\xA0-\xFF]/g, '?')],
    ];
    doc.fontSize(11);
    for (const [label, value] of rows) {
      doc.font('Helvetica-Bold').text(`${label}: `, { continued: true }).font('Helvetica').text(value);
      doc.moveDown(0.3);
    }

    doc.moveDown().fontSize(9).text('This receipt confirms that your report was received. Keep the reference ID to track it.');
    doc.end();
  });
}

module.exports = { buildReceiptPdf };
