require('dotenv').config();
const fs = require('fs');
const { getCloudinary } = require('../config/cloudinary');
const { uploadBuffer, destroyAsset, openAssetStream } = require('../services/evidenceStorage');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

let failed = 0;
const check = (ok, msg) => { console.log(ok ? 'PASS' : 'FAIL', '-', msg); if (!ok) failed++; };
const readAll = async (s) => { const c = []; for await (const x of s) c.push(x); return Buffer.concat(c); };
const created = [];

async function cycle(label, buf, mime) {
  const a = await uploadBuffer(buf, mime);
  created.push(a);
  check(a.deliveryType === 'authenticated', `${label}: stored as private (type=${a.deliveryType}, resource=${a.resourceType})`);
  check(/^sentra\/evidence\/[0-9a-f-]{36}$/.test(a.publicId), `${label}: public id is a random UUID (${a.publicId})`);

  const plain = `https://res.cloudinary.com/${process.env.CLOUDINARY_CLOUD_NAME}/${a.resourceType}/${a.deliveryType}/${a.publicId}`;
  const r = await fetch(plain);
  check(r.status !== 200, `${label}: URL WITHOUT signature is blocked (HTTP ${r.status})`);

  const { stream } = await openAssetStream(a);
  const got = await readAll(stream);
  const same = label === 'PNG' ? got.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) : got.equals(buf);
  check(same, `${label}: backend signed fetch returns the file (${got.length} bytes, original ${buf.length})`);
    return a;
}

(async () => {
  getCloudinary();
  await cycle('PNG', PNG, 'image/png');
  try { await cycle('PDF', PDF, 'application/pdf'); }
  catch (e) { check(false, 'PDF: ' + e.message + '  -> check Cloudinary Settings > Security > "PDF and ZIP files delivery"'); }

  const photo = process.argv[2];
  if (photo) {
    const buf = fs.readFileSync(photo);
    const mime = /\.png$/i.test(photo) ? 'image/png' : 'image/jpeg';
    const a = await uploadBuffer(buf, mime);
    created.push(a);
    const info = await getCloudinary().api.resource(a.publicId, { resource_type: 'image', type: 'authenticated', image_metadata: true });
    const keys = Object.keys(info.image_metadata || {});
    const gps = keys.filter((k) => /gps/i.test(k));
    console.log('INFO - metadata fields still stored:', keys.length, keys.slice(0, 8).join(', '));
    check(gps.length === 0, 'your photo: no GPS fields remain');
  }

  for (const a of created) check(await destroyAsset(a), `deleted ${a.publicId}`);
  console.log(failed ? `\n${failed} CHECK(S) FAILED` : '\nALL CLOUDINARY CHECKS PASSED');
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });