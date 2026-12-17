/**
 * Vision-model prescription reader.
 *
 * The Tesseract + spaCy pipeline in ocr.js/predictor.py reads *printed*
 * prescriptions. It cannot read handwriting: Tesseract is trained on printed
 * glyphs and produces noise on cursive, so no amount of preprocessing or NER
 * tuning recovers a handwritten page.
 *
 * This module replaces both stages for that case. The image goes straight to
 * Claude, which returns structured medicines directly -- no OCR text step, no
 * separate entity extraction. It reads context (a smudged "Metfor..." next to
 * "500mg BD" is recognisable as Metformin in a way pixel-level OCR can never
 * manage) and it knows real drug names.
 *
 * It is the preferred path when ANTHROPIC_API_KEY is configured; index.js
 * falls back to Tesseract automatically when it is absent or the call fails.
 */

const Anthropic = require('@anthropic-ai/sdk');
const sharp = require('sharp');

const MODEL = 'claude-opus-5';

// Claude reads images up to 2576px on the long edge. Prescriptions are
// detail-dense -- small strengths ("2.5mg"), superscripts, and handwriting all
// live in fine strokes -- so we send near that ceiling rather than the 1500px
// the Tesseract path uses. (Downscaling helps Tesseract because it cancels
// moire; a vision model does not have that failure mode.)
const MAX_EDGE = 2400;

// Structured outputs constrain the response to exactly this shape, so the
// caller never has to parse prose or repair malformed JSON.
// Note the schema limits: every object needs additionalProperties:false and a
// `required` list, and numeric/length constraints are not supported -- hence
// confidence is an enum rather than a 0-1 number.
const SCHEMA = {
  type: 'object',
  properties: {
    isPrescription: {
      type: 'boolean',
      description: 'False if the image is not a medical prescription at all.',
    },
    handwritten: {
      type: 'boolean',
      description: 'True if the medicine list is handwritten rather than printed.',
    },
    legibilityNote: {
      type: 'string',
      description:
        'Short note on anything that limited reading, e.g. glare, cropping, ' +
        'illegible handwriting. Empty string if the page was clear.',
    },
    medicines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description:
              'Medicine name exactly as written, including the form prefix ' +
              'if present (e.g. "TAB. ABCIXIMAB"). Never guess a name that ' +
              'is not on the page.',
          },
          dosage: {
            type: 'string',
            description:
              'When and how much, as written, e.g. "1 Morning, 1 Night" or ' +
              '"1-0-1". Empty string if not stated.',
          },
          duration: {
            type: 'string',
            description: 'How long, e.g. "8 Days". Empty string if not stated.',
          },
          instructions: {
            type: 'string',
            description:
              'Extra directions, e.g. "After food". Empty string if none.',
          },
          confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
            description:
              'How confident you are in this row. Use "low" for anything ' +
              'you had to interpret from unclear handwriting.',
          },
        },
        required: ['name', 'dosage', 'duration', 'instructions', 'confidence'],
        additionalProperties: false,
      },
    },
  },
  required: ['isPrescription', 'handwritten', 'legibilityNote', 'medicines'],
  additionalProperties: false,
};

const SYSTEM_PROMPT = `You read prescriptions and return the medicines on them.

Accuracy matters more than completeness here. A misread drug name can cause a
patient to take the wrong medicine, and look-alike names (Losartan/Losatan,
Zocor/Zoloft, Hydralazine/Hydroxyzine) are a known source of real harm.

Rules:
- Transcribe what is on the page. Do not infer a plausible drug name to fill a
  gap, and do not correct what you think the prescriber meant.
- If a word is partly legible, give your best reading and mark it "low"
  confidence. If it is not legible at all, leave the field empty rather than
  guessing.
- Read only the medicine list. Ignore the letterhead, patient details,
  diagnosis, complaints, and advice sections.
- Keep dosage notation as written -- "1-0-1", "BD", "TDS" and "1 Morning,
  1 Night" all mean something specific to the person reading it later.
- A photo of medicine packaging (a box, blister strip, bottle or label) counts
  too: set isPrescription true and list that medicine with its strength in the
  name (e.g. "Paracetamol 500 mg"); leave dosage empty unless the pack states
  how to take it.
- If the image shows neither a prescription nor medicine packaging, set
  isPrescription false and return an empty medicines list.`;

let client = null;

function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return client;
}

/** True when the vision path is configured and can be attempted. */
function isAvailable() {
  return Boolean(process.env.ANTHROPIC_API_KEY);
}

/**
 * Normalise for the vision model: correct orientation, bound the long edge,
 * and re-encode as JPEG to keep the request small.
 */
async function prepare(input) {
  const image = sharp(input, { failOn: 'none' }).rotate();
  const meta = await image.metadata();

  let pipeline = image;
  const longEdge = Math.max(meta.width || 0, meta.height || 0);
  if (longEdge > MAX_EDGE) {
    // `fit: inside` bounds the long edge without distorting the aspect ratio.
    pipeline = pipeline.resize({
      width: MAX_EDGE,
      height: MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    });
  }

  return pipeline.jpeg({ quality: 90 }).toBuffer();
}

/**
 * Read a prescription image.
 * @param {Buffer} input raw uploaded image bytes
 * @returns {Promise<{ok: boolean, data?: object, reason?: string}>}
 */
async function read(input) {
  const anthropic = getClient();
  if (!anthropic) return { ok: false, reason: 'ANTHROPIC_API_KEY not configured' };

  let jpeg;
  try {
    jpeg = await prepare(input);
  } catch (err) {
    return { ok: false, reason: `image preparation failed: ${err.message}` };
  }

  try {
    const response = await anthropic.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      // Safety classifiers can decline a request; "default" re-runs it on
      // Anthropic's recommended fallback rather than returning the refusal.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      system: SYSTEM_PROMPT,
      output_config: { format: { type: 'json_schema', schema: SCHEMA } },
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/jpeg',
                data: jpeg.toString('base64'),
              },
            },
            {
              type: 'text',
              text: 'Read the medicines from this prescription.',
            },
          ],
        },
      ],
    });

    // Always check stop_reason before touching content: on a refusal the
    // content array is empty or partial, and indexing [0] would throw.
    if (response.stop_reason === 'refusal') {
      return {
        ok: false,
        reason: `declined: ${response.stop_details?.category ?? 'unspecified'}`,
      };
    }

    const textBlock = response.content.find(b => b.type === 'text');
    if (!textBlock) return { ok: false, reason: 'no text block in response' };

    return {
      ok: true,
      data: JSON.parse(textBlock.text),
      usage: {
        input: response.usage?.input_tokens,
        output: response.usage?.output_tokens,
      },
      model: response.model,
    };
  } catch (err) {
    return { ok: false, reason: `${err.name || 'error'}: ${err.message}` };
  }
}

module.exports = { read, isAvailable, MODEL };
