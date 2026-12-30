FROM ghcr.io/astral-sh/uv:0.13.9 AS uv
FROM python:3.12-slim AS build
COPY --from=uv /uv /bin/uv
WORKDIR /app
COPY apps/voice-worker/pyproject.toml apps/voice-worker/uv.lock ./
RUN uv sync --frozen --no-cache
COPY proto/voice/v1/voice.proto /proto/voice/v1/
RUN .venv/bin/python -m grpc_tools.protoc -I/proto --python_out=. --grpc_python_out=. /proto/voice/v1/voice.proto \
    && uv sync --frozen --no-dev --no-cache

FROM python:3.12-slim
WORKDIR /app
ENV PATH="/app/.venv/bin:$PATH" PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 LOGURU_LEVEL=WARNING
COPY --from=build /app/.venv /app/.venv
COPY apps/voice-worker/voice/*.py /app/voice/
COPY --from=build /app/voice/v1/ /app/voice/v1/
USER 65532:65532
EXPOSE 7861
CMD ["python", "-m", "voice"]
