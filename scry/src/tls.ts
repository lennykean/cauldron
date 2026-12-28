// Minimal TLS ClientHello detection and SNI extraction.
// Used ONLY to fail direct HTTPS attempts immediately with a clear error so Cauldron can suggest
// cauldron-bridge. Never logs packet contents.

/**
 * TLS fatal alert: record type 21 (Alert), version TLS 1.2 (0x03 0x03), length 2,
 * level 2 (fatal), description 49 (access_denied).
 */
export const TLS_ACCESS_DENIED_ALERT: Uint8Array<ArrayBuffer> = new Uint8Array([
  0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x31,
]);

/**
 * Returns true when the leading bytes of a connection look like a TLS Handshake record
 * (ContentType 0x16, ProtocolVersion 0x03 0x00..0x04).
 */
export function isTlsClientHello(data: Uint8Array): boolean {
  if (data.length < 3) return false;
  return data[0] === 0x16 && data[1] === 0x03 && (data[2] ?? 0xff) <= 0x04;
}

/**
 * Best-effort extraction of the SNI hostname from a TLS ClientHello record.
 * Returns undefined if incomplete, malformed, or no SNI extension is present.
 */
export function extractTlsSni(data: Uint8Array): string | undefined {
  // TLS record header (5) + Handshake header (4) + ClientVersion (2) + Random (32) = 43 bytes minimum
  if (!isTlsClientHello(data) || data.length < 44) return undefined;
  const recordLen = ((data[3] ?? 0) << 8) | (data[4] ?? 0);
  const recordEnd = Math.min(data.length, 5 + recordLen);

  // HandshakeType must be ClientHello (0x01)
  if (data[5] !== 0x01) return undefined;
  const hsLen = ((data[6] ?? 0) << 16) | ((data[7] ?? 0) << 8) | (data[8] ?? 0);
  const hsEnd = Math.min(recordEnd, 9 + hsLen);

  let pos = 9 + 2 + 32; // skip ClientVersion + Random
  if (pos >= hsEnd) return undefined;

  // SessionID
  const sessionIdLen = data[pos++] ?? 0;
  pos += sessionIdLen;
  if (pos + 2 > hsEnd) return undefined;

  // CipherSuites
  const cipherSuitesLen = ((data[pos] ?? 0) << 8) | (data[pos + 1] ?? 0);
  pos += 2 + cipherSuitesLen;
  if (pos + 1 > hsEnd) return undefined;

  // CompressionMethods
  const compLen = data[pos++] ?? 0;
  pos += compLen;
  if (pos + 2 > hsEnd) return undefined;

  // Extensions
  const extTotalLen = ((data[pos] ?? 0) << 8) | (data[pos + 1] ?? 0);
  pos += 2;
  const extEnd = Math.min(hsEnd, pos + extTotalLen);

  while (pos + 4 <= extEnd) {
    const extType = ((data[pos] ?? 0) << 8) | (data[pos + 1] ?? 0);
    const extLen = ((data[pos + 2] ?? 0) << 8) | (data[pos + 3] ?? 0);
    pos += 4;
    if (pos + extLen > extEnd) return undefined;

    if (extType === 0x0000 && extLen >= 5) {
      // server_name extension
      const listLen = ((data[pos] ?? 0) << 8) | (data[pos + 1] ?? 0);
      let sPos = pos + 2;
      const listEnd = Math.min(pos + extLen, sPos + listLen);
      while (sPos + 3 <= listEnd) {
        const nameType = data[sPos++];
        const nameLen = ((data[sPos] ?? 0) << 8) | (data[sPos + 1] ?? 0);
        sPos += 2;
        if (sPos + nameLen > listEnd) return undefined;
        if (nameType === 0x00 && nameLen > 0 && nameLen <= 255) {
          const host = new TextDecoder('ascii').decode(data.subarray(sPos, sPos + nameLen));
          if (/^[A-Za-z0-9.-]+$/.test(host)) return host.toLowerCase();
        }
        sPos += nameLen;
      }
    }
    pos += extLen;
  }
  return undefined;
}
