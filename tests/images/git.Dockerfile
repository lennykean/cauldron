FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache git git-daemon && git config --system user.name Test && git config --system user.email test@example.com && \
    git config --system init.defaultBranch main && git config --system advice.detachedHead false
# So that the same work makes the same commits.
ENV GIT_AUTHOR_DATE="2024-01-01T00:00:00Z" GIT_COMMITTER_DATE="2024-01-01T00:00:00Z"
