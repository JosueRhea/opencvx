# Postgres with Patroni, which moves the primary to the other machine when the first one dies.
#   docker build -f deploy/machines/postgres.Dockerfile -t opencvx-postgres deploy/machines
FROM postgres:18.7-trixie@sha256:5bf055c7e002b432aea71501b03b09c53097f68e4456a87529efb48637fae579
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends patroni python3-etcd && rm -rf /var/lib/apt/lists/*
COPY patroni.yml first.sh /etc/patroni/
USER postgres
ENTRYPOINT ["patroni", "/etc/patroni/patroni.yml"]
CMD []
