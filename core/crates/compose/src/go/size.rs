//! Sizes such as `512m`, in bytes.

/// Four digits and a unit, such as `3.875MB`. Here, `k` stands for 1000.
pub fn for_people(bytes: u64) -> String {
    let units = ["B", "kB", "MB", "GB", "TB", "PB", "EB"];
    let mut size = bytes as f64;
    let mut unit = 0;
    while size >= 1000.0 && unit + 1 < units.len() {
        size /= 1000.0;
        unit += 1;
    }
    let decimals = if size >= 100.0 {
        1
    } else if size >= 10.0 {
        2
    } else {
        3
    };
    let text = format!("{size:.decimals$}");
    format!("{}{}", text.trim_end_matches('0').trim_end_matches('.'), units[unit])
}

/// 2^63, the smallest size that does not fit.
const TOO_MUCH: f64 = 9_223_372_036_854_775_808.0;

pub fn parse(text: &str) -> Result<i64, String> {
    if let Ok(bytes) = text.parse::<i64>() {
        return Ok(bytes);
    }
    let invalid = || format!("invalid size: '{text}'");
    let letters = text.len() - text.trim_end_matches(|c: char| c.is_ascii_alphabetic()).len();
    let (amount, unit) = text.split_at(text.len() - letters);
    let amount = amount.strip_suffix(' ').unwrap_or(amount);
    if !is_amount(amount) {
        return Err(invalid());
    }
    let factor =
        factor(unit).ok_or_else(|| format!("invalid suffix: '{}'", unit.to_lowercase()))?;
    from_float(text, amount.parse::<f64>().map_err(|_| invalid())? * factor, factor == 1.0)
}

/// Digits with at most one point, and perhaps an exponent.
fn is_amount(text: &str) -> bool {
    let (number, exponent) = match text.split_once(['e', 'E']) {
        Some((number, exponent)) => (number, Some(exponent)),
        None => (text, None),
    };
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let (whole, fraction) = number.split_once('.').unwrap_or((number, ""));
    let exponent_is_good = exponent.is_none_or(|exponent| {
        let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        !exponent.is_empty() && digits(exponent)
    });
    !(whole.is_empty() && fraction.is_empty())
        && digits(whole)
        && digits(fraction)
        && exponent_is_good
}

/// `k`, `kb` and `kib` are all 1024 bytes.
fn factor(unit: &str) -> Option<f64> {
    let unit = unit.to_lowercase();
    if unit.is_empty() || unit == "b" {
        return Some(1.0);
    }
    let power = "kmgtp".find(unit.chars().next()?)? as i32 + 1;
    matches!(&unit[1..], "" | "b" | "ib").then(|| 1024f64.powi(power))
}

pub fn from_float(text: &str, bytes: f64, whole: bool) -> Result<i64, String> {
    if !(-TOO_MUCH..TOO_MUCH).contains(&bytes) {
        return Err(format!(
            "invalid size: '{text}': out of range, must fit in a signed 64 bits integer"
        ));
    }
    if whole && bytes != bytes.trunc() {
        return Err(format!("invalid size: '{text}': a number of bytes must be an integer"));
    }
    Ok(bytes as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_sizes_for_people() {
        for (bytes, expected) in [
            (0, "0B"),
            (999, "999B"),
            (1000, "1kB"),
            (3_874_800, "3.875MB"),
            (104_857_600, "104.9MB"),
            (12_300_000_000, "12.3GB"),
        ] {
            assert_eq!(for_people(bytes), expected);
        }
    }

    #[test]
    fn reads_sizes() {
        let cases = [
            ("10", 10),
            ("-1", -1),
            ("1k", 1024),
            ("1kb", 1024),
            ("2KiB", 2048),
            ("1.5g", 1_610_612_736),
            ("64 m", 67_108_864),
            ("1e3", 1000),
            ("12b", 12),
        ];
        for (text, bytes) in cases {
            assert_eq!(parse(text), Ok(bytes), "{text}");
        }
        assert_eq!(parse("1x").unwrap_err(), "invalid suffix: 'x'");
        assert_eq!(parse("").unwrap_err(), "invalid size: ''");
        assert_eq!(parse("-1m").unwrap_err(), "invalid size: '-1m'");
        assert!(parse("0.5").unwrap_err().ends_with("must be an integer"));
        assert!(parse("99999999999g").unwrap_err().contains("out of range"));
    }
}
