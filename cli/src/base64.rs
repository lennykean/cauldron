//! Base64, for the credentials of registries.

const STANDARD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const FOR_ADDRESSES: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn encode(data: &[u8]) -> String {
    encode_with(STANDARD, data)
}

/// With the characters that may appear in addresses and headers.
pub fn encode_for_address(data: &[u8]) -> String {
    encode_with(FOR_ADDRESSES, data)
}

fn encode_with(alphabet: &[u8; 64], data: &[u8]) -> String {
    let mut out = String::new();
    for group in data.chunks(3) {
        let bits = group.iter().fold(0, |bits, byte| bits << 8 | u32::from(*byte));
        let bits = bits << (8 * (3 - group.len()));
        for index in 0..4 {
            if index > group.len() {
                out.push('=');
            } else {
                out.push(alphabet[(bits >> (18 - 6 * index) & 63) as usize].into());
            }
        }
    }
    out
}

/// Nothing if the text is not base64.
pub fn decode(text: &str) -> Option<Vec<u8>> {
    let text = text.trim_end_matches('=');
    let mut out = Vec::new();
    let (mut bits, mut count) = (0u32, 0);
    for byte in text.bytes().filter(|byte| !matches!(byte, b'\r' | b'\n')) {
        let value = STANDARD.iter().position(|other| *other == byte)?;
        bits = bits << 6 | value as u32;
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push((bits >> count) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn goes_both_ways() {
        for (plain, encoded) in [
            ("", ""),
            ("a", "YQ=="),
            ("ab", "YWI="),
            ("abc", "YWJj"),
            ("me:secret", "bWU6c2VjcmV0"),
        ] {
            assert_eq!(encode(plain.as_bytes()), encoded);
            assert_eq!(decode(encoded).unwrap(), plain.as_bytes());
        }
        assert_eq!(encode_for_address(&[0xfb, 0xff]), "-_8=");
        assert_eq!(decode("a*"), None);
    }
}
