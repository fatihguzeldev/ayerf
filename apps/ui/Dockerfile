FROM node:24-bookworm-slim AS build
RUN npm install -g pnpm@11.9.0
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY apps/ui/package.json apps/ui/
RUN pnpm --filter @ayerf/ui install --frozen-lockfile
COPY apps/ui apps/ui
RUN pnpm --filter @ayerf/ui build

FROM nginxinc/nginx-unprivileged:1.29-alpine
COPY apps/ui/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/ui/dist /usr/share/nginx/html
