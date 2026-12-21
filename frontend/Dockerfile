FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm install

# Rest is mapped via volume, but we still copy for completeness
COPY . .

RUN chown -R node:node /app

EXPOSE 3000

USER node

CMD ["npm", "run", "dev"]
