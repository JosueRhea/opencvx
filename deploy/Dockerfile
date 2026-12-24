# Builds opencvx for linux/arm64 and linux/amd64:  docker build -f deploy/Dockerfile -t opencvx .
# Everything comes from a fixed place: images by digest, packages from Debian's archive of one day,
# Blood and V8 by checksum (toolchain.sh), Blood's packages by package.lock. To take security fixes, move
# DAY and the digest of Debian forward together.
FROM debian:trixie-20261218-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979 AS base
ARG DAY=20261220T000000Z
RUN printf 'Types: deb\nURIs: http://snapshot.debian.org/archive/debian/%s\nSuites: trixie trixie-updates\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n\nTypes: deb\nURIs: http://snapshot.debian.org/archive/debian-security/%s\nSuites: trixie-security\nComponents: main\nSigned-By: /usr/share/keyrings/debian-archive-keyring.pgp\n' $DAY $DAY >/etc/apt/sources.list.d/debian.sources \
  && printf 'Acquire::Check-Valid-Until "false";\nAcquire::Retries "5";\nAPT::Install-Recommends "false";\n' >/etc/apt/apt.conf.d/90snapshot

# For actions in Node.js.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS node

FROM base AS tools
RUN apt-get update -qq && apt-get install -y -qq ca-certificates clang curl git libcurl4-openssl-dev libssl-dev lld patchelf zlib1g-dev && rm -rf /var/lib/apt/lists/*
COPY deploy/toolchain.sh /tmp/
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
RUN JSX_INSTALL_DIR=/usr/local/lib/opencvx native/build.sh && blood build -o bin/opencvx

FROM base
RUN apt-get update -qq && apt-get install -y -qq ca-certificates libatomic1 libcurl4t64 libssl3t64 libstdc++6 nftables zlib1g && rm -rf /var/lib/apt/lists/* /var/cache/* /var/log/*
COPY --from=build /opt/v8/lib/ /opt/v8/lib/
COPY --from=build /opt/v8/icudtl.dat /opt/v8/LICENSE* /opt/v8/
COPY --from=build /src/native/build/libjsx.so /usr/local/lib/opencvx/
COPY --from=build /src/bin/opencvx /usr/local/bin/
COPY --from=node /usr/local/bin/node /usr/local/bin/
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm
# It runs as root, so that actions in Node.js of each deployment can be a user of their own, away from the
# server's secrets. docs/deploy.md says which rights it needs. As another user, everything but these actions works.
EXPOSE 3210 3211
# The base has no HTTP client, but its bash can speak enough of it.
HEALTHCHECK --interval=2s --timeout=4s --start-period=30s --retries=3 CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/3210 && printf 'GET /_opencvx/health HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n' >&3 && read -r _ code _ <&3 && [ $code = 200 ]"]
ENTRYPOINT ["opencvx"]
CMD ["serve", "--host", "0.0.0.0"]
