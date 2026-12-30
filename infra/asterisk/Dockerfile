FROM debian:trixie-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential pkg-config ca-certificates curl wget patch bzip2 file python3 \
    libedit-dev libjansson-dev libsqlite3-dev libssl-dev libxml2-dev uuid-dev \
    libsrtp2-dev libncurses-dev libcurl4-openssl-dev zlib1g-dev libxslt1-dev
ARG VERSION=22.12.0
WORKDIR /build
RUN curl -fsSL --retry 4 "https://downloads.asterisk.org/pub/telephony/asterisk/releases/asterisk-${VERSION}.tar.gz" -o source.tar.gz \
 && echo "f8b2ba98aac6c4ff3376bc0a2868bea6ed577ca684efb7ec739ae6e8ce6e35e2  source.tar.gz" | sha256sum -c - \
 && tar xzf source.tar.gz --strip-components=1
RUN ./configure --libdir=/usr/lib --with-pjproject-bundled --without-dahdi --without-pri \
 && make menuselect.makeopts \
 && menuselect/menuselect --disable BUILD_NATIVE --disable-category MENUSELECT_CORE_SOUNDS \
      --disable-category MENUSELECT_MOH --disable-category MENUSELECT_EXTRA_SOUNDS \
      --disable-category MENUSELECT_TESTS --disable-category MENUSELECT_CDR \
      --disable-category MENUSELECT_CEL --enable chan_websocket --enable res_srtp menuselect.makeopts \
 && make -j4 && make install DESTDIR=/stage \
 && for module in chan_pjsip chan_websocket res_ari res_ari_channels res_srtp res_http_websocket res_pjsip; do \
      test -s /stage/usr/lib/asterisk/modules/$module.so || exit 1; done
FROM debian:trixie-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    libedit2 libjansson4 libsqlite3-0 libssl3t64 libxml2 libuuid1 libsrtp2-1 \
    libncurses6 libcurl4t64 zlib1g libxslt1.1 ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /stage/usr/ /usr/
COPY --from=build /stage/var/lib/ /var/lib/
RUN mkdir -p /var/run/asterisk /var/log/asterisk /var/spool/asterisk/recording /var/lib/asterisk \
 && chown -R 10001:10001 /var/run/asterisk /var/log/asterisk /var/spool/asterisk /var/lib/asterisk
USER 10001
COPY --chmod=755 infra/asterisk/console /usr/local/bin/console
RUN test "$(console echo 'ws://router/path?token=example: failed')" = 'ws://router/path?token=[redacted]: failed'
ENTRYPOINT ["/usr/local/bin/console","/usr/sbin/asterisk","-f","-n","-C","/etc/asterisk/asterisk.conf"]
