FROM node:26.13.1-alpine AS build
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY web/package.json web/
RUN npm install -g pnpm@11.20.0 && pnpm install --frozen-lockfile --ignore-scripts

COPY . .
# EUDIPLO_SDK_VERSION replaces the @eudiplo/sdk-core of the lockfile with the one that belongs
# to the EUDIPLO version this image talks to: an npm dist-tag (`main`, `latest`) or a version.
# Empty keeps the lockfile's. pnpm-workspace.yaml exempts the SDK from pnpm's release-age
# delay; with the delay, pnpm would pick an older build of the tag.
ARG EUDIPLO_SDK_VERSION=
RUN if [ -n "$EUDIPLO_SDK_VERSION" ]; then \
      sdk="$(npm view "@eudiplo/sdk-core@$EUDIPLO_SDK_VERSION" version)" && test -n "$sdk" \
      && pnpm add --ignore-scripts "@eudiplo/sdk-core@$sdk"; \
    fi
RUN pnpm run build

FROM node:26.13.1-alpine AS runtime
WORKDIR /app
# web/ has only build-time dependencies (the bundle is in dist/web), so --prod installs nothing for it.
# Manifest and lockfile come from the build stage: they name the SDK version chosen there.
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY web/package.json web/
RUN npm install -g pnpm@11.20.0 && pnpm install --prod --frozen-lockfile --ignore-scripts

COPY --from=build /app/dist ./dist
COPY --from=build /app/config ./config

# Run as the image's unprivileged `node` user (uid 1000), which owns the run store in /app/data.
# The copied files keep the checkout's modes; a checkout made with a restrictive umask would
# leave them unreadable for `node`, so make the application files world-readable.
RUN mkdir -p /app/data && chown node:node /app/data && chmod -R a+rX /app/dist /app/config
USER node
EXPOSE 8787
CMD ["node", "dist/server/server.js"]
