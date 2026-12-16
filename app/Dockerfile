FROM python:3.12-alpine
WORKDIR /app
RUN pip install --no-cache-dir --only-binary :all: cryptography==51.0.1  # push.py only
COPY server.py push.py schedule.json ./
COPY static ./static
ENV PYTHONUNBUFFERED=1 BURPBOOK_DATA=/data
EXPOSE 8000
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8000/api/health || exit 1
CMD ["python", "server.py"]
