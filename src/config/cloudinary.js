const { v2: cloudinary } = require('cloudinary');

const REQUIRED = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
let configured = false;

// Pehli baar call hone par .env se config karta hai (dotenv pehle load ho chuka hona chahiye).
function getCloudinary() {
  if (!configured) {
    const missing = REQUIRED.filter((k) => !process.env[k]);
    if (missing.length) throw new Error(`Missing in .env: ${missing.join(', ')}`);
    cloudinary.config({
      cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
      api_key: process.env.CLOUDINARY_API_KEY,
      api_secret: process.env.CLOUDINARY_API_SECRET,
      secure: true,
    });
    configured = true;
  }
  return cloudinary;
}

module.exports = { getCloudinary };