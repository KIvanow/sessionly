# The Sessionly server with the dashboard built in.
#   docker build .               the core server (Apache-2.0)
#   docker build --target ee .   with the Business and Enterprise features (LICENSE-EE)
# The worker that runs the model naming what shell commands were doing
# (crates/sessionly-activity; apps/server/src/activity.ts starts it). Built on
# the Debian release the server's image is based on, or an older one, so that
# it runs there. The collector is not built: its manifest is here only because
# the workspace names it.
FROM rust:1.89-slim-bookworm AS activity
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY crates/sessionly/Cargo.toml crates/sessionly/
COPY crates/sessionly-activity crates/sessionly-activity
RUN mkdir crates/sessionly/src && echo 'fn main() {}' > crates/sessionly/src/main.rs \
 && cargo build --release --locked -p sessionly-activity

FROM node:24-slim AS core
WORKDIR /app
RUN corepack enable

# Dependencies first, so they are cached until a package.json changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schema/package.json packages/schema/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN pnpm install --frozen-lockfile

COPY schema schema
COPY packages packages
COPY apps apps
RUN pnpm build

# The release it is, from the release's tag (`--build-arg SESSIONLY_VERSION=v0.9.0`); "unreleased" without.
ARG SESSIONLY_VERSION=""
ENV SESSIONLY_VERSION=$SESSIONLY_VERSION

# The worker alone. The model it runs is a folder the server is given (SESSIONLY_ACTIVITY_DIR), and no part of the image.
COPY --from=activity /build/target/release/sessionly-activity /usr/local/bin/sessionly-activity
ENV SESSIONLY_ACTIVITY_WORKER=/usr/local/bin/sessionly-activity

# Without DATABASE_URL the embedded database goes to /data: mount a volume there to keep it.
RUN mkdir /data && chown node:node /data
ENV HOST=0.0.0.0 PORT=8080 DATABASE_URL=file:/data/pglite
VOLUME /data
EXPOSE 8080
WORKDIR /app/apps/server
USER node
CMD ["node", "src/index.ts"]

# The same server with ee/ plugged in. Without a license it behaves like the core.
FROM core AS ee
USER root
COPY ee /app/ee
RUN cd /app && pnpm install --frozen-lockfile
WORKDIR /app/ee
USER node
CMD ["node", "src/main.ts"]

# A plain `docker build .` builds the core.
FROM core
