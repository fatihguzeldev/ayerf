FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@11.9.0
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/backend/package.json apps/backend/
RUN pnpm --filter @ayerf/backend install --frozen-lockfile
COPY proto/telephony proto/telephony
COPY apps/backend apps/backend
RUN pnpm --filter @ayerf/backend build && pnpm --filter @ayerf/backend deploy --legacy --prod /release

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app/apps/backend
COPY --from=build /repo/proto/telephony /app/proto/telephony
COPY --from=build /release/node_modules ./node_modules
COPY --from=build /repo/apps/backend/package.json ./
COPY --from=build /repo/apps/backend/dist/src dist/src
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
