/**
 * Turns text read off food packaging and diet charts into structured data.
 *
 * Pure functions over text: the same parsers run whichever reader produced it
 * (Google Vision or Tesseract), and they can be tested without an image.
 *
 * Every parser returns "nothing found" rather than a guess. An invented expiry
 * date or allergen list is worse than an empty field the user fills in.
 */

const MONTHS = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const pad = n => String(n).padStart(2, '0');
const lastDay = (y, m) => new Date(y, m, 0).getDate();
const fullYear = y => (y < 100 ? 2000 + y : y);

function iso(y, m, d) {
  y = fullYear(y);
  if (m < 1 || m > 12 || y < 2000 || y > 2100) return null;
  // A stamp with no day ("12/2026") means the end of that month.
  const day = d ?? lastDay(y, m);
  if (day < 1 || day > lastDay(y, m)) return null;
  return `${y}-${pad(m)}-${pad(day)}`;
}

/**
 * Read one date from a fragment. Day-first, as printed across South Asia and
 * Europe: 03/04/2027 is 3 April, not 4 March.
 */
function parseDate(fragment) {
  const s = fragment.trim();
  let m;

  // 2027-01-15
  if ((m = s.match(/\b(20\d{2})[-/.](\d{1,2})[-/.](\d{1,2})\b/))) return iso(+m[1], +m[2], +m[3]);
  // 15 JAN 2027 / 15-Jan-27 / 15JAN2027
  if ((m = s.match(/\b(\d{1,2})[\s\-/.]*([a-z]{3,9})[\s\-/.,]*(\d{4}|\d{2})\b/i))) {
    const month = MONTHS[m[2].slice(0, 4).toLowerCase()] ?? MONTHS[m[2].slice(0, 3).toLowerCase()];
    if (month) return iso(+m[3], month, +m[1]);
  }
  // JAN 2027 / Jan-27
  if ((m = s.match(/\b([a-z]{3,9})[\s\-/.,]*(\d{4}|\d{2})\b/i))) {
    const month = MONTHS[m[1].slice(0, 4).toLowerCase()] ?? MONTHS[m[1].slice(0, 3).toLowerCase()];
    if (month) return iso(+m[2], month, null);
  }
  // 15/01/2027 or 15-01-27
  if ((m = s.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{4}|\d{2})\b/))) return iso(+m[3], +m[2], +m[1]);
  // 01/2027 or 01/27
  if ((m = s.match(/\b(\d{1,2})[-/.](\d{4}|\d{2})\b/))) return iso(+m[2], +m[1], null);
  return null;
}

const EXPIRY_LABEL = /(?:exp(?:iry|ires|\.)?(?:\s*date)?|use\s*by|best\s*before|best\s*by|bb(?:e|d)?|use\s*before)\s*[:.\-]?\s*/i;
const MFG_LABEL = /(?:mfg|mfd|manufactur(?:ed|ing)|pkd|packed|packaged|prod(?:uction)?)(?:\.|\s*date|\s*on)?\s*[:.\-]?\s*/i;
const SHELF_LIFE = /best\s*before\s*(\d{1,3})\s*(day|week|month|year)s?(?:\s*from\s*(?:the\s*)?(?:date\s*of\s*)?(?:manufactur\w*|mfg\w*|pack\w*))?/i;

function addShelfLife(isoDate, n, unit) {
  const [y, m, d] = isoDate.split('-').map(Number);
  const date = new Date(y, m - 1, d);
  if (unit === 'day') date.setDate(date.getDate() + n);
  else if (unit === 'week') date.setDate(date.getDate() + n * 7);
  else if (unit === 'month') date.setMonth(date.getMonth() + n);
  else date.setFullYear(date.getFullYear() + n);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * Find the expiry date on a package.
 * @returns {{expiry: string|null, manufactured: string|null, source: string|null}}
 *   source says how the expiry was worked out: 'printed' (an expiry date is on
 *   the pack) or 'calculated' (manufacture date plus a stated shelf life).
 */
function parseDates(text) {
  const flat = String(text || '').replace(/\s+/g, ' ');
  let expiry = null;
  let manufactured = null;
  let source = null;

  // A date directly after each label, within a short window so a label never
  // pairs with a date from a different part of the pack.
  const after = (labelRe) => {
    const re = new RegExp(labelRe.source + '(.{0,24})', 'gi');
    for (const match of flat.matchAll(re)) {
      const found = parseDate(match[1]);
      if (found) return found;
    }
    return null;
  };

  manufactured = after(MFG_LABEL);
  const shelf = flat.match(SHELF_LIFE);

  // "Best before 6 months from manufacture" is a duration, not a date; the
  // label regex must not read "6 mon..." as one.
  const printed = shelf ? after(new RegExp(EXPIRY_LABEL.source.replace('best\\s*before|', ''))) : after(EXPIRY_LABEL);
  if (printed) {
    expiry = printed;
    source = 'printed';
  } else if (shelf && manufactured) {
    expiry = addShelfLife(manufactured, +shelf[1], shelf[2].toLowerCase());
    source = 'calculated';
  }

  return { expiry, manufactured, source };
}

// --- Nutrition ------------------------------------------------------------

const NUTRIENTS = [
  ['energyKcal', /(?:energy|calories?)[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*k?cal/i],
  ['protein', /protein[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['carbohydrate', /(?:total\s*)?carbohydrates?[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['sugar', /(?:total\s*|of\s*which\s*)?sugars?[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['fat', /(?:total\s*)?fat[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['saturatedFat', /saturate[sd]?(?:\s*fat(?:ty\s*acids)?)?[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['fibre', /(?:dietary\s*)?fib(?:re|er)[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*g\b/i],
  ['sodiumMg', /sodium[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
  ['potassiumMg', /potassium[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
  ['magnesiumMg', /magnesium[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
  ['calciumMg', /calcium[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
  ['ironMg', /\biron[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
  ['zincMg', /zinc[^\d\n]{0,25}?(\d+(?:\.\d+)?)\s*mg\b/i],
];

/** Values as printed (normally per 100 g). Only nutrients actually found. */
function parseNutrition(text) {
  const source = String(text || '');
  const out = {};
  for (const [key, re] of NUTRIENTS) {
    const m = source.match(re);
    if (m) out[key] = parseFloat(m[1]);
  }
  return out;
}

// --- Ingredients and allergens -------------------------------------------

function parseIngredients(text) {
  const m = String(text || '').replace(/\s+/g, ' ').match(/ingredients?\s*[:\-]\s*(.+?)(?:\.\s|nutrition|allergen|contains|storage|store\s|mfg|best\s*before|$)/i);
  return m ? m[1].trim().replace(/[.;,\s]+$/, '') : '';
}

// The allergens most labelling laws require declaring. Word-boundary matches,
// so "eggplant" is not an egg and "coconut butter" is not dairy butter... the
// latter cannot be told apart by words alone, which is why results are shown
// as "may contain -- check the label", never as a guarantee either way.
const ALLERGENS = {
  milk: /\b(milk|butter|cheese|cream|whey|casein|lactose|ghee|curd|yogh?urt|paneer)\b/i,
  egg: /\beggs?\b|\balbumen\b/i,
  peanut: /\b(peanuts?|groundnuts?)\b/i,
  'tree nuts': /\b(almonds?|cashews?|walnuts?|hazelnuts?|pistachios?|pecans?|macadamia)\b/i,
  soy: /\b(soya?|soybeans?|soy\s*lecithin)\b/i,
  gluten: /\b(wheat|barley|rye|gluten|maida|semolina|suji|atta)\b/i,
  fish: /\b(fish|anchov(?:y|ies)|tuna|salmon)\b/i,
  shellfish: /\b(shrimps?|prawns?|crab|lobster|shellfish)\b/i,
  sesame: /\b(sesame|til|tahini)\b/i,
  mustard: /\bmustard\b/i,
};

function detectAllergens(text) {
  const source = String(text || '');
  return Object.keys(ALLERGENS).filter(name => ALLERGENS[name].test(source));
}

// --- Diet chart -----------------------------------------------------------

// Order matters: longer, more specific names are tried first so "evening
// snack" is not read as a bare "snack", nor "mid-morning" as "morning".
const MEALS = [
  ['Early morning', /\b(early\s*morning|on\s*waking|wake\s*up)\b/i, '06:30'],
  ['Mid-morning', /\b(mid[\s-]*morning|brunch)\b/i, '11:00'],
  ['Breakfast', /\bbreak\s*fast\b/i, '08:00'],
  ['Lunch', /\blunch\b/i, '13:00'],
  ['Evening snack', /\b(evening(?:\s*(?:snack|tea))?|tea\s*time|snacks?)\b/i, '17:00'],
  ['Dinner', /\b(dinner|supper)\b/i, '20:00'],
  ['Bedtime', /\b(bed\s*time|before\s*(?:bed|sleep))\b/i, '22:00'],
];

function parseClock(line) {
  const m = line.match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)/i) || line.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (!m) return null;
  let hour = +m[1];
  const minute = m[2] ? +m[2] : 0;
  const half = (m[3] || '').toLowerCase().replace(/\./g, '');
  if (half === 'pm' && hour < 12) hour += 12;
  if (half === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;
  return `${pad(hour)}:${pad(minute)}`;
}

/**
 * Read a diet chart into meals. A line naming a meal starts one; lines after
 * it, up to the next meal, are what to eat.
 * @returns {{name: string, time: string, description: string, timeFromChart: boolean}[]}
 */
function parseDietPlan(text) {
  const meals = [];
  let current = null;

  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (!line) continue;

    const hit = MEALS.find(([, re]) => re.test(line));
    if (hit) {
      const [name, re, fallback] = hit;
      const clock = parseClock(line);
      const rest = line
        .replace(re, '')
        .replace(/\(?\b\d{1,2}(?:[:.]\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.)\)?/gi, '')
        .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, '')
        .replace(/^[\s:\-–|.)]+|[\s:\-–|]+$/g, '');
      current = { name, time: clock || fallback, description: rest, timeFromChart: Boolean(clock) };
      meals.push(current);
    } else if (current) {
      current.description = current.description ? `${current.description}, ${line}` : line;
    }
  }

  return meals;
}

module.exports = {
  parseDate,
  parseDates,
  parseNutrition,
  parseIngredients,
  detectAllergens,
  parseDietPlan,
  ALLERGEN_NAMES: Object.keys(ALLERGENS),
};
