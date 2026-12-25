FROM debian:bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      bash \
      bubblewrap \
      ca-certificates \
      curl \
      git \
      python3 \
      zstd \
 && rm -rf /var/lib/apt/lists/*

RUN useradd -m -s /bin/bash -u 1000 dev
USER dev
WORKDIR /home/dev

# Pin the same unified CLI version used on the host. Do not auto-update later.
RUN curl -fsSL https://x.ai/cli/unified/install.sh | bash -s 2.0.21

ENV PATH="/home/dev/.grok/bin:/home/dev/.local/bin:${PATH}"
ENV GROK_DISABLE_AUTOUPDATER=1
WORKDIR /work
CMD ["grok", "--version"]
