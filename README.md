# AI Quiz Generator from Notes

**B.Tech Mini Project — Domain 4: Education and Academic Tools**

An interactive web application that converts study notes into a
multiple-choice practice quiz. The system analyses the notes, extracts key
concepts using rule-based Natural Language Processing (NLP), generates
questions at three difficulty levels, conducts a timed quiz, and produces a
detailed performance analysis with answer-wise review.

> Runs completely in the browser — no server, no database, no paid AI API,
> and no internet connection required. Student notes never leave the device.

## Group Members

| PRN | Name |
|---|---|
| 2125UCEM2048 | Akash Rajendra Pandhare |
| 2125UCEM2049 | Tanmay Manik Masal |
| 2125UCEM2092 | Abhiraj Sandip Rahane |
| 2125UCEM203 | Rushikesh Mothyabhau Pansare |

> **Note:** Rushikesh's PRN was supplied as `2125UCEM203` — please verify it
> before submission, as it appears one digit short compared to the others.

## Features

### Input & Content Analysis
- Paste notes directly, upload a `.txt` file, or drag & drop a file
- Live analysis dashboard: word count, sentence count, key-concept count,
  estimated reading time
- Extracted key concepts displayed with frequency
- Built-in sample notes for instant demonstration

### Quiz Configuration
- Three difficulty levels — **Easy / Medium / Hard**
- 5, 10, 15, or 20 questions
- Optional timer (30 seconds per question) with auto-submit
- Optional shuffling of questions and options

### Quiz Attempt
- One-question-at-a-time interface with A/B/C/D options
- Progress bar and answered-question tracking
- Question palette for direct navigation (answered questions highlighted)
- Previous / Next navigation and unanswered-question warning on submit

### Result & Performance Analysis
- Animated score ring with percentage and grade (A–E)
- Correct / wrong / skipped / time-taken breakdown
- Answer-wise review with correct answers for mistakes
- Download result as `.txt` or print the result report

### Interface
- Professional, responsive dashboard UI (desktop + mobile)
- Dark mode toggle
- In-page project documentation: architecture, algorithm, tech stack

## How to Run

**Option 1 (easiest):** Double-click `index.html` — it opens in any modern
browser (Chrome / Edge / Firefox).

**Option 2 (local server):**

```bash
git clone https://github.com/akashpandhare07/ai-quiz-generator.git
cd ai-quiz-generator
python3 -m http.server 8000
# Open http://localhost:8000 in the browser
```

## Demo Flow

1. Click **Load Sample Notes** (or paste/upload your own notes).
2. Observe the live content analysis and extracted key concepts.
3. Select difficulty and number of questions, click **Generate Quiz**.
4. Attempt the quiz using Next/Previous or the question palette.
5. Click **Submit Quiz** to view score, grade, analytics, and review.

## System Architecture

```
Input Module ──► NLP Processing ──► Question Engine ──► Quiz Module ──► Evaluation
(paste/upload)   (sentence split,    (keyword blanking,   (timer,        (scoring,
                  stop-word removal)  distractor gen.)     navigation)    analysis)
```

## Working Algorithm

1. **Preprocessing** — notes are cleaned and split into sentences;
   fragments shorter than six words are discarded.
2. **Keyword extraction** — words of 5+ letters are collected and
   stop-words (*the, and, with, because...*) are removed, leaving subject
   concepts.
3. **Difficulty control** — Easy selects shorter concept words, Medium
   selects mid-length concepts, Hard selects long, specific terminology.
4. **Question formation** — the selected concept is replaced with a blank
   (`________`) to form a fill-in-the-blank MCQ. Duplicate answers are
   prevented.
5. **Distractor generation** — three other concepts from the same notes
   (not present in that sentence) become plausible wrong options.
6. **Evaluation** — responses are matched against stored answers to
   compute score, percentage, grade, and correct/wrong/skipped analytics.

## Technology Stack

| Layer | Technology |
|---|---|
| Structure | HTML5 |
| Styling | CSS3 (responsive, CSS variables, dark mode) |
| Logic | Vanilla JavaScript (ES6) |
| NLP | Rule-based keyword extraction |
| File handling | FileReader API, Blob API (result download) |

No external libraries or frameworks are used, keeping the project
lightweight and fully self-contained in a single `index.html` file.

## Viva Points (Likely Questions & Answers)

1. **What is the objective of your project?**
   To help students revise efficiently by automatically converting their
   notes into a practice quiz with instant feedback.

2. **Which domain does it belong to?**
   Domain 4 — Education and Academic Tools.

3. **How are questions generated without an AI/LLM API?**
   Using rule-based NLP: sentence splitting, stop-word removal, keyword
   extraction, blanking the key concept, and generating distractors from
   other concepts in the same notes.

4. **What are stop-words, and why remove them?**
   Common words like *the, and, with* that carry no subject meaning.
   Removing them ensures the blanked word is an important concept.

5. **How does difficulty level work?**
   Easy blanks shorter, common concept words; Hard blanks longer, specific
   terminology. Medium is in between.

6. **How are wrong options (distractors) generated?**
   Other key concepts from the same notes that do not appear in that
   sentence — so options look related, but only one is correct.

7. **Why a single HTML file?**
   Zero installation, runs on any device/browser, easy to demonstrate and
   deploy (e.g., GitHub Pages), and notes stay private on the device.

8. **How does file upload work without a server?**
   The browser's `FileReader` API reads the `.txt` file locally in memory.

9. **How is the result analysed?**
   Score, percentage, grade, correct/wrong/skipped counts, time taken, and
   answer-wise review are computed from the stored answer key.

10. **What are the limitations?**
    Fill-in-the-blank MCQs only; quality depends on notes having complete
    sentences; no semantic understanding like an LLM.

11. **What is the future scope?**
    LLM-based descriptive questions, PDF/DOCX support, user accounts with
    attempt history, adaptive difficulty, and leaderboards.

12. **What did each member contribute?** *(finalise within the group)*
    Suggested split: UI/UX design, NLP generation logic, quiz/result
    modules and testing, documentation and presentation.

## Project Structure

```
ai-quiz-generator/
├── index.html   # Complete application (UI + CSS + JavaScript)
└── README.md    # Project documentation
```

## License

This project is developed for academic purposes as part of a B.Tech
mini-project.
