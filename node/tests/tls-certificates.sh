# Makes node/tests/tls-certificates.cjs. Needs OpenSSL 3.
set -eu
openssl=${OPENSSL:-openssl}
folder=$(mktemp -d); trap 'rm -rf "$folder"' EXIT; cd "$folder"
key() { $openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key"; }
ca() { key "$1"; $openssl req -x509 -new -key "$1.key" -subj "/CN=$2" -days 36500 -set_serial "$3" -addext basicConstraints=critical,CA:TRUE -addext keyUsage=critical,keyCertSign,cRLSign -out "$1.pem"; }
# NAME ISSUER SERIAL SUBJECT EXTENSIONS [OPTION]...
leaf() {
  name=$1 issuer=$2 serial=$3 subject=$4 extensions=$5; shift 5
  [ -e "$name.key" ] || key "$name"
  $openssl req -new -key "$name.key" -subj "$subject" -out "$name.csr"
  printf '%b' "$extensions" > "$name.ext"
  $openssl x509 -req -in "$name.csr" -CA "$issuer.pem" -CAkey "$issuer.key" -set_serial "$serial" -extfile "$name.ext" "$@" -out "$name.pem" 2> /dev/null
}
here='subjectAltName=DNS:localhost,DNS:*.example.com,IP:127.0.0.1\nextendedKeyUsage=serverAuth,clientAuth\n'
long='-days 36500'
ca ca 'Test CA' 1; ca other 'Other CA' 2
leaf middle ca 3 '/CN=Middle CA' 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n' $long
leaf good ca 16 '/C=DE/O=Cauldron, Inc/O=Second/CN=good' "$here" $long
$openssl genrsa -out rsa.key 2048 2> /dev/null
leaf rsa ca 17 '/CN=rsa' "${here}authorityInfoAccess=OCSP;URI:http://ocsp.example.test/,caIssuers;URI:http://ca.example.test/ca.pem\n" $long
leaf chained middle 18 '/CN=chained' "$here" $long
leaf wrong ca 19 '/CN=localhost' 'subjectAltName=DNS:other.test,IP:10.0.0.1\n' $long
leaf nameless ca 20 '/CN=localhost' 'extendedKeyUsage=serverAuth\n' $long
leaf expired ca 21 '/CN=expired' "$here" -not_before 20200101000000Z -not_after 20210101000000Z
leaf future ca 22 '/CN=future' "$here" -not_before 20900101000000Z -not_after 21000101000000Z
leaf unknown other 23 '/CN=unknown' "$here" $long
leaf revoked ca 24 '/CN=revoked' "$here" $long
leaf quoted ca 25 '/CN=quoted' 'subjectAltName=@names\n[names]\nDNS.1=evil.test\\, DNS:localhost\nemail.1=a@example.test\nURI.1=https://example.test/\ndirName.1=who\n[who]\nCN=dir\, name\n' $long
leaf client ca 26 '/CN=client' 'extendedKeyUsage=clientAuth\n' $long
key self; $openssl req -x509 -new -key self.key -subj /CN=self -days 36500 -set_serial 27 -addext 'subjectAltName=DNS:localhost' -out self.pem
$openssl pkey -in client.key -aes256 -passout pass:secret -out locked.key
$openssl pkcs12 -export -in client.pem -inkey client.key -certfile ca.pem -passout pass:secret -out client.p12
: > index.txt; echo 01 > crlnumber
printf '[ca]\ndefault_ca=a\n[a]\ndatabase=index.txt\ncrlnumber=crlnumber\ndefault_md=sha256\ndefault_crl_days=36000\n' > ca.cnf
$openssl ca -config ca.cnf -revoke revoked.pem -keyfile ca.key -cert ca.pem 2> /dev/null
$openssl ca -config ca.cnf -gencrl -keyfile ca.key -cert ca.pem -out crl.pem 2> /dev/null
echo "// Certificates and keys for tls.cjs only. Nobody trusts them anywhere else. tls-certificates.sh has made them."
for name in ca other middle good rsa chained wrong nameless expired future unknown revoked quoted client self; do
  printf "exports.%s = { cert: \`%s\n\`, key: \`%s\n\` };\n" "$name" "$(cat $name.pem)" "$(cat $name.key)"
done
printf "exports.locked = \`%s\n\`;\nexports.crl = \`%s\n\`;\nexports.pfx = Buffer.from('%s', 'base64');\n" "$(cat locked.key)" "$(cat crl.pem)" "$(base64 < client.p12 | tr -d '\n')"
