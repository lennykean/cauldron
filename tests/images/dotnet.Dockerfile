FROM 127.0.0.1:5001/library/alpine:latest AS build
RUN apk add --no-cache dotnet10-sdk
ENV DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_NOLOGO=1
COPY dotnet /src
RUN dotnet publish /src/Program.csproj -c Release -o /app

FROM 127.0.0.1:5001/library/alpine:latest
RUN apk add --no-cache dotnet10-runtime
COPY --from=build /app /app
