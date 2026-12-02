FROM node:22-bookworm AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY packages ./packages
COPY public/cam-test-web-assets/v0.4.1 ./public/cam-test-web-assets/v0.4.1
COPY services/photo ./services/photo
RUN npm run build:photo && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production PHOTO_HOST=0.0.0.0 PHOTO_DATA_DIR=/data/photo
COPY --from=build /app/node_modules node_modules
COPY package.json .
COPY --from=build /app/services/photo/dist services/photo/dist
USER node
CMD ["node", "services/photo/dist/server/main.js"]
