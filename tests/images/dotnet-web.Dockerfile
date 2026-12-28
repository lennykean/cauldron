# This image has no shell and nothing that could ask the web server for a page.
FROM 127.0.0.1:5001/library/busybox:musl AS tools
# This is `aspnetapp` of December 2026, with .NET 11.0.1.
FROM mcr.microsoft.com/dotnet/samples@sha256:88982fe9fa46821bb29939c514d5756bc28baf7be7f87ed83a8967749fe9ad9c
COPY --from=tools /bin/busybox /busybox
