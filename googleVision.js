/**
 * Google Cloud Vision text reader.
 *
 * The middle tier of three. It replaces Tesseract as the *text source* while
 * keeping python/predictor.py as the parser, so the pipeline shape is
 * unchanged: image -> text -> medicines.
 *
 * Two reasons it beats Tesseract here:
 *   1. DOCUMENT_TEXT_DETECTION is trained on handwriting. Tesseract is trained
 *      on printed glyphs and returns noise on cursive.
 *   2. It is an API call, not local CPU work. On a small shared-CPU host
 *      Tesseract took ~35s per page; this returns in a couple of seconds.
 *
 * Free for 1,000 images/month, then roughly $1.50 per 1,000.
 *
 * Two auth modes, because which one you can use is not always your choice:
 *
 *   GOOGLE_VISION_API_KEY        Simplest. Sent as a query parameter.
 *   GOOGLE_SERVICE_ACCOUNT_JSON  The whole service-account JSON, as one
 *                                environment variable. Used when an
 *                                organisation policy blocks API key creation,
 *                                which is common on university and workplace
 *                                Google Workspace accounts.
 *
 * The API key path is preferred when both are set, purely because it is one
 * less moving part. Restrict any API key to the Cloud Vision API in the
 * console — an unrestricted key is usable by anyone who obtains it.
 */

const sharp = require('sharp');
const { JWT } = require('google-auth-library');
const limits = require('./limits');

const ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';
const SCOPE = 'https://www.googleapis.com/auth/cloud-vision';

// Vision accepts up to 20MB per request and the base64 encoding inflates by
// ~33%, so bound the long edge. This is also plenty of detail for the model.
const MAX_EDGE = 2400;

const TIMEOUT_MS = 30000;

/** True when either credential is configured and the reader can be attempted. */
function isAvailable() {
  return Boolean(
    process.env.GOOGLE_VISION_API_KEY || process.env.GOOGLE_SERVICE_ACCOUNT_JSON
  );
}

let jwtClient = null;

/**
 * Build the request URL and headers for whichever credential is configured.
 * Returns {error} rather than throwing so the caller can fall through to
 * Tesseract like any other failure.
 */
async function authorize() {
  if (process.env.GOOGLE_VISION_API_KEY) {
    const key = encodeURIComponent(process.env.GOOGLE_VISION_API_KEY);
    return { url: `${ENDPOINT}?key=${key}`, headers: {} };
  }

  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return { error: 'no Google credentials configured' };

  let credentials;
  try {
    credentials = JSON.parse(raw);
  } catch {
    return {
      error:
        'GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON — paste the whole key file contents',
    };
  }
  if (!credentials.client_email || !credentials.private_key) {
    return { error: 'service account JSON is missing client_email or private_key' };
  }

  try {
    if (!jwtClient) {
      jwtClient = new JWT({
        email: credentials.client_email,
        // Render's environment editor can turn real newlines into a literal
        // backslash-n, which makes the PEM unparseable. Restore them.
        key: credentials.private_key.replace(/\\n/g, '\n'),
        scopes: [SCOPE],
      });
    }
    // The client caches and refreshes the token itself.
    const { token } = await jwtClient.getAccessToken();
    if (!token) return { error: 'could not obtain an access token' };
    return { url: ENDPOINT, headers: { Authorization: `Bearer ${token}` } };
  } catch (err) {
    jwtClient = null; // let the next request rebuild rather than wedging
    return { error: `service account auth failed: ${err.message}` };
  }
}

async function prepare(input) {
  const image = sharp(input, { failOn: 'none' }).rotate();
  const meta = await image.metadata();

  let pipeline = image;
  if (Math.max(meta.width || 0, meta.height || 0) > MAX_EDGE) {
    pipeline = pipeline.resize({
      width: MAX_EDGE,
      height: MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  // No grayscale/threshold/sharpen here. Those exist in ocr.js to compensate
  // for Tesseract's sensitivity to contrast and noise; Vision does its own
  // normalisation and does better on the unmodified image.
  return pipeline.jpeg({ quality: 90 }).toBuffer();
}

/**
 * Recognise text in a prescription image.
 * @param {Buffer} input raw uploaded image bytes
 * @returns {Promise<{ok: boolean, text?: string, confidence?: number, reason?: string}>}
 */
async function recognize(input) {
  if (!isAvailable()) {
    return { ok: false, reason: 'no Google credentials configured' };
  }

  const auth = await authorize();
  if (auth.error) return { ok: false, reason: auth.error };

  let jpeg;
  try {
    jpeg = await prepare(input);
  } catch (err) {
    return { ok: false, reason: `image preparation failed: ${err.message}` };
  }

  // Free for 1,000 pages a month and charged after that, so only so many a day.
  if (!limits.spend('vision')) return { ok: false, reason: 'the day\'s Google Vision pages are used up' };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const body = JSON.stringify({
      requests: [
        {
          image: { content: jpeg.toString('base64') },
          // DOCUMENT_TEXT_DETECTION, not TEXT_DETECTION: the document
          // variant is the one tuned for dense text and handwriting.
          features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
          imageContext: { languageHints: ['en'] },
        },
      ],
    });
    limits.sent(Buffer.byteLength(body));
    const response = await fetch(auth.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...auth.headers },
      signal: controller.signal,
      body,
    });

    if (!response.ok) {
      const body = await response.text().catch(() => '');
      // The key is in the URL, so never echo the request back in an error.
      return {
        ok: false,
        reason: `vision API ${response.status}: ${body.slice(0, 200)}`,
      };
    }

    const payload = await response.json();
    const result = payload.responses?.[0];

    // A per-image error arrives inside a 200 response rather than as an HTTP
    // status, so it has to be checked separately.
    if (result?.error) {
      return { ok: false, reason: `vision API: ${result.error.message}` };
    }

    const text = result?.fullTextAnnotation?.text;
    if (!text || !text.trim()) {
      return { ok: false, reason: 'no text found in image' };
    }

    // Vision reports confidence per detected page; average them for a single
    // comparable number alongside Tesseract's.
    const pages = result.fullTextAnnotation.pages ?? [];
    const confidences = pages.map(p => p.confidence).filter(c => typeof c === 'number');
    const confidence = confidences.length
      ? (confidences.reduce((a, b) => a + b, 0) / confidences.length) * 100
      : undefined;

    return { ok: true, text, confidence };
  } catch (err) {
    if (err.name === 'AbortError') {
      return { ok: false, reason: `vision API timed out after ${TIMEOUT_MS}ms` };
    }
    return { ok: false, reason: `${err.name || 'error'}: ${err.message}` };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { recognize, isAvailable };
