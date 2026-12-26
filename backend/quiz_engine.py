"""Rule-based NLP quiz generation engine.

Pipeline: sentence segmentation -> tokenisation -> stop-word removal ->
keyword (concept) extraction by frequency -> difficulty-based concept
selection -> cloze-style question formation -> distractor generation.
Fully offline; no external API is required.
"""
import random
import re
from collections import Counter

STOP_WORDS = set(
    "the a an and or but if then else when while of at by for with about into "
    "through after over between out against during without before under around "
    "among is are was were be been being have has had do does did will would "
    "shall should can could may might must this that these those it its as to "
    "in on from not no yes so such than too very also just more most other "
    "some any each which who whom what where why how all both few own same "
    "only once here there their they them he she we you i his her our your my "
    "me him us an the".split()
)

SAMPLE_NOTES = (
    "Photosynthesis is the process by which green plants prepare their own food. "
    "Chlorophyll is the green pigment present in leaves that absorbs sunlight. "
    "Carbon dioxide from the air enters the leaf through small pores called stomata. "
    "Water absorbed by the roots is transported to the leaves through xylem vessels. "
    "Glucose produced during photosynthesis is stored in the plant as starch. "
    "Oxygen is released as a by-product of photosynthesis into the atmosphere. "
    "The rate of photosynthesis increases with the intensity of sunlight. "
    "Temperature also affects the enzymes that control the reactions of photosynthesis."
)


def split_sentences(text):
    parts = re.split(r"(?<=[.!?])\s+", text.strip())
    return [p.strip() for p in parts if len(p.strip().split()) >= 5]


def extract_keywords(text):
    words = re.findall(r"[A-Za-z][a-zA-Z]{3,}", text.lower())
    counts = Counter(w for w in words if w not in STOP_WORDS)
    return counts


def analyze_notes(text):
    sentences = split_sentences(text)
    keywords = extract_keywords(text)
    words = text.split()
    top = [{"concept": w, "frequency": c} for w, c in keywords.most_common(12)]
    return {
        "word_count": len(words),
        "sentence_count": len(sentences),
        "concept_count": len(keywords),
        "reading_time_minutes": max(1, round(len(words) / 180)) if words else 0,
        "key_concepts": top,
    }


def _difficulty_pool(keywords, difficulty):
    items = list(keywords.items())  # (word, frequency)
    if difficulty == "easy":
        items.sort(key=lambda x: (-x[1], len(x[0])))
    elif difficulty == "hard":
        items.sort(key=lambda x: (-len(x[0]), x[1]))
    else:  # medium
        items.sort(key=lambda x: (-(len(x[0]) + x[1]), x[0]))
    return [w for w, _ in items]


def generate_quiz(text, difficulty="medium", count=5, shuffle=True, seed=None):
    """Return list of questions with answers (answers stay on the server)."""
    rng = random.Random(seed)
    sentences = split_sentences(text)
    keywords = extract_keywords(text)
    if len(sentences) < 3 or len(keywords) < 6:
        raise ValueError(
            "Notes are too short. Please provide at least 5-6 complete sentences."
        )
    pool = _difficulty_pool(keywords, difficulty)
    all_concepts = list(keywords.keys())
    questions = []
    used_answers = set()

    for concept in pool:
        if len(questions) >= count:
            break
        if concept in used_answers:
            continue
        sentence = next(
            (s for s in sentences if re.search(rf"\b{re.escape(concept)}\b", s, re.I)),
            None,
        )
        if not sentence:
            continue
        blanked = re.sub(rf"\b{re.escape(concept)}\b", "__________", sentence, count=1, flags=re.I)
        distractors = [c for c in all_concepts if c != concept and c not in used_answers]
        rng.shuffle(distractors)
        # Prefer distractors of similar length so options look plausible.
        distractors.sort(key=lambda c: abs(len(c) - len(concept)))
        options = distractors[:3] + [concept]
        if len(options) < 4:
            continue
        rng.shuffle(options)
        questions.append(
            {
                "question": f"Fill in the blank: {blanked}",
                "options": [o.capitalize() for o in options],
                "answer": concept.capitalize(),
                "concept": concept,
            }
        )
        used_answers.add(concept)

    if len(questions) < min(3, count):
        raise ValueError("Could not generate enough questions from these notes. Add more content.")
    if shuffle:
        rng.shuffle(questions)
    return questions


def evaluate(questions, submitted):
    """submitted: list of selected option strings (or None for skipped)."""
    review = []
    correct = wrong = skipped = 0
    for i, q in enumerate(questions):
        selected = submitted[i] if i < len(submitted) else None
        if not selected:
            skipped += 1
            status = "skipped"
        elif selected.strip().lower() == q["answer"].lower():
            correct += 1
            status = "correct"
        else:
            wrong += 1
            status = "wrong"
        review.append(
            {
                "question": q["question"],
                "options": q["options"],
                "selected": selected,
                "correct_answer": q["answer"],
                "status": status,
            }
        )
    total = len(questions)
    percentage = round((correct / total) * 100, 1) if total else 0
    grade = (
        "A" if percentage >= 90 else
        "B" if percentage >= 75 else
        "C" if percentage >= 60 else
        "D" if percentage >= 40 else "E"
    )
    return {
        "total": total, "correct": correct, "wrong": wrong, "skipped": skipped,
        "percentage": percentage, "grade": grade, "review": review,
    }
