# Multi-stage Dockerfile for the Tillsamanas backend API

FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache openssl
COPY package*.json ./
COPY prisma ./prisma/
RUN npm ci
COPY tsconfig.json ./
COPY src ./src/
# The build copies the dependency-free shared boundary module into dist; the
# script that does it must be in the builder image too.
COPY scripts/copy-auth-boundary.mjs ./scripts/

FROM base AS builder
RUN npx prisma generate && npm run build

# Dedicated migration stage: keeps the Prisma CLI (a devDependency) out of the
# runtime image. docker-compose runs this target before the API starts.
FROM base AS migrator
ENV NODE_ENV=production
CMD ["npx", "prisma", "migrate", "deploy"]

FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=4000
RUN apk add --no-cache openssl
COPY package*.json ./
# `prisma` is a devOptional peer of @prisma/client, so npm still installs it on
# --omit=dev. Migrations run in the `migrator` stage; the runtime needs only the
# generated client, so drop the CLI from this image.
RUN npm ci --omit=dev \
    && rm -rf node_modules/prisma node_modules/.bin/prisma
COPY prisma ./prisma/
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma

EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:4000/api/ready || exit 1

CMD ["node", "dist/server.js"]
