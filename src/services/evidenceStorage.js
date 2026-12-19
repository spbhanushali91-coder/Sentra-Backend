    const crypto = require('crypto');
const { Readable } = require('stream');
const { getCloudinary } = require('../config/cloudinary');
const { ALLOWED } = require('../middleware/upload');

const FOLDER = 'sentra/evidence';

class StorageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StorageError';
  }
}

const FORMAT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf' };

// Uploads a Buffer as a PRIVATE ("authenticated") asset. The public id is a random UUID,
// so it never contains a user id, name or report reference.
function uploadBuffer(buffer, mimeType) {
  const cloudinary = getCloudinary();
  const resourceType = ALLOWED[mimeType];
  if (!resourceType) return Promise.reject(new StorageError('Unsupported file type.'));

  const options = {
    folder: FOLDER,
    public_id: crypto.randomUUID(),
    resource_type: resourceType,
    type: 'authenticated', // not reachable without a signed request
    overwrite: false,
    use_filename: false,
    unique_filename: false,
  };
  // Try to strip metadata (EXIF/GPS) from the stored original. Not possible for PDFs (raw files).
  if (resourceType === 'image') options.transformation = [{ flags: 'strip_profile' }];

  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(options, (err, result) => {
      if (err || !result) {
        console.error('Cloudinary upload failed:', err?.message || err);
        return reject(new StorageError('Could not store the file. Please try again.'));
      }
      resolve({
        publicId: result.public_id,
        resourceType: result.resource_type,
        deliveryType: result.type,
        format: result.format || FORMAT[mimeType],
        bytes: result.bytes,
      });
    });
    stream.end(buffer);
  });
}

// Deletes an asset. Retries up to 3 times. Never throws: on final failure it logs the
// public id so the orphan can be removed by hand. Returns true when the file is gone.
async function destroyAsset(asset, attempts = 3) {
  const cloudinary = getCloudinary();
  for (let i = 1; i <= attempts; i++) {
    try {
      const r = await cloudinary.uploader.destroy(asset.publicId, {
        resource_type: asset.resourceType,
        type: asset.deliveryType || 'authenticated',
        invalidate: true,
      });
      if (r.result === 'ok' || r.result === 'not found') return true;
    } catch (err) {
      console.error(`Cloudinary delete attempt ${i} failed:`, err?.message || err);
    }
    await new Promise((r) => setTimeout(r, 300 * i));
  }
  console.error('ORPHANED CLOUDINARY FILE (delete manually):', asset.resourceType, asset.publicId);
  return false;
}

// Signed URL, used ONLY inside the backend; never sent to a client.
function signedUrl(asset) {
  return getCloudinary().url(asset.publicId, {
    resource_type: asset.resourceType,
    type: asset.deliveryType || 'authenticated',
    sign_url: true,
    secure: true,
  });
}

// Fetches the private asset and returns a Node stream the route can pipe to the response.
async function openAssetStream(asset) {
  let res;
  try {
    res = await fetch(signedUrl(asset));
  } catch (err) {
    console.error('Cloudinary fetch failed:', err?.message || err);
    throw new StorageError('Could not read the file. Please try again.');
  }
  if (!res.ok || !res.body) {
    console.error('Cloudinary fetch status:', res.status, asset.publicId);
    throw new StorageError('Could not read the file. Please try again.');
  }
  return { stream: Readable.fromWeb(res.body), contentLength: res.headers.get('content-length') };
}

module.exports = { uploadBuffer, destroyAsset, openAssetStream, signedUrl, StorageError };
const { alertTaskAssigned, retractTaskAlerts } = require('../services/realtime');