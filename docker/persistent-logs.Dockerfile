ARG BASE=claude-code-router:prepared-c60be745
FROM ${BASE}
ARG REVISION
LABEL ccr.release.logs.base="c60be7451c86b1de7621fd643622b6aeef9276ad"
LABEL ccr.release.logs.revision="${REVISION}"
COPY docker/persistent-logs.mjs /usr/local/lib/ccr-persistent-logs.mjs
COPY --from=retention server.js request-log-worker.js /app/packages/core/dist/main/
ENV CCR_REQUEST_LOG_RETENTION_DAYS=0
# Keep existing Nginx log paths in native config but follow the persistent directory.
# Query strings, authorization, body and referer are not emitted in new access logs.
RUN sed -i 's@^[[:space:]]*access_log /var/log/nginx/access.log;@    log_format ccr_private '\''$remote_addr [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent $request_time'\'';\n    access_log /var/log/nginx/access.log ccr_private;@' /etc/nginx/nginx.conf \
 && grep -q 'access_log /var/log/nginx/access.log ccr_private;' /etc/nginx/nginx.conf \
 && nginx -t && node --check /usr/local/lib/ccr-persistent-logs.mjs
ENTRYPOINT ["node","/usr/local/lib/ccr-persistent-logs.mjs"]
