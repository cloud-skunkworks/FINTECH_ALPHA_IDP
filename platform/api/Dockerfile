# IDP Platform API — Multi-stage Dockerfile
# Target: ARM64 (Graviton) for cost efficiency
# Base: python:3.12-slim for minimal attack surface

# ── Build Stage ────────────────────────────────────────────────────────────
FROM python:3.12-slim AS builder

WORKDIR /build

# Install build dependencies
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    libffi-dev \
    libssl-dev \
    && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir --upgrade pip==26.2.1 \
 && pip install --no-cache-dir --prefix=/install -r requirements.txt

# ── Runtime Stage ──────────────────────────────────────────────────────────
FROM python:3.12-slim AS runtime

LABEL org.opencontainers.image.title="idp-platform-api"
LABEL org.opencontainers.image.description="IDP Platform API — FinTech infrastructure provisioning service"
LABEL org.opencontainers.image.source="https://github.com/your-org/idp-platform"

# Runtime-only system deps
RUN apt-get update && apt-get install -y --no-install-recommends \
    curl \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && apt-get clean

# Worker count: uvicorn reads WEB_CONCURRENCY. The ECS task definition overrides it per
# environment (~2 per vCPU); 2 is a safe default for local runs.
ENV WEB_CONCURRENCY=2 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

# Non-root user (matches ECS task user: '1000')
RUN groupadd -r -g 1000 idp && useradd -r -u 1000 -g idp -s /sbin/nologin idp

# Copy installed packages from builder
COPY --from=builder /install /usr/local

WORKDIR /app

# Copy application code as the `api` package (main.py uses relative imports)
COPY --chown=idp:idp . ./api

# Drop to non-root
USER idp

EXPOSE 8000

# Liveness probe command (used by ECS health check)
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -f http://localhost:8000/healthz || exit 1

# Worker count from WEB_CONCURRENCY (see above). Graceful shutdown matches the ECS stopTimeout.
CMD ["uvicorn", "api.main:app", \
     "--host", "0.0.0.0", \
     "--port", "8000", \
     "--timeout-graceful-shutdown", "25", \
     "--log-level", "info", \
     "--access-log", \
     "--proxy-headers", \
     "--forwarded-allow-ips", "*"]
