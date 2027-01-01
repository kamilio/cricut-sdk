use tiny_skia::{Path, PathBuilder};

pub enum Token {
    Command(u8),
    Number(f64),
}
fn error(message: &str) -> String {
    format!("path:{message}")
}
fn space(c: char) -> bool {
    matches!(c, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}
// Preserve the public M/L/C/Z grammar, including explicit contour closure.
// Parsing f64 directly avoids the former JS token array and decimal rewrite.
pub fn parse(text: &str) -> Result<Vec<Token>, String> {
    if text.is_empty()
        || text
            .chars()
            .any(|c| !space(c) && !"MLCQHVSTAZmlcqhvstaz0123456789eE.,+-".contains(c))
    {
        return Err(error("Invalid decoded SVG cut path"));
    }
    let mut tokens = Vec::new();
    let mut cursor = 0;
    let bytes = text.as_bytes();
    while cursor < bytes.len() {
        let c = text[cursor..].chars().next().unwrap();
        if space(c) || c == ',' {
            cursor += c.len_utf8();
            continue;
        }
        if matches!(c, 'M' | 'L' | 'C' | 'Z') {
            tokens.push(Token::Command(c as u8));
            cursor += 1;
            continue;
        }
        let start = cursor;
        if matches!(bytes[cursor], b'+' | b'-') {
            cursor += 1;
        }
        let integer = cursor;
        while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
            cursor += 1;
        }
        let digits = cursor - integer;
        if cursor < bytes.len() && bytes[cursor] == b'.' {
            cursor += 1;
            let fractional = cursor;
            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                cursor += 1;
            }
            if digits == 0 && cursor == fractional {
                return Err(error("Unsupported decoded path commands"));
            }
        } else if digits == 0 {
            return Err(error("Unsupported decoded path commands"));
        }
        if cursor < bytes.len() && matches!(bytes[cursor], b'e' | b'E') {
            cursor += 1;
            if cursor < bytes.len() && matches!(bytes[cursor], b'+' | b'-') {
                cursor += 1;
            }
            let exponent = cursor;
            while cursor < bytes.len() && bytes[cursor].is_ascii_digit() {
                cursor += 1;
            }
            if cursor == exponent {
                return Err(error("Unsupported decoded path commands"));
            }
        }
        tokens.push(Token::Number(
            text[start..cursor]
                .parse()
                .map_err(|_| error("Malformed or nonfinite cut coordinate"))?,
        ));
    }
    Ok(tokens)
}

pub fn path(tokens: &[Token], sx: f64, sy: f64, expected: Option<usize>) -> Result<Path, String> {
    if !matches!(tokens.first(), Some(Token::Command(b'M'))) {
        return Err(error("Cut path must start with M"));
    }
    let mut builder = PathBuilder::new();
    let mut i = 0;
    let (mut open, mut drawn, mut contours) = (false, false, 0);
    while i < tokens.len() {
        let Token::Command(command) = tokens[i] else {
            return Err(error("Expected a decoded path command"));
        };
        i += 1;
        if command == b'M' {
            if open {
                return Err(error("Every cut contour must be explicitly closed with Z"));
            }
            open = true;
            drawn = false;
        } else {
            if !open {
                return Err(error("Cut command outside a contour"));
            }
            if command == b'Z' {
                if !drawn {
                    return Err(error("Empty cut contour"));
                }
                open = false;
                contours += 1;
            } else {
                drawn = true;
            }
        }
        let count = match command {
            b'C' => 6,
            b'Z' => 0,
            _ => 2,
        };
        let mut values = [0f32; 6];
        for (c, value) in values.iter_mut().enumerate().take(count) {
            let Some(Token::Number(n)) = tokens.get(i) else {
                return Err(error("Malformed or nonfinite cut coordinate"));
            };
            i += 1;
            let n = n * if c % 2 == 0 { sx } else { sy };
            if !n.is_finite() {
                return Err(error("Malformed or nonfinite cut coordinate"));
            }
            *value = n as f32;
        }
        match command {
            b'M' => builder.move_to(values[0], values[1]),
            b'L' => builder.line_to(values[0], values[1]),
            b'C' => builder.cubic_to(
                values[0], values[1], values[2], values[3], values[4], values[5],
            ),
            _ => builder.close(),
        }
    }
    if open || contours == 0 {
        return Err(error("Every cut contour must be explicitly closed with Z"));
    }
    if expected.is_some_and(|n| n != contours) {
        return Err(error(
            "A cached kiss-cut border must contain exactly one closed contour",
        ));
    }
    builder
        .finish()
        .ok_or_else(|| error("Invalid decoded SVG cut path"))
}
