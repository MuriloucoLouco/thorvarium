FROM node:20-alpine

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY public ./public
COPY swf/patched ./swf/patched
COPY config ./config

USER node

EXPOSE 8080 9000

CMD ["node", "src/game-server/index.js"]
