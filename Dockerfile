FROM python:3.13-slim AS runtime

LABEL org.opencontainers.image.title="Pressbed" \
      org.opencontainers.image.source="https://github.com/justcarlson/pressbed" \
      org.opencontainers.image.licenses="MIT"

# No PRESSBED_* or TAILPLAN_* defaults here: an image default would clash with whichever name
# the operator sets. docker-entrypoint.py applies the defaults (host 0.0.0.0, port 9127, data
# /var/lib/tailplan, token /run/secrets/tailplan_upload_token) when neither name is set.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

RUN groupadd --gid 10001 tailplan \
    && useradd --uid 10001 --gid tailplan --no-create-home --home-dir /var/lib/tailplan --shell /usr/sbin/nologin tailplan \
    && install -d -o tailplan -g tailplan -m 0700 /var/lib/tailplan

WORKDIR /app
COPY pyproject.toml README.md LICENSE THIRD_PARTY_NOTICES.md pressbed_brand.py pressbed_cli.py pressbed_server.py tailplan_server.py tailplan_cli.py ./
COPY tailplan_cli_templates ./tailplan_cli_templates
COPY skills/pressbed ./skills/pressbed
COPY tailplan_themes ./tailplan_themes
COPY tailplan_web ./tailplan_web
COPY tailplan_ui ./tailplan_ui
COPY --chmod=0755 docker-entrypoint.py /usr/local/bin/tailplan-container-entrypoint
RUN python -m pip install --no-cache-dir --no-compile ".[oidc]" \
    && ln -s "$(command -v pressbed-server)" /usr/local/bin/tailplan-server

EXPOSE 9127
VOLUME ["/var/lib/tailplan"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:%s/readyz' % (os.environ.get('PRESSBED_PORT') or os.environ.get('TAILPLAN_PORT') or '9127'), timeout=3).read()"]

ENTRYPOINT ["tailplan-container-entrypoint"]
CMD ["pressbed-server"]
