FROM python:3.12-slim
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY backend ./backend
COPY frontend ./frontend
ENV PORT=7860 DATABASE_PATH=/tmp/quiz.db
EXPOSE 7860
CMD ["sh", "-c", "gunicorn --chdir backend app:app --bind 0.0.0.0:${PORT:-7860} --workers 1 --worker-class gthread --threads 16 --timeout 60 --keep-alive 5"]
