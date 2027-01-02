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
const { AsyncLocalStorage } = require('async_hooks');
const limits = require('./limits');
// Shared by every model call made for one request: one time limit, and which
// models already ran out of time on it, so none is waited for twice.
const requestDeadline = new AsyncLocalStorage();
const withDeadline = (ms, fn) => requestDeadline.run({ end: Date.now() + ms, hung: new Set() }, fn);

// Accuracy first: the full Flash model reads first, Flash-Lite is the backup
// when Flash is overloaded or times out. Flash-Lite used to go first because
// the full Flash model on the free tier was once measured timing out or
// returning 503 on four requests out of five; the fallback covers that.
// GEMINI_MODEL overrides the list (comma-separated).
const MODELS = (process.env.GEMINI_MODEL || 'gemini-flash-latest,gemini-3.5-flash-lite')
  .split(',').map(m => m.trim()).filter(Boolean);
const MODEL = MODELS[0];
const endpoint = model =>
  `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

const MAX_EDGE = 2000;
// Per attempt, and capped by the time left for the whole request: the app
// gives up on a photo at 150 s, so one generate() never runs past 100 s.
const TIMEOUT_MS = 40000;
const TOTAL_MS = 100000;
const RETRY_WAIT_MS = 1500;
// Kept back from a slow first model so the backup still gets a turn (half the
// time left, when less than twice this remains).
const BACKUP_MS = 25000;

// Think hard only where a mistake is costly. Food is an estimate the person
// corrects and a label is copied, so they get a quick look. A misread medicine
// or lab value does harm, so those get full thinking, and long enough to
// finish: a timeout would hand the photo to the weaker backup model.
// They also get a second full-size model before Flash-Lite. The free tier
// counts each model separately, 20 requests a day, and sorting the photo has
// already used one of the first model's.
// A quick look gives the first model only this long: it has been seen not
// answering at all while the small one read the same meal in two seconds.
const QUICK_WAIT_MS = 10000;
const QUICK = { thinking: 'low', firstWaitMs: QUICK_WAIT_MS };
const CAREFUL = { thinking: 'high', careful: true, timeoutMs: 60000, totalMs: 120000, models: [...new Set([MODELS[0], 'gemini-helium', ...MODELS])] };

// The first model answers 20 requests a day on the free tier, and a refused
// one counts too. Food, labels, voice and questions may put it first only for
// this many of them, so the rest are still there for a medicine or a lab
// report later in the day. After that it is their backup, not their first choice.
const QUICK_SHARE = (() => {
  const n = Number(process.env.GEMINI_QUICK_SHARE);
  return process.env.GEMINI_QUICK_SHARE && Number.isFinite(n) && n >= 0 ? n : 12;
})();

// A careful read does not sit out a first model that may never answer: past
// this, the next full-size model is asked as well and the first answer counts.
const SECOND_AFTER_MS = 10000;

// What each model said last. One that is full or busy is left alone for a
// while: every attempt uploads the photo again and counts against the day.
const REST_MS = 2 * 60 * 1000;
const LONGEST_REST_MS = 30 * 60 * 1000;
const resting = new Map(); // model -> { until, tries, full }
// Requests the first model has had on Google's day. Kept by limits.js, so a restart does not forget it.
function countAsk(model) {
  if (model === MODELS[0]) limits.tally('asked', model);
}
const askedToday = model => limits.tallied('asked', model);

/**
 * The models to ask, in order. One that said it is full is not asked before
 * its rest is over. One that was only busy is passed over while another can
 * do the job, but nobody is left with no model to ask because of it:
 * - a careful read asks the ready full-size models first, then the busy ones,
 *   and only then settles for the small one;
 * - anything else asks the last busy model when none is ready.
 * A model asked during its rest gets a single attempt.
 */
function inOrder(all, { careful } = {}) {
  const now = Date.now();
  const state = m => {
    const rest = resting.get(m);
    return !rest || rest.until <= now ? 'ready' : rest.full ? 'full' : 'busy';
  };
  const ready = all.filter(m => state(m) === 'ready');
  let list = ready;
  if (careful) {
    const small = all.length > 1 ? all[all.length - 1] : null;
    const big = all.filter(m => m !== small);
    list = [...big.filter(m => state(m) === 'ready'), ...big.filter(m => state(m) === 'busy'), ...(small && state(small) !== 'full' ? [small] : [])];
  } else if (!ready.length) {
    const busy = all.filter(m => state(m) === 'busy');
    // The last one: the small model has by far the most requests in a day to spare.
    if (busy.length) list = busy.slice(-1);
  }
  const first = list[0] === MODELS[0];
  return !careful && first && list.length > 1 && askedToday(MODELS[0]) >= QUICK_SHARE ? [...list.slice(1), list[0]] : list;
}

/**
 * Which limit a 429 is about, and how long Google says to wait. Its reply
 * names the limit (a quotaId with PerDay or PerMinute in it) only sometimes,
 * so not knowing has to be fine too.
 */
function quotaOf(payload) {
  const text = JSON.stringify(payload?.error ?? '').slice(0, 6000);
  const wait = /"retryDelay":\s*"(\d+(?:\.\d+)?)s"/.exec(text) || /retry in (\d+(?:\.\d+)?)\s*s/i.exec(text);
  return { daily: /PerDay|per day|daily quota/i.test(text), waitMs: wait ? Math.ceil(Number(wait[1]) * 1000) : 0 };
}

/** Remember how a model's turn ended. */
function learn(model, result) {
  if (result.ok) {
    resting.delete(model);
    return;
  }
  const last = resting.get(model);
  const full = result.status === 429;
  // No answer in time counts as busy: the next photo should not wait a minute on it again.
  if (!full && ![408, 500, 503, 504].includes(result.status)) return;
  // Asked during its rest, or several answers landing together: the same
  // spell, not a longer streak.
  if (last && last.full === full && last.until > Date.now()) return;
  // A streak is of one kind: "busy" five times does not make the next "full" the sixth.
  const tries = (last && last.full === full ? last.tries : 0) + 1;
  const longer = 2 ** Math.min(tries - 1, 10);
  if (full) {
    const reset = limits.nextReset();
    const wait = Math.max(result.quota?.waitMs || 0, 60000) * longer;
    // Refused over and over for half an hour is the day's limit, whatever the reply said.
    const daily = result.quota?.daily || tries > 5;
    // In the first hour of Google's day, "the day is used up" may only mean its count
    // has not started again yet: look again soon, not in 24 hours.
    const early = limits.today(Date.now() - 3600000) !== limits.today();
    const until = daily && !early ? reset : Math.min(Date.now() + (daily ? 15 * 60000 : wait), reset);
    resting.set(model, { until, tries, full: true });
  } else {
    resting.set(model, { until: Date.now() + Math.min(REST_MS * longer, LONGEST_REST_MS), tries, full: false });
  }
}

/** When every one of these models has said it is full: the time the first of them is back. */
function usedUp(all) {
  const now = Date.now();
  const waits = all.map(m => resting.get(m)).map(rest => (rest && rest.full && rest.until > now ? rest.until : 0));
  return waits.length && waits.every(Boolean) ? { resetsAt: Math.min(...waits) } : null;
}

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
- A photo of medicine packaging (a box, blister strip, bottle or label) counts
  too: set isPrescription true and list that medicine with its strength in the
  name (e.g. "Paracetamol 500 mg"); leave dosage empty unless the pack states
  how to take it.
- If the image shows neither a prescription nor medicine packaging, set
  isPrescription false and return an empty medicines list.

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

const LABEL_PROMPT = `You read photos of packaged food and return what is printed on the pack.

Rules:
- Report only what is visibly printed. Never fill a value from what you know
  about the product; if it is not in the photo, use null (or "" / []).
- Naming is the one exception to "only what is printed". If the product name
  is in the photo, use it. If it is not (a photo of just the nutrition table
  or the ingredients), give a short best guess of what the product is from
  what you can see -- the ingredients, the nutrition profile, any brand mark
  -- such as "Chocolate sandwich biscuits" or "Instant noodles", and set
  "nameGuessed" true. For a non-food photo use "Unknown item".
- Labels are often in several languages. Prefer English text when the same
  information is printed in English; otherwise translate ingredient names to
  English.
- Nutrition: use the "per 100 g" or "per 100 ml" column when there is one,
  otherwise the per-serving column, and say which in "nutritionBasis".
  Energy in kcal (not kJ). Sodium in milligrams. If the label gives salt
  instead of sodium, convert: sodiumMg = salt in grams x 400 (1 g salt = 400 mg
  sodium). Potassium, magnesium, calcium, iron and zinc in milligrams when
  printed (convert from µg or % daily value only if the mg amount is not shown;
  otherwise null).
- Dates: "expiry" is the best before / use by / expiry date. Read day-first
  (12/02/27 is 12 February 2027). A month and year only means the last day of
  that month. If the pack gives a manufacture date and a shelf life ("best
  before 6 months from manufacture") but no expiry date, work the expiry out
  and set "expiryCalculated" true.
- "dateType" records the pack's own wording, because the two mean different
  things: "use by" is a safety date, "best before" is about quality. Use
  "use_by" for "use by"; "best_before" for "best before" / "best by"; "expiry"
  for "expiry" / "exp"; null if there is no date.
- Allergens: list every allergen the pack declares, including "contains" and
  "may contain" statements and allergens emphasised in the ingredients. Use
  only these names: milk, egg, peanut, tree nuts, soy, gluten, fish,
  shellfish, sesame, mustard. Wheat, barley, rye and oats count as gluten.

Reply with JSON only, in exactly this shape:
{
  "isFoodLabel": boolean,
  "name": string,                  // see the naming rule above; never ""
  "nameGuessed": boolean,
  "servingSizeG": number | null,   // grams (or ml) in one serving, if printed
  "expiry": string | null,         // "YYYY-MM-DD"
  "manufactured": string | null,   // "YYYY-MM-DD"
  "expiryCalculated": boolean,
  "dateType": "use_by" | "best_before" | "expiry" | null,  // which words the pack prints beside the date
  "nutritionBasis": string,        // "per 100 g", "per 100 ml", "per serving (30 g)", or ""
  "nutrition": {
    "energyKcal": number | null, "protein": number | null,
    "carbohydrate": number | null, "sugar": number | null,
    "fat": number | null, "saturatedFat": number | null,
    "fibre": number | null, "sodiumMg": number | null,
    "potassiumMg": number | null, "magnesiumMg": number | null,
    "calciumMg": number | null, "ironMg": number | null, "zincMg": number | null
  },
  "ingredients": string,           // the ingredient list as one line, "" if not shown
  "allergens": string[]
}`;

const DIET_PROMPT = `You read diet charts and meal plans and return the meals.

Rules:
- One entry per meal or eating occasion on the chart, in the order of the day.
- "name" is the occasion (Breakfast, Mid-morning, Lunch, Evening snack,
  Dinner, Bedtime ...), "description" is what to eat, as written.
- "time" is 24-hour "HH:MM". Use the time written on the chart. If the chart
  gives no time for a meal, use null -- do not invent one.
- If the chart lists different days, return the first day only.
- If the image is not a diet chart or meal plan, return an empty list.

Reply with JSON only, in exactly this shape:
{ "meals": [ { "name": string, "time": string | null, "description": string } ] }`;

const MEAL_PROMPT = `You estimate the nutrition of a meal from a photo, for a food diary.

This is an estimate and the person will correct it, so be honest about
uncertainty rather than precise:
- List each distinct food you can see, with your best estimate of the portion
  in grams. Portion size is the hard part, so reason from scale: plate and bowl
  sizes (a dinner plate is ~26 cm, a small cup ~150 ml), cutlery, hands, cups, and
  the number of pieces (count rotis, momos, slices, eggs). Say what you assumed.
- For a packet, bottle or can, use the pack size printed on it if visible.
- Recognise South Asian dishes by name (dal bhat, momo, chowmein, sel roti,
  aloo tama, chiya, samosa, paneer curry, gundruk).
- Give energy and macronutrients for that portion using typical values for the
  dish as usually prepared. Do not guess hidden ingredients beyond what a
  typical recipe contains.
- "confidence" is "low" whenever the portion or the dish itself is unclear,
  for mixed dishes like curries, and for anything partly hidden.
- If the photo does not show food, return an empty items list.

Reply with JSON only, in exactly this shape:
{
  "items": [
    {
      "name": string,          // plain name, e.g. "Dal", "Steamed rice", "Roti"
      "grams": number,         // estimated portion
      "assumption": string,    // e.g. "one medium bowl, about 150 g"
      "energyKcal": number, "protein": number, "carbohydrate": number,
      "fat": number, "sugar": number | null, "fibre": number | null,
      "sodiumMg": number,      // include the salt a typical recipe adds
      "potassiumMg": number, "magnesiumMg": number, "calciumMg": number,
      "ironMg": number, "zincMg": number,   // typical amounts for this portion, in mg
      "confidence": "high" | "medium" | "low"
    }
  ]
}`;

const LAB_PROMPT = `You copy the results table from a photo of a laboratory report.

This is transcription only. Do not interpret, summarise, flag or comment on
any value, and do not add a reference range that is not printed.

Rules:
- One entry per test row, in the order printed.
- "value" is the result exactly as printed, as text (keep "<", ">", "+",
  "Negative", decimals and so on).
- "unit" and "range" are exactly as printed beside that row; "" if none.
- If a value cannot be read with confidence, use "[?]" for it rather than
  guessing. A wrong lab value is worse than a missing one.
- Ignore the patient's name, age, address, identifiers and the doctor's name.
- If the image is not a lab report, return an empty tests list.

Reply with JSON only, in exactly this shape:
{
  "isLabReport": boolean,
  "labName": string,            // "" if not shown
  "reportDate": string | null,  // "YYYY-MM-DD", read day-first
  "tests": [ { "name": string, "value": string, "unit": string, "range": string } ]
}`;

const CLASSIFY_PROMPT = `Say what this photo shows, for a health app that can read several kinds of image.

Kinds:
- "prescription": a doctor's prescription listing medicines (printed or handwritten).
- "medicine": medicine packaging: a box, blister strip, bottle or medicine label.
- "food_label": the printed panel of packaged food: nutrition table, ingredients or expiry date.
- "meal": food or drink itself: a plate, bowl, snack, fruit, a drink, or an unopened packaged food seen from the front.
- "diet_chart": a written meal plan with meals or times.
- "lab_report": blood test or other lab results with values and ranges.
- "other": none of these.

Reply with JSON only:
{ "kind": one of the kinds, "confidence": number 0..1, "alternative": one of the kinds or null, "alternativeConfidence": number 0..1, "summary": string (under 8 words, e.g. "Plate of dal bhat", "Paracetamol strip") }
Give an alternative only if the photo could reasonably be read as it (e.g. a food pack showing both the front and the nutrition table).`;

// One look sorts the photo and, for food, a food label or a diet chart, reads
// it in the same reply: one upload, one model call. Prescriptions, medicine
// packs and lab reports are only sorted here, because one call has one
// thinking level: their own readers look again, carefully. The specialist
// prompts are embedded whole so the rules match the dedicated readers exactly.
const SCAN_PROMPT = `${CLASSIFY_PROMPT.replace(/\nReply with JSON only:[\s\S]*$/, '')}

Reply with JSON only, in this shape:
{
  "kind": one of the kinds, "confidence": number 0..1,
  "alternative": one of the kinds or null, "alternativeConfidence": number 0..1,
  "summary": string (under 8 words),
  "meal": object or null,   // ONLY when kind is "meal": the object described in SECTION A
  "label": object or null,  // ONLY when kind is "food_label": the object described in SECTION B
  "diet": object or null    // ONLY when kind is "diet_chart": the object described in SECTION C
}
Give an alternative only if the photo could reasonably be read as it. Fill only the section for the kind you chose and set the others to null. For "prescription", "medicine", "lab_report" and "other", set all of them to null and do not read the photo any further: it is read separately.

=== SECTION A: meal (follow these rules exactly) ===
${MEAL_PROMPT}

=== SECTION B: food label (follow these rules exactly) ===
${LABEL_PROMPT}

=== SECTION C: diet chart or meal plan (follow these rules exactly) ===
${DIET_PROMPT}`;

const VOICE_PROMPT = `You turn one spoken request to the FitLens app into actions. The request arrives either as a voice recording or as text from speech recognition. Speakers are often from Nepal or South Asia and may mix English with Nepali or Hindi (e.g. "dal bhat", "roti", "momo", "chiya", "ek gilas pani"); expect accents and small mishearings ("hundred grams" means 100 g, "rotty" means roti). Interpret Nepali numbers too (ek=1, dui=2, tin=3, char=4, panch=5).

Allowed actions (use only these):
- log_food: something the person ate or drank (not water). One entry per food.
- log_water: glasses of water drunk.
- log_weight: body weight.
- log_bp: a blood pressure reading.
- log_glucose: a blood sugar reading in mg/dL.
- log_symptom: something they felt, in their words.
- mark_dose: they say they took a medicine. Only when a name in MEDICINES clearly matches.
- open: they ask to go to a screen.
- ask: a question about their records or the app.
- unknown: anything else, including requests for medical advice.

Rules:
- Never invent a number that was not said. If an amount is missing, use the food's usual single portion and set amountSaid false.
- For log_food, set "grams" to the weight eaten. Convert spoken units: grams as said; kg x1000; for pieces, bowls, cups or servings use a typical weight and say so in "assumption".
- If the food matches one in SAVED_FOODS, put that exact name in "savedName".
- "per100g" is typical nutrition per 100 g of the food as usually prepared (plain cooked for meat, cooked for rice and dal), including the salt a typical recipe adds, as sodiumMg in milligrams, and typical potassiumMg, magnesiumMg, calciumMg, ironMg and zincMg in milligrams. These are estimates.
- For mark_dose, "medicine" must be copied exactly from MEDICINES, and "slot" is morning, afternoon, evening or night if said, else null.
- "screen" for open is one of: Home, Medicines, Scan, Food, Profile, Health, Nearby, Emergency, Assistant, LabReports, WeeklySummary, People, MyFoods.
- Water: "a glass" is 1.

Reply with JSON only, in exactly this shape:
{
  "heard": string (what the person said, written in English letters, as they said it),
  "actions": [
    {
      "type": "log_food" | "log_water" | "log_weight" | "log_bp" | "log_glucose" | "log_symptom" | "mark_dose" | "open" | "ask" | "unknown",
      "food": string, "grams": number | null, "amountSaid": boolean, "assumption": string, "savedName": string | null,
      "per100g": { "energyKcal": number, "protein": number, "carbohydrate": number, "fat": number, "sugar": number | null, "fibre": number | null, "sodiumMg": number | null, "potassiumMg": number | null, "magnesiumMg": number | null, "calciumMg": number | null, "ironMg": number | null, "zincMg": number | null } | null,
      "glasses": number | null, "kg": number | null, "sys": number | null, "dia": number | null,
      "mgdl": number | null, "tag": "fasting" | "before meal" | "after meal" | "bedtime" | null,
      "text": string, "severity": "mild" | "moderate" | "severe" | null,
      "medicine": string | null, "slot": "morning" | "afternoon" | "evening" | "night" | null,
      "screen": string | null, "question": string
    }
  ]
}
Include only "type" and the fields that belong to that action; leave every other field out (no nulls, no empty strings). Keep "assumption" under 12 words. Short replies are faster.`;

function isAvailable() {
  return Boolean(process.env.GEMINI_API_KEY);
}

// One scan can reach several readers (scan, recheck, dedicated reader):
// prepare each uploaded image once.
const preparedCache = new WeakMap();
function prepared(input) {
  if (!Buffer.isBuffer(input)) return prepare(input);
  let p = preparedCache.get(input);
  if (!p) {
    p = prepare(input);
    preparedCache.set(input, p);
    p.catch(() => preparedCache.delete(input));
  }
  return p;
}

// Metadata that can say where or by whom a photo was taken: an EXIF location
// (tag 0x8825, in either byte order), IPTC text (each entry starts 1C 02) or
// any XMP. The iPhone writes an empty IPTC block into every JPEG, so the block
// being there means nothing.
const isPersonal = ({ exif, iptc, xmp }) =>
  Boolean(xmp || exif?.includes('8825', 0, 'hex') || exif?.includes('2588', 0, 'hex') || iptc?.includes('1c02', 0, 'hex'));

/**
 * The app sends an upright JPEG that already fits. Encoding that again is slow
 * on the free server's tenth of a CPU and can only lose detail, so it goes to
 * the model as it is. Anything else is turned upright, shrunk and stripped of
 * its metadata (where it was taken, for one) first.
 */
async function prepare(input) {
  const started = Date.now();
  const image = sharp(input, { failOn: 'none' });
  const meta = await image.metadata();
  const fits = Math.max(meta.width, meta.height) <= MAX_EDGE;
  const upright = (meta.orientation || 1) === 1;
  const cmyk = meta.channels === 4; // some scanners and print shops
  if (meta.format === 'jpeg' && !cmyk && fits && upright && !isPersonal(meta)) return input;
  const jpeg = await image
    .rotate()
    .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 88 })
    .toBuffer();
  console.log(`photo ${meta.width}x${meta.height} shrunk on the server in ${Date.now() - started} ms`);
  return jpeg;
}

// Every reader names its own level; GEMINI_THINKING covers the calls that do
// not. A model that rejects the setting is asked again without it, and
// remembered so later calls skip it.
const NO_THINKING_CONFIG = new Set();
const levelFor = (model, thinking) => (NO_THINKING_CONFIG.has(model) ? null : thinking || process.env.GEMINI_THINKING || 'high');

async function callModel(model, jpeg, prompt, opts) {
  const first = await callModelOnce(model, jpeg, prompt, opts);
  if (!first.ok && first.status === 400 && /thinking/i.test(first.reason) && !NO_THINKING_CONFIG.has(model)) {
    NO_THINKING_CONFIG.add(model);
    return callModelOnce(model, jpeg, prompt, opts);
  }
  if (!first.ok && first.status === 400 && opts.schema && /schema/i.test(first.reason)) {
    return callModelOnce(model, jpeg, prompt, { ...opts, schema: null });
  }
  return first;
}

/** One generateContent call to one model. */
async function callModelOnce(model, jpeg, prompt, { json, schema, thinking, timeoutMs = TIMEOUT_MS, signal }) {
  const controller = new AbortController();
  signal?.addEventListener('abort', () => controller.abort(), { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const level = levelFor(model, thinking);
  const started = Date.now();
  // Timings for the server log. Never what was in the photo.
  const log = (outcome, payload) => {
    const used = payload?.usageMetadata || {};
    console.log(`${payload?.modelVersion || model} (${level || 'default'} thinking) ${outcome} in ${Date.now() - started} ms: ` +
      `photo ${Math.round(jpeg.length / 1024)} KB, ${used.thoughtsTokenCount || 0} tokens thinking, ${used.candidatesTokenCount || 0} answering`);
  };
  try {
    const body = JSON.stringify({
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
        ...(json && schema ? { responseJsonSchema: schema } : {}),
        ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      },
    });
    countAsk(model);
    limits.sent(Buffer.byteLength(body));
    const response = await fetch(endpoint(model), {
      method: 'POST',
      signal: controller.signal,
      // The key travels in a header, never in the URL, so it cannot end up in
      // request logs.
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body,
    });

    const payload = await response.json().catch(() => null);
    log(!response.ok ? `failed (${response.status})` : payload ? 'answered' : 'was cut off', payload);
    if (!response.ok) {
      // Google's error message says what is wrong (bad key, quota, model
      // retired) and never echoes the key back.
      const message = payload?.error?.message || response.statusText;
      return {
        ok: false,
        status: response.status,
        reason: `${model} ${response.status}: ${String(message).slice(0, 200)}`,
        ...(response.status === 429 ? { quota: quotaOf(payload) } : {}),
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
    log(signal?.aborted ? 'was stopped, another model answered,' : err.name === 'AbortError' ? 'timed out' : 'failed');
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
async function generate(input, prompt, json, opts = {}) {
  if (!isAvailable()) return { ok: false, reason: 'GEMINI_API_KEY not configured' };

  let jpeg;
  try {
    jpeg = await prepared(input);
  } catch (err) {
    return { ok: false, reason: `image preparation failed: ${err.message}` };
  }

  const shared = requestDeadline.getStore();
  const own = Date.now() + (opts.totalMs || TOTAL_MS);
  const end = shared ? Math.min(shared.end, own) : own;
  const left = () => end - Date.now();
  const reasons = [];
  const all = opts.models || MODELS;
  const models = inOrder(all, opts).filter(m => !shared?.hung.has(m));
  let tried = 0;
  const small = all[all.length - 1];

  // One model's whole turn: ask, perhaps once more, and remember how it ended.
  const turn = async (model, last, signal) => {
    // It was full or busy last time: one attempt is enough to find out.
    const probing = resting.has(model);
    const brief = opts.firstWaitMs && model === MODELS[0] && !last;
    const ask = () => callModel(model, jpeg, prompt, {
      json,
      schema: opts.schema,
      thinking: opts.thinking,
      signal,
      timeoutMs: Math.min(brief ? opts.firstWaitMs : opts.timeoutMs || TIMEOUT_MS, last ? left() : Math.max(left() / 2, left() - BACKUP_MS)),
    });
    const began = Date.now();
    tried += 1;
    let result = await ask();
    // "Overloaded" usually clears within a second or two, so it earns one more
    // try on the same model, when there is time for it. One that took long to
    // say so is not worth that wait again while there are others to ask.
    const slow = Date.now() - began > 10000;
    if (!result.ok && [500, 503, 504].includes(result.status) && !probing && left() > 20000 && (last || !slow) && !signal?.aborted) {
      reasons.push(result.reason);
      await new Promise(resolve => setTimeout(resolve, RETRY_WAIT_MS));
      if (signal?.aborted) return result;
      result = await ask();
    }
    // Stopped because another model answered: that says nothing about this one.
    if (signal?.aborted) return result;
    // Whatever went wrong, the next model still gets its turn: one can refuse
    // a request, or garble its answer, that another handles.
    learn(model, result);
    if (result.ok && json && !isJson(result.text)) result = { ok: false, reason: `${model} sent unusable JSON` };
    if (result.ok) return result;
    // Cut off after a brief wait it only rests, so a careful read of the same
    // photo can still turn to it if the other full-size model fails.
    if (result.status === 408 && !brief) shared?.hung.add(model);
    reasons.push(result.reason);
    return result;
  };

  // The first model, joined by the second if it is slow. The first good answer
  // wins and the other is stopped. Resolves null when neither could read it.
  const done = new Set();
  const both = (first, second) => new Promise((resolve, reject) => {
    const stop = new AbortController();
    let running = 0;
    const start = model => {
      running += 1;
      done.add(model);
      turn(model, false, stop.signal).then(result => {
        running -= 1;
        if (stop.signal.aborted) return;
        if (result.ok || !running) {
          clearTimeout(timer);
          stop.abort();
          resolve(result.ok ? result : null);
        }
      }, reject);
    };
    const timer = setTimeout(() => start(second), SECOND_AFTER_MS);
    start(first);
  });

  for (const [i, model] of models.entries()) {
    if (done.has(model)) continue;
    if (left() < 5000) { reasons.push(`${model} skipped: out of time`); break; }
    // No time is kept back for a backup that is itself resting.
    const backup = models[models.length - 1];
    const last = model === backup || (resting.has(backup) && model === models[models.length - 2]);
    // Not enough time left for this one and the backup: go to the backup. That
    // goes for the one in the middle, and for one asked during its rest after
    // another has already been tried.
    const middle = model !== all[0] && model !== small;
    if (!last && (middle || (resting.has(model) && reasons.length)) && left() < 2 * BACKUP_MS) continue;
    const second = models[i + 1];
    if (opts.careful && i === 0 && second && second !== small && !resting.has(second) && left() >= SECOND_AFTER_MS + 2 * BACKUP_MS) {
      const result = await both(model, second);
      if (result) return result;
      continue;
    }
    const result = await turn(model, last);
    if (result.ok) return result;
  }
  const none = all.some(m => shared?.hung.has(m)) ? 'every model already timed out' : 'every model is full or busy for now';
  const limit = usedUp(all);
  return { ok: false, reason: `Gemini: ${reasons.join('; ') || none}`, ...(limit ? { limit } : {}), ...(tried ? {} : { untried: true }) };
}

/**
 * A text-only conversation turn. `system` sets the rules, `turns` is the
 * conversation so far ending with the user's message. Same model order and
 * retry behaviour as the image readers.
 */
async function converse(system, turns, opts = {}) {
  if (!isAvailable()) return { ok: false, reason: 'GEMINI_API_KEY not configured' };
  const reasons = [];
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: system }] },
    contents: turns.map(t => ({ role: t.role === 'assistant' ? 'model' : 'user', parts: t.parts || [{ text: t.text }] })),
    generationConfig: {
      temperature: opts.temperature ?? 0.2,
      maxOutputTokens: opts.maxTokens ?? 500,
      ...(opts.json ? { responseMimeType: 'application/json' } : {}),
    },
  });
  let tried = 0;
  for (const model of inOrder(MODELS)) {
    const probing = resting.has(model);
    let ended = { ok: false };
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
      let status = 0;
      try {
        countAsk(model);
        limits.sent(Buffer.byteLength(body));
        tried += 1;
        const response = await fetch(endpoint(model), {
          method: 'POST',
          signal: controller.signal,
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
          body,
        });
        status = response.status;
        const payload = await response.json().catch(() => null);
        if (response.ok) {
          const candidate = payload?.candidates?.[0];
          const text = (candidate?.content?.parts || []).map(p => p.text || '').join('').trim();
          learn(model, { ok: true });
          if (text) return { ok: true, text, model };
          reasons.push(`${model} returned no text (${candidate?.finishReason || payload?.promptFeedback?.blockReason || 'empty'})`);
          ended = null;
          break;
        }
        ended = { ok: false, status, ...(status === 429 ? { quota: quotaOf(payload) } : {}) };
        reasons.push(`${model} ${status}: ${String(payload?.error?.message || response.statusText).slice(0, 160)}`);
      } catch (err) {
        reasons.push(err.name === 'AbortError' ? `${model} timed out` : `${model} request failed: ${err.message}`);
      } finally {
        clearTimeout(timer);
      }
      // Only "overloaded" is worth a second try on the same model, and not
      // when it was already busy the last time.
      if (status !== 503 || probing) break;
      await new Promise(resolve => setTimeout(resolve, RETRY_WAIT_MS));
    }
    if (ended) learn(model, ended);
  }
  const limit = usedUp(MODELS);
  return { ok: false, reason: `Gemini: ${reasons.join('; ') || 'every model is full or busy for now'}`, ...(limit ? { limit } : {}), ...(tried ? {} : { untried: true }) };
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

const PRESCRIPTION_SCHEMA = {
  type: 'object',
  properties: {
    isPrescription: { type: 'boolean' },
    handwritten: { type: 'boolean' },
    legibilityNote: { type: 'string' },
    medicines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          dosage: { type: 'string' },
          duration: { type: 'string' },
          instructions: { type: 'string' },
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
        },
        required: ['name', 'dosage', 'duration', 'instructions', 'confidence'],
      },
    },
  },
  required: ['isPrescription', 'handwritten', 'legibilityNote', 'medicines'],
};

/** A reading worth a second look by the stronger model. */
const weakPrescription = d =>
  d.isPrescription && (d.medicines.length === 0 || d.medicines.some(m => m.confidence === 'low'));

/**
 * Read a prescription image into medicines. Same result shape as vision.read.
 * If the backup model had to do the reading and it is weak (nothing found, or
 * any name read with low confidence), the strongest model reads it again and
 * the better of the two is kept.
 */
async function read(input) {
  const result = await generate(input, PRESCRIPTION_PROMPT, true, { ...CAREFUL, schema: PRESCRIPTION_SCHEMA });
  if (!result.ok) return result;
  let data;
  try {
    data = parsePrescription(result.text);
  } catch (err) {
    return { ok: false, reason: `Gemini reply was not usable JSON: ${err.message}` };
  }
  const second = await recheck(input, data, result.model);
  return second || { ok: true, data, model: result.model };
}

async function recheck(input, data, usedModel) {
  // Only worth it when a weaker backup did the reading: re-ask the first
  // (strongest) model. A weak reading by the strongest model stays as it is.
  const stronger = usedModel !== MODELS[0] ? [MODELS[0]] : [];
  if (!weakPrescription(data) || !stronger.length) return null;
  // Asked even if it was busy a minute ago, like any careful read with no other full-size model.
  const again = await generate(input, PRESCRIPTION_PROMPT, true, { ...CAREFUL, schema: PRESCRIPTION_SCHEMA, models: stronger });
  if (!again.ok) return null;
  try {
    const d2 = parsePrescription(again.text);
    const lows = d => d.medicines.filter(m => m.confidence === 'low').length;
    const better = d2.medicines.length > data.medicines.length ||
      (d2.medicines.length === data.medicines.length && lows(d2) < lows(data));
    return better ? { ok: true, data: d2, model: again.model } : null;
  } catch {
    return null;
  }
}

const stripFence = text => text.replace(/^\s*```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '');
const isJson = text => { try { JSON.parse(stripFence(text)); return true; } catch { return false; } };
const isoDate = v => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

const NUTRIENTS = ['energyKcal', 'protein', 'carbohydrate', 'sugar', 'fat', 'saturatedFat', 'fibre', 'sodiumMg', 'potassiumMg', 'magnesiumMg', 'calciumMg', 'ironMg', 'zincMg'];
const ALLERGENS = ['milk', 'egg', 'peanut', 'tree nuts', 'soy', 'gluten', 'fish', 'shellfish', 'sesame', 'mustard'];

/** Check and coerce a label reply; nothing from the model is trusted as-is. */
function parseLabel(text) {
  const data = JSON.parse(stripFence(text));
  if (!data || typeof data !== 'object') throw new Error('response is not an object');

  const nutrition = {};
  for (const key of NUTRIENTS) {
    const value = data.nutrition?.[key];
    // Plausibility bound: nothing on a nutrition panel is negative, and only
    // sodium in mg or energy can exceed 100 per 100 g.
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 100000) {
      nutrition[key] = Math.round(value * 100) / 100;
    }
  }

  return {
    isFoodLabel: data.isFoodLabel !== false,
    name: str(data.name).slice(0, 255),
    nameGuessed: data.nameGuessed === true,
    servingSizeG:
      typeof data.servingSizeG === 'number' && data.servingSizeG > 0 && data.servingSizeG < 2000
        ? Math.round(data.servingSizeG * 10) / 10
        : null,
    expiry: isoDate(data.expiry),
    manufactured: isoDate(data.manufactured),
    expiryCalculated: data.expiryCalculated === true,
    dateType: ['use_by', 'best_before', 'expiry'].includes(data.dateType) ? data.dateType : null,
    nutritionBasis: str(data.nutritionBasis).slice(0, 60),
    nutrition,
    ingredients: str(data.ingredients).slice(0, 4000),
    allergens: Array.isArray(data.allergens)
      ? [...new Set(data.allergens.map(a => str(a).toLowerCase()).filter(a => ALLERGENS.includes(a)))]
      : [],
  };
}

/** "8:00" / "08:00" -> "08:00"; anything that is not a clock time -> null. */
function clockTime(v) {
  const m = typeof v === 'string' && v.trim().match(/^(\d{1,2}):([0-5]\d)$/);
  if (!m || Number(m[1]) > 23) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

function parseDiet(text) {
  const data = JSON.parse(stripFence(text));
  if (!data || !Array.isArray(data.meals)) throw new Error('response has no meals list');
  return data.meals
    .filter(m => m && typeof m === 'object' && str(m.name))
    .slice(0, 12)
    .map(m => ({
      name: str(m.name).slice(0, 64),
      time: clockTime(m.time),
      description: str(m.description).slice(0, 500),
    }));
}

/** Read a food pack photo into fields. */
async function readLabel(input) {
  const result = await generate(input, LABEL_PROMPT, true, QUICK);
  if (!result.ok) return result;
  try {
    return { ok: true, data: parseLabel(result.text), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini label reply was not usable JSON: ${err.message}` };
  }
}

/** Read a diet chart photo into meals. */
async function readDiet(input) {
  const result = await generate(input, DIET_PROMPT, true);
  if (!result.ok) return result;
  try {
    return { ok: true, meals: parseDiet(result.text), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini diet reply was not usable JSON: ${err.message}` };
  }
}

function parseMeal(text) {
  const data = JSON.parse(stripFence(text));
  if (!data || !Array.isArray(data.items)) throw new Error('response has no items list');
  const num = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 5000 ? Math.round(v * 10) / 10 : undefined);
  // Sodium is in milligrams, so a salty dish can pass 5000.
  const numMg = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 20000 ? Math.round(v) : undefined);
  return data.items
    .filter(i => i && typeof i === 'object' && str(i.name) && num(i.energyKcal) !== undefined)
    .slice(0, 12)
    .map(i => ({
      name: str(i.name).slice(0, 80),
      grams: num(i.grams),
      assumption: str(i.assumption).slice(0, 160),
      nutrition: Object.fromEntries(
        ['energyKcal', 'protein', 'carbohydrate', 'fat', 'sugar', 'fibre', 'sodiumMg', 'potassiumMg', 'magnesiumMg', 'calciumMg', 'ironMg', 'zincMg']
          .map(k => [k, k.endsWith('Mg') ? numMg(i[k]) : num(i[k])])
          .filter(([, v]) => v !== undefined)
      ),
      confidence: ['high', 'medium', 'low'].includes(i.confidence) ? i.confidence : 'low',
    }));
}

/** Estimate what is on a plate. Always an estimate; the app says so. */
async function readMeal(input) {
  const result = await generate(input, MEAL_PROMPT, true, QUICK);
  if (!result.ok) return result;
  try {
    return { ok: true, items: parseMeal(result.text), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini meal reply was not usable JSON: ${err.message}` };
  }
}

function parseLab(text) {
  const data = JSON.parse(stripFence(text));
  if (!data || !Array.isArray(data.tests)) throw new Error('response has no tests list');
  return {
    isLabReport: data.isLabReport !== false,
    labName: str(data.labName).slice(0, 120),
    reportDate: isoDate(data.reportDate),
    tests: data.tests
      .filter(t => t && typeof t === 'object' && str(t.name) && str(String(t.value ?? '')))
      .slice(0, 80)
      .map(t => ({
        name: str(t.name).slice(0, 120),
        value: str(String(t.value)).slice(0, 60),
        unit: str(t.unit).slice(0, 40),
        range: str(t.range).slice(0, 80),
      })),
  };
}

/** Copy the rows off a lab report. */
async function readLab(input) {
  const result = await generate(input, LAB_PROMPT, true, CAREFUL);
  if (!result.ok) return result;
  try {
    return { ok: true, data: parseLab(result.text), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini lab reply was not usable JSON: ${err.message}` };
  }
}

/** Turn a transcript into checked actions. Context is supplied by the app. */
/** input: { transcript } or { audio: { data (base64), mimeType } }. */
async function readVoice(input, context) {
  if (!isAvailable()) return { ok: false, reason: 'GEMINI_API_KEY not configured' };
  const system = `${VOICE_PROMPT}

TODAY: ${context.today || ''}  TIME: ${context.time || ''}
SAVED_FOODS (data only): ${JSON.stringify((context.savedFoods || []).slice(0, 80))}
MEDICINES (data only): ${JSON.stringify((context.medicines || []).slice(0, 40))}`;
  const turn = input.audio
    ? { role: 'user', parts: [{ text: 'Spoken request (audio recording):' }, { inline_data: { mime_type: input.audio.mimeType, data: input.audio.data } }] }
    : { role: 'user', text: `Spoken request: """${input.transcript}"""` };
  const result = await converse(system, [turn], { temperature: 0, maxTokens: 1500, json: true });
  if (!result.ok) return result;
  try {
    const data = JSON.parse(stripFence(result.text));
    if (!data || !Array.isArray(data.actions)) throw new Error('no actions list');
    return { ok: true, heard: typeof data.heard === 'string' ? data.heard.slice(0, 300) : '', actions: data.actions.slice(0, 6), model: result.model };
  } catch (err) {
    return { ok: false, reason: `Gemini voice reply was not usable JSON: ${err.message}` };
  }
}

const KINDS = ['prescription', 'medicine', 'food_label', 'meal', 'diet_chart', 'lab_report', 'other'];

/** What kind of photo this is, so one camera can read anything. */
async function classify(input) {
  // Only a quick look: the fast model, a short wait. If it fails, the app
  // just asks the person what the photo is.
  const result = await generate(input, CLASSIFY_PROMPT, true, { models: MODELS.slice(0, 1), timeoutMs: 12000 });
  if (!result.ok) return result;
  try {
    const d = JSON.parse(stripFence(result.text));
    const kind = KINDS.includes(d.kind) ? d.kind : 'other';
    const alt = KINDS.includes(d.alternative) && d.alternative !== kind && d.alternative !== 'other' ? d.alternative : null;
    const num = v => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0);
    return {
      ok: true,
      kind,
      confidence: num(d.confidence),
      alternative: alt,
      alternativeConfidence: alt ? num(d.alternativeConfidence) : 0,
      summary: typeof d.summary === 'string' ? d.summary.slice(0, 80) : '',
      model: result.model,
    };
  } catch (err) {
    return { ok: false, reason: `Gemini classify reply was not usable JSON: ${err.message}` };
  }
}

/**
 * Sort a photo and, for food, a food label or a diet chart, read it in the
 * same call. Resolves the classify fields plus `mealItems`, `label` or
 * `dietMeals` when read; the other kinds go to their own readers.
 */
async function scan(input) {
  const result = await generate(input, SCAN_PROMPT, true, QUICK);
  if (!result.ok) return result;
  let d;
  try {
    d = JSON.parse(stripFence(result.text));
  } catch (err) {
    return { ok: false, reason: `Gemini scan reply was not usable JSON: ${err.message}` };
  }
  const kind = KINDS.includes(d.kind) ? d.kind : 'other';
  const alt = KINDS.includes(d.alternative) && d.alternative !== kind && d.alternative !== 'other' ? d.alternative : null;
  const num = v => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0);
  const out = {
    ok: true,
    kind,
    confidence: num(d.confidence),
    alternative: alt,
    alternativeConfidence: alt ? num(d.alternativeConfidence) : 0,
    summary: typeof d.summary === 'string' ? d.summary.slice(0, 80) : '',
    model: result.model,
  };
  // A malformed section just means the dedicated reader runs instead.
  if (kind === 'meal' && d.meal) {
    try { out.mealItems = parseMeal(JSON.stringify(d.meal)); } catch {}
  }
  if (kind === 'food_label' && d.label) {
    try { out.label = parseLabel(JSON.stringify(d.label)); } catch {}
  }
  if (kind === 'diet_chart' && d.diet) {
    try { out.dietMeals = parseDiet(JSON.stringify(d.diet)); } catch {}
  }
  return out;
}

/** Read the text off any image. Same result shape as googleVision.recognize. */
async function transcribe(input) {
  const result = await generate(input, TRANSCRIBE_PROMPT, false);
  if (!result.ok) return result;
  return { ok: true, text: result.text.trim() };
}

module.exports = {
  withDeadline,
  read, classify, scan, readLabel, readDiet, readMeal, readLab, readVoice, transcribe, converse, isAvailable,
  parsePrescription, parseLabel, parseDiet, parseMeal, parseLab, MODEL, MODELS,
};
