FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
COPY prisma ./prisma
RUN npm ci --omit=dev && npx prisma generate
COPY src ./src
COPY scripts ./scripts
COPY config ./config
RUN mkdir -p logs reports && chown -R node:node /app
USER node
ENV NODE_ENV=production
EXPOSE 8080
CMD ["node", "scripts/migrate_activities.js", "start"]
