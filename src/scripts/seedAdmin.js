require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/User');
(async () => {
  const email = (process.env.ADMIN_EMAIL || 'admin@campus.edu').trim().toLowerCase();
  const name = process.env.ADMIN_NAME || 'Admin Desk';
  const password = process.env.ADMIN_PASSWORD;
  if (!password || password.length < 8) {
    console.error('Set ADMIN_PASSWORD (min 8 chars) in the command.');
    process.exit(1);
  }
  await mongoose.connect(process.env.MONGO_URI);
  await User.init();
  const existing = await User.findOne({ email });
  if (existing) {
    if (process.argv.includes('--reset-password')) {
      existing.passwordHash = await User.hashPassword(password);
      existing.role = 'admin';
      await existing.save();
      console.log(`Admin ${email}: password reset.`);
    } else {
      console.log(`Admin ${email} already exists. Nothing changed.`);
    }
  } else {
    await User.create({ name, email, role: 'admin', passwordHash: await User.hashPassword(password) });
    console.log(`Admin ${email} created.`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error('Seed failed:', e.message); process.exit(1); });