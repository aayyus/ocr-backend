"""
Extracts medicines from OCR'd prescription text.

Reads raw text on stdin, writes JSON on stdout.

Previously this script loaded the trained spaCy model and then never used it --
every result came from regex. Now the model does the extraction and regex acts
as a fallback for fields the model misses, so the two complement each other:
the model generalises to unseen drug names, the regex catches the rigid
"1 Morning, 1 Night" / "8 Days" columns that never vary.

Input is read from stdin rather than argv because OCR output routinely exceeds
safe command-line length and can contain any byte the recognizer hallucinated.
"""

import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

# Newest model first; each is tried until one loads. This keeps the service
# running on the old model if a retrain is half-deployed.
MODEL_CANDIDATES = [
    os.path.join(HERE, "medicine_ner_model_v2", "model-best"),
    os.path.join(HERE, "medicine_ner_model_v2", "model-last"),
    os.path.join(HERE, "medicine_ner_model", "model-last"),
    os.path.join(HERE, "medicine_ner_model"),
]


def load_model():
    """Return (nlp, path) or (None, reason). Never raises: regex must still run."""
    try:
        import spacy
    except ImportError:
        return None, "spacy-not-installed"

    for path in MODEL_CANDIDATES:
        if not os.path.isdir(path):
            continue
        try:
            return spacy.load(path), path
        except Exception as exc:  # corrupt or version-mismatched model
            print(f"model at {path} failed to load: {exc}", file=sys.stderr)
    return None, "no-loadable-model"


# --- Text normalisation --------------------------------------------------

# Artifacts Tesseract produces on this prescription layout. The originals
# ("NigBtDays") came from the previous author observing real output; the rest
# cover the same failure with different mangled characters.
OCR_FIXES = [
    (r"Nig[BR8&®]t\s*Days", "Night Days"),
    (r"\bIN\)", "INJ"),
    (r"\bTA8\b", "TAB"),
    (r"\bT4B\b", "TAB"),
    (r"\bC4P\b", "CAP"),
    (r"\bS[YV]P\b", "SYP"),
    (r"\bM0rning\b", "Morning"),
    (r"\bMoming\b", "Morning"),      # rn -> m is the classic Tesseract confusion
    (r"\bNiqht\b", "Night"),
    (r"\bDavs\b", "Days"),
    (r"\bDay5\b", "Days"),
]


def normalize(text):
    for pattern, replacement in OCR_FIXES:
        text = re.sub(pattern, replacement, text, flags=re.IGNORECASE)
    # Glue a digit to a following time-of-day word when the space was eaten,
    # e.g. "1Morning" -> "1 Morning".
    text = re.sub(r"(\d)(Morning|Night|Evening|Afternoon|Days?)", r"\1 \2", text,
                  flags=re.IGNORECASE)
    # Collapse runs of spaces but keep line breaks: the layout is a table and
    # the row structure is the strongest parsing signal available.
    text = re.sub(r"[ \t]+", " ", text)
    return text.strip()


# --- Regex fallback ------------------------------------------------------

NAME_RE = re.compile(
    r"\b(?:TAB|TABLET|CAP|CAPSULE|SYP|SYRUP|INJ|OINT|DROPS?)[.\s]*[A-Z0-9][A-Z0-9/\-]*",
    re.IGNORECASE,
)
DOSAGE_RE = re.compile(
    r"\b\d+(?:/\d+)?\s*(?:Morning|Night|Evening|Afternoon)"
    r"(?:\s*,\s*\d+(?:/\d+)?\s*(?:Morning|Night|Evening|Afternoon))*",
    re.IGNORECASE,
)
DURATION_RE = re.compile(r"\b\d+\s*(?:Days?|Weeks?|Months?)\b", re.IGNORECASE)

# When to take it relative to food, as the prescriber wrote it. The app only
# repeats what the prescription says; it does not add food advice of its own.
FOOD_RE = re.compile(
    r"\b(?:(after|before|with)\s+(?:food|meals?|breakfast|lunch|dinner)|(empty\s+stomach))\b",
    re.IGNORECASE,
)


def food_instruction(entry):
    match = FOOD_RE.search(entry)
    if not match:
        return ""
    if match.group(2):
        return "Empty Stomach"
    return f"{match.group(1).capitalize()} Food"


# Entries are numbered "1)", "2)" ... in this prescription format.
ENTRY_SPLIT_RE = re.compile(r"(?=\b\d+\)\s*)")


def split_entries(text):
    """Prefer the numbered-list structure; fall back to non-empty lines."""
    chunks = [c.strip() for c in ENTRY_SPLIT_RE.split(text) if c.strip()]
    numbered = [c for c in chunks if re.match(r"^\d+\)", c)]
    if numbered:
        return numbered
    return [line.strip() for line in text.splitlines() if line.strip()]


def regex_fields(entry):
    name = NAME_RE.search(entry)
    dosage = DOSAGE_RE.search(entry)
    duration = DURATION_RE.search(entry)
    return (
        name.group().strip().rstrip(".") if name else "",
        dosage.group().strip() if dosage else "",
        duration.group().strip() if duration else "",
    )


def clean_field(value):
    """
    Keep only the first line of a field and collapse runs of whitespace.

    Cloud OCR returns each table column on its own line, so a model entity
    span can run past the end of its column and swallow the next one -- a
    dosage of "2 Night\\n3 Days" is really the dosage plus the duration.
    """
    return re.sub(r"\s+", " ", value.split("\n")[0]).strip()


def model_fields(doc):
    """First entity of each label wins; entries describe a single medicine."""
    found = {"MEDICINE": "", "DOSAGE": "", "DURATION": ""}
    for ent in doc.ents:
        if ent.label_ in found and not found[ent.label_]:
            found[ent.label_] = ent.text.strip()
    return (
        found["MEDICINE"],
        clean_field(found["DOSAGE"]),
        clean_field(found["DURATION"]),
    )


# --- Plausibility filtering ----------------------------------------------

FORM_PREFIX_RE = re.compile(
    r"^(?:TAB|TABLET|CAP|CAPSULE|SYP|SYRUP|INJ|OINT|DROPS?)\b", re.IGNORECASE
)

# Words that place a line in the prose sections of the form -- complaints,
# findings, diagnosis -- rather than the medicine table. Without this the
# extractor reported "FEVER WITH CHILLS" as a prescribed drug.
PROSE_WORDS = {
    "with", "the", "and", "patient", "test", "tests", "findings", "finding",
    "complaints", "complaint", "diagnosis", "advice", "sample", "entering",
    "these", "are", "for", "bed", "rest", "chills", "fever", "headache",
    "weight", "height", "address", "date", "mob", "hospital", "timing",
    "closed", "sunday", "reg", "clinical", "chief",
}


def clean_name(name):
    """
    Trim OCR debris from the edges without touching the drug name itself.

    Prescriptions print the generic composition on the line below the brand
    ("CAP. ZOCLAR 500" / "CLARITHROMYCIN IP 500MG"). When the columns are badly
    recognised the model's span can swallow that second line, so the name is
    truncated rather than discarded -- dropping the row would silently lose a
    real medicine, which matters more here than a slightly untidy name.
    """
    name = name.split("\n")[0]
    name = re.sub(r"\s+", " ", name).strip()
    name = re.sub(r"^[^A-Za-z0-9]+", "", name)
    name = re.sub(r"[^A-Za-z0-9)]+$", "", name)  # trailing "°", ".", ","

    words = name.split(" ")
    if len(words) > 4:
        name = " ".join(words[:4])
    return name.strip()


def is_plausible(name, dosage, duration):
    """
    Keep a row only if it looks like a medicine line. A real entry either
    carries a dosage form prefix, or has both of the structured columns.
    """
    if len(name) < 3:
        return False

    words = [w for w in re.split(r"[^A-Za-z]+", name) if w]
    if sum(1 for w in words if w.lower() in PROSE_WORDS) >= 2:
        return False
    if len(words) > 5:  # prose runs long; "TAB. GESTAKIND 10/SR" does not
        return False

    if FORM_PREFIX_RE.match(name):
        return True
    return bool(dosage and duration)


def extract(text, nlp):
    entries = split_entries(text)
    results = []

    for entry in entries:
        r_name, r_dosage, r_duration = regex_fields(entry)

        m_name = m_dosage = m_duration = ""
        if nlp is not None:
            try:
                m_name, m_dosage, m_duration = model_fields(nlp(entry))
            except Exception as exc:
                print(f"model inference failed on entry: {exc}", file=sys.stderr)

        # Model first, regex fills the gaps. Record which produced each field so
        # the pipeline's behaviour is inspectable in production.
        name = m_name or r_name
        dosage = m_dosage or r_dosage
        duration = m_duration or r_duration

        name = clean_name(name)
        if not is_plausible(name, dosage, duration):
            continue

        # Keep the food instruction with the dosage, where the app shows it
        # beside each dose. Skipped when the dosage span already includes it.
        food = food_instruction(entry)
        if food and dosage and not FOOD_RE.search(dosage):
            dosage = f"{dosage} ({food})"

        results.append({
            "name": name,
            "dosage": dosage,
            "duration": duration,
            "source": {
                "name": "model" if m_name else ("regex" if r_name else "none"),
                "dosage": "model" if m_dosage else ("regex" if r_dosage else "none"),
                "duration": "model" if m_duration else ("regex" if r_duration else "none"),
            },
        })

    return dedupe(results)


def dedupe(results):
    """Collapse repeats: the same row often survives two segmentation passes."""
    seen = {}
    for item in results:
        key = re.sub(r"[^a-z0-9]", "", item["name"].lower())
        existing = seen.get(key)
        if existing is None:
            seen[key] = item
            continue
        # Keep whichever record is more complete.
        for field in ("dosage", "duration"):
            if not existing[field] and item[field]:
                existing[field] = item[field]
                existing["source"][field] = item["source"][field]
    return list(seen.values())


def main():
    raw = sys.stdin.read()
    if not raw.strip():
        print(json.dumps({"input_text": "", "cleaned_text": "",
                          "medicines": [], "model": {"loaded": False,
                                                     "detail": "empty-input"}}))
        return

    nlp, detail = load_model()
    cleaned = normalize(raw)
    medicines = extract(cleaned, nlp)

    json.dump({
        "input_text": raw,
        "cleaned_text": cleaned,
        "medicines": medicines,
        "model": {"loaded": nlp is not None, "detail": detail},
    }, sys.stdout)


if __name__ == "__main__":
    main()
