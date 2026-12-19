FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070
WORKDIR /opt/proof
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY build.mjs ./
USER node
ENTRYPOINT ["node", "--max-old-space-size=112", "/opt/proof/build.mjs"]
