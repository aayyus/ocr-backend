// Load environment variables from .env file
require('dotenv').config();

// Import required modules
const express = require('express');
const mysql = require('mysql2/promise');          // MySQL with promise support
const multer = require('multer');                 // Middleware for file uploads
const path = require('path');
const sharp = require('sharp');
const { spawn } = require('child_process');       // To run Python script
const bcrypt = require('bcrypt');                 // Password hashing
const jwt = require('jsonwebtoken');              // Token-based authentication
const cors = require('cors');

const ocr = require('./ocr');
const vision = require('./vision');
const googleVision = require('./googleVision');

const app = express();
const port = process.env.PORT || 3000;
const SECRET_KEY = process.env.SECRET_KEY;

// Exit if SECRET_KEY is not defined
if (!SECRET_KEY) {
  console.error('❌ SECRET_KEY is not defined in .env');
  process.exit(1);
}

// Middleware
app.use(express.json()); // Parse JSON bodies
app.use(cors({ origin: '*', credentials: true })); // Enable CORS

// MySQL configuration
const dbConfig = {
  host: process.env.DB_HOST || 'localhost',
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || '',
  database: process.env.DB_NAME || 'ocr_app',
};

// Create MySQL connection pool
let pool;
(async () => {
  try {
    pool = await mysql.createPool({ ...dbConfig, waitForConnections: true, connectionLimit: 10 });
    console.log('✅ Connected to MySQL');
  } catch (err) {
    console.error('❌ MySQL connection error:', err);
    process.exit(1);
  }
})();

// Uploads are held in memory and discarded after recognition. Render's disk is
// ephemeral, and the previous disk-based flow leaked files whenever OCR threw
// before the unlink, or double-unlinked and masked the original error.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB max
});

// Middleware to authenticate JWT token
function authenticateToken(req, res, next) {
  const auth = req.headers['authorization'];
  if (!auth) return res.sendStatus(401);
  const token = auth.split(' ')[1];

  jwt.verify(token, SECRET_KEY, (err, user) => {
    if (err) return res.sendStatus(403);
    req.user = user;
    next();
  });
}

// Lets the mobile app wake a sleeping Render instance before the user hits a
// real screen, instead of paying ~50s on their first login attempt.
//
// It also reports which readers the process can actually see. Working out why
// /upload fell back to Tesseract otherwise means reading deploy logs and
// guessing whether an environment variable reached the container; this answers
// that in one request. Booleans only -- never the credentials themselves.
app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: process.uptime(),
    readers: {
      claudeVision: vision.isAvailable(),
      googleVision: googleVision.isAvailable(),
      tesseract: true, // bundled, always available
    },
    // Which credential shape was found, to distinguish "not set" from
    // "set but wrong variable name".
    googleAuth: process.env.GOOGLE_VISION_API_KEY
      ? 'api-key'
      : process.env.GOOGLE_SERVICE_ACCOUNT_JSON
        ? 'service-account'
        : 'none',
  });
});

// User registration endpoint
app.post('/register', async (req, res) => {
  const { email, password, name } = req.body;

  if (!email || !password || !name) {
    return res.status(400).json({ error: 'Email, password and name are required' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ error: 'Password must be at least 6 characters' });
  }

  try {
    const [rows] = await pool.execute('SELECT 1 FROM users WHERE email = ?', [email]);
    if (rows.length) return res.status(409).json({ error: 'User already exists' });

    const hash = await bcrypt.hash(password, 10);
    await pool.execute('INSERT INTO users (email, password, name) VALUES (?, ?, ?)', [email, hash, name]);
    res.json({ message: 'Registered' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// User login endpoint
app.post('/login', async (req, res) => {
  const { email, password } = req.body;

  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required' });
  }

  try {
    const [rows] = await pool.execute('SELECT * FROM users WHERE email = ?', [email]);
    if (!rows.length) return res.status(401).json({ error: 'Invalid credentials' });

    const user = rows[0];
    if (!await bcrypt.compare(password, user.password)) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ email: user.email, name: user.name }, SECRET_KEY, { expiresIn: '2h' });
    res.json({ token, user: { email: user.email, name: user.name } });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Fetch authenticated user's profile
app.get('/profile', authenticateToken, async (req, res) => {
  try {
    const [rows] = await pool.execute('SELECT email, name FROM users WHERE email = ?', [req.user.email]);
    if (!rows.length) return res.status(404).json({ error: 'User not found' });
    res.json(rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

/**
 * Run the spaCy extractor over recognised text.
 *
 * Text goes in on stdin: OCR output regularly exceeds a safe command-line
 * length and can contain any character the recognizer hallucinated, both of
 * which broke the previous argv-based call.
 *
 * If Python or spaCy is unavailable the promise resolves with a null result
 * rather than rejecting, so /upload can still return the raw OCR text.
 */
function runExtractor(text) {
  return new Promise(resolve => {
    const pythonBin = process.env.PYTHON_BIN || 'python3';
    const script = path.join(__dirname, 'python', 'predictor.py');

    let py;
    try {
      py = spawn(pythonBin, [script]);
    } catch (err) {
      return resolve({ ok: false, reason: `spawn failed: ${err.message}` });
    }

    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      py.kill('SIGKILL');
      resolve({ ok: false, reason: 'extractor timed out' });
    }, 30000);

    py.on('error', err => {
      clearTimeout(timer);
      resolve({ ok: false, reason: `python unavailable: ${err.message}` });
    });

    py.stdout.on('data', chunk => { stdout += chunk; });
    py.stderr.on('data', chunk => { stderr += chunk; });

    py.on('close', code => {
      clearTimeout(timer);
      if (stderr.trim()) console.warn('extractor stderr:', stderr.trim());

      if (code !== 0) {
        return resolve({ ok: false, reason: `extractor exited ${code}` });
      }
      try {
        resolve({ ok: true, data: JSON.parse(stdout) });
      } catch {
        resolve({ ok: false, reason: 'extractor produced invalid JSON' });
      }
    });

    py.stdin.on('error', () => { /* closed early; handled via exit code */ });
    py.stdin.end(text, 'utf8');
  });
}

// Upload image, recognise text, then extract medicines
app.post('/upload', authenticateToken, (req, res) => {
  upload.single('image')(req, res, async err => {
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'File too large. Max size is 10MB.' });
    } else if (err) {
      return res.status(500).json({ error: 'Upload failed' });
    }

    if (!req.file || !req.file.buffer || !req.file.buffer.length) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Reject non-images up front. Without this, a file that merely has a .jpg
    // name reaches Tesseract and throws from inside a worker callback, which
    // takes the whole process down rather than failing this one request.
    try {
      const meta = await sharp(req.file.buffer, { failOn: 'none' }).metadata();
      if (!meta.width || !meta.height) throw new Error('no dimensions');
    } catch {
      return res.status(400).json({ error: 'Uploaded file is not a readable image' });
    }

    // Preferred path: a vision model reads the image directly. It handles
    // handwriting, which Tesseract cannot do at all, and returns structured
    // medicines without a separate OCR-text step.
    if (vision.isAvailable()) {
      const result = await vision.read(req.file.buffer);

      if (result.ok && result.data.isPrescription) {
        return res.json({
          ocrText: '',
          cleanedText: '',
          medicines: result.data.medicines.map(m => ({
            name: m.name,
            dosage: [m.dosage, m.instructions].filter(Boolean).join(' '),
            duration: m.duration,
            confidence: m.confidence,
          })),
          meta: {
            reader: 'vision',
            model: result.model,
            handwritten: result.data.handwritten,
            legibilityNote: result.data.legibilityNote,
            usage: result.usage,
          },
        });
      }

      if (result.ok && !result.data.isPrescription) {
        return res.status(422).json({
          error: 'That image does not look like a prescription.',
        });
      }

      // Fall through to a text-based reader rather than failing the request.
      console.warn('Vision reader unavailable, falling back:', result.reason);
    }

    try {
      // Text source, best available first. Google Vision reads handwriting and
      // costs no local CPU; Tesseract is the offline floor. Either way the
      // text goes through the same extractor.
      let text;
      let source;
      let confidence;
      let psm;
      let preprocessed;

      // When a configured reader fails we fall back silently, which is right
      // for users but leaves an operator unable to tell a missing credential
      // from a rejected one. The reason is carried through to the response so
      // it is visible without trawling deploy logs. The endpoint requires a
      // JWT, and reader failure reasons never contain credentials.
      let fallbackReason;

      if (googleVision.isAvailable()) {
        const gv = await googleVision.recognize(req.file.buffer);
        if (gv.ok) {
          text = gv.text;
          confidence = gv.confidence;
          source = 'google-vision';
        } else {
          fallbackReason = gv.reason;
          console.warn('Google Vision unavailable, falling back to Tesseract:', gv.reason);
        }
      }

      if (text === undefined) {
        const local = await ocr.recognize(req.file.buffer);
        text = local.text;
        confidence = local.confidence;
        psm = local.psm;
        preprocessed = local.preprocessed;
        source = 'tesseract';
      }

      const extraction = await runExtractor(text);

      if (!extraction.ok) {
        // Degrade rather than fail: the user still gets their scanned text and
        // can enter medicines by hand.
        console.warn('Extraction unavailable:', extraction.reason);
        return res.json({
          ocrText: text,
          cleanedText: text,
          medicines: [],
          meta: {
            reader: source, fallbackReason, confidence, psm, preprocessed,
            extractor: 'unavailable',
            extractorReason: extraction.reason,
          },
        });
      }

      res.json({
        ocrText: text,
        cleanedText: extraction.data.cleaned_text,
        medicines: extraction.data.medicines,
        meta: {
          reader: source, fallbackReason, confidence, psm, preprocessed,
          extractor: extraction.data.model.loaded ? 'model' : 'regex',
          model: extraction.data.model.detail,
        },
      });
    } catch (err) {
      console.error('Reading failed:', err);
      res.status(500).json({ error: 'Could not read the image. Try a clearer photo.' });
    }
  });
});

// Fetch saved medicines for the authenticated user
app.get('/saved-medicines', authenticateToken, async (req, res) => {
  try {
    const [rows] = await pool.execute(
      'SELECT * FROM medicines WHERE user_email = ? ORDER BY id',
      [req.user.email]
    );
    res.json(rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Save medicines to database
app.post('/save-medicines', authenticateToken, async (req, res) => {
  const medicines = req.body.medicines;
  if (!Array.isArray(medicines)) {
    return res.status(400).json({ error: 'Medicines array is required' });
  }

  const valid = medicines.filter(m => m && typeof m.name === 'string' && m.name.trim());
  if (!valid.length) {
    return res.status(400).json({ error: 'No medicines with a name were provided' });
  }

  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();

    // The client re-sends its whole list on every save, so inserting blindly
    // (as this did before) duplicated every existing row each time. Match on
    // name per user and update in place instead.
    const [existing] = await conn.execute(
      'SELECT id, name FROM medicines WHERE user_email = ?',
      [req.user.email]
    );
    const byName = new Map(existing.map(r => [String(r.name).trim().toLowerCase(), r.id]));

    let inserted = 0;
    let updated = 0;

    for (const medicine of valid) {
      const key = medicine.name.trim().toLowerCase();
      const dosage = medicine.dosage ?? null;
      const notificationId = medicine.notificationId ?? null;

      if (byName.has(key)) {
        await conn.execute(
          'UPDATE medicines SET dosage = ?, notification_id = ? WHERE id = ? AND user_email = ?',
          [dosage, notificationId, byName.get(key), req.user.email]
        );
        updated += 1;
      } else {
        const [result] = await conn.execute(
          'INSERT INTO medicines (user_email, name, dosage, notification_id) VALUES (?, ?, ?, ?)',
          [req.user.email, medicine.name.trim(), dosage, notificationId]
        );
        byName.set(key, result.insertId);
        inserted += 1;
      }
    }

    await conn.commit();
    res.status(200).json({ message: 'Medicines saved successfully', inserted, updated });
  } catch (err) {
    await conn.rollback();
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  } finally {
    conn.release();
  }
});

// Update a specific medicine by ID
app.put('/update-medicine/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { name, dosage, notificationId } = req.body;

  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Medicine name is required' });
  }

  try {
    // Scope the update to the caller's own rows; a mismatch means either the
    // row is gone or it belongs to someone else, and both are a 404 here.
    const [result] = await pool.execute(
      'UPDATE medicines SET name = ?, dosage = ?, notification_id = ? WHERE id = ? AND user_email = ?',
      [String(name).trim(), dosage ?? null, notificationId ?? null, id, req.user.email]
    );

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'Medicine not found or unauthorized' });
    }

    res.status(200).json({ message: 'Medicine updated successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Delete a specific medicine by ID
app.delete('/delete-medicine/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;

  try {
    const [result] = await pool.execute(
      'DELETE FROM medicines WHERE id = ? AND user_email = ?',
      [id, req.user.email]
    );

    if (!result.affectedRows) {
      return res.status(404).json({ error: 'Medicine not found or unauthorized' });
    }

    res.status(200).json({ message: 'Medicine deleted successfully' });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Start the server
const server = app.listen(port, () => {
  console.log(`✅ Server listening on http://localhost:${port}`);
});

// Release the Tesseract worker on shutdown so Render restarts cleanly.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, async () => {
    await ocr.shutdown();
    server.close(() => process.exit(0));
  });
}
