# Built from the repo root: set the service's Dockerfile path to
# apps/api/Dockerfile and leave its root directory as /.
FROM node:24-alpine AS base
RUN npm install -g pnpm@12.26.0 turbo@2.11.14

FROM base AS prune
WORKDIR /repo
COPY . .
RUN turbo prune @meridian-test/api --docker

FROM base AS install
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
RUN pnpm install --frozen-lockfile --prod --filter @meridian-test/api
COPY --from=prune /repo/out/full/ .

FROM node:24-alpine
WORKDIR /repo/apps/api
ENV NODE_ENV=production
COPY --from=install /repo /repo
# Owned by node, so a volume mounted here starts writable by the app.
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 8080
CMD ["node", "src/server.js"]
