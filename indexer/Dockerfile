FROM node:20-alpine

WORKDIR /indexer

COPY package*.json ./
RUN npm install --production

COPY . .
RUN npm run build

RUN chown -R node:node /indexer

EXPOSE 3001 9091

USER node

CMD ["node", "dist/index.js"]
