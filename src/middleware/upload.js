const multer = require('multer');

const MAX_FILE_BYTES = 5 * 1024 * 1024;

// allowed mimetype -> Cloudinary resource_type (images as "image", PDF as "raw")
// SVG is deliberately NOT allowed (it can carry scripts).
const ALLOWED = {
  'image/png': 'image',
  'image/jpeg': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'application/pdf': 'raw',
};

class UploadError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UploadError';
  }
}

// memoryStorage: the file lives only in RAM (req.file.buffer). Nothing is written to disk.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 20 },
  fileFilter: (req, file, cb) =>
    ALLOWED[file.mimetype]
      ? cb(null, true)
      : cb(new UploadError('Choose an image (PNG, JPG, GIF, WebP) or a PDF file.')),
});

// The browser-sent mimetype can be faked, so also check the real file header bytes.
function matchesSignature(buffer, mime) {
  const b = buffer.subarray(0, 12);
  const text = (from, to) => b.subarray(from, to).toString('latin1');
  switch (mime) {
    case 'image/png': return b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    case 'image/jpeg': return b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]));
    case 'image/gif': return text(0, 4) === 'GIF8';
    case 'image/webp': return text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP';
    case 'application/pdf': return text(0, 4) === '%PDF';
    default: return false;
  }
}

module.exports = { upload, matchesSignature, UploadError, ALLOWED, MAX_FILE_BYTES };