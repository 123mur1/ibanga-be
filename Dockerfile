FROM node:22-alpine AS base

WORKDIR /app
RUN apk add --no-cache openssl

FROM base AS dependencies

COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci
RUN DATABASE_URL=postgresql://build:build@localhost:5432/ibanga npx prisma generate

FROM dependencies AS build

COPY . .
RUN npm run build
RUN npm prune --omit=dev

FROM base AS runtime

ENV NODE_ENV=production
ENV PORT=3001

COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/package.json ./package.json

USER node
EXPOSE 3001

CMD ["node", "dist/main.js"]
