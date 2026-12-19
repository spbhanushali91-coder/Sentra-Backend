const express = require('express');
const bcrypt = require('bcryptjs');
const User = require('../models/User');
const { SELF_SIGNUP_ROLES, ROLES } = require('../config/constants');
const { signToken, requireAuth } = require('../middleware/auth');
const rateLimit = require('../middleware/rateLimit');

const router = express.Router();
const str = (v) => (typeof v === 'string' ? v : ''); // objects ({$ne:null}) ko string nahi maante
const EMAIL_RE = /^\S+@\S+\.\S+$/;
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12); // unknown email par bhi same time lage

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, max: 10,
  key: (req) => `${req.ip}|${str(req.body?.email).toLowerCase()}`,
});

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
    if (!SELF_SIGNUP_ROLES.includes(role)) errors.role = 'Administrator accounts are issued by your institution.';
    if (Object.keys(errors).length) return res.status(400).json({ success: false, message: Object.values(errors)[0], errors });

    if (await User.exists({ email }))
      return res.status(409).json({ success: false, message: 'An account with this email already exists. Sign in instead.' });

    const user = await User.create({ name, email, role, passwordHash: await User.hashPassword(password) });
    res.status(201).json({ success: true, message: 'Account created. Sign in to continue.', user });
  } catch (err) {
    if (err.code === 11000)
      return res.status(409).json({ success: false, message: 'An account with this email already exists. Sign in instead.' });
    next(err);
  }
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const email = str(req.body.email).trim().toLowerCase();
    const password = str(req.body.password);
    const role = str(req.body.role);
    if (!EMAIL_RE.test(email) || !password || !ROLES.includes(role))
      return res.status(400).json({ success: false, message: 'Enter your email, password and role.' });

    const user = await User.findOne({ email }).select('+passwordHash');
    const ok = await (user ? user.verifyPassword(password) : bcrypt.compare(password, DUMMY_HASH).then(() => false));
    if (!user || !ok || !user.isActive)
      return res.status(401).json({ success: false, message: 'Email or password is incorrect. New here? Create an account first.' });

    if (user.role !== role)
      return res.status(403).json({ success: false, message: `This account is registered as ${user.role}. Go back and choose ${user.role}.` });

    res.json({ success: true, token: signToken(user), user });
  } catch (err) { next(err); }
});

router.get('/me', requireAuth, (req, res) => res.json({ success: true, user: req.user }));

module.exports = router;