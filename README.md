# AI Quiz Generator from Notes

A full-stack mini project that converts study notes into a multiple-choice
quiz automatically, evaluates the attempt on the server, and stores attempt
history in a database.

## Features

- Paste notes, upload a `.txt` file, or drag and drop a file
- Content analysis: word count, sentence count, key concepts, reading time
- Difficulty levels (Easy / Medium / Hard), 5-20 questions, optional timer
- One-question-at-a-time quiz screen with progress bar and question palette
- Proctored Mode (on by default): fullscreen quiz, live camera and
  microphone preview with mic level meter, tab-switch / focus-loss /
  fullscreen-exit / camera-or-microphone-off warnings, copy, paste and
  right-click disabled, and auto-submit after 3 warnings. The camera and
  microphone are used for the live preview only; nothing is recorded or
  uploaded, and both are switched off when the quiz ends
- Back to Home / New Quiz buttons at the top and bottom of the result screen
- Server-side evaluation: correct answers are never sent to the browser
- Result analytics with grade, answer-wise review, download and print report
- Attempt history stored in SQLite
- Dark mode and a fully responsive interface
- Works completely offline; no external API or API key is required

## Tech Stack

| Layer    | Technology                          |
|----------|-------------------------------------|
| Frontend | HTML5, CSS3, JavaScript (Fetch API) |
| Backend  | Python, Flask (REST API)            |
| Database | SQLite                              |
| Engine   | Rule-based NLP (tokenisation, stop-word removal, keyword extraction, distractor generation) |

## Project Structure

```
mini-project-ai-quiz/
├── frontend/
│   ├── index.html        User interface
│   ├── css/style.css     Styling and dark mode
│   └── js/app.js         Frontend logic, API calls
├── backend/
│   ├── app.py            Flask REST API, serves the frontend
│   ├── quiz_engine.py    NLP quiz generation and evaluation
│   ├── database.py       SQLite persistence
│   ├── requirements.txt
│   └── tests/            Unit tests for the quiz engine
└── README.md
```

## How to Run

```bash
cd backend
pip install -r requirements.txt
python app.py
```

Then open **http://127.0.0.1:5000** in the browser. The backend serves the
frontend and the API from the same server.

## API Endpoints

| Method | Endpoint       | Purpose                                  |
|--------|----------------|------------------------------------------|
| GET    | `/api/health`  | Service status                           |
| GET    | `/api/sample`  | Sample notes for a quick demo            |
| POST   | `/api/analyze` | Analyze notes and extract key concepts   |
| POST   | `/api/generate`| Generate a quiz (answers stay on server) |
| POST   | `/api/submit`  | Submit answers, get score and review     |
| GET    | `/api/history` | Recent attempt history                   |

## Working Algorithm

1. Split the notes into sentences.
2. Tokenise the text and remove stop words.
3. Extract key concepts using word frequency.
4. Select concepts according to the chosen difficulty level.
5. Form a fill-in-the-blank question from the sentence containing the concept.
6. Generate three plausible distractors from other concepts in the notes.
7. Store the quiz in SQLite; evaluate submitted answers on the server.

## Run Tests

```bash
cd backend
python -m pytest tests/
```

## Future Scope

- PDF and image (OCR) note input
- Transformer-based question generation
- User accounts with subject-wise performance tracking
- Export of quizzes to PDF for classroom use
