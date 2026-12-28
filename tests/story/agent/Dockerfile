# A container with Claude Code and the stand-in for the models. See ../agent.ts.
ARG BASE=node:24-slim
FROM $BASE
COPY claude /usr/local/bin/claude
COPY model.ts /opt/model.ts
# What it asks when somebody starts it for the first time is not a part of this story.
RUN echo '{"hasCompletedOnboarding":true,"theme":"dark","projects":{"/work":{"hasTrustDialogAccepted":true}}}' > /root/.claude.json
WORKDIR /work
RUN printf "const greeting = 'Hello';\nconsole.log(greeting);\n" > greeting.js
# It only knows the stand-in, and this is no key. It refuses to run as root unless it is in a sandbox.
# A dev server, which runs next to it.
RUN npm init -y > /dev/null && npm install --no-audit --no-fund vite@7.1.12 > /dev/null && echo '<h1>Hello</h1>' > index.html
ENV ANTHROPIC_BASE_URL=http://127.0.0.1:4000 ANTHROPIC_AUTH_TOKEN=not-a-key IS_SANDBOX=1
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
CMD ["node", "/opt/model.ts"]
