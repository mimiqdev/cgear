//! Turn payloads for attachments already resolved by AttachmentStore.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use std::{fs::File, io::Read, path::Path};

const MAX_PDF: usize = 20 * 1024 * 1024;
const MAX_CONTENT: usize = 28 * 1024 * 1024;
const MAX_PAGES: usize = 100;

fn invalid() -> Error {
    Error::TurnStartFailed("Claude attachment unavailable or changed after preparation".into())
}

fn delimiter(c: u8) -> bool {
    c <= 32 || b"()<>[]{}/%".contains(&c)
}
fn skip_space(mut s: &[u8]) -> &[u8] {
    loop {
        match s.first() {
            Some(0..=32) => s = &s[1..],
            Some(b'%') => {
                s = &s[s
                    .iter()
                    .position(|b| matches!(b, b'\n' | b'\r'))
                    .unwrap_or(s.len())..]
            }
            _ => return s,
        }
    }
}

// Match ClaudeAdapter.estimateClaudePdfPages. Ambiguous PDFs stay path-only.
fn pages(bytes: &[u8]) -> Option<usize> {
    if bytes.len() > MAX_PDF
        || !bytes.starts_with(b"%PDF-")
        || !bytes[bytes.len().saturating_sub(1024)..]
            .windows(5)
            .any(|v| v == b"%%EOF")
    {
        return None;
    }
    let (mut catalog, mut tree, mut pages, mut count) = (false, false, 0, 0usize);
    let mut prev: &[u8] = b"";
    let mut s = bytes;
    loop {
        s = skip_space(s);
        let Some(&c) = s.first() else { break };
        if prev == b"/Type" && c != b'/' || prev == b"/Kids" && c != b'[' {
            return None;
        }
        if c == b'(' {
            let mut depth = 1;
            s = &s[1..];
            while depth > 0 {
                let (&c, tail) = s.split_first()?;
                s = tail;
                match c {
                    b'\\' => s = s.get(1..)?,
                    b'(' => depth += 1,
                    b')' => depth -= 1,
                    _ => {}
                }
            }
            prev = b"";
            continue;
        }
        if c == b'<' {
            s = if s.starts_with(b"<<") {
                &s[2..]
            } else {
                &s[s.iter().position(|v| *v == b'>')? + 1..]
            };
            prev = b"";
            continue;
        }
        if c != b'/' && delimiter(c) {
            s = &s[1..];
            prev = b"";
            continue;
        }
        let n = s[1..]
            .iter()
            .position(|b| delimiter(*b))
            .map_or(s.len(), |i| i + 1);
        let (token, rest) = s.split_at(n);
        s = rest;
        if n > 64
            || token.contains(&b'#')
            || matches!(token, b"/ObjStm" | b"/XRef" | b"/Encrypt" | b"/Prev")
        {
            return None;
        }
        if token == b"stream" {
            s = &s[s.windows(9).position(|v| v == b"endstream")? + 9..];
            prev = b"";
            continue;
        }
        if prev == b"/Type" {
            match token {
                b"/Catalog" => catalog = true,
                b"/Pages" => tree = true,
                b"/Page" => pages += 1,
                _ => {}
            }
        }
        if prev == b"/Count" {
            if token.len() > 9
                || token[0] == b'0'
                || !token.iter().all(u8::is_ascii_digit)
                || skip_space(s).first().is_some_and(|b| !delimiter(*b))
            {
                return None;
            }
            count = count.max(std::str::from_utf8(token).ok()?.parse().ok()?);
        }
        prev = token;
    }
    (catalog && tree && pages > 0 && count == pages).then_some(pages)
}

fn read(path: &str, max: usize) -> Result<Option<Vec<u8>>, Error> {
    let file = File::open(path).map_err(|_| invalid())?;
    if file.metadata().map_err(|_| invalid())?.len() > max as u64 {
        return Ok(None);
    }
    let mut bytes = vec![];
    file.take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| invalid())?;
    Ok((bytes.len() <= max).then_some(bytes))
}

fn image_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

pub(super) fn prompt(input: &ProviderStartTurnInput) -> Result<Value, Error> {
    let mut text = input.message.text.clone();
    for a in &input.attachments {
        if let Some(raw) = &a.file_path {
            // The core has confined workspace references and resolved upload IDs.
            let path = Path::new(raw);
            if !path.is_absolute()
                || path.canonicalize().map_err(|_| invalid())? != path
                || !path.is_file()
            {
                return Err(invalid());
            }
            if !text.is_empty() {
                text.push_str("\n\n")
            }
            text.push_str(&format!(
                "[Attached file: {} ({})]",
                json!(a.name),
                json!(raw)
            ));
        } else if a.data_base64.as_deref().is_none_or(str::is_empty) {
            return Err(invalid());
        }
    }
    let mut bytes_left = MAX_CONTENT.saturating_sub(json!(text).to_string().len());
    let mut pages_left = MAX_PAGES;
    let mut media = vec![None; input.attachments.len()];
    // Reserve image space before PDF blocks, preserving original order in the prompt.
    for pdf in [false, true] {
        for (i, a) in input.attachments.iter().enumerate() {
            let mime = a
                .mime_type
                .split(';')
                .next()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase();
            if pdf != (mime == "application/pdf") {
                continue;
            }
            let kind = match mime.as_str() {
                "image/png" | "image/jpeg" | "image/webp" | "image/gif" => "image",
                "application/pdf" => "document",
                _ if a.file_path.is_some() => continue,
                _ => {
                    return Err(Error::TurnStartFailed(
                        "Claude requires a stored file for this attachment type".into(),
                    ));
                }
            };
            let max = (bytes_left.saturating_sub(128) / 4 * 3).min(if pdf {
                MAX_PDF
            } else {
                MAX_CONTENT
            });
            let bytes = if let Some(data) = a.data_base64.as_ref() {
                if data.len() > max.div_ceil(3) * 4 {
                    None
                } else {
                    Some(STANDARD.decode(data).map_err(|_| invalid())?)
                }
            } else {
                read(a.file_path.as_deref().ok_or_else(invalid)?, max)?
            };
            let Some(bytes) = bytes.filter(|b| !b.is_empty() && b.len() <= max) else {
                if a.file_path.is_some() {
                    continue;
                }
                return Err(invalid());
            };
            if pdf {
                let Some(n) = pages(&bytes).filter(|n| *n <= pages_left) else {
                    if a.file_path.is_some() {
                        continue;
                    }
                    return Err(Error::TurnStartFailed(
                        "Claude PDF needs a verified path or a countable document within 100 pages"
                            .into(),
                    ));
                };
                pages_left -= n;
            }
            let mime = if pdf {
                mime.as_str()
            } else {
                match image_type(&bytes) {
                    Some(kind) => kind,
                    None if a.file_path.is_some() => continue,
                    None => return Err(invalid()),
                }
            };
            let data = STANDARD.encode(&bytes);
            bytes_left -= data.len() + 128;
            media[i] =
                Some(json!({"type":kind,"source":{"type":"base64","media_type":mime,"data":data}}));
        }
    }
    let mut blocks: Vec<_> = media.into_iter().flatten().collect();
    if !text.is_empty() {
        blocks.push(json!({"type":"text","text":text}))
    }
    Ok(json!({"type":"user","message":{"role":"user","content":blocks}}))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn counts_direct_pages_ignoring_strings_comments_and_streams() {
        let doc =
            b"%PDF-1.4\n<</Type/Catalog>><</Type/Pages/Count 1/Kids [2 0 R]>><</Type/Page>>\n%%EOF";
        assert_eq!(pages(doc), Some(1));
        let doc=b"%PDF-1.4\n<</Type/Catalog>><</Type/Pages/Count 2/Kids []>><</Type/Page>>% /Type/Page\n(/Type/Page) stream /Type/Page endstream\n<</Type/Page>>%%EOF";
        assert_eq!(pages(doc), Some(2));
    }
    #[test]
    fn rejects_ambiguous_page_counts() {
        for bad in [
            "/Count 2",
            "/Count 1 0 R",
            "/Count 1 /Encrypt",
            "/Count 1 /XRef",
            "/Count 1 /ObjStm",
            "/Count 01",
            "/Count 1 stream",
        ] {
            let doc = format!(
                "%PDF-1.4\n<</Type/Catalog>><</Type/Pages {bad}/Kids []>><</Type/Page>>\n%%EOF"
            );
            assert_eq!(pages(doc.as_bytes()), None, "{bad}");
        }
    }
}
