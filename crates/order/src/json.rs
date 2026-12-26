//! JSON read as an exchange sends it, and written back.
//!
//! A number stays the text it came as until it is asked for: an order's id has
//! more digits than a number holds, and read as one it is another order's.

use std::borrow::Cow;

use crate::figures::print;

#[derive(Clone, Debug, PartialEq)]
pub enum Json<'a> {
    Null,
    Bool(bool),
    /// As it was written.
    Num(&'a str),
    /// Lent from the text it came in, but for one with an escape in it.
    Str(Cow<'a, str>),
    List(Vec<Json<'a>>),
    Map(Vec<(Cow<'a, str>, Json<'a>)>),
}

/// Lists and maps inside one another, at most: deeper than any exchange goes, and nothing sent can run the stack out.
const DEEPEST: usize = 64;

impl<'a> Json<'a> {
    /// The value of a whole text, or none where it is not JSON.
    pub fn read(text: &'a str) -> Option<Json<'a>> {
        let mut r = Reader { text, at: 0 };
        let v = r.value(0)?;
        r.space();
        (r.at == text.len()).then_some(v)
    }

    pub fn get(&self, key: &str) -> Option<&Json<'a>> {
        match self {
            // The last of a name, as JavaScript has it.
            Json::Map(fields) => fields.iter().rfind(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn list(&self) -> &[Json<'a>] {
        if let Json::List(l) = self { l } else { &[] }
    }

    /// Its words, or a number's digits as they came: what an id is read by.
    pub fn text(&self) -> &str {
        match self {
            Json::Str(s) => s,
            Json::Num(n) => n,
            _ => "",
        }
    }

    pub fn yes(&self) -> bool {
        *self == Json::Bool(true)
    }

    /// A number, sent as one or in words as exchanges do; nothing there is 0, and what is no number is none.
    pub fn num(&self) -> f64 {
        match self {
            Json::Num(n) => n.parse().unwrap_or(f64::NAN),
            Json::Str(s) if s.is_empty() => 0.0,
            Json::Str(s) if plain(s) => s.parse().unwrap_or(f64::NAN),
            Json::Null => 0.0,
            _ => f64::NAN,
        }
    }
}

impl Json<'_> {
    /// Itself as text again, a number in the digits it came in.
    pub fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => out.push_str(n),
            Json::Str(s) => quote(out, s),
            Json::List(l) => {
                out.push('[');
                for (i, v) in l.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    v.write(out);
                }
                out.push(']');
            }
            Json::Map(m) => {
                out.push('{');
                for (i, (k, v)) in m.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    quote(out, k);
                    out.push(':');
                    v.write(out);
                }
                out.push('}');
            }
        }
    }
}

/// Digits, a point, signs and an exponent alone: Rust reads "inf" and "nan" as numbers, no exchange means one.
fn plain(s: &str) -> bool {
    s.bytes().all(|c| matches!(c, b'0'..=b'9' | b'.' | b'-' | b'+' | b'e' | b'E'))
}

struct Reader<'a> {
    text: &'a str,
    at: usize,
}

impl<'a> Reader<'a> {
    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    fn space(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.at += 1;
        }
    }

    fn eat(&mut self, what: &str) -> Option<()> {
        self.text.as_bytes().get(self.at..)?.starts_with(what.as_bytes()).then(|| self.at += what.len())
    }

    fn value(&mut self, deep: usize) -> Option<Json<'a>> {
        self.space();
        match self.peek()? {
            b'n' => self.eat("null").map(|()| Json::Null),
            b't' => self.eat("true").map(|()| Json::Bool(true)),
            b'f' => self.eat("false").map(|()| Json::Bool(false)),
            b'"' => self.string().map(Json::Str),
            b'[' => {
                let mut list = Vec::new();
                self.each(b']', deep, |r| Some(list.push(r.value(deep + 1)?)))?;
                Some(Json::List(list))
            }
            b'{' => {
                let mut map = Vec::new();
                self.each(b'}', deep, |r| {
                    r.space();
                    let key = r.string()?;
                    r.space();
                    r.eat(":")?;
                    Some(map.push((key, r.value(deep + 1)?)))
                })?;
                Some(Json::Map(map))
            }
            _ => self.number(),
        }
    }

    /// What stands between an opening bracket and `end`, a comma apart.
    fn each(&mut self, end: u8, deep: usize, mut one: impl FnMut(&mut Self) -> Option<()>) -> Option<()> {
        if deep >= DEEPEST {
            return None;
        }
        self.at += 1;
        self.space();
        if self.peek()? == end {
            self.at += 1;
            return Some(());
        }
        loop {
            one(self)?;
            self.space();
            let c = self.peek()?;
            self.at += 1;
            match c {
                b',' => {}
                _ if c == end => return Some(()),
                _ => return None,
            }
        }
    }

    fn digits(&mut self) -> Option<()> {
        let from = self.at;
        while matches!(self.peek(), Some(b'0'..=b'9')) {
            self.at += 1;
        }
        (self.at > from).then_some(())
    }

    fn number(&mut self) -> Option<Json<'a>> {
        let from = self.at;
        let _ = self.eat("-");
        let first = self.peek()?;
        let at = self.at;
        self.digits()?;
        if first == b'0' && self.at > at + 1 {
            return None;
        }
        if self.eat(".").is_some() {
            self.digits()?;
        }
        if matches!(self.peek(), Some(b'e' | b'E')) {
            self.at += 1;
            if matches!(self.peek(), Some(b'+' | b'-')) {
                self.at += 1;
            }
            self.digits()?;
        }
        self.text.get(from..self.at).map(Json::Num)
    }

    fn four(&mut self) -> Option<u32> {
        let hex = self.text.get(self.at..self.at + 4).filter(|h| h.bytes().all(|c| c.is_ascii_hexdigit()))?;
        self.at += 4;
        u32::from_str_radix(hex, 16).ok()
    }

    fn string(&mut self) -> Option<Cow<'a, str>> {
        self.eat("\"")?;
        let mut out = String::new();
        loop {
            let from = self.at;
            while !matches!(self.peek()?, b'"' | b'\\' | 0..=0x1f) {
                self.at += 1;
            }
            let plain = self.text.get(from..self.at)?;
            let c = self.peek()?;
            self.at += 1;
            if c == b'"' && out.is_empty() {
                return Some(Cow::Borrowed(plain));
            }
            out.push_str(plain);
            if c == b'"' {
                return Some(Cow::Owned(out));
            }
            if c != b'\\' {
                return None;
            }
            let c = self.peek()?;
            self.at += 1;
            out.push(match c {
                b'"' | b'\\' | b'/' => c as char,
                b'b' => '\u{8}',
                b'f' => '\u{c}',
                b'n' => '\n',
                b'r' => '\r',
                b't' => '\t',
                b'u' => {
                    let mut n = self.four()?;
                    // Two halves of one character; a half alone is none.
                    let back = self.at;
                    if (0xd800..0xdc00).contains(&n) && self.eat("\\u").is_some() {
                        let low = self.four()?;
                        if (0xdc00..0xe000).contains(&low) {
                            n = 0x10000 + ((n - 0xd800) << 10) + (low - 0xdc00);
                        } else {
                            self.at = back;
                        }
                    }
                    char::from_u32(n).unwrap_or('\u{fffd}')
                }
                _ => return None,
            });
        }
    }
}

/// Text as JSON, in its quotes.
pub fn quote(out: &mut String, s: &str) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\0'..='\u{1f}' => {
                out.push_str("\\u00");
                out.push(if c < '\u{10}' { '0' } else { '1' });
                out.push(char::from_digit(c as u32 % 16, 16).unwrap_or('0'));
            }
            _ => out.push(c),
        }
    }
    out.push('"');
}

/// A number as JSON; what is none goes as its word, `"NaN"`, for JSON has nothing to say it with.
pub fn number(out: &mut String, v: f64) {
    if !v.is_finite() {
        return quote(out, &print(v));
    }
    out.push_str(if v == 0.0 && v.is_sign_negative() { "-0" } else { "" });
    if v != 0.0 || !v.is_sign_negative() {
        out.push_str(&print(v));
    }
}

/// The fields of an object being written, in the order they are given.
#[derive(Clone, Default)]
pub struct Row(String);

impl Row {
    fn key(mut self, key: &str) -> Row {
        if !self.0.is_empty() {
            self.0.push(',');
        }
        quote(&mut self.0, key);
        self.0.push(':');
        self
    }

    pub fn text(self, key: &str, v: &str) -> Row {
        let mut row = self.key(key);
        quote(&mut row.0, v);
        row
    }

    /// Its text, or null.
    pub fn maybe(self, key: &str, v: Option<&str>) -> Row {
        match v {
            Some(v) => self.text(key, v),
            None => self.raw(key, "null"),
        }
    }

    /// What is no number goes as null, as JavaScript writes it.
    pub fn num(self, key: &str, v: f64) -> Row {
        let text = if v.is_finite() { print(v) } else { "null".into() };
        self.raw(key, &text)
    }

    pub fn yes(self, key: &str, v: bool) -> Row {
        self.raw(key, if v { "true" } else { "false" })
    }

    /// JSON already.
    pub fn raw(self, key: &str, v: &str) -> Row {
        let mut row = self.key(key);
        row.0.push_str(v);
        row
    }

    /// Another's fields after its own.
    pub fn with(mut self, more: Row) -> Row {
        if !self.0.is_empty() && !more.0.is_empty() {
            self.0.push(',');
        }
        self.0.push_str(&more.0);
        self
    }

    pub fn end(self) -> String {
        format!("{{{}}}", self.0)
    }
}

/// A request's query, in the order it is given; nothing is said of what is empty.
#[derive(Clone, Default)]
pub struct Query(String);

impl Query {
    pub fn with(mut self, key: &str, v: &str) -> Query {
        if v.is_empty() {
            return self;
        }
        if !self.0.is_empty() {
            self.0.push('&');
        }
        self.0.push_str(key);
        self.0.push('=');
        encode(&mut self.0, v);
        self
    }

    pub fn end(self) -> String {
        self.0
    }
}

const HEX: &[u8; 16] = b"0123456789ABCDEF";

/// As JavaScript's `encodeURIComponent`.
pub fn encode(out: &mut String, v: &str) {
    for b in v.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&b) {
            out.push(b as char);
        } else {
            out.extend(['%', HEX[usize::from(b >> 4)] as char, HEX[usize::from(b & 15)] as char]);
        }
    }
}

/// And back: what is not written so stays as it is.
pub fn decode(v: &str) -> String {
    let (b, mut out, mut i) = (v.as_bytes(), Vec::with_capacity(v.len()), 0);
    let digit = |i: usize| b.get(i).and_then(|c| (*c as char).to_digit(16));
    while i < b.len() {
        match (b[i], digit(i + 1), digit(i + 2)) {
            (b'%', Some(hi), Some(lo)) => {
                out.push((hi * 16 + lo) as u8);
                i += 3;
            }
            (c, ..) => {
                out.push(c);
                i += 1;
            }
        }
    }
    String::from_utf8(out).unwrap_or_else(|_| v.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_id_keeps_every_digit() {
        let v = Json::read(r#" {"orderId": 1234567890123456789, "px":"0.10", "none":null, "list":[1,-2.5e-3, true] } "#).unwrap();
        assert_eq!(v.get("orderId").unwrap().text(), "1234567890123456789");
        assert_eq!((v.get("px").unwrap().num(), v.get("none").unwrap().num()), (0.1, 0.0));
        assert_eq!((v.get("list").unwrap().list()[1].num(), v.get("list").unwrap().list()[2].yes()), (-0.0025, true));
    }

    #[test]
    fn words_come_through() {
        let v = Json::read(r#""a\"\\\/\n\u00e9\ud83d\ude00\ud83d!é""#).unwrap();
        assert_eq!(v.text(), "a\"\\/\né😀\u{fffd}!é");
        let mut out = String::new();
        quote(&mut out, "a\"\\\n\u{1}é");
        assert_eq!(Json::read(&out).unwrap().text(), "a\"\\\n\u{1}é");
    }

    #[test]
    fn a_request_is_written_field_by_field() {
        let row = Row::default().text("symbol", "BTC\"").num("idx", 0.0).with(Row::default().yes("reduceOnly", true).num("none", f64::NAN)).with(Row::default());
        assert_eq!(row.end(), r#"{"symbol":"BTC\"","idx":0,"reduceOnly":true,"none":null}"#);
        assert_eq!(Row::default().end(), "{}");
        let q = Query::default().with("category", "linear").with("cursor", "").with("at", "a b&=é%").end();
        assert_eq!(q, "category=linear&at=a%20b%26%3D%C3%A9%25");
        assert_eq!((decode("a%20b%26%3D%C3%A9%25"), decode("100%"), decode("%zz")), ("a b&=é%".into(), "100%".into(), "%zz".into()));
    }

    #[test]
    fn what_is_not_json_is_refused() {
        for bad in ["", "{", "[1,]", "{\"a\"}", "01", "1.", "-", "nul", "\"a", "\"\\x\"", "\"\\u12\"", "[1] 2", "{\"a\":1,}", "+1", ".5", "\"\n\"", "\"\\u+123\""] {
            assert_eq!(Json::read(bad), None, "{bad}");
        }
        // However deep, it ends.
        assert_eq!(Json::read(&"[".repeat(100_000)), None);
        assert!(["inf", "nan", "infinity", "x", "1 2"].iter().all(|s| Json::Str((*s).into()).num().is_nan()));
    }
}
