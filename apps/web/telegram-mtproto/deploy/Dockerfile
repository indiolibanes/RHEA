FROM node:24-bookworm-slim
RUN command -v flock

WORKDIR /opt/rhea
COPY telegram-mtproto/package.json telegram-mtproto/package-lock.json ./telegram-mtproto/
RUN cd telegram-mtproto && npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && install -d -o node -g node -m 0700 /var/lib/rhea
COPY telegram-mtproto/*.mjs ./telegram-mtproto/
RUN rm -f telegram-mtproto/*.test.mjs && test ! -e telegram-mtproto/testing
COPY src/rhea/library/mtproto-contract.mjs src/rhea/library/catalog-caption-contract.mjs src/rhea/library/catalog-import.mjs src/rhea/library/anime-lookup.mjs src/rhea/library/forum-contract.mjs src/rhea/library/mirror-contract.mjs src/rhea/library/organization-contract.mjs src/rhea/library/anime-enrichment.mjs src/rhea/library/forum-names.mjs src/rhea/library/series-annotations.mjs src/rhea/library/telegram-contract.mjs src/rhea/library/catalog.mjs src/rhea/library/live-catalog.mjs src/rhea/library/planner.mjs ./src/rhea/library/
COPY src/rhea/operations/contract.mjs ./src/rhea/operations/
COPY src/rhea/cloud/contract.mjs ./src/rhea/cloud/
COPY src/rhea/cloud/catalog.mjs ./src/rhea/cloud/

ENV PORT=8789 \
    RHEA_TELEGRAM_MTPROTO_MODE=sandbox \
    RHEA_TELEGRAM_SESSION_FILE=/var/lib/rhea/session.enc
USER node
CMD ["sh", "-c", "if [ -f /run/secrets/reader.env ]; then exec node --env-file=/run/secrets/reader.env telegram-mtproto/server.mjs; else exec node telegram-mtproto/server.mjs; fi"]
