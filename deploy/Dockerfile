FROM golang:1.25-alpine AS build
WORKDIR /src
COPY server/go.mod server/go.sum ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 go build -trimpath -o /tabnest ./cmd/tabnest

FROM alpine:3.22
RUN addgroup -S tabnest && adduser -S -G tabnest tabnest
COPY --from=build /tabnest /usr/local/bin/tabnest
USER tabnest
ENTRYPOINT ["tabnest"]
