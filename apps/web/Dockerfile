# Built from the repo root: set the service's Dockerfile path to
# apps/web/Dockerfile and leave its root directory as /.
FROM node:24-alpine AS base
RUN npm install -g pnpm@12.26.0 turbo@2.11.14

FROM base AS prune
WORKDIR /repo
COPY . .
RUN turbo prune @meridian-test/web --docker

FROM base AS build
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
RUN pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
RUN turbo run build --filter=@meridian-test/web

# The server has no dependencies: it only needs Node and the built files.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /repo/apps/web/package.json /repo/apps/web/server.js ./
COPY --from=build /repo/apps/web/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "server.js"]
