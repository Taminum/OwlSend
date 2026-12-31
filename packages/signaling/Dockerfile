# Signaling server image.
# The build context MUST be the repo root (it needs the pnpm workspace):
#   docker build -f packages/signaling/Dockerfile -t owlsend-signaling .
#   docker run -p 8080:8080 \
#     -e JWT_SECRET=... -e INTERNAL_SECRET=... \
#     -e ALLOWED_ORIGINS=https://your-domain \
#     -e API_INTERNAL_URL=http://your-api owlsend-signaling
# (NODE_ENV=production below, so it refuses to start without strong secrets.)

# ---- builder: install workspace, bundle server (inlines @owlsend/shared) ----
FROM node:20-alpine AS builder
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @owlsend/signaling build

# ---- runner: minimal image, only the bundle + `ws` at runtime ----
FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=8080
# esbuild kept `ws` external, so install just that. Bundle is ESM, hence type:module.
RUN printf '{"type":"module","dependencies":{"ws":"^8.18.0"}}' > package.json \
  && npm install --omit=dev --no-audit --no-fund
COPY --from=builder /repo/packages/signaling/dist ./dist
EXPOSE 8080
CMD ["node", "dist/server.js"]
