const express = require('express');
const cors = require('cors');

const app = express();

const origins = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',').map((s) => s.trim());
app.use(cors({ origin: origins }));
app.use(express.json({ limit: '100kb' }));
app.disable('x-powered-by');

app.get('/', (req, res) => {
  res.status(200).json({ success: true, message: 'SENTRA Backend is running successfully!' });
});

app.use('/api/auth', require('./routes/auth'));
app.use('/api/incidents', require('./routes/incidents'));
app.use('/api/users', require('./routes/users'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/sos', require('./routes/sos'));
app.use('/api/admin', require('./routes/admin'));
app.use('/api/campus', require('./routes/campus'));

app.use((req, res) => res.status(404).json({ success: false, message: 'Not found.' }));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return res.status(400).json({ success: false, message: 'Invalid JSON body.' });
  if (err.name === 'StorageError') return res.status(502).json({ success: false, message: err.message });
  if (err.name === 'UploadError') return res.status(400).json({ success: false, message: err.message });
  if (err.name === 'MulterError') {
    const msg = err.code === 'LIMIT_FILE_SIZE' ? 'The file must be 5 MB or smaller.' : 'Invalid file upload.';
    return res.status(400).json({ success: false, message: msg });
  }
  if (err.name === 'ValidationError') {
    const first = Object.values(err.errors)[0]?.message || 'Invalid data.';
    return res.status(400).json({ success: false, message: first });
  }
  console.error(err);
  res.status(500).json({ success: false, message: 'Something went wrong. Please try again.' });
});

module.exports = app;