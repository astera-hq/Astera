FROM node:20-alpine AS builder

WORKDIR /indexer

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:20-alpine

WORKDIR /indexer

RUN apk add --no-cache curl

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /indexer/dist ./dist
COPY --from=builder /indexer/migrations ./migrations

RUN chown -R node:node /indexer

EXPOSE 3001 9091

USER node

CMD ["node", "dist/index.js"]
