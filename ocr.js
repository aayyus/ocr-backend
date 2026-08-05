// OCR pipeline: image preprocessing (sharp) + text recognition (tesseract.js).
//
// Two things here matter far more for accuracy than the recognition call itself:
//   1. Tesseract is trained on ~300 DPI black-on-white text. Phone photos are
//      none of those things, so we normalise before handing the image over.
//   2. Page segmentation mode changes results dramatically on list-shaped
//      documents like prescriptions, so we try more than one and keep the best.

const path = require('path');
const sharp = require('sharp');
const { createWorker, PSM, OEM } = require('tesseract.js');

// eng.traineddata ships in the repo. Pointing Tesseract at it keeps startup
// offline — otherwise tesseract.js downloads ~5MB on first recognise, which on
// a cold Render instance is both slow and a failure mode.
const LANG_PATH = __dirname;
const CACHE_PATH = path.join(__dirname, '.tesseract-cache');

// Measured, not guessed. On the sample prescription (a 3024px phone photo of an
// LCD, so covered in moire) these variants scored against known ground-truth
// tokens as follows:
//
//   raw                      0/13   85.6s
//   grayscale+normalise      3/13   66.5s
//   grayscale+norm+sharpen   1/13   64.4s
//   downscale 1500           12/13   3.6s
//   downscale+blur+sharpen  13/13   2.2s
//
// Downscaling averages adjacent pixels, which cancels the interference pattern;
// upscaling and sharpening amplify it, which is why the obvious "enhance the
// image" pipeline scored worse than doing nothing at all.
const TARGET_WIDTH = 1500;

// Applied before sharpening. Enough to destroy periodic screen/scan noise,
// little enough that character strokes survive.
const DENOISE_SIGMA = 0.8;

// Page segmentation modes. AUTO lets Tesseract find columns and wins on the
// sample prescription; SINGLE_BLOCK treats the page as one uniform block and
// occasionally does better on a tightly cropped photo.
//
// Trying both doubles recognition time. That is cheap locally (~5s total) but
// expensive on a small shared-CPU host, where one pass measured ~35s and both
// ~70s -- enough to blow through the app's upload timeout. So the second pass
// is opt-in via OCR_MULTI_PASS=1 rather than the default.
const SEG_MODES =
  process.env.OCR_MULTI_PASS === '1' ? [PSM.AUTO, PSM.SINGLE_BLOCK] : [PSM.AUTO];

let workerPromise = null;

// One worker for the process. Tesseract.recognize() spins up and tears down a
// worker per call, which dominated request time in the original implementation.
async function getWorker() {
  if (!workerPromise) {
    workerPromise = createWorker('eng', OEM.LSTM_ONLY, {
      langPath: LANG_PATH,
      cachePath: CACHE_PATH,
      gzip: false, // the bundled traineddata is uncompressed
    }).catch(err => {
      workerPromise = null; // let the next request retry rather than wedging
      throw err;
    });
  }
  return workerPromise;
}

/**
 * Normalise an image for OCR: correct orientation, drop colour, stretch
 * contrast, upscale if small, and sharpen.
 * @param {Buffer} input raw uploaded image bytes
 * @returns {Promise<Buffer>} PNG bytes ready for recognition
 */
async function preprocess(input) {
  const image = sharp(input, { failOn: 'none' }).rotate(); // honour EXIF orientation
  const meta = await image.metadata();

  let pipeline = image.grayscale();

  // Normalise toward a working width in both directions: large phone photos
  // come down (killing moire and most of the runtime), genuinely small images
  // go up so Tesseract has strokes thick enough to segment.
  const width = meta.width || 0;
  if (width && Math.abs(width - TARGET_WIDTH) > 100) {
    pipeline = pipeline.resize({ width: TARGET_WIDTH, kernel: 'lanczos3' });
  }

  // Blur then sharpen: the blur removes periodic noise the resize left behind,
  // the unsharp mask puts the character edges back.
  return pipeline
    .blur(DENOISE_SIGMA)
    .normalise() // contrast stretch, after denoising so noise doesn't set the range
    .sharpen({ sigma: 1 })
    .png()
    .toBuffer();
}

/**
 * Recognise text, trying each segmentation mode and keeping the most confident.
 * @param {Buffer} input raw uploaded image bytes
 * @returns {Promise<{text: string, confidence: number, psm: string, preprocessed: boolean}>}
 */
async function recognize(input) {
  let image = input;
  let preprocessed = false;

  try {
    image = await preprocess(input);
    preprocessed = true;
  } catch (err) {
    // A corrupt or exotic image shouldn't cost us the whole request; Tesseract
    // may still manage something with the original bytes.
    console.warn('Preprocessing failed, falling back to raw image:', err.message);
  }

  const worker = await getWorker();
  let best = null;

  for (const psm of SEG_MODES) {
    await worker.setParameters({
      tessedit_pageseg_mode: psm,
      preserve_interword_spaces: '1',
    });

    const { data } = await worker.recognize(image);
    if (!best || data.confidence > best.confidence) {
      best = { text: data.text, confidence: data.confidence, psm: String(psm) };
    }
  }

  return { ...best, preprocessed };
}

async function shutdown() {
  if (!workerPromise) return;
  try {
    const worker = await workerPromise;
    await worker.terminate();
  } catch {
    // already gone
  }
  workerPromise = null;
}

module.exports = { recognize, preprocess, shutdown };
