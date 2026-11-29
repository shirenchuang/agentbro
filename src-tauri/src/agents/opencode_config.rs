use anyhow::{bail, Context};
use regex::{Captures, Regex};
use serde::de::IgnoredAny;
use serde_json::{Map, Value};
use std::io::Write;
use std::ops::Range;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};

pub(crate) fn lock() -> anyhow::Result<MutexGuard<'static, ()>> {
    static WRITES: Mutex<()> = Mutex::new(());
    WRITES
        .lock()
        .map_err(|_| anyhow::anyhow!("OpenCode configuration update lock is unavailable"))
}

pub(crate) fn replace(path: &Path, data: &[u8]) -> anyhow::Result<()> {
    let path = match std::fs::symlink_metadata(path) {
        Ok(_) => path.canonicalize()?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => path.to_owned(),
        Err(error) => return Err(error.into()),
    };
    let parent = path
        .parent()
        .context("OpenCode config has no parent directory")?;
    let stage = crate::skills::installer::TempInstallDir::create_hidden_in(parent)
        .map_err(anyhow::Error::msg)?;
    let incoming = stage.path().join("config");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&incoming)?;
    file.write_all(data)?;
    drop(file);
    if path.exists() {
        std::fs::set_permissions(&incoming, std::fs::metadata(&path)?.permissions())?;
    }
    std::fs::rename(incoming, path)?;
    Ok(())
}

fn mask_jsonc(content: &str) -> String {
    static COMMENTS: OnceLock<Regex> = OnceLock::new();
    static TRAILING_COMMAS: OnceLock<Regex> = OnceLock::new();
    let comments = COMMENTS.get_or_init(|| {
        Regex::new(r#"(?s)("(?:\\.|[^"\\])*")|//[^\r\n]*|/\*.*?\*/"#).expect("static JSONC regex")
    });
    let content = content
        .strip_prefix('\u{feff}')
        .map_or_else(|| content.to_owned(), |rest| format!("   {rest}"));
    let json = comments.replace_all(&content, |captures: &Captures| {
        captures.get(1).map_or_else(
            || {
                captures[0]
                    .bytes()
                    .map(|byte| {
                        if matches!(byte, b'\r' | b'\n') {
                            byte as char
                        } else {
                            ' '
                        }
                    })
                    .collect()
            },
            |quoted| quoted.as_str().to_string(),
        )
    });
    let trailing_commas = TRAILING_COMMAS.get_or_init(|| {
        Regex::new(r#""(?:\\.|[^"\\])*"|,(\s*[}\]])"#).expect("static JSONC regex")
    });
    let json = trailing_commas.replace_all(&json, |captures: &Captures| {
        if let (Some(token), Some(closing)) = (captures.get(0), captures.get(1)) {
            if json[..token.start()]
                .trim_end()
                .ends_with(|ch| !matches!(ch, '{' | '[' | ':' | ','))
            {
                return format!(" {}", closing.as_str());
            }
        }
        captures[0].to_string()
    });
    json.into_owned()
}

pub(crate) fn parse_jsonc(content: &str) -> Result<Value, serde_json::Error> {
    let json = mask_jsonc(content);
    if json.trim().is_empty() {
        return Ok(Value::Object(Default::default()));
    }
    serde_json::from_str(&json)
}

pub(crate) fn update_jsonc(
    source: &str,
    original: &Value,
    updated: &Value,
) -> anyhow::Result<String> {
    if original == updated {
        return Ok(source.to_owned());
    }
    let json = mask_jsonc(source);
    if json.trim().is_empty() {
        return Ok(format!(
            "{source}\n{}\n",
            serde_json::to_string_pretty(updated)?
        ));
    }
    let mut edits = Vec::new();
    let start = json.len() - json.trim_start().len();
    collect_edits(&json, start, original, updated, &mut edits)?;
    edits.sort_by_key(|(range, _)| range.start);
    let mut result = source.to_owned();
    for (range, text) in edits.into_iter().rev() {
        result.replace_range(range, &text);
    }
    if parse_jsonc(&result)? != *updated {
        bail!("Could not preserve the existing OpenCode configuration");
    }
    Ok(result)
}

fn collect_edits(
    json: &str,
    start: usize,
    original: &Value,
    updated: &Value,
    edits: &mut Vec<(Range<usize>, String)>,
) -> anyhow::Result<()> {
    static KEY: OnceLock<Regex> = OnceLock::new();
    let key_pattern = KEY.get_or_init(|| {
        Regex::new(r#"\"(?:\\.|[^\"\\])*\""#).expect("static JSON object key regex")
    });
    let (Some(before), Some(after)) = (original.as_object(), updated.as_object()) else {
        let end = value_end(json, start)?;
        edits.push((start..end, serde_json::to_string(updated)?));
        return Ok(());
    };

    let mut cursor = start + 1;
    let mut last_end = None;
    while json[cursor..].trim_start().starts_with('"') {
        let token = key_pattern
            .find_at(json, cursor)
            .context("OpenCode config key is missing")?;
        let name: String = serde_json::from_str(token.as_str())?;
        let separator = token.end()
            + json[token.end()..]
                .find(':')
                .context("OpenCode config key has no value")?;
        let after_colon = &json[separator + 1..];
        let value_start = json.len() - after_colon.trim_start().len();
        let end = value_end(json, value_start)?;
        if let (Some(previous), Some(next)) = (before.get(&name), after.get(&name)) {
            if previous != next {
                collect_edits(json, value_start, previous, next, edits)?;
            }
        }
        last_end = Some(end);
        let remaining = json[end..].trim_start();
        cursor = json.len() - remaining.len();
        if !remaining.starts_with(',') {
            break;
        }
        cursor += 1;
    }

    let added: Map<String, Value> = after
        .iter()
        .filter(|(name, _)| !before.contains_key(*name))
        .map(|(name, value)| (name.clone(), value.clone()))
        .collect();
    if !added.is_empty() {
        let rendered = serde_json::to_string_pretty(&added)?;
        let values = &rendered[1..rendered.len() - 1];
        let insertion = last_end.unwrap_or(cursor);
        let separator = if last_end.is_some() { "," } else { "" };
        edits.push((insertion..insertion, format!("{separator}{values}")));
    }
    Ok(())
}

fn value_end(json: &str, start: usize) -> anyhow::Result<usize> {
    let mut values = serde_json::Deserializer::from_str(&json[start..]).into_iter::<IgnoredAny>();
    values
        .next()
        .context("OpenCode config value is missing")??;
    Ok(start + values.byte_offset())
}
