
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const { ROLES } = require('../config/constants');

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required.'],
      trim: true,
      minlength: 2,
      maxlength: 80,
    },

    email: {
      type: String,
      required: [true, 'Email is required.'],
      trim: true,
      lowercase: true,
      maxlength: 254,
      match: [/^\S+@\S+\.\S+$/, 'Enter a valid email address.'],
    },

    passwordHash: {
      type: String,
      required: true,
      select: false,
    },

    // Common contact details
    phone: {
      type: String,
      default: '',
      set: (v) =>
        typeof v === 'string' ? v.replace(/[\s()-]/g, '') : v,
      match: [/^\+?\d{10,15}$/, 'Enter a valid mobile number.'],
    },

    // Student details
    rollNo: {
      type: String,
      trim: true,
      maxlength: 30,
      default: '',
    },

    department: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    year: {
      type: String,
      trim: true,
      maxlength: 20,
      default: '',
    },

    // Staff details
    staffId: {
      type: String,
      trim: true,
      maxlength: 30,
      default: '',
    },

    designation: {
      type: String,
      trim: true,
      maxlength: 80,
      default: '',
    },

    // Staff availability for emergency assignments
    availability: {
      type: String,
      enum: ['available', 'busy', 'offline'],
      default: 'available',
    },

    role: {
      type: String,
      enum: {
        values: ROLES,
        message: 'Invalid role.',
      },
      required: true,
      index: true,
    },

    isActive: {
      type: Boolean,
      default: true,
    },

    // New staff sign-ups stay false until an admin approves them. Old accounts count as approved.
    isApproved: {
      type: Boolean,
      default: true,
    },
    
    lastLoginAt: {
      type: Date,
    },
  },
  {
    timestamps: true,

    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        ret.id = String(ret._id);
        delete ret._id;
        delete ret.__v;
        delete ret.passwordHash;
        return ret;
      },
    },
  }
);

userSchema.index({ email: 1 }, { unique: true });

userSchema.statics.hashPassword = (plain) =>
  bcrypt.hash(plain, 12);

userSchema.methods.verifyPassword = function (plain) {
  return bcrypt.compare(plain, this.passwordHash);
};

module.exports = mongoose.model('User', userSchema);
