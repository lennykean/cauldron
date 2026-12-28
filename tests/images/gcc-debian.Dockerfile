FROM 127.0.0.1:5001/library/debian:stable-slim
RUN apt-get update && apt-get install -y --no-install-recommends g++ make && rm -rf /var/lib/apt/lists/*
