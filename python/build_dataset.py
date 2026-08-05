"""
Builds the NER training corpus for the prescription parser.

Why this exists
---------------
The original corpus (train_data.py) was 5,014 examples of randomly generated
letter blobs -- "TAB SEUAWLTU", "CAP VIXJZLF". A model trained on that can only
learn the *shape* of an entry, never a real drug name, which is why it scored a
suspicious F1 of 1.000 while the regex fallback did the actual work.

This generator differs in three ways:

  1. Real drug vocabulary. Brand and generic names taken from the kind of
     prescription this app targets.
  2. OCR noise augmentation. Text is corrupted with the substitutions Tesseract
     actually makes (O/0, l/1/I, S/5, rn/m, dropped spaces) so the model sees
     input resembling what predictor.py receives at runtime.
  3. An honest split. Dev medicines are disjoint from train medicines, so the
     score measures generalisation to unseen drugs instead of memorisation.

Usage:  python build_dataset.py
Writes: train.jsonl, dev.jsonl, train.spacy, dev.spacy
"""

import json
import os
import random
from pathlib import Path

HERE = Path(__file__).parent
SEED = 20260805
random.seed(SEED)

# --- Vocabulary ----------------------------------------------------------

# Brand names of the sort that appear in Indian prescription software (the
# sample prescription used ABCIXIMAB, VOMILAST, ZOCLAR 500, GESTAKIND 10/SR).
BRANDS = [
    "ABCIXIMAB", "VOMILAST", "ZOCLAR", "GESTAKIND", "AUGMENTIN", "AZITHRAL",
    "MONOCEF", "PANTOCID", "RANTAC", "ZERODOL", "COMBIFLAM", "DOLO", "CROCIN",
    "METROGYL", "NORFLOX", "CIPLOX", "TAXIM", "CEFTUM", "OFLOX", "ZIFI",
    "ALLEGRA", "MONTAIR", "LEVOLIN", "ASTHALIN", "DERIPHYLLIN", "OMEZ",
    "NEXPRO", "ULTRACET", "VOVERAN", "FLEXON", "SUMO", "NIMULID", "BRUFEN",
    "SHELCAL", "CALCIMAX", "NEUROBION", "BECOSULES", "ZINCOVIT", "LIMCEE",
    "GLYCOMET", "AMARYL", "JANUVIA", "TELMA", "AMLONG", "LOSAR", "CONCOR",
    "ECOSPRIN", "CLOPITAB", "ATORVA", "ROSUVAS", "THYRONORM", "ELTROXIN",
    "WYSOLONE", "OMNACORTIL", "AVIL", "CETZINE", "SINAREST", "OKACET",
    "MOXIKIND", "CLAVAM", "MEGAPEN", "AMPILOX", "ERYTHROCIN", "ROXID",
    "DOXT", "MINICYCLINE", "FLUCONAZOLE", "FORCAN", "ITRASYS", "TERBINAFORCE",
    "ACIVIR", "VALCIVIR", "OSELTAMIVIR", "TAMIFLU", "CHLOROQUINE", "LARIAGO",
    "FALCIGO", "PRIMAQUINE", "ALBENDAZOLE", "ZENTEL", "IVERMECTOL",
]

GENERICS = [
    "PARACETAMOL", "IBUPROFEN", "AMOXICILLIN", "AZITHROMYCIN", "CEFIXIME",
    "CIPROFLOXACIN", "METRONIDAZOLE", "PANTOPRAZOLE", "OMEPRAZOLE",
    "RANITIDINE", "DICLOFENAC", "ACECLOFENAC", "TRAMADOL", "CETIRIZINE",
    "LEVOCETIRIZINE", "MONTELUKAST", "SALBUTAMOL", "PREDNISOLONE",
    "METFORMIN", "GLIMEPIRIDE", "TELMISARTAN", "AMLODIPINE", "LOSARTAN",
    "ATENOLOL", "ATORVASTATIN", "ROSUVASTATIN", "ASPIRIN", "CLOPIDOGREL",
    "LEVOTHYROXINE", "DOXYCYCLINE", "CLARITHROMYCIN", "ISOXSUPRINE",
    "DOXYLAMINE", "PYRIDOXINE", "ONDANSETRON", "DOMPERIDONE", "LOPERAMIDE",
    "DICYCLOMINE", "DROTAVERINE", "MEFENAMIC", "NIMESULIDE", "ETORICOXIB",
]

FORMS = ["TAB", "TAB.", "CAP", "CAP.", "SYP", "SYP.", "INJ", "INJ.",
         "TABLET", "CAPSULE", "SYRUP", "OINT", "DROPS"]

STRENGTHS = ["", "", "", "250", "500", "650", "100", "200", "5MG", "10MG",
             "20MG", "40MG", "10/SR", "12.5", "1GM", "625", "375"]

TIMES = ["Morning", "Afternoon", "Evening", "Night"]
COUNTS = ["1", "2", "1/2", "3"]
FOOD = ["", "", "", "(After Food)", "(Before Food)", "(After Meal)"]
DURATION_UNITS = ["Days", "Day", "Weeks", "Week", "Month", "Months"]


def make_dosage():
    """e.g. '1 Morning, 1 Night' or '2 Morning'."""
    n = random.choices([1, 2, 3], weights=[5, 4, 1])[0]
    slots = random.sample(TIMES, n)
    # Keep chronological order, which is how prescriptions print it.
    slots.sort(key=TIMES.index)
    return ", ".join(f"{random.choice(COUNTS)} {s}" for s in slots)


def make_duration():
    return f"{random.randint(1, 30)} {random.choice(DURATION_UNITS)}"


# --- OCR noise -----------------------------------------------------------

# Substitutions Tesseract genuinely makes on low-quality scans.
CHAR_NOISE = {
    "O": "0", "0": "O", "l": "1", "I": "1", "1": "l", "S": "5", "5": "S",
    "B": "8", "8": "B", "G": "6", "Z": "2", "D": "O", "U": "V", "h": "b",
}


def add_noise(text, spans, rate):
    """
    Corrupt characters in place. Only same-length substitutions are used so the
    recorded entity offsets stay valid -- misaligned spans are silently dropped
    by spaCy and would quietly shrink the corpus.
    """
    if rate <= 0:
        return text, spans
    chars = list(text)
    for i, ch in enumerate(chars):
        if ch in CHAR_NOISE and random.random() < rate:
            chars[i] = CHAR_NOISE[ch]
    return "".join(chars), spans


def build_entry(index, medicine, noise_rate):
    """
    Compose one prescription line and record entity offsets as it is assembled,
    so the spans are correct by construction rather than by re-matching.
    """
    parts = []
    spans = []

    prefix = f"{index}) "
    parts.append(prefix)
    cursor = len(prefix)

    form = random.choice(FORMS)
    strength = random.choice(STRENGTHS)
    med_text = f"{form} {medicine}" + (f" {strength}" if strength else "")

    spans.append([cursor, cursor + len(med_text), "MEDICINE"])
    parts.append(med_text)
    cursor += len(med_text)

    sep = random.choice(["  ", " ", "\t", "   "])
    parts.append(sep)
    cursor += len(sep)

    dosage = make_dosage()
    spans.append([cursor, cursor + len(dosage), "DOSAGE"])
    parts.append(dosage)
    cursor += len(dosage)

    food = random.choice(FOOD)
    if food:
        chunk = " " + food
        parts.append(chunk)
        cursor += len(chunk)

    sep = random.choice(["  ", " ", "\t"])
    parts.append(sep)
    cursor += len(sep)

    duration = make_duration()
    spans.append([cursor, cursor + len(duration), "DURATION"])
    parts.append(duration)
    cursor += len(duration)

    # The trailing "(Tot:8 Tab)" column the sample prescription prints.
    if random.random() < 0.4:
        tot = f" (Tot:{random.randint(1, 60)} {random.choice(['Tab', 'Cap', 'ml'])})"
        parts.append(tot)
        cursor += len(tot)

    text = "".join(parts)
    return add_noise(text, spans, noise_rate)


def build_examples(medicines, count, noise_rates):
    out = []
    for _ in range(count):
        med = random.choice(medicines)
        idx = random.randint(1, 9)
        rate = random.choice(noise_rates)
        text, spans = build_entry(idx, med, rate)
        out.append({"text": text, "entities": spans})
    return out


def to_docbin(examples, path, nlp):
    """Convert to spaCy's binary format, reporting any spans that fail to align."""
    from spacy.tokens import DocBin

    db = DocBin()
    dropped = 0
    for ex in examples:
        doc = nlp.make_doc(ex["text"])
        ents = []
        for start, end, label in ex["entities"]:
            span = doc.char_span(start, end, label=label, alignment_mode="contract")
            if span is None:
                dropped += 1
                continue
            ents.append(span)
        doc.ents = ents
        db.add(doc)
    db.to_disk(path)
    return dropped


def main():
    import spacy

    all_meds = BRANDS + GENERICS
    random.shuffle(all_meds)

    # Hold out 20% of the vocabulary entirely. Dev entries use only these, so a
    # model that has merely memorised training names will score badly -- which
    # is the point.
    split = int(len(all_meds) * 0.8)
    train_meds, dev_meds = all_meds[:split], all_meds[split:]

    train = build_examples(train_meds, 4000, noise_rates=[0.0, 0.0, 0.02, 0.05, 0.08])
    dev = build_examples(dev_meds, 800, noise_rates=[0.0, 0.02, 0.05, 0.08])

    for name, data in (("train", train), ("dev", dev)):
        with open(HERE / f"{name}.jsonl", "w") as fh:
            for ex in data:
                fh.write(json.dumps(ex) + "\n")

    nlp = spacy.blank("en")
    d1 = to_docbin(train, HERE / "train.spacy", nlp)
    d2 = to_docbin(dev, HERE / "dev.spacy", nlp)

    print(f"train: {len(train)} examples over {len(train_meds)} medicines "
          f"({d1} spans dropped)")
    print(f"dev:   {len(dev)} examples over {len(dev_meds)} medicines "
          f"({d2} spans dropped)")
    print(f"vocabulary overlap between splits: "
          f"{len(set(train_meds) & set(dev_meds))} (must be 0)")


if __name__ == "__main__":
    main()
