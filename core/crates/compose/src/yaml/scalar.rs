//! What a scalar without quotes means.

use crate::go::Date;
use crate::value::Value;

pub fn resolve(text: &str) -> Value {
    match text {
        "" | "~" | "null" | "Null" | "NULL" => return Value::Null,
        "true" | "True" | "TRUE" => return Value::Bool(true),
        "false" | "False" | "FALSE" => return Value::Bool(false),
        ".nan" | ".NaN" | ".NAN" => return Value::Float(f64::NAN),
        ".inf" | ".Inf" | ".INF" | "+.inf" | "+.Inf" | "+.INF" => {
            return Value::Float(f64::INFINITY);
        }
        "-.inf" | "-.Inf" | "-.INF" => return Value::Float(f64::NEG_INFINITY),
        "-0" | "-0.0" => return Value::Float(-0.0),
        _ => {}
    }
    match text.as_bytes()[0] {
        b'.' => text
            .strip_prefix('.')
            .filter(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
            .and_then(|_| text.parse().ok())
            .map_or_else(|| text.into(), Value::Float),
        b'0'..=b'9' | b'+' | b'-' => number(text),
        _ => text.into(),
    }
}

fn number(text: &str) -> Value {
    if let Some(date) = Date::parse(text) {
        return Value::Date(date);
    }
    let plain = text.replace('_', "");
    if let Some(value) = integer(&plain) {
        return value;
    }
    if is_float(&plain) {
        // Go has no number for what is too large.
        if let Some(value) = plain.parse().ok().filter(|value: &f64| value.is_finite()) {
            return Value::Float(value);
        }
    }
    text.into()
}

/// `10`, `0x1F`, `0o17`, `0b11`, and `017`, which counts in eights as in C.
pub fn integer(text: &str) -> Option<Value> {
    let (sign, digits) = match text.as_bytes().first()? {
        b'-' => ("-", &text[1..]),
        b'+' => ("", &text[1..]),
        _ => ("", text),
    };
    let lower = digits.to_ascii_lowercase();
    let (radix, digits) = match (lower.get(..2), &lower) {
        (Some("0x"), _) => (16, &lower[2..]),
        (Some("0o"), _) => (8, &lower[2..]),
        (Some("0b"), _) => (2, &lower[2..]),
        (_, digits) if digits.len() > 1 && digits.starts_with('0') => (8, &lower[1..]),
        _ => (10, lower.as_str()),
    };
    if digits.starts_with(['+', '-']) {
        return None;
    }
    if let Ok(value) = i64::from_str_radix(&format!("{sign}{digits}"), radix) {
        return Some(Value::Int(value));
    }
    let big = u64::from_str_radix(digits, radix).ok()?;
    (sign.is_empty()).then_some(Value::Big(big))
}

/// `1`, `1.5`, `1.`, `.5` or `1e3`.
fn is_float(text: &str) -> bool {
    let text = text.strip_prefix(['+', '-']).unwrap_or(text);
    let digits = |text: &str| text.bytes().all(|byte| byte.is_ascii_digit());
    let (number, exponent) = match text.split_once(['e', 'E']) {
        Some((number, exponent)) => (number, exponent.strip_prefix(['+', '-']).unwrap_or(exponent)),
        None => (text, "0"),
    };
    let number_is_good = match number.split_once('.') {
        Some(("", fraction)) => !fraction.is_empty() && digits(fraction),
        Some((whole, fraction)) => digits(whole) && digits(fraction),
        None => !number.is_empty() && digits(number),
    };
    number_is_good && !exponent.is_empty() && digits(exponent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_types_of_scalars() {
        let cases = [
            ("10", Value::Int(10)),
            ("0644", Value::Int(420)),
            ("0o17", Value::Int(15)),
            ("0x1F", Value::Int(31)),
            ("-0b11", Value::Int(-3)),
            ("1_000", Value::Int(1000)),
            ("9223372036854775808", Value::Big(1 << 63)),
            ("09", Value::Float(9.0)),
            ("1.50", Value::Float(1.5)),
            ("1e3", Value::Float(1000.0)),
            (".5", Value::Float(0.5)),
            ("yes", "yes".into()),
            ("12:30", "12:30".into()),
            ("1.2.3", "1.2.3".into()),
            ("8080:80", "8080:80".into()),
            ("-", "-".into()),
            (".env", ".env".into()),
            ("...", "...".into()),
            ("1e999", "1e999".into()),
            ("~", Value::Null),
            ("True", Value::Bool(true)),
        ];
        for (text, value) in cases {
            assert_eq!(resolve(text), value, "{text}");
        }
    }
}
