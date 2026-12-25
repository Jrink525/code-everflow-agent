# 在仓库根目录构建：docker build -f deploy/Dockerfile -t everflow .
FROM node:24-bookworm AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
RUN npm pack --pack-destination /tmp

# 非 slim 版自带 git / curl / ssh，构建时不依赖 apt 源
FROM node:24-bookworm
ARG DSH_VERSION=0.3.0-rc.4
ARG GLAB_VERSION=1.141.0
ARG TINI_VERSION=0.19.0
ARG TARGETARCH=amd64
RUN set -eu; base="https://gitlab.com/gitlab-org/cli/-/releases/v${GLAB_VERSION}/downloads"; \
    file="glab_${GLAB_VERSION}_linux_${TARGETARCH}.tar.gz"; \
    cd /tmp; curl -fsSL -O "$base/$file"; curl -fsSL "$base/checksums.txt" | grep " $file\$" | sha256sum -c -; \
    tar -xzf "$file" -C /usr/local bin/glab; rm "$file"; \
    base="https://github.com/krallin/tini/releases/download/v${TINI_VERSION}"; file="tini-static-${TARGETARCH}"; \
    curl -fsSL -O "$base/$file"; curl -fsSL "$base/$file.sha256sum" | sha256sum -c -; \
    install -m 755 "$file" /usr/local/bin/tini; rm "$file"
COPY --from=build /tmp/dsh-everflow-*.tgz /tmp/everflow.tgz
RUN npm install -g --no-audit --no-fund "@deepseek-ai/dsh@${DSH_VERSION}" /tmp/everflow.tgz \
 && npm cache clean --force && rm /tmp/everflow.tgz \
 && mkdir -p /config /data /home/node/.dsh && chown node:node /config /data /home/node/.dsh
USER node
WORKDIR /config
ENV EVERFLOW_CONFIG=/config/everflow.config.json
VOLUME ["/data"]
EXPOSE 9464
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s CMD curl -fsS http://127.0.0.1:9464/healthz || exit 1
ENTRYPOINT ["tini", "--", "everflow"]
CMD ["daemon"]
