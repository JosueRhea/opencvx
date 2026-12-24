# Builds opencvx for linux/arm64 and linux/amd64:
#   docker build -f deploy/Dockerfile -t opencvx .                       the image
#   docker build -f deploy/Dockerfile --target release -o DIRECTORY .    what deploy/install.sh downloads
# Everything comes from a fixed place: images by digest, packages from Debian's archive of one day,
# Blood, V8 and DuckDB by checksum (toolchain.sh), Blood's packages by package.lock. To take security fixes, move
# DAY and the digest of Debian forward together.
FROM debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base
ARG DAY=20261220T000000Z
RUN printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: trixie trixie-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n\nTypes: deb\nURIs: http://snapshot.debian.org/archive/debian-security/%s\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n' $DAY $DAY >/etc/apt/sources.list.d/debian.sources \
  && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\nAPT::Install-Recommends "false";\n' >/etc/apt/apt.conf.d/90snapshot

# For actions in Node.js, and to build the dashboard.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

# Files for a browser, the same for every processor.
FROM --platform=$BUILDPLATFORM node AS dashboard
WORKDIR /dashboard
COPY dashboard/package.json dashboard/package-lock.json ./
RUN npm ci --no-audit --no-fund --ignore-scripts
COPY dashboard ./
RUN npm run build && mv dist/licenses.md . && find dist -type f ! -name '*.woff2' -exec gzip -9nk {} +

FROM base AS tools
RUN apt-get update -qq && apt-get install -y -qq ca-certificates clang curl git libcurl4-openssl-dev libssl-dev lld patchelf zlib1g-dev && rm -rf /var/lib/apt/lists/*
COPY deploy/toolchain.sh deploy/duckdb.sh /tmp/
RUN /tmp/toolchain.sh
ENV PATH=/opt/blood:$PATH

# What the tests need as well. deploy/test-linux.sh uses it.
FROM tools AS test
# libnss-myhostname finds deployments at NAME.localhost, as macOS does.
RUN apt-get update -qq && apt-get install -y -qq libatomic1 libnss-myhostname locales nftables procps unzip && rm -rf /var/lib/apt/lists/* && useradd -m -u 1000 opencvx
COPY --from=node /usr/local/ /usr/local/
USER opencvx
WORKDIR /home/opencvx/src
CMD ["sleep", "infinity"]

FROM tools AS build
WORKDIR /src
COPY package.blood package.lock ./
RUN blood pkg fetch
COPY . .
# Relative, so that it runs from wherever it is unpacked, and two versions beside each other.
RUN JSX_INSTALL_DIR='$ORIGIN/../lib' native/build.sh && blood build -o bin/opencvx

# The program with all that it brings along. The rest are packages of the distribution, which gets their security fixes.
FROM build AS tree
RUN mkdir -p /tree/bin /tree/lib /tree/licenses && cp bin/opencvx /tree/bin/ && cp native/build/libjsx.so native/build/opencvx-analytics /opt/v8/lib/*.so /opt/v8/icudtl.dat /opt/duckdb/libduckdb.so /tree/lib/ \
  && cp /opt/v8/LICENSE /tree/licenses/V8 && cp /opt/duckdb/LICENSE /tree/licenses/DuckDB && find /opt/blood -maxdepth 1 -iname 'LICENSE*' -exec cp {} /tree/licenses/Blood \; \
  && ln -s ../lib/node_modules/npm/bin/npm-cli.js /tree/bin/npm
COPY --from=node /usr/local/bin/node /tree/bin/
COPY --from=node /usr/local/lib/node_modules/npm /tree/lib/node_modules/npm
COPY --from=node /usr/local/LICENSE /tree/licenses/Node.js
COPY --from=dashboard /dashboard/dist /tree/share/dashboard
COPY --from=dashboard /dashboard/licenses.md /tree/licenses/dashboard.md

FROM caddy:2.11.9-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0 AS caddy

# For a server without containers: with the load balancer, and what systemd needs.
FROM tree AS packed
COPY --from=caddy /usr/bin/caddy /tree/bin/
COPY deploy/install.sh deploy/Caddyfile deploy/pg-backup.sh deploy/pg-restore.sh deploy/monitoring/alerts.yaml deploy/native/*.sh /tree/share/
COPY deploy/native/*.service deploy/native/*.timer /tree/share/units/
RUN cp /usr/share/common-licenses/Apache-2.0 /tree/licenses/Caddy && version=$(/tree/bin/opencvx version) && file=opencvx-$version-linux-$(dpkg --print-architecture).tar.gz \
  && mkdir /release && mv /tree /opencvx-$version && tar -C / --sort=name --owner=0 --group=0 --numeric-owner --mtime=2026-01-01 -c opencvx-$version | gzip -6n >/release/$file

# The command for the computers of developers, which needs nothing but the C library.
FROM tools AS cli
WORKDIR /cli
COPY cli ./
RUN blood build -o /tmp/opencvx && version=$(/tmp/opencvx version) && mkdir /release \
  && tar -C /tmp --owner=0 --group=0 --numeric-owner --mtime=2026-01-01 -c opencvx | gzip -6n >/release/opencvx-cli-$version-linux-$(dpkg --print-architecture).tar.gz
FROM scratch AS cli-release
COPY --from=cli /release/ /

FROM scratch AS release
COPY --from=packed /release/ /
COPY --from=cli /release/ /

FROM base
RUN apt-get update -qq && apt-get install -y -qq ca-certificates libatomic1 libcurl4t64 libssl3t64 libstdc++6 nftables zlib1g && rm -rf /var/lib/apt/lists/* /var/cache/* /var/log/*
COPY --from=tree /tree/ /opt/opencvx/
RUN ln -s /opt/opencvx/bin/* /usr/local/bin/
ENV OPENCVX_DASHBOARD=/opt/opencvx/share/dashboard OPENCVX_ANALYTICS_DIR=/var/cache/opencvx/analytics
# It runs as root, so that actions in Node.js of each deployment can be a user of their own, away from the
# server's secrets. docs/deploy.md says which rights it needs. As another user, everything but these actions works.
EXPOSE 3210 3211
# The base has no HTTP client, but its bash can speak enough of it.
HEALTHCHECK --interval=2s --timeout=4s --start-period=30s --retries=3 CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3210 && printf 'GET /_opencvx/health HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n' >&3 && read -r _ code _ <&3 && [ $code = 200 ]"]
ENTRYPOINT ["opencvx"]
CMD ["serve", "--host", "0.0.0.0"]
