const mongoose = require('mongoose');

// task_assigned  -> sent to the staff member when the admin assigns a report
// task_escalated -> sent to every admin when the staff member did not accept in time
const TYPES = ['task_assigned', 'task_escalated']; // more types (task_reopened ...) are added here later
// One row per alert. It is saved BEFORE the websocket message is sent, so a staff member who is
// offline still finds the alert waiting when they sign in. ackAt is set when they press "Accept".
const notificationSchema = new mongoose.Schema(
  {
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    type: { type: String, enum: { values: TYPES, message: 'Invalid notification type.' }, required: true },
    referenceId: { type: String, required: true, trim: true, maxlength: 20 }, // the report this alert is about
    title: { type: String, trim: true, maxlength: 150, default: '' },
    category: { type: String, trim: true, maxlength: 40, default: '' },
    message: { type: String, trim: true, maxlength: 300, default: '' },
    from: { type: String, trim: true, maxlength: 80, default: '' }, // task_assigned: the admin's name. task_escalated: the staff member who did not accept    ackAt: { type: Date, default: null }, // staff pressed "Accept"
    escalatedAt: { type: Date, default: null }, // admin was warned because nobody accepted in time
  },
  { timestamps: true }
);

notificationSchema.index({ recipient: 1, ackAt: 1, createdAt: -1 }); // "my pending alerts"
notificationSchema.index({ ackAt: 1, escalatedAt: 1, createdAt: 1 }); // escalation sweep

notificationSchema.statics.TYPES = TYPES;

// Alerts the person has not accepted yet, newest first.
notificationSchema.statics.pendingFor = function (userId) {
  return this.find({ recipient: userId, ackAt: null }).sort({ createdAt: -1 }).limit(50);
};

// task_assigned alerts nobody accepted before `cutoff`, and that were not escalated yet.
notificationSchema.statics.dueForEscalation = function (cutoff) {
  return this.find({ type: 'task_assigned', ackAt: null, escalatedAt: null, createdAt: { $lte: cutoff } }).limit(100);
};

// Safe shape for the browser. Never includes the reporter.
notificationSchema.methods.toClient = function () {
  return {
    id: String(this._id), type: this.type, ref: this.referenceId, title: this.title,
    category: this.category, message: this.message, from: this.from,
    createdAt: this.createdAt, ackAt: this.ackAt,
  };
};

module.exports = mongoose.model('Notification', notificationSchema);