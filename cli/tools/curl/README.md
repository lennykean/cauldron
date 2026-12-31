# How Cauldron's curl reaches the web

The `curl` in the [bundled terminal](../../terminal/README.md) and [development containers](../README.md) can ask the browser to fetch a page through [Scry](../../../docs/networking.md#scry). With [cauldron-bridge](../../../docs/networking.md#cauldron-bridge) connected, it can also open a direct connection from your computer. It chooses a route for each connection. [Git](../git) uses the same library, libcurl, in `git-remote-https`.

Cauldron builds curl 8.24.0 for Wasm with the [wosix interface](../../../docs/how-it-works/kernel.md) and mbedTLS for HTTPS. To check the bundled version when an image has its own `curl`, run `/opt/cauldron/bin/curl --version`.

## HTTPS through cauldron-bridge and Scry

The [network route](../../../docs/how-it-works/network.md) determines which sites curl can reach and who checks the server certificate.

- With [cauldron-bridge](../../../docs/networking.md) connected, curl opens a connection and handles TLS itself, as on Linux.
- With the bridge off, curl passes the request to Cauldron's web proxy, [Scry](../../../docs/networking.md#scry). The browser makes the HTTPS request and checks the certificate. On a web page, the destination must let the browser read its response.

For an external name with the bridge off, the name server returns a placeholder in `198.18.0.0/15`. The bundled curl recognizes this address and selects Scry before attempting a direct connection.

curl keeps the original `https://` address, so passwords, cookies and redirects remain associated with the right site. `curl -v` reports “cauldron-bridge is off, so this goes through Scry”. In the raw headers from `curl -i`, a redirect through Scry begins with `http://scry/https/`.

Use the bridge for client certificates, `--pinnedpubkey`, `-k` with an invalid certificate and protocols other than HTTP and HTTPS. Scry buffers uploads before sending them, up to 256 MiB.

## Trusted certificate authorities

When curl handles TLS, it chooses a certificate bundle in this order.

1. The file that a program names, with `--cacert`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO` or `http.sslCAInfo`
2. The file in `SSL_CERT_FILE`
3. The list of the image, at the places where Debian, Alpine, Fedora, openSUSE and others have it
4. `/opt/cauldron/etc/ca-certificates.crt`, our copy of Mozilla's list, for images without one

## Compatibility with Alpine curl

The wosix build lacks HTTP/2, HTTP/3, brotli and zstd. It does not translate internationalized domain names (IDN) or identify public suffixes (PSL). `curl --manual` is empty.

## Build and update curl

After [build setup](../../../docs/development/README.md), run these commands from the repository root.

```sh
sh cli/tools/curl/programs.sh    # prints the folder that belongs in /opt/cauldron: bin/curl and etc/ca-certificates.crt
sh cli/tools/curl/libraries.sh   # prints the folder with zlib, PCRE2, mbedTLS and libcurl, for programs that we compile
```

Both build first if something has changed. All worktrees share the result, in `.cache/wosix-libraries`.

`build.sh` compiles the four libraries and curl directly, except for mbedTLS, which uses its own Makefile. The [patches](patches) cover Scry routing and certificate lookup. The repository stores the wosix `configure` results in `curl_config.h` because probing takes minutes.

To update a dependency, change its address and digest in `VERSIONS`. For curl, run `sh cli/tools/curl/configure.sh` as well, review changes in `curl_config.h` and update any patches that no longer apply. For the certificates, take the newest dated list from [curl.se](https://curl.se/docs/caextract.html).

## Tests

To check both ways the bundled curl can fetch a page, run this test from the repository root after building the [bundled tools](../README.md). It sends requests to a local server using your computer's network and then Scry.

```sh
node --test cli/tools/curl/test/curl.test.ts
```

[bridge-off.ts](test/bridge-off.ts) simulates browser requests in Node.js on your computer. Git’s network tests use the same server.

Set `CURL=FILE` to test another build.
