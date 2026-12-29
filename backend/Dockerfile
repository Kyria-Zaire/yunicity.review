FROM python:3.12-slim-bookworm

# uv 0.9.30, image officielle astral-sh epinglee par son digest d'index (attestation
# SLSA de build-docker.yml verifiee, commit ea4560831 - BACKEND-LOCKED-INSTALL-01).
COPY --from=ghcr.io/astral-sh/uv:0.9.30@sha256:538e0b39736e7feae937a65983e49d2ab75e1559d35041f9878b7b7e51de91e4 /uv /usr/local/bin/uv

# Environnement Python HORS de /app : les stacks compose montent ./backend sur /app et
# masqueraient un .venv place dans le projet. PATH le place devant le Python systeme,
# donc CMD, preDeployCommand (alembic) et startCommand (python -m ...) l'utilisent.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    UV_PROJECT_ENVIRONMENT=/opt/venv \
    UV_PYTHON_DOWNLOADS=never \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1 \
    PATH="/opt/venv/bin:$PATH"

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        build-essential \
        curl \
        ffmpeg \
        libpq-dev \
    && rm -rf /var/lib/apt/lists/*

# UID/GID FIXES et non privilegies. `useradd --system` choisit un identifiant
# dynamique (999 ici) : un rebuild pourrait le deplacer et rendre illisible un volume
# deja peuple, dont les fichiers porteraient l'ancien proprietaire. L'API et le worker
# partageant ce conteneur, ils partagent aussi cette identite.
ARG APP_UID=10001
ARG APP_GID=10001
RUN groupadd --system --gid ${APP_GID} app \
    && useradd --system --uid ${APP_UID} --gid ${APP_GID} --home-dir /app app

COPY pyproject.toml uv.lock README.md ./
COPY app ./app
COPY workers ./workers
COPY alembic ./alembic
COPY alembic.ini ./
COPY tests ./tests
COPY scripts ./scripts
COPY data ./data

# Versions EXACTES de uv.lock : --frozen echoue si le lock manque, sans jamais le
# recalculer. Le projet reste installe en editable, comme avec `pip install -e`.
# TODO(debt): les extras dev restent dans l'image, comme avant ce lot
# (BACKEND-LOCKED-INSTALL-01, decision D4) - retrait a traiter separement.
RUN uv sync --frozen --extra dev

RUN chown -R app:app /app

# Point de montage du volume média du service unifié, créé DANS L'IMAGE et possédé par
# `app`. Docker et Railway initialisent un volume vierge avec les droits du répertoire
# qu'il recouvre : sans cette ligne, le volume arrive en root:root et le conteneur non
# privilégié ne peut rien y écrire (mesuré : « Permission denied », uid=999).
#
# La continuation de ligne doit rester un VRAI saut de ligne. Une version antérieure
# portait les deux caractères littéraux `\` et `n` au lieu du retour à la ligne : le
# shell les lisait comme l'argument `n`, donc `mkdir` créait en plus un répertoire
# parasite `/app/n` (WORKDIR). Le `chown` s'exécutait quand même — tout tenait sur une
# seule ligne physique — ce qui rendait le défaut silencieux.
RUN mkdir -p /data/media/local-video /data/media/profiles /data/media/stories \
    && chown -R app:app /data

USER app

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD sh -c 'curl -fsS http://127.0.0.1:${PORT:-8000}/api/v1/health || exit 1'

CMD ["sh", "-c", "uvicorn app.main:create_app --factory --host 0.0.0.0 --port ${PORT:-8000}"]
