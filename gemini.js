/**
 * Gemini reader: the free route to handwriting.
 *
 * Tesseract cannot read handwriting at all, Google Cloud Vision needs a
 * billing account, and the Claude reader needs a paid key. A Gemini API key
 * from Google AI Studio needs neither, so this is the reader a deployment
 * with no budget can actually switch on.
 *
 * Two entry points:
 *   read()        image -> medicines, for prescriptions (same shape as vision.js)
 *   transcribe()  image -> plain text, for food labels and diet charts, which
 *                 then go through the ordinary text parsers in food.js
 *
 * Privacy note for operators: on the free tier Google may use submitted
 * content to improve its products. That is acceptable for coursework and test
 * prescriptions; for real patients use a paid tier or another reader.
 */

const sharp = require('sharp');

// Models to try, in order. Flash-Lite goes first: it answers in a few seconds
// and is rarely overloaded, where the full Flash model on the free tier was
// measured timing out or returning 503 on four requests out of five. Flash
// stays as the second choice for when Lite is the one having a bad moment.
// GEMINI_MODEL overrides the list (comma-separated).
const MODELS = (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite,gemini-flash-latest')
  .split(',').map(m => m.trim()).filter(Boolean);
const MODEL = MODELS[0];
const endpoint = model =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const MAX_EDGE = 2000;
// Per attempt. The app waits 150s for a scan in total, which has to cover
// every attempt here plus the Tesseract fallback after them.
const TIMEOUT_MS = 25000;
const RETRY_WAIT_MS = 1500;

const PRESCRIPTION_PROMPT = `You read prescriptions and return the medicines on them.

Accuracy matters more than completeness. A misread drug name can cause a
patient to take the wrong medicine, and look-alike names (Losartan/Losatan,
Zocor/Zoloft, Hydralazine/Hydroxyzine) are a known source of real harm.

Rules:
- Transcribe what is on the page. Do not infer a plausible drug name to fill a
  gap, and do not correct what you think the prescriber meant.
- If a word is partly legible, give your best reading and mark it "low"
  confidence. If it is not legible at all, leave the field empty.
- Read only the medicine list. Ignore the letterhead, patient details,
  diagnosis, complaints and advice sections.
- Keep dosage notation as written: "1-0-1", "BD", "TDS", "1 Morning, 1 Night".
- If the image is not a prescription, set isPrescription false and return an
  empty medicines list.

Reply with JSON only, in exactly this shape:
{
  "isPrescription": boolean,
  "handwritten": boolean,
  "legibilityNote": string,   // what limited reading (glare, cropping); "" if clear
  "medicines": [
    {
      "name": string,         // brand line only, with form prefix, e.g. "TAB. VOMILAST"; not the composition printed under it
      "dosage": string,       // when and how much, as written; "" if not stated
      "duration": string,     // e.g. "8 Days", without tablet totals; "" if not stated
      "instructions": string, // e.g. "After food"; "" if none
      "confidence": "high" | "medium" | "low"
    }
  ]
}`;

const TRANSCRIBE_PROMPT = `Transcribe all the text in this image exactly as written.
Keep the line breaks: one printed or written line per output line, and keep
table rows on one line each. Do not summarise, translate, correct or add
anything. If a word is illegible, write [?] in its place. Reply with the
transcription only.`;

function isAvailable() {
  return Boolean(process.env.GEMINI_API_KEY);
}

async function prepare(input) {
  return sharp(input, { failOn: 'none' })
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer();
}

/** One generateContent call to one model. */
async function callModel(model, jpeg, prompt, json) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(endpoint(model), {
      method: 'POST',
      signal: controller.signal,
      // The key travels in a header, never in the URL, so it cannot end up in
      // request logs.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        contents: [{
          parts: [
            { inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') } },
            { text: prompt },
          ],
        }],
        generationConfig: {
          // Reading, not writing: no creativity wanted.
          temperature: 0,
          ...(json ? { responseMimeType: 'application/json' } : {}),
        },
      }),
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      // Google's error message says what is wrong (bad key, quota, model
      // retired) and never echoes the key back.
      const message = payload?.error?.message || response.statusText;
      return {
        ok: false,
        status: response.status,
        reason: `${model} ${response.status}: ${String(message).slice(0, 200)}`,
      };
    }

    const candidate = payload?.candidates?.[0];
    const text = (candidate?.content?.parts || []).map(p => p.text || '').join('');
    if (!text.trim()) {
      const why = candidate?.finishReason || payload?.promptFeedback?.blockReason || 'empty response';
      return { ok: false, reason: `${model} returned no text (${why})` };
    }
    return { ok: true, text, model };
  } catch (err) {
    return {
      ok: false,
      status: err.name === 'AbortError' ? 408 : 0,
      reason: err.name === 'AbortError' ? `${model} timed out` : `${model} request failed: ${err.message}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ask each model in turn until one answers. Resolves {ok, text, model} or
 * {ok:false, reason} listing what every attempt said.
 */
async function generate(input, prompt, json) {
  if (!isAvailable()) return { ok: false, reason: 'GEMINI_API_KEY not configured' };

  let jpeg;
  try {
    jpeg = await prepare(input);
  } catch (err) {
    return { ok: false, reason: `image preparation failed: ${err.message}` };
  }

  const reasons = [];
  for (const model of MODELS) {
    let result = await callModel(model, jpeg, prompt, json);
    // "Overloaded" usually clears within a second or two, so it earns one
    // more try on the same model before moving on.
    if (!result.ok && result.status === 503) {
      reasons.push(result.reason);
      await new Promise(resolve => setTimeout(resolve, RETRY_WAIT_MS));
      result = await callModel(model, jpeg, prompt, json);
    }
    if (result.ok) return result;
    reasons.push(result.reason);
    // A rejected key or a blocked request will not improve on another model.
    if ([400, 401, 403].includes(result.status)) break;
  }
  return { ok: false, reason: `Gemini: ${reasons.join('; ')}` };
}

const str = v => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * The brand line only. Prescriptions print the generic composition under the
 * brand ("TAB. VOMILAST" / "DOXYLAMINE 10MG + ..."), and the lighter model
 * tends to return both, on a second line or in brackets. The app lists and
 * reminds by this name, so it has to stay short and stable between scans.
 */
function cleanName(v) {
  if (typeof v !== 'string') return '';
  return str(v.split('\n')[0].replace(/\s*\([^)]*\)\s*$/, ''));
}

/** "8 Days (Tot: 8 Tab)" -> "8 Days". Anything else is kept as written. */
function cleanDuration(v) {
  const text = str(v);
  const match = text.match(/\d+\s*(?:days?|weeks?|months?)/i);
  return match ? match[0] : text;
}

/**
 * The model is asked for JSON but nothing enforces its shape, so everything
 * is checked and coerced here rather than trusted downstream.
 */
function parsePrescription(text) {
  // Tolerate a ```json fence around the object.
  const body = text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
  const data = JSON.parse(body);
  if (!data || typeof data !== 'object' || !Array.isArray(data.medicines)) {
    throw new Error('response is not the expected object');
  }
  return {
    isPrescription: data.isPrescription !== false,
    handwritten: data.handwritten === true,
    legibilityNote: str(data.legibilityNote),
    medicines: data.medicines
      .filter(m => m && typeof m === 'object' && cleanName(m.name))
      .map(m => ({
        name: cleanName(m.name),
        dosage: str(m.dosage),
        duration: cleanDuration(m.duration),
        instructions: str(m.instructions),
        confidence: ['high', 'medium', 'low'].includes(m.confidence) ? m.confidence : 'medium',
      })),
  };
}

/** Read a prescription image into medicines. Same result shape as vision.read. */
async function read(input) {
  const result = await generate(input, PRESCRIPTION_PROMPT, true);
  if (!result.ok) return result;
  try {
    return { ok: true, data: parsePrescription(result.text), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini reply was not usable JSON: ${err.message}` };
  }
}

/** Read the text off any image. Same result shape as googleVision.recognize. */
async function transcribe(input) {
  const result = await generate(input, TRANSCRIBE_PROMPT, false);
  if (!result.ok) return result;
  return { ok: true, text: result.text.trim() };
}

module.exports = { read, transcribe, isAvailable, parsePrescription, MODEL, MODELS };
