# The service is Node, but the medicine extractor is spaCy. Render's native
# Node runtime has no Python packages, so the NER step could never run there --
# a Docker image is what lets both live in one service.

FROM node:20-slim

# python3-venv keeps pip off the Debian-managed system Python (PEP 668).
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 \
      python3-venv \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Node deps first so image layers cache across code-only changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Then Python deps.
COPY requirements.txt ./
RUN python3 -m venv /opt/venv \
    && /opt/venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/venv/bin/pip install --no-cache-dir -r requirements.txt

# index.js spawns this interpreter; without it the extractor degrades to
# returning raw OCR text with no medicines.
ENV PYTHON_BIN=/opt/venv/bin/python
ENV NODE_ENV=production

# ANTHROPIC_API_KEY is deliberately NOT set here -- it is a secret and belongs
# in the host's environment settings, never in the image. When present, /upload
# reads prescriptions with the vision model (the only path that handles
# handwriting); when absent it falls back to Tesseract + spaCy automatically.

COPY . .

EXPOSE 3000
CMD ["node", "index.js"]
