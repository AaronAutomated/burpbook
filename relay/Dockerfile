FROM python:3.12-alpine
WORKDIR /relay
COPY relay.py ./
ENV PYTHONUNBUFFERED=1 RELAY_DB=/data/relay.db
EXPOSE 8787
HEALTHCHECK --interval=60s --timeout=5s CMD wget -qO- http://127.0.0.1:8787/health || exit 1
CMD ["python", "relay.py"]
