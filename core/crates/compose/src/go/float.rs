//! Numbers with a fraction, always with as few digits as possible.

/// The digits, and how many of them stand before the point.
fn digits(value: f64) -> (String, i32) {
    let text = format!("{:e}", value.abs());
    let (digits, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    (digits.replace('.', ""), exponent.parse::<i32>().unwrap_or(0) + 1)
}

/// `%e`, with at least two digits in the exponent.
fn scientific(digits: &str, before_point: i32) -> String {
    let (first, rest) = digits.split_at(1);
    let point = if rest.is_empty() { "" } else { "." };
    let exponent = before_point - 1;
    let sign = if exponent < 0 { '-' } else { '+' };
    format!("{first}{point}{rest}e{sign}{:02}", exponent.abs())
}

/// `%f`.
fn plain(digits: &str, before_point: i32) -> String {
    let count = digits.len() as i32;
    if before_point <= 0 {
        return format!("0.{}{digits}", "0".repeat(-before_point as usize));
    }
    if before_point >= count {
        return format!("{digits}{}", "0".repeat((before_point - count) as usize));
    }
    let (whole, fraction) = digits.split_at(before_point as usize);
    format!("{whole}.{fraction}")
}

/// `%g`: large numbers get an exponent.
pub fn general(value: f64) -> String {
    if value.is_nan() {
        return "NaN".into();
    }
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if value.is_infinite() {
        return if sign.is_empty() { "+Inf".into() } else { "-Inf".into() };
    }
    if value == 0.0 {
        return format!("{sign}0");
    }
    let (digits, before_point) = digits(value);
    let text = if (-3..=6).contains(&before_point) {
        plain(&digits, before_point)
    } else {
        scientific(&digits, before_point)
    };
    format!("{sign}{text}")
}

/// As in JSON, where only extreme numbers get an exponent.
pub fn json(value: f64) -> String {
    let sign = if value.is_sign_negative() { "-" } else { "" };
    if value == 0.0 {
        return format!("{sign}0");
    }
    let (digits, before_point) = digits(value);
    let text = if (-5..=21).contains(&before_point) {
        plain(&digits, before_point)
    } else {
        // Go removes the zero from e-09, but not from e-10 or e+21.
        scientific(&digits, before_point).replace("e-0", "e-")
    };
    format!("{sign}{text}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_numbers_like_go() {
        let cases = [
            (1000000.0, "1e+06", "1000000"),
            (123456.0, "123456", "123456"),
            (1234567.5, "1.2345675e+06", "1234567.5"),
            (1e20, "1e+20", "100000000000000000000"),
            (1e21, "1e+21", "1e+21"),
            (0.0001, "0.0001", "0.0001"),
            (0.00001, "1e-05", "0.00001"),
            (0.000001, "1e-06", "0.000001"),
            (0.0000001, "1e-07", "1e-7"),
            (1.5e-9, "1.5e-09", "1.5e-9"),
            (1e-10, "1e-10", "1e-10"),
            (12345678901234567890123.0, "1.2345678901234568e+22", "1.2345678901234568e+22"),
            (-0.1, "-0.1", "-0.1"),
            (-0.0, "-0", "-0"),
            (0.5, "0.5", "0.5"),
        ];
        for (value, expected_general, expected_json) in cases {
            assert_eq!(general(value), expected_general);
            assert_eq!(json(value), expected_json);
        }
    }
}
