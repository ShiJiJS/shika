FROM public.ecr.aws/docker/library/node:22-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV TZ=Asia/Shanghai

RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends \
      openssh-client ffmpeg libvips-tools ca-certificates tzdata && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --chmod=644 app/engines.mjs app/server.mjs ./
COPY --chmod=644 app/public/index.html ./public/index.html
EXPOSE 8762

USER 1000:1000
CMD ["node", "/app/server.mjs"]
