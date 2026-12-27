
const PDFDocument = require('pdfkit');

// ---------------------------------------------------------------------------------------------
// SENTRA EMERGENCY SUMMARY PDF
//
// buildSosPdf(sos, audience) -> Promise<Buffer>
//
// Admin copy:
//   - Student and assigned staff details
//   - Exact location and GPS history
//   - Complete response timeline
//   - Internal notes and final closure details
//
// Student / Staff copy:
//   - Emergency and student-facing information
//   - No admin identities or internal notes
//   - No exact GPS coordinates
//
// PDF is generated from the finalized SOS record.
// ---------------------------------------------------------------------------------------------

const TIME_ZONE = process.env.PDF_TIME_ZONE || 'Asia/Kolkata';

const STATUS_LABELS = {
  resolved: 'Resolved',
  closed_unconfirmed: 'Closed without student confirmation',
  cancelled: 'Cancelled',
};

const EVENT_LABELS = {
  received: 'SOS received',
  repeat_press: 'SOS pressed again',
  seen: 'Seen by the campus team',
  call_student: 'Call to student logged',
  call_security: 'Call to campus security logged',
  call_staff: 'Call to staff logged',
  call_admin: 'Call to admin desk logged',
  student_safe: 'Student confirmed safe',
  student_cancelled: 'Cancelled by student',
  reminder: 'Reminder sent',
  staff_assigned: 'Staff assigned',
  staff_reassigned: 'Staff changed',
  staff_acknowledged: 'Staff accepted',
  help_approaching: 'Help approaching',
  staff_nearby: 'GPS showed staff nearby',
  staff_arrived: 'Staff reported arrival',
  arrival_confirmed: 'Student confirmed arrival',
  arrival_disputed: 'Student reported staff had not arrived',
  priority_set: 'Priority set',
  cancellation_requested: 'Cancellation requested',
  cancellation_approved: 'Cancellation approved',
  cancellation_rejected: 'Cancellation rejected',
  problem_solved_submitted: 'Student response submitted',
  gps_updated: 'Location sharing updated',
  resolved: 'Case resolved',
  closed_unconfirmed: 'Case closed without confirmation',
};

const ADMIN_ONLY_EVENTS = [
  'reminder',
  'call_security',
  'gps_updated',
];

const OUTCOMES = {
  fully_solved: 'Fully solved',
  partially_solved: 'Partially solved',
  not_solved: 'Not solved',
};

const safe = (value) => {
  if (value === null || value === undefined || value === '') {
    return 'Not available';
  }

  return String(value)
    .replace(/\r\n?/g, '\n')
    .replace(/[^\n\x20-\x7E\xA0-\xFF\u2018\u2019\u201C\u201D\u2013\u2014]/g, '?');
};

const when = (value) => {
  if (!value) return 'Not recorded';

  const date = new Date(value);

  if (Number.isNaN(date.getTime())) {
    return 'Not recorded';
  }

  return date.toLocaleString('en-IN', {
    timeZone: TIME_ZONE,
    dateStyle: 'medium',
    timeStyle: 'short',
  });
};

const yesNo = (value) => (value ? 'Yes' : 'No');

function point(record) {
  if (!record) return 'Location not available';

  const lat = Number(record.lat);
  const lng = Number(record.lng);

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return 'Invalid location coordinates';
  }

  const accuracy = Number(record.accuracy);

  return (
    `${lat.toFixed(6)}, ${lng.toFixed(6)}` +
    (Number.isFinite(accuracy) && accuracy >= 0
      ? ` (accuracy ${Math.round(accuracy)} m)`
      : '')
  );
}

function heading(doc, title) {
  if (doc.y > doc.page.height - 120) {
    doc.addPage();
  }

  doc.moveDown(0.8);

  doc
    .font('Helvetica-Bold')
    .fontSize(13)
    .fillColor('#1b2a4a')
    .text(safe(title), doc.page.margins.left);

  doc.moveDown(0.3);

  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor('#000000');
}

function row(doc, label, value) {
  const left = doc.page.margins.left;

  doc
    .font('Helvetica-Bold')
    .fontSize(10.5)
    .fillColor('#000000')
    .text(`${safe(label)}: `, left, doc.y, {
      continued: true,
    });

  doc
    .font('Helvetica')
    .fontSize(10.5)
    .fillColor('#000000')
    .text(safe(value), {
      width:
        doc.page.width -
        doc.page.margins.left -
        doc.page.margins.right,
    });
}

function buildSosPdf(sos, audience) {
  const isAdmin = audience === 'admin';

  return new Promise((resolve, reject) => {
    if (!sos) {
      reject(new Error('SOS record is required to generate the PDF.'));
      return;
    }

    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      bufferPages: true,
      info: {
        Title: 'SENTRA Emergency Summary',
        Author: 'SENTRA',
        Subject: 'Finalized campus emergency record',
      },
    });

    const chunks = [];

    doc.on('data', (chunk) => chunks.push(chunk));

    doc.on('end', () => {
      resolve(Buffer.concat(chunks));
    });

    doc.on('error', reject);

    try {
      const student = sos.student || {};
      const assignment = sos.assignment || null;
      const assignedStaff = assignment?.staff || null;

      const events = Array.isArray(sos.events)
        ? sos.events
        : [];

      const gpsRecords = Array.isArray(sos.gpsHistory)
        ? sos.gpsHistory
        : [];

      const responses = Array.isArray(sos.problemSolvedResponses)
        ? sos.problemSolvedResponses
        : [];

      // ---------------------------------------------------------------------------------------
      // DOCUMENT TITLE
      // ---------------------------------------------------------------------------------------

      doc
        .font('Helvetica-Bold')
        .fontSize(18)
        .fillColor('#1b2a4a')
        .text('SENTRA - Emergency Summary');

      doc
        .font('Helvetica')
        .fontSize(10)
        .fillColor('#555555')
        .text(
          isAdmin
            ? 'Admin copy - confidential'
            : 'Student / Staff copy'
        );

      // ---------------------------------------------------------------------------------------
      // EMERGENCY DETAILS
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Emergency');

      row(doc, 'SOS ID', sos.referenceId);
      row(doc, 'Raised on', when(sos.createdAt));

      row(
        doc,
        'Final status',
        STATUS_LABELS[sos.status] || sos.status
      );

      row(doc, 'Priority', sos.priority || 'Not set');
      row(doc, 'Description', sos.description);

      // ---------------------------------------------------------------------------------------
      // STUDENT DETAILS
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Student');

      row(doc, 'Name', student.name);
      row(doc, 'Roll number', student.rollNo);
      row(doc, 'Department', student.department);
      row(doc, 'Year', student.year);
      row(doc, 'Phone', student.phone);

      // ---------------------------------------------------------------------------------------
      // LOCATION
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Location');

      row(doc, 'Place given', sos.place);

      if (!isAdmin) {
        row(
          doc,
          'Location shared',
          yesNo(sos.location || gpsRecords.length > 0)
        );
      } else {
        row(
          doc,
          'Location sent with SOS',
          sos.location ? point(sos.location) : 'Not shared'
        );

        row(doc, 'GPS points recorded', gpsRecords.length);

        for (const role of ['student', 'staff']) {
          const records = gpsRecords.filter(
            (record) => record.role === role
          );

          if (!records.length) continue;

          const who = role === 'student' ? 'Student' : 'Staff';

          const first = records[0];
          const last = records[records.length - 1];

          row(
            doc,
            `${who}, first GPS record`,
            `${point(first)} at ${when(first.recordedAt)}`
          );

          if (records.length > 1) {
            row(
              doc,
              `${who}, latest GPS record`,
              `${point(last)} at ${when(last.recordedAt)}`
            );
          }
        }
      }

      // ---------------------------------------------------------------------------------------
      // ASSIGNED STAFF
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Assigned staff');

      if (assignedStaff) {
        row(doc, 'Name', assignment.staffName || assignedStaff.name);

        if (isAdmin) {
          row(doc, 'Phone', assignedStaff.phone);
        }

        row(doc, 'Assignment stage', assignment.stage);

        row(
          doc,
          'Assigned on',
          when(assignment.assignedAt)
        );

        row(
          doc,
          'Accepted on',
          when(assignment.acceptedAt)
        );

        row(
          doc,
          'Help approaching',
          when(assignment.approachingAt)
        );
      } else {
        doc
          .font('Helvetica')
          .fontSize(10.5)
          .text('No staff member was assigned.');
      }

      // ---------------------------------------------------------------------------------------
      // ARRIVAL VERIFICATION
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Arrival verification');

      row(
        doc,
        'GPS showed staff nearby',
        assignment?.nearbyAt
          ? when(assignment.nearbyAt)
          : 'No'
      );

      row(
        doc,
        'Staff reported arrival',
        assignment?.arrivedAt
          ? when(assignment.arrivedAt)
          : 'No'
      );

      row(
        doc,
        'Student confirmed arrival',
        assignment?.confirmedAt
          ? when(assignment.confirmedAt)
          : 'No'
      );

      // ---------------------------------------------------------------------------------------
      // STUDENT PROBLEM-SOLVED RESPONSES
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Student responses');

      if (!responses.length) {
        doc
          .font('Helvetica')
          .fontSize(10.5)
          .text('No response was submitted.');
      }

      responses.forEach((response, index) => {
        row(
          doc,
          `Response ${index + 1} submitted`,
          when(response.submittedAt)
        );

        row(
          doc,
          'Outcome',
          OUTCOMES[response.outcome] || response.outcome
        );

        row(
          doc,
          'Help received',
          yesNo(response.helpReceived)
        );

        row(
          doc,
          'More help needed',
          yesNo(response.furtherAssistance)
        );

        row(
          doc,
          'Student description',
          response.description
        );

        doc.moveDown(0.3);
      });

      // ---------------------------------------------------------------------------------------
      // CANCELLATION
      // ---------------------------------------------------------------------------------------

      const cancellation = sos.cancellation;

      if (
        cancellation &&
        cancellation.status &&
        cancellation.status !== 'none'
      ) {
        heading(doc, 'Cancellation request');

        row(doc, 'Reason given', cancellation.reason);

        row(
          doc,
          'Requested on',
          when(cancellation.requestedAt)
        );

        row(doc, 'Decision', cancellation.status);

        if (isAdmin) {
          row(
            doc,
            'Reviewed on',
            when(cancellation.reviewedAt)
          );

          row(
            doc,
            'Decided by',
            cancellation.reviewerName
          );

          row(
            doc,
            'Decision note',
            cancellation.decisionNote
          );
        }
      }

      // ---------------------------------------------------------------------------------------
      // RESPONSE TIMELINE
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Response timeline');

      if (!events.length) {
        doc
          .font('Helvetica')
          .fontSize(10.5)
          .text('No timeline events recorded.');
      }

      events.forEach((event) => {
        if (!isAdmin && ADMIN_ONLY_EVENTS.includes(event.type)) {
          return;
        }

        let line =
          `${when(event.at)} - ` +
          `${EVENT_LABELS[event.type] || event.type}`;

        if (isAdmin) {
          if (event.actorName && event.type !== 'gps_updated') {
            line += ` (${event.actorName})`;
          }

          if (event.note) {
            line += `: ${event.note}`;
          }
        } else if (
          event.type === 'staff_assigned' ||
          event.type === 'staff_reassigned'
        ) {
          // Staff name is already visible to the student.
          if (event.note) {
            line += `: ${event.note}`;
          }
        }

        doc
          .font('Helvetica')
          .fontSize(10)
          .fillColor('#000000')
          .text(
            safe(line),
            doc.page.margins.left,
            doc.y,
            {
              width:
                doc.page.width -
                doc.page.margins.left -
                doc.page.margins.right,
            }
          );
      });

      // ---------------------------------------------------------------------------------------
      // FINAL RESOLUTION
      // ---------------------------------------------------------------------------------------

      heading(doc, 'Final resolution');

      row(
        doc,
        'Status',
        STATUS_LABELS[sos.status] || sos.status
      );

      row(
        doc,
        'Closed on',
        when(sos.closedAt || sos.cancelledAt)
      );

      row(
        doc,
        'Student confirmed safe',
        sos.studentSafeAt
          ? when(sos.studentSafeAt)
          : 'No'
      );

      if (isAdmin) {
        row(doc, 'Closed by', sos.closedByName);
        row(doc, 'Closing note', sos.closeNote || 'None');
      }

      // ---------------------------------------------------------------------------------------
      // PAGE NUMBERS
      // ---------------------------------------------------------------------------------------

      const range = doc.bufferedPageRange();

      for (
        let pageIndex = range.start;
        pageIndex < range.start + range.count;
        pageIndex += 1
      ) {
        doc.switchToPage(pageIndex);

        const footerY = doc.page.height - 35;

        doc
          .font('Helvetica')
          .fontSize(8)
          .fillColor('#777777')
          .text(
            `SENTRA Emergency Summary | Page ${pageIndex + 1} of ${range.count}`,
            doc.page.margins.left,
            footerY,
            {
              width:
                doc.page.width -
                doc.page.margins.left -
                doc.page.margins.right,
              align: 'center',
            }
          );
      }

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

module.exports = { buildSosPdf };
