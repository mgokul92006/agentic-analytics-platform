FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY . .

EXPOSE 8090

CMD ["sh", "-c", "node seed.js && node src/server.js"]
