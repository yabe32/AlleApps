FROM node:22-bookworm-slim

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libreoffice-writer libreoffice-calc libreoffice-impress \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chown=node:node TeamsOneNoteCloud/package.json TeamsOneNoteCloud/package-lock.json ./
RUN npm ci --omit=dev
COPY --chown=node:node TeamsOneNoteCloud/server.mjs ./server.mjs
COPY --chown=node:node TeamsOneNoteCloud/public ./public
COPY --chown=node:node Taskcard /Taskcard
RUN mkdir -p /data /schulsync-downloads && chown node:node /data /schulsync-downloads

USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3003 DATA_DIR=/data DOWNLOAD_DIR=/schulsync-downloads BASE_PATH=/schulsync HOME=/tmp XDG_CACHE_HOME=/tmp/.cache
EXPOSE 3003
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3003/schulsync/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
