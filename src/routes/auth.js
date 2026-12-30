
const express = require('express');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { SELF_SIGNUP_ROLES, ROLES } = require('../config/constants');
const { signToken, requireAuth } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');

const router = express.Router();

const str = (v) => (typeof v === 'string' ? v : '');
const EMAIL_RE = /^\S+@\S+\.\S+$/;
const PHONE_RE = /^\+?\d{10,15}$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  key: (req) => `${req.ip}|${str(req.body?.email).toLowerCase()}`,
});

const CONTACT_FIELDS = {
  student: ['phone', 'rollNo', 'department', 'year'],
  staff: ['phone', 'department', 'staffId', 'designation', 'availability'],
  admin: ['phone'],
};

const LIMITS = {
  rollNo: 30,
  department: 80,
  year: 20,
  staffId: 30,
  designation: 80,
};

const AVAILABILITY_OPTIONS = ['available', 'busy', 'offline'];

function contactFrom(body, role) {
  const data = {};
  const errors = {};

  for (const field of CONTACT_FIELDS[role] || []) {
    if (body?.[field] === undefined) continue;

    let value = str(body[field]).trim();

    if (field === 'phone') {
      value = value.replace(/[\s()-]/g, '');

      if (value && !PHONE_RE.test(value)) {
        errors.phone = 'Enter a valid mobile number.';
      }
    } else if (field === 'availability') {
      value = value.toLowerCase();

      if (!AVAILABILITY_OPTIONS.includes(value)) {
        errors.availability = 'Choose a valid availability status.';
      }
    } else if (value.length > LIMITS[field]) {
      errors[field] = `${field} is too long.`;
    }

    data[field] = value;
  }

  return { data, errors };
}

function validateRegistrationDetails(data, role, errors) {
  if (role === 'student') {
    if (!data.phone) errors.phone = 'Mobile number is required.';
    if (!data.rollNo) errors.rollNo = 'Roll number is required.';
    if (!data.department) errors.department = 'Department is required.';
    if (!data.year) errors.year = 'Year is required.';
  }

  if (role === 'staff') {
    if (!data.phone) errors.phone = 'Mobile number is required.';
    if (!data.department) errors.department = 'Department is required.';
    if (!data.staffId) errors.staffId = 'Staff ID is required.';
    if (!data.designation) errors.designation = 'Designation is required.';

    if (!data.availability) {
      errors.availability = 'Select your availability.';
    }
  }
}

router.post('/register', async (req, res, next) => {
  try {
    const name = str(req.body.name).trim();
    const email = str(req.body.email).trim().toLowerCase();
    const password = str(req.body.password);
    const role = str(req.body.role);

    const errors = {};

    if (name.length < 2) errors.name = 'Enter your full name.';
    if (!EMAIL_RE.test(email)) errors.email = 'Enter a valid email address.';
    if (password.length < 8) errors.password = 'Use at least 8 characters.';
    if (password.length > 72) errors.password = 'Password must be 72 characters or fewer.';

    if (!SELF_SIGNUP_ROLES.includes(role)) {
      errors.role = 'Administrator accounts are issued by your institution.';
    }

    const contact = contactFrom(req.body, role);
    Object.assign(errors, contact.errors);

    validateRegistrationDetails(contact.data, role, errors);

    if (Object.keys(errors).length) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    if (await User.exists({ email })) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists. Sign in instead.',
      });
    }

    const user = await User.create({
      ...contact.data,
      name,
      email,
      role,
            isApproved: role !== 'staff', // staff waits for admin approval before getting assigned work
      passwordHash: await User.hashPassword(password),
    });

    // Tell open admin screens, so a new staff sign-up shows without a refresh.
    if (role === 'staff') require('../services/realtime').emitToAdmins('users:changed', {});    
    res.status(201).json({
      success: true,
      message: 'Account created. Sign in to continue.',
      user,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        message: 'An account with this email already exists. Sign in instead.',
      });
    }

    next(err);
  }
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = str(req.body.email).trim().toLowerCase();
    const password = str(req.body.password);
    const role = str(req.body.role);

    if (!EMAIL_RE.test(email) || !password || !ROLES.includes(role)) {
      return res.status(400).json({
        success: false,
        message: 'Enter your email, password and role.',
      });
    }

    const user = await User.findOne({ email }).select('+passwordHash');

    const ok = await (
      user
        ? user.verifyPassword(password)
        : bcrypt.compare(password, DUMMY_HASH).then(() => false)
    );

    if (!user || !ok || !user.isActive) {
      return res.status(401).json({
        success: false,
        message: 'Email or password is incorrect. New here? Create an account first.',
      });
    }

    if (user.role !== role) {
      return res.status(403).json({
        success: false,
        message: `This account is registered as ${user.role}. Go back and choose ${user.role}.`,
      });
    }

    if (user.role === 'staff' && user.isApproved === false) {
      return res.status(403).json({
        success: false,
        message: 'Your staff account is waiting for admin approval.',
      });
    }    
    user.lastLoginAt = new Date();

    try {
      await User.updateOne(
        { _id: user._id },
        { $set: { lastLoginAt: user.lastLoginAt } },
        { timestamps: false }
      );
    } catch (e) {
      console.error('Could not save lastLoginAt:', e.message);
    }

    res.json({
      success: true,
      token: signToken(user),
      user,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ success: true, user: req.user });
});

// Update your own profile details.
router.patch('/me', requireAuth, async (req, res, next) => {
  try {
    const { data, errors } = contactFrom(req.body, req.user.role);

    if (Object.keys(errors).length) {
      return res.status(400).json({
        success: false,
        message: Object.values(errors)[0],
        errors,
      });
    }

    if (!Object.keys(data).length) {
      return res.status(400).json({
        success: false,
        message: 'Nothing to update.',
      });
    }

    const user = await User.findByIdAndUpdate(
      req.user._id,
      { $set: data },
      { new: true, runValidators: true }
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Account not found.',
      });
    }

    res.json({
      success: true,
      message: 'Details saved.',
      user,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
