FROM node:22-bookworm-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y openssl \
    && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY prisma ./prisma
COPY shared ./shared
RUN npm ci --omit=dev
RUN npx prisma generate

COPY PhoneDistributionService/package.json PhoneDistributionService/package-lock.json ./PhoneDistributionService/
RUN cd PhoneDistributionService && npm ci --omit=dev
COPY PhoneDistributionService/src ./PhoneDistributionService/src
RUN mkdir -p /phone-images && chown -R node:node /app /phone-images

WORKDIR /app/PhoneDistributionService
EXPOSE 3005
ENV NODE_ENV=production
USER node
CMD ["npm", "start"]
