FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
RUN apt-get -o Acquire::Retries=3 update && \
    DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 install -y --no-install-recommends \
      chromium-headless-shell fonts-noto-cjk fonts-noto-color-emoji fonts-liberation ffmpeg ca-certificates && \
    fc-list ':charset=1f34e' family | grep -q 'Noto Color Emoji' && \
    apt-get clean && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/proof-verifier
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY worker.mjs ./
ENV HOME=/tmp XDG_CONFIG_HOME=/tmp/config XDG_CACHE_HOME=/tmp/cache
LABEL proof.verifier.sandbox="v1"
USER node
ENTRYPOINT ["node", "--max-old-space-size=160", "/opt/proof-verifier/worker.mjs"]
