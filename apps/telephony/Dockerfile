FROM golang:1.26-bookworm AS build
WORKDIR /src
COPY apps/telephony/go.mod apps/telephony/go.sum ./
RUN go mod download
COPY apps/telephony/ .
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ ./cmd/...
FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/
COPY --from=build /out/ /
USER 10001:10001
ENTRYPOINT ["/telephony"]
