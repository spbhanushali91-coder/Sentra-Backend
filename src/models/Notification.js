
const mongoose = require('mongoose');

// task_assigned   -> sent to staff when admin assigns a report
// task_escalated  -> sent to every admin when staff does not accept in time
// report_received -> sent to the student when their report is saved
// report_status   -> sent to the student when report status changes
// sos_alert       -> sent to every active admin when a student presses SOS
// sos_reminder    -> sent to admins while an SOS is still open
// sos_seen        -> sent to the student when an admin sees their SOS

const TYPES = [
  'task_assigned',
  'task_escalated',
  'report_received',
  'report_status',
  'report_feedback',
  'report_message',

  'sos_alert',
  'sos_reminder',
  'sos_seen',

  // SOS response workflow
  'sos_assigned',
  'sos_staff_accepted',
  'sos_help_approaching',
  'sos_staff_arrived',
  'sos_arrival_response',
  'sos_cancellation_requested',
  'sos_cancellation_reviewed',
  'sos_problem_solved',
  'sos_priority_updated',
  'sos_resolved',
];

const notificationSchema = new mongoose.Schema(
  {
    recipient: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },

    type: {
      type: String,
      enum: {
        values: TYPES,
        message: 'Invalid notification type.',
      },
      required: true,
    },

    referenceId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 20,
    },

    // Unique identity of the SOS timeline event that generated this alert.
    // Used only for event-based SOS workflow notifications.
    eventKey: {
      type: String,
      trim: true,
      maxlength: 100,
      default: null,
    },

    title: {
      type: String,
      trim: true,
      maxlength: 150,
      default: '',
    },

    category: {
      type: String,
      trim: true,
      maxlength: 40,
      default: '',
    },

    message: {
      type: String,
      trim: true,
      maxlength: 300,
      default: '',
    },

    // Never expose handler names to students.
    from: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    status: {
      type: String,
      trim: true,
      maxlength: 20,
      default: '',
    },

    // Accepted by staff/admin or read by student.
    ackAt: {
      type: Date,
      default: null,
    },

    // Used by the task escalation sweep.
    escalatedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

// Pending notifications for a user.
notificationSchema.index({
  recipient: 1,
  ackAt: 1,
  createdAt: -1,
});

// Task escalation sweep.
notificationSchema.index({
  ackAt: 1,
  escalatedAt: 1,
  createdAt: 1,
});

// Prevent duplicate notifications for the same recipient,
// notification type, SOS case and timeline event.
//
// Legacy notifications without eventKey are excluded.
notificationSchema.index(
  {
    recipient: 1,
    type: 1,
    referenceId: 1,
    eventKey: 1,
  },
  {
    unique: true,
    partialFilterExpression: {
      eventKey: { $type: 'string' },
    },
    name: 'unique_sos_event_notification',
  }
);

notificationSchema.statics.TYPES = TYPES;

// Alerts the person has not accepted/read yet.
notificationSchema.statics.pendingFor = function (userId) {
  return this.find({
    recipient: userId,
    ackAt: null,
  })
    .sort({ createdAt: -1 })
    .limit(50);
};

// Task alerts nobody accepted before the cutoff.
notificationSchema.statics.dueForEscalation = function (cutoff) {
  return this.find({
    type: 'task_assigned',
    ackAt: null,
    escalatedAt: null,
    createdAt: { $lte: cutoff },
  }).limit(100);
};

// Safe browser response.
notificationSchema.methods.toClient = function () {
  return {
    id: String(this._id),
    type: this.type,
    ref: this.referenceId,
    title: this.title,
    category: this.category,
    message: this.message,
    from: this.from,
    status: this.status,
    createdAt: this.createdAt,
    ackAt: this.ackAt,
  };
};

module.exports = mongoose.model('Notification', notificationSchema);
