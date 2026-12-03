FROM alpine:3.22

# #2123: the alpine:3.22 tag lags its own security fixes; upgrade them.
RUN apk upgrade --no-cache && apk add --no-cache iptables ip6tables
COPY docker-user-guard.sh /usr/local/bin/docker-user-guard
ENTRYPOINT ["/bin/sh", "/usr/local/bin/docker-user-guard"]
