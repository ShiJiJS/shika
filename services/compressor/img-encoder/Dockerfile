FROM python:3.13-slim

ENV DEBIAN_FRONTEND=noninteractive
ENV PYTHONUNBUFFERED=1

RUN apt-get update -qq && \
    apt-get install -y -qq --no-install-recommends libvips-tools && \
    rm -rf /var/lib/apt/lists/* && \
    mkdir -p /work/in /work/out /work/_tmp

COPY compress_pack.py /usr/local/bin/compress_pack.py
RUN chmod 755 /usr/local/bin/compress_pack.py

WORKDIR /work
