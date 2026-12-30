const mongoose = require('mongoose');

// One entry per admin/staff action or internal note. Never shown to the reporter.
const auditLogSchema = new mongoose.Schema(
  {
    incident: { type: mongoose.Schema.Types.ObjectId, ref: 'Incident', required: true, index: true },
    type: { type: String, enum: ['note', 'status', 'category', 'assign', 'reopen'], required: true },
    by: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    byName: { type: String, required: true },
    byRole: { type: String, enum: ['admin', 'staff'], required: true },
    text: { type: String, trim: true, maxlength: 500, default: '' }, // note text
    from: { type: String, default: '' },
    to: { type: String, default: '' },
    deletedAt: { type: Date, default: null }, // a removed note is hidden, not erased
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

module.exports = mongoose.model('AuditLog', auditLogSchema);
