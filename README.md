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
| `GEMINI_API_KEY` | no | Free key from aistudio.google.com/apikey. Reads handwriting; tried after Claude and before Google Vision, and also reads food labels and diet charts. On the free tier Google may use submitted images to improve its products. |
| `GOOGLE_OAUTH_CLIENT_IDS` | no | Comma-separated Google OAuth client IDs (iOS, Android, web) that Google sign-in tokens may be issued to. Without it, Google sign-in is off. |
| `GEMINI_MODEL` | no | Comma-separated models to try in order. Defaults to `gemini-flash-latest,gemini-3.5-flash-lite`. Prescriptions, medicine packs and lab reports also try `gemini-helium`: at the same time when the first has not answered in 10 s, and the first good answer is used. |
| `GEMINI_THINKING` | no | `low`, `medium` or `high` (default) for calls without a level of their own. Food, labels and the Scan tab's first look always use `low`; prescriptions, medicine packs and lab reports always use `high`. |
| `GEMINI_QUICK_SHARE` | no | How many of the first model's requests in a day food, labels, voice and questions may take before they start with the next model instead (default `12` of the free tier's 20). The rest are kept for prescriptions, medicine packs and lab reports. Set it high on a paid key. |
| `PHOTOS_PER_PERSON` / `PHOTOS_PER_DAY` | no | Photos one account may have read in a day, and all accounts together. Default `20` and `50`. |
| `VOICE_PER_PERSON` / `VOICE_PER_DAY` | no | The same for voice commands. Default `30` and `150`. |
| `QUESTIONS_PER_PERSON` / `QUESTIONS_PER_DAY` | no | The same for questions to the assistant. Default `20` and `100`. |
| `DATA_MB_PER_DAY` | no | Megabytes the server may send on to Google in a day (photos, mostly). Default `140`, which keeps a month under the 5 GB of outgoing data on Render's free plan. |
| `VISION_PER_DAY` / `PLACES_PER_DAY` | no | Google Vision pages and Google place searches in a day, for everyone. Default `30` each, to stay inside what Google gives free each month. |
| `BACKUP_MB_PER_PERSON` / `BACKUP_MB_PER_DAY` | no | Megabytes of device-backup downloads in a day, for one account and for everyone. Default `5` and `15`. |
| `ALLOWED_EMAILS` | no | Comma-separated addresses that may create an account. Unset means anyone. Accounts that already exist are not affected. |
| `GOOGLE_VISION_API_KEY` | no | Enables reader 2. Restrict the key to the Cloud Vision API. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | no | Alternative to the above: the whole service-account key file as one value. Needed when an org policy blocks API key creation. |
| `OCR_MULTI_PASS` | no | `1` runs a second Tesseract segmentation pass: ~1 more token found, roughly double the time. |
| `PYTHON_BIN` | no | Interpreter for the spaCy extractor. Set by the Dockerfile. |
| `PORT` | no | Defaults to 3000 |

Set secrets in the host's environment settings. `.env` is gitignored and must
stay that way.

### Daily limits

The free services are shared by everyone who uses the app, so each account
and the whole group have a daily count (table above). The defaults are sized
for five people. A day is Google's day: counts start again at midnight Pacific
time, which is 1:45 PM in Nepal in winter and 12:45 PM in summer. A photo that
needs two requests (sorted first, then read) counts once, and a request that
reached no model, because they were all resting, is not counted at all.

Over a limit the server answers 429 with
`{ error, limit: { kind, scope, max, resetsAt } }`. `scope` is `you`,
`everyone`, or `google` when Google itself has no requests left for now.
`GET /health` shows the day's totals under `limits`. Counts are kept in the
`usage_counts` table, so a restart does not reset them.

## Deployment

The service is Node but the extractor is Python, so the Node runtime alone
cannot run it. Use the included `Dockerfile`, which installs both — on Render
that means setting the service runtime to **Docker**.

## Endpoints

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/health` | — | Liveness; also used to warm a sleeping instance |
| POST | `/register` | — | Create an account |
| POST | `/login` | — | Returns a JWT (90 days, so the app stays signed in) |
| GET | `/profile` | JWT | Current user |
| POST | `/upload` | JWT | Read a prescription image |
| GET | `/saved-medicines` | JWT | List saved medicines |
| POST | `/save-medicines` | JWT | Upsert medicines by name |
| PUT | `/update-medicine/:id` | JWT | Edit one medicine |
| DELETE | `/delete-medicine/:id` | JWT | Remove one medicine and its dose history |
| GET | `/dose-logs?from=YYYY-MM-DD` | JWT | Doses marked taken or skipped (default: last 30 days) |
| POST | `/dose-logs` | JWT | Mark one dose `taken` / `skipped`, or `null` to undo |
| POST | `/food/scan-label` | JWT | Read a food pack photo: expiry date, nutrition, ingredients, allergens |
| POST | `/food/scan-diet` | JWT | Read a diet chart photo into meals with times |
| GET | `/food/barcode/:code` | JWT | Look a product up in Open Food Facts |
| GET / POST | `/food-items` | JWT | List / add pantry items |
| PUT / DELETE | `/food-items/:id` | JWT | Edit (name, expiry) / remove a pantry item |
| GET / PUT | `/meals` | JWT | Read / replace the meal plan |
| GET / POST | `/food-logs` | JWT | What was eaten on `?date=`; add an entry with its nutrients |
| DELETE | `/food-logs/:id` | JWT | Remove an intake entry |
| POST | `/food/scan-meal` | JWT | Estimate the foods and nutrition on a plate from a photo (needs `GEMINI_API_KEY`) |
| POST | `/assistant` | JWT | Chat that answers from a snapshot of the user's own records sent by the app; refuses medical advice (needs `GEMINI_API_KEY`) |
| GET / PUT | `/device-backup` | JWT | Copy of the data the app keeps only on the phone, so a reinstall or new phone restores it |
| POST | `/voice-command` | JWT | Turn a spoken request (as text) into actions the app performs |
| GET / PUT / DELETE | `/profile/avatar` | JWT | Profile picture (re-encoded to a 320 px JPEG) |
| GET / POST | `/care-links` | JWT | Requests to follow another account's medicines, and requests from others |
| POST | `/care-links/:id/accept` | JWT | The person asked accepts |
| DELETE | `/care-links/:id` | JWT | Either side ends or declines a link |
| GET | `/care-links/:id/summary` | JWT | Medicines and 14 days of dose marks of an account that accepted |
| POST | `/auth/google` | — | Sign in or sign up with a Google ID token (needs `GOOGLE_OAUTH_CLIENT_IDS`) |
| DELETE | `/account` | JWT | Delete the user and all their data |
| GET / POST | `/profiles` | JWT | People whose medicines this account manages; `DELETE /profiles/:id` removes one with their medicines |
| GET / POST | `/share-links` | JWT | Read-only links (1, 7 or 30 days); `DELETE /share-links/:token` revokes |
| GET | `/shared/:token` | token | The read-only page behind a share link |
| POST | `/lab-reports/scan` | JWT | Transcribe the results table of a lab report photo (no interpretation) |
| GET / POST | `/lab-reports` | JWT | Saved lab reports; `DELETE /lab-reports/:id` |
| GET / POST | `/saved-foods` | JWT | The user's remembered products, most recent first. Barcode lookups add to it automatically. |
| DELETE | `/saved-foods/:id` | JWT | Forget a saved product |
| GET | `/nearby?lat=&lon=&type=` | JWT | Hospitals, pharmacies, food places or grocers near a point (OpenStreetMap). The position is not stored or logged. |

Medicines carry an optional `duration` ("8 Days") and `start_date`, which the
app turns into a course with an end. On startup the service adds those two
nullable columns and the `dose_logs` table if they are missing (see
`ensureSchema` in `index.js`). The migration only adds; if the database user
cannot alter tables the service still runs, without courses or dose history —
`/health` reports which under `features`.

## Food

`food.js` holds the parsers (dates, nutrition table, ingredients, allergens,
diet chart); they take text and are unit-testable without OCR. The two scan
routes read the image with the same Google Vision -> Tesseract ladder as
prescriptions (`readText` in `index.js`). The `food_items` and `meals` tables
are created at startup like the other additions; `/health` reports
`features.food`.

Allergen detection only reports words present in the label text. It cannot
know about unlisted traces, and the app says so next to every result.

Medicine-and-food guidance is limited to what the prescription itself says
("After Food", "Empty Stomach"), which `predictor.py` keeps with the dosage.
General drug-food interaction advice would need a licensed interaction
database and is deliberately not improvised.

## Retraining the NER model

```
python python/build_dataset.py   # train/dev with disjoint drug vocabularies
python python/train_ner.py       # trains, scores against the held-out dev set
```
