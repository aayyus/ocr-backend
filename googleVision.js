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
 * Auth is an API key rather than a service-account JSON file: Render stores
 * environment variables as single-line strings, and a multi-line JSON key is
 * awkward and easy to corrupt in that box.
 *
 * Restrict the key to the Cloud Vision API in the Google Cloud console — an
 * unrestricted key is usable by anyone who obtains it.
 */

const sharp = require('sharp');

const ENDPOINT = 'https://vision.googleapis.com/v1/images:annotate';

// Vision accepts up to 20MB per request and the base64 encoding inflates by
// ~33%, so bound the long edge. This is also plenty of detail for the model.
const MAX_EDGE = 2400;

const TIMEOUT_MS = 30000;

/** True when a key is configured and the reader can be attempted. */
function isAvailable() {
  return Boolean(process.env.GOOGLE_VISION_API_KEY);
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
  const key = process.env.GOOGLE_VISION_API_KEY;
  if (!key) return { ok: false, reason: 'GOOGLE_VISION_API_KEY not configured' };

  let jpeg;
  try {
    jpeg = await prepare(input);
  } catch (err) {
    return { ok: false, reason: `image preparation failed: ${err.message}` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`${ENDPOINT}?key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        requests: [
          {
            image: { content: jpeg.toString('base64') },
            // DOCUMENT_TEXT_DETECTION, not TEXT_DETECTION: the document
            // variant is the one tuned for dense text and handwriting.
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
            imageContext: { languageHints: ['en'] },
          },
        ],
      }),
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
