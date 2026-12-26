ARG BASE=claude-code-router:prepared-logs-33798b18
FROM ${BASE}
ARG BASE_ID
ARG REVISION
LABEL ccr.release.retention.base="${BASE_ID}"
LABEL ccr.release.retention.revision="${REVISION}"
# Native request log retention: today's UTC calendar day plus previous two.
# Operational stream and Nginx/PM2 rotation policy remain unchanged.
ENV CCR_REQUEST_LOG_RETENTION_DAYS=3
