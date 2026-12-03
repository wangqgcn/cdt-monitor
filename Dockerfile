# syntax=docker/dockerfile:1
FROM python:3.12-alpine

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    CDT_CONFIG=/config/config.json \
    CDT_DATA_DIR=/data \
    CDT_RUN_DIR=/tmp/cdt-monitor

WORKDIR /app
COPY pyproject.toml README.md ./
COPY src ./src
RUN pip install . \
 && rm -rf /app/src /app/build \
 && adduser -D -H -u 1000 -s /sbin/nologin app \
 && mkdir -p /config /data \
 && chown app:app /data

USER 1000:1000

HEALTHCHECK --interval=60s --timeout=10s --start-period=30s --retries=3 \
    CMD ["cdt-monitor", "health"]

ENTRYPOINT ["cdt-monitor"]
CMD ["run"]
