# syntax=docker/dockerfile:1
FROM node:22-alpine3.20 AS deps
WORKDIR /app
COPY package.json ./
# sharp is optional: if the musl prebuilt binary is unavailable the image still
# builds and the service degrades to SVG-only output.
RUN npm install --omit=dev --no-audit --no-fund || npm install --omit=optional --no-audit --no-fund

FROM node:22-alpine3.20
ENV NODE_ENV=production \
    PORT=8080 \
    LOG_LEVEL=info
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
# node image already provides uid/gid 1000 ("node"); never run as root
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.mjs"]