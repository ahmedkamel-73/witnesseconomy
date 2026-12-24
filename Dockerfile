# Witness Economy 9.9.1 — local development only. Production runs on Cloudflare Workers.
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --include=dev
COPY . .
EXPOSE 8787
CMD ["npm", "run", "dev"]
