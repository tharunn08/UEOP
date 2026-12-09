# syntax=docker/dockerfile:1.7
# UEOP container image: multi-stage, non-root, health-checked, no secrets inside.
# The runtime stage is distroless (Node.js only: no shell, no npm, no package manager), because the API bundle has
# zero runtime npm dependencies. Hostinger web hosting does not run containers; this image is for local runs, CI and
# future VPS/cloud hosting.

FROM node:22.20.0-bookworm-slim AS build
WORKDIR /app
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build && mkdir -p /data-empty

FROM gcr.io/distroless/nodejs22-debian12:nonroot AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    UEOP_DATA_DIR=/data
WORKDIR /app
COPY --from=build --chown=65532:65532 /app/dist ./dist
COPY --from=build --chown=65532:65532 /app/server.js /app/package.json ./
COPY --from=build --chown=65532:65532 /data-empty /data
USER 65532:65532
VOLUME ["/data"]
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
STOPSIGNAL SIGTERM
# The distroless entrypoint is the node binary.
CMD ["server.js"]
