FROM alpine:3.21

RUN apk add --no-cache \
    libreoffice-writer \
    libreoffice-impress \
    poppler-utils \
    ttf-dejavu \
    font-noto \
    && adduser -D -u 10001 worker

USER worker
WORKDIR /work
ENTRYPOINT ["/bin/sh", "-c"]
