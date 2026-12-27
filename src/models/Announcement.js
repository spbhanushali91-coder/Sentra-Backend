const mongoose = require('mongoose');

// A campus notice posted by an admin. Shown to everyone who is signed in.
const announcementSchema = new mongoose.Schema(
  {
    title: { type: String, required: [true, 'Title is required.'], trim: true, maxlength: 150 },
    message: { type: String, required: [true, 'Message is required.'], trim: true, maxlength: 1000 },
    postedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true }
);

announcementSchema.index({ createdAt: -1 });

module.exports = mongoose.model('Announcement', announcementSchema);
