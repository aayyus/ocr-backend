"""
Trains the medicine NER model.

Replaces the previous script, which did 20 unbatched passes over the whole
corpus with no dropout and no held-out data, then saved over the live model
directory. It reported a perfect F1 because it was scored on its own training
set -- see build_dataset.py for why that number was meaningless.

The pipeline is now:

    python build_dataset.py     # generate train/dev with disjoint vocabularies
    python train_ner.py         # train and score against the held-out dev set

Output lands in medicine_ner_model_v2/, which predictor.py prefers over the
older medicine_ner_model/.
"""

import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).parent
CONFIG = HERE / "ner_config.cfg"
OUTPUT = HERE / "medicine_ner_model_v2"


def main():
    train = HERE / "train.spacy"
    dev = HERE / "dev.spacy"

    if not train.exists() or not dev.exists():
        sys.exit("Missing train.spacy/dev.spacy -- run: python build_dataset.py")
    if not CONFIG.exists():
        sys.exit(
            f"Missing {CONFIG.name} -- regenerate with:\n"
            "  python -m spacy init config ner_config.cfg --lang en "
            "--pipeline ner --optimize efficiency"
        )

    cmd = [
        sys.executable, "-m", "spacy", "train", str(CONFIG),
        "--paths.train", str(train),
        "--paths.dev", str(dev),
        "--output", str(OUTPUT),
    ]
    print("running:", " ".join(cmd))
    raise SystemExit(subprocess.call(cmd))


if __name__ == "__main__":
    main()
