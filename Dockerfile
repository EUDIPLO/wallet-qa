# The build stage runs on the builder's own platform: its output (JavaScript, the page bundle and
# pure-JavaScript dependencies) is the same for every target, so a multi-platform build emulates
# nothing but the small runtime stage.
FROM --platform=$BUILDPLATFORM node:26.15.0-alpine AS build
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
# Leave only what the server needs at run time (express, qrcode, dotenv, the SDK). web/ has
# only build-time dependencies; its bundle is in dist/web. The lockfile names the SDK chosen above.
# A fresh install, because pnpm keeps unused packages in node_modules/.pnpm when it only prunes.
RUN rm -rf node_modules web/node_modules \
    && CI=true pnpm install --prod --frozen-lockfile --ignore-scripts --prefer-offline

FROM node:26.15.0-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
# No package manager in the image: the dependency tree comes ready from the build stage.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=build /app/config ./config

# Run as the image's unprivileged `node` user (uid 1000), which owns the run store in /app/data.
# The copied files keep the checkout's modes; a checkout made with a restrictive umask would
# leave them unreadable for `node`, so make the application files world-readable.
RUN mkdir -p /app/data && chown node:node /app/data && chmod -R a+rX /app/dist /app/config
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-8787}/health/live" || exit 1
CMD ["node", "dist/server/server.js"]
