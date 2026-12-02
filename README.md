# ocr-backend

Express API behind the MediScan app. Reads prescriptions and stores the
medicines a user saves.

## How a prescription is read

`/upload` has three readers and picks the best one available at runtime. Each
falls through to the next automatically, so the service works with no keys
configured at all — it just can't read handwriting in that state.

```
image ──> 1. Claude vision            ANTHROPIC_API_KEY
            │   image -> medicines in one step. Best quality,
            │   handles handwriting. ~$0.05/scan.
            │
            └─> 2. Google Cloud Vision    GOOGLE_VISION_API_KEY
                  │   image -> text (reads handwriting), then the
                  │   extractor below. Free for 1,000/month.
                  │
                  └─> 3. Tesseract          no key needed
                        image -> text, printed only, ~35s of CPU
                                    │
                                    ↓
                        python/predictor.py   text -> medicines
                        (spaCy NER + regex; used by readers 2 and 3)
```

Tiers 2 and 3 differ only in where the text comes from; both feed the same
extractor. Tier 1 replaces both stages.

Tesseract is trained on printed glyphs and returns noise on cursive, which no
amount of preprocessing fixes — handwriting needs tier 1 or 2.

### Vision reader

`vision.js`. Sends the image to Claude with a JSON schema, so the response is
structured medicines rather than prose to parse. Each row carries a
`confidence` value, and the response flags whether the page was handwritten
and notes anything that limited legibility.

It is instructed never to guess a drug name it cannot read — look-alike drug
names are a known source of medication error, so an empty field is safer than
a plausible invention. **Everything it returns is still meant to be reviewed by
the user before saving.**

### Tesseract + spaCy fallback

`ocr.js` preprocesses (grayscale, downscale to 1500px, denoise, sharpen) and
runs Tesseract; `python/predictor.py` then runs the trained spaCy NER model
with regex filling any gaps.

Preprocessing was chosen by measuring against known tokens on a sample
prescription, not by intuition:

| pipeline | tokens found | time |
|---|---|---|
| raw image | 0/13 | 85.6s |
| upscale + sharpen | 1/13 | 64.4s |
| **downscale + blur + sharpen** | **13/13** | **2.2s** |

Upscaling and sharpening amplify the moire in photographs of screens;
downscaling cancels it.

## Environment

| Variable | Required | Notes |
|---|---|---|
| `SECRET_KEY` | yes | JWT signing key. Service exits if unset. |
| `DB_HOST` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` | yes | MySQL connection |
| `ANTHROPIC_API_KEY` | no | Enables reader 1 (best quality, handwriting). |
| `GOOGLE_VISION_API_KEY` | no | Enables reader 2. Restrict the key to the Cloud Vision API. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | no | Alternative to the above: the whole service-account key file as one value. Needed when an org policy blocks API key creation. |
| `OCR_MULTI_PASS` | no | `1` runs a second Tesseract segmentation pass: ~1 more token found, roughly double the time. |
| `PYTHON_BIN` | no | Interpreter for the spaCy extractor. Set by the Dockerfile. |
| `PORT` | no | Defaults to 3000 |

Set secrets in the host's environment settings. `.env` is gitignored and must
stay that way.

## Deployment

The service is Node but the extractor is Python, so the Node runtime alone
cannot run it. Use the included `Dockerfile`, which installs both — on Render
that means setting the service runtime to **Docker**.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | — | Liveness; also used to warm a sleeping instance |
| POST | `/register` | — | Create an account |
| POST | `/login` | — | Returns a JWT (2h) |
| GET | `/profile` | JWT | Current user |
| POST | `/upload` | JWT | Read a prescription image |
| GET | `/saved-medicines` | JWT | List saved medicines |
| POST | `/save-medicines` | JWT | Upsert medicines by name |
| PUT | `/update-medicine/:id` | JWT | Edit one medicine |
| DELETE | `/delete-medicine/:id` | JWT | Remove one medicine and its dose history |
| GET | `/dose-logs?from=YYYY-MM-DD` | JWT | Doses marked taken or skipped (default: last 30 days) |
| POST | `/dose-logs` | JWT | Mark one dose `taken` / `skipped`, or `null` to undo |

Medicines carry an optional `duration` ("8 Days") and `start_date`, which the
app turns into a course with an end. On startup the service adds those two
nullable columns and the `dose_logs` table if they are missing (see
`ensureSchema` in `index.js`). The migration only adds; if the database user
cannot alter tables the service still runs, without courses or dose history —
`/health` reports which under `features`.

## Retraining the NER model

```
python python/build_dataset.py   # train/dev with disjoint drug vocabularies
python python/train_ner.py       # trains, scores against the held-out dev set
```
