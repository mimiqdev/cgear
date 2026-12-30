use std::collections::HashMap;
use std::ops::Range;

use anyhow::Result;
use cgear_contracts::{ProjectId, ThreadId, ThreadSearchHit, ThreadSearchResult, TurnItemId};
use rusqlite::types::Value;
use rusqlite::{Connection, params_from_iter};

pub(crate) const DEFAULT_SEARCH_LIMIT: usize = 30;
pub(crate) const MAX_SEARCH_LIMIT: usize = 100;
pub(crate) const MAX_MESSAGE_SCAN_ROWS: usize = 20_000;
pub(crate) const MAX_MESSAGE_MATCH_CANDIDATES: usize = 2_000;
pub(crate) const MAX_TITLE_SCAN_ROWS: usize = 5_000;
pub(crate) const SNIPPET_MAX_CHARS: usize = 140;
const SNIPPET_LEAD_CHARS: usize = 24;
const MESSAGE_NEAR_SPAN_CHARS: usize = 60;
const MAX_HAN_PREFILTER_CHARS: usize = 6;
const SNIPPET_WINDOW_MAX_BYTES: usize = 4_096;

const QUALITY_WHOLE_WORD: u32 = 1_000;
const QUALITY_PREFIX: u32 = 700;
const QUALITY_MID_WORD: u32 = 400;
const BONUS_PHRASE: u32 = 250;
const BONUS_EXACT_TITLE: u32 = 250;
const BONUS_NEAR: u32 = 100;

const TIER_PHRASE_OR_EXACT: u8 = 2;
const TIER_WORD_START: u8 = 1;
const TIER_MID_WORD: u8 = 0;

const USER_MESSAGE_SOURCE_BOOST: f64 = 1.35;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct SearchBudget {
    pub max_message_scan_rows: usize,
    pub max_message_match_candidates: usize,
    pub max_title_scan_rows: usize,
    pub snippet_max_chars: usize,
}

impl SearchBudget {
    pub(crate) const DEFAULT: Self = Self {
        max_message_scan_rows: MAX_MESSAGE_SCAN_ROWS,
        max_message_match_candidates: MAX_MESSAGE_MATCH_CANDIDATES,
        max_title_scan_rows: MAX_TITLE_SCAN_ROWS,
        snippet_max_chars: SNIPPET_MAX_CHARS,
    };
}

#[derive(Debug, Clone)]
struct QueryToken {
    folded: String,
    own_boundary: bool,
    ascii_folded: Option<String>,
}

#[derive(Debug, Clone)]
struct PreparedQuery {
    exact_phrase: bool,
    tokens: Vec<QueryToken>,
    phrase_folded: String,
    all_have_ascii_folded: bool,
    han_prefilter_chars: Vec<char>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct TextMatch {
    tier: u8,
    quality: u32,
    byte_start: usize,
    byte_end: usize,
}

struct RankedHit {
    thread_id: String,
    project_id: Option<String>,
    thread_title: String,
    item_id: Option<String>,
    snippet: String,
    updated_at: String,
    // Display tie-break inside a thread (prefers latest best-quality message).
    display_tier: u8,
    display_quality: u32,
    display_created_at: String,
    display_ordinal: i64,
    // Cross-thread ranking (may incorporate a stronger title match while keeping item_id).
    rank_tier: u8,
    rank_quality: u32,
    hit_count: usize,
    has_user_hit: bool,
}

impl RankedHit {
    fn relevance_score_milli(&self) -> u64 {
        let weight = 1.0 + (1.0 + self.hit_count as f64).log2();
        let boost = if self.has_user_hit {
            USER_MESSAGE_SOURCE_BOOST
        } else {
            1.0
        };
        (weight * boost * 1_000.0).round() as u64
    }

    fn into_wire(self) -> ThreadSearchHit {
        ThreadSearchHit {
            thread_id: ThreadId::new(self.thread_id),
            project_id: self.project_id.map(ProjectId::new),
            thread_title: self.thread_title,
            item_id: self.item_id.map(TurnItemId::new),
            snippet: self.snippet,
            updated_at: self.updated_at,
        }
    }
}

pub(crate) fn search_threads(
    conn: &Connection,
    query: &str,
    project_id: Option<&str>,
    limit: usize,
) -> Result<ThreadSearchResult> {
    search_threads_with_budget(conn, query, project_id, limit, SearchBudget::DEFAULT)
}

pub(crate) fn search_threads_with_budget(
    conn: &Connection,
    query: &str,
    project_id: Option<&str>,
    limit: usize,
    budget: SearchBudget,
) -> Result<ThreadSearchResult> {
    let cap = if limit == 0 {
        DEFAULT_SEARCH_LIMIT
    } else {
        limit.min(MAX_SEARCH_LIMIT)
    };
    let Some(prepared) = prepare_query(query) else {
        return Ok(ThreadSearchResult {
            query: query.to_owned(),
            hits: Vec::new(),
        });
    };
    let project_filter = project_id.map(str::trim).filter(|s| !s.is_empty());

    let mut best_by_thread: HashMap<String, RankedHit> = HashMap::new();

    scan_messages(conn, &prepared, project_filter, budget, &mut best_by_thread)?;
    scan_titles(conn, &prepared, project_filter, budget, &mut best_by_thread)?;

    let mut hits: Vec<RankedHit> = best_by_thread.into_values().collect();
    hits.sort_by(|left, right| {
        right
            .rank_tier
            .cmp(&left.rank_tier)
            .then_with(|| right.rank_quality.cmp(&left.rank_quality))
            .then_with(|| {
                right
                    .relevance_score_milli()
                    .cmp(&left.relevance_score_milli())
            })
            .then_with(|| right.updated_at.cmp(&left.updated_at))
            .then_with(|| left.thread_id.cmp(&right.thread_id))
    });
    hits.truncate(cap);

    Ok(ThreadSearchResult {
        query: query.to_owned(),
        hits: hits.into_iter().map(RankedHit::into_wire).collect(),
    })
}

fn scan_messages(
    conn: &Connection,
    prepared: &PreparedQuery,
    project_filter: Option<&str>,
    budget: SearchBudget,
    best_by_thread: &mut HashMap<String, RankedHit>,
) -> Result<()> {
    if budget.max_message_scan_rows == 0 || budget.max_message_match_candidates == 0 {
        return Ok(());
    }

    let text_expr = "CASE WHEN json_valid(ti.payload_json) AND json_type(ti.payload_json, '$.text') = 'text' THEN json_extract(ti.payload_json, '$.text') END";
    let mut params: Vec<Value> = Vec::new();
    let mut sql = format!(
        "SELECT
            t.id,
            t.project_id,
            t.title,
            t.updated_at,
            ti.id,
            ti.item_type,
            ti.created_at,
            ti.ordinal,
            {text_expr} AS msg_text,
            CASE WHEN json_valid(ti.payload_json) AND json_type(ti.payload_json, '$.createdBy') = 'text'
                 THEN json_extract(ti.payload_json, '$.createdBy') END AS created_by,
            CASE WHEN json_valid(ti.payload_json) AND json_type(ti.payload_json, '$.creationSource') = 'text'
                 THEN json_extract(ti.payload_json, '$.creationSource') END AS creation_source
         FROM turn_items ti
         INNER JOIN threads t ON t.id = ti.thread_id
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.archived_at IS NULL
           AND (p.id IS NULL OR p.archived_at IS NULL)
           AND ti.item_type IN ('user_message', 'assistant_message')
           AND {text_expr} IS NOT NULL"
    );
    if let Some(pid) = project_filter {
        params.push(Value::Text(pid.to_owned()));
        sql.push_str(&format!(" AND t.project_id = ?{}", params.len()));
    }
    push_prefilter_sql(&mut sql, &mut params, text_expr, prepared);
    params.push(Value::Integer(budget.max_message_scan_rows as i64));
    sql.push_str(&format!(
        " ORDER BY ti.created_at DESC, ti.rowid DESC LIMIT ?{}",
        params.len()
    ));

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(params))?;
    let mut scanned = 0usize;
    let mut matched_candidates = 0usize;

    while let Some(row) = rows.next()? {
        if scanned >= budget.max_message_scan_rows
            || matched_candidates >= budget.max_message_match_candidates
        {
            break;
        }
        scanned += 1;

        let text: String = row.get(8)?;
        let Some(hit) = match_text(&text, prepared) else {
            continue;
        };
        matched_candidates += 1;

        let thread_id: String = row.get(0)?;
        let item_type: String = row.get(5)?;
        let created_at: String = row.get(6)?;
        let ordinal: i64 = row.get(7)?;
        let created_by: Option<String> = row.get(9)?;
        let creation_source: Option<String> = row.get(10)?;
        let is_human_user = is_human_user_message(
            &item_type,
            created_by.as_deref(),
            creation_source.as_deref(),
        );

        match best_by_thread.get_mut(&thread_id) {
            None => {
                let project_id: Option<String> = row.get(1)?;
                let thread_title: String = row.get(2)?;
                let updated_at: String = row.get(3)?;
                let item_id: String = row.get(4)?;
                let snippet = extract_match_snippet(
                    &text,
                    hit.byte_start,
                    hit.byte_end,
                    budget.snippet_max_chars,
                );
                best_by_thread.insert(
                    thread_id.clone(),
                    RankedHit {
                        thread_id,
                        project_id,
                        thread_title,
                        item_id: Some(item_id),
                        snippet,
                        updated_at,
                        display_tier: hit.tier,
                        display_quality: hit.quality,
                        display_created_at: created_at,
                        display_ordinal: ordinal,
                        rank_tier: hit.tier,
                        rank_quality: hit.quality,
                        hit_count: 1,
                        has_user_hit: is_human_user,
                    },
                );
            }
            Some(existing) => {
                let new_rank = (hit.tier, hit.quality);
                let old_rank = (existing.display_tier, existing.display_quality);
                if new_rank > old_rank {
                    let item_id: String = row.get(4)?;
                    existing.item_id = Some(item_id);
                    existing.snippet = extract_match_snippet(
                        &text,
                        hit.byte_start,
                        hit.byte_end,
                        budget.snippet_max_chars,
                    );
                    existing.display_tier = hit.tier;
                    existing.display_quality = hit.quality;
                    existing.display_created_at = created_at;
                    existing.display_ordinal = ordinal;
                    if new_rank > (existing.rank_tier, existing.rank_quality) {
                        existing.rank_tier = hit.tier;
                        existing.rank_quality = hit.quality;
                    }
                    existing.hit_count = 1;
                    existing.has_user_hit = is_human_user;
                } else if new_rank == old_rank {
                    existing.hit_count += 1;
                    existing.has_user_hit |= is_human_user;
                    let is_newer = (created_at.as_str(), ordinal)
                        > (existing.display_created_at.as_str(), existing.display_ordinal);
                    if is_newer {
                        let item_id: String = row.get(4)?;
                        existing.item_id = Some(item_id);
                        existing.snippet = extract_match_snippet(
                            &text,
                            hit.byte_start,
                            hit.byte_end,
                            budget.snippet_max_chars,
                        );
                        existing.display_created_at = created_at;
                        existing.display_ordinal = ordinal;
                    }
                }
            }
        }
    }

    Ok(())
}

fn scan_titles(
    conn: &Connection,
    prepared: &PreparedQuery,
    project_filter: Option<&str>,
    budget: SearchBudget,
    best_by_thread: &mut HashMap<String, RankedHit>,
) -> Result<()> {
    if budget.max_title_scan_rows == 0 {
        return Ok(());
    }

    let mut params: Vec<Value> = Vec::new();
    let mut sql = String::from(
        "SELECT t.id, t.project_id, t.title, t.updated_at
         FROM threads t
         LEFT JOIN projects p ON p.id = t.project_id
         WHERE t.archived_at IS NULL
           AND (p.id IS NULL OR p.archived_at IS NULL)",
    );
    if let Some(pid) = project_filter {
        params.push(Value::Text(pid.to_owned()));
        sql.push_str(&format!(" AND t.project_id = ?{}", params.len()));
    }
    push_prefilter_sql(&mut sql, &mut params, "t.title", prepared);
    params.push(Value::Integer(budget.max_title_scan_rows as i64));
    sql.push_str(&format!(
        " ORDER BY t.updated_at DESC, t.id ASC LIMIT ?{}",
        params.len()
    ));

    let mut stmt = conn.prepare(&sql)?;
    let mut rows = stmt.query(params_from_iter(params))?;
    let mut scanned = 0usize;

    while let Some(row) = rows.next()? {
        if scanned >= budget.max_title_scan_rows {
            break;
        }
        scanned += 1;

        let thread_title: String = row.get(2)?;
        let Some(mut hit) = match_text(&thread_title, prepared) else {
            continue;
        };
        if is_exact_title_match(&thread_title, &prepared.phrase_folded) {
            hit.tier = TIER_PHRASE_OR_EXACT;
            hit.quality = hit.quality.max(QUALITY_WHOLE_WORD + BONUS_EXACT_TITLE);
        }

        let thread_id: String = row.get(0)?;
        if let Some(existing) = best_by_thread.get_mut(&thread_id) {
            if (hit.tier, hit.quality) > (existing.rank_tier, existing.rank_quality) {
                existing.rank_tier = hit.tier;
                existing.rank_quality = hit.quality;
            }
            continue;
        }

        let project_id: Option<String> = row.get(1)?;
        let updated_at: String = row.get(3)?;
        let snippet = extract_match_snippet(
            &thread_title,
            hit.byte_start,
            hit.byte_end,
            budget.snippet_max_chars,
        );
        best_by_thread.insert(
            thread_id.clone(),
            RankedHit {
                thread_id,
                project_id,
                thread_title,
                item_id: None,
                snippet,
                updated_at,
                display_tier: hit.tier,
                display_quality: hit.quality,
                display_created_at: String::new(),
                display_ordinal: 0,
                rank_tier: hit.tier,
                rank_quality: hit.quality,
                hit_count: 1,
                has_user_hit: false,
            },
        );
    }

    Ok(())
}

fn push_prefilter_sql(
    sql: &mut String,
    params: &mut Vec<Value>,
    col_expr: &str,
    prepared: &PreparedQuery,
) {
    if prepared.all_have_ascii_folded {
        let mut checks = Vec::with_capacity(prepared.tokens.len());
        // Bound SQL expression depth. Rust still checks every token.
        for token in prepared.tokens.iter().take(6) {
            if let Some(ascii_needle) = token.ascii_folded.as_deref() {
                params.push(Value::Text(ascii_needle.to_owned()));
                checks.push(format!("instr(lower({col_expr}), ?{}) > 0", params.len()));
            }
        }
        if !checks.is_empty() {
            sql.push_str(&format!(
                " AND ((length({col_expr}) = length(CAST({col_expr} AS BLOB)) AND {}) OR length({col_expr}) != length(CAST({col_expr} AS BLOB)))",
                checks.join(" AND ")
            ));
        }
    } else {
        // At least one token contains non-Latin Unicode characters that cannot match pure ASCII.
        sql.push_str(&format!(
            " AND length({col_expr}) != length(CAST({col_expr} AS BLOB))"
        ));
    }

    for &han in &prepared.han_prefilter_chars {
        params.push(Value::Text(han.to_string()));
        sql.push_str(&format!(" AND instr({col_expr}, ?{}) > 0", params.len()));
    }
}

fn is_human_user_message(
    item_type: &str,
    created_by: Option<&str>,
    creation_source: Option<&str>,
) -> bool {
    if item_type != "user_message" {
        return false;
    }
    let is_user = created_by.unwrap_or("user") == "user";
    let is_automated = matches!(created_by, Some("agent" | "system"))
        || matches!(creation_source, Some("server" | "provider"));
    is_user && !is_automated
}

fn prepare_query(raw: &str) -> Option<PreparedQuery> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (inner, exact_phrase) = unwrap_exact_query(trimmed);
    let inner = inner.trim();
    if inner.is_empty() {
        return None;
    }

    let mut tokens = Vec::new();
    let mut han_prefilter_chars = Vec::new();
    let mut all_have_ascii_folded = true;

    for part in inner.split_whitespace() {
        let mut folded = fold_query_token(part);
        if folded.is_empty() {
            // Preserve accent-only / mark-only queries rather than matching everything.
            folded = part.to_lowercase();
        }
        if folded.is_empty() {
            continue;
        }
        let first_char = folded.chars().next()?;
        let own_boundary = !is_alnum(first_char) && !is_symbol(first_char);
        let ascii_folded = if folded.is_ascii() {
            Some(folded.clone())
        } else {
            None
        };
        if ascii_folded.is_none() {
            all_have_ascii_folded = false;
        }
        for ch in folded.chars() {
            if is_prefilter_safe_han(ch)
                && han_prefilter_chars.len() < MAX_HAN_PREFILTER_CHARS
                && !han_prefilter_chars.contains(&ch)
            {
                han_prefilter_chars.push(ch);
            }
        }
        tokens.push(QueryToken {
            folded,
            own_boundary,
            ascii_folded,
        });
    }

    if tokens.is_empty() {
        return None;
    }

    let phrase_folded = tokens
        .iter()
        .map(|t| t.folded.as_str())
        .collect::<Vec<_>>()
        .join(" ");

    Some(PreparedQuery {
        exact_phrase,
        tokens,
        phrase_folded,
        all_have_ascii_folded,
        han_prefilter_chars,
    })
}

fn unwrap_exact_query(trimmed: &str) -> (&str, bool) {
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        let inner = &trimmed[1..trimmed.len() - 1];
        if !inner.trim().is_empty() {
            return (inner, true);
        }
    }
    (trimmed, false)
}

fn fold_query_token(token: &str) -> String {
    let mut out = String::with_capacity(token.len());
    for ch in token.chars() {
        if is_curly_apostrophe(ch) {
            out.push('\'');
            continue;
        }
        if is_combining_accent(ch) {
            continue;
        }
        for lower in ch.to_lowercase() {
            if is_combining_accent(lower) {
                continue;
            }
            out.push(fold_single_char(lower));
        }
    }
    out
}

fn is_exact_title_match(title: &str, phrase_folded: &str) -> bool {
    let mut normalized = String::new();
    let mut prev_space = true;
    for ch in title.chars() {
        if ch.is_whitespace() {
            if !prev_space {
                normalized.push(' ');
                prev_space = true;
            }
            continue;
        }
        if is_curly_apostrophe(ch) {
            normalized.push('\'');
            prev_space = false;
            continue;
        }
        if is_combining_accent(ch) {
            continue;
        }
        for lower in ch.to_lowercase() {
            if is_combining_accent(lower) {
                continue;
            }
            normalized.push(fold_single_char(lower));
            prev_space = false;
        }
    }
    if normalized.ends_with(' ') {
        normalized.pop();
    }
    normalized == phrase_folded
}

struct FoldedText {
    chars: Vec<char>,
    byte_starts: Vec<usize>,
    byte_ends: Vec<usize>,
    word_starts: Vec<bool>,
    word_ends: Vec<bool>,
}

impl FoldedText {
    fn from_str(text: &str) -> Self {
        let mut chars = Vec::with_capacity(text.len());
        let mut byte_starts = Vec::with_capacity(text.len());
        let mut byte_ends = Vec::with_capacity(text.len());
        let mut orig_meta: Vec<(bool, bool, bool, bool, bool)> = Vec::with_capacity(text.len());
        // (is_alnum, is_symbol, is_lower, is_upper, is_digit)

        for (byte_idx, raw_ch) in text.char_indices() {
            let end_idx = byte_idx + raw_ch.len_utf8();
            if is_combining_accent(raw_ch) {
                if let Some(last_end) = byte_ends.last_mut() {
                    *last_end = end_idx;
                }
                continue;
            }
            if is_curly_apostrophe(raw_ch) {
                chars.push('\'');
                byte_starts.push(byte_idx);
                byte_ends.push(end_idx);
                orig_meta.push((false, false, false, false, false));
                continue;
            }
            let alnum = is_alnum(raw_ch);
            let sym = is_symbol(raw_ch);
            let lower = raw_ch.is_lowercase();
            let upper = raw_ch.is_uppercase();
            let digit = raw_ch.is_numeric();
            let mut emitted_any = false;
            for lc in raw_ch.to_lowercase() {
                if is_combining_accent(lc) {
                    if let Some(last_end) = byte_ends.last_mut() {
                        *last_end = end_idx;
                    }
                    continue;
                }
                chars.push(fold_single_char(lc));
                byte_starts.push(byte_idx);
                byte_ends.push(end_idx);
                orig_meta.push((alnum, sym, lower, upper, digit));
                emitted_any = true;
            }
            if !emitted_any
                && let Some(last_end) = byte_ends.last_mut()
            {
                *last_end = end_idx;
            }
        }

        let len = chars.len();
        let mut word_starts = vec![false; len];
        let mut word_ends = vec![false; len];

        for i in 0..len {
            let (curr_alnum, curr_sym, _, curr_upper, curr_digit) = orig_meta[i];
            let curr_cjk = is_cjk_ideograph_or_kana(chars[i]);
            let prev_ch = if i > 0 { Some(chars[i - 1]) } else { None };
            let next_ch = if i + 1 < len {
                Some(chars[i + 1])
            } else {
                None
            };
            let prev_meta = if i > 0 { Some(orig_meta[i - 1]) } else { None };
            let next_meta = if i + 1 < len {
                Some(orig_meta[i + 1])
            } else {
                None
            };
            let after_apostrophe =
                prev_ch == Some('\'') && i >= 2 && orig_meta[i - 2].0;

            word_starts[i] = (curr_alnum || curr_sym)
                && !after_apostrophe
                && match prev_meta {
                    None => true,
                    Some((prev_alnum, _, prev_lower, prev_upper, prev_digit)) => {
                        !prev_alnum
                            || (prev_lower && curr_upper)
                            || (prev_upper
                                && curr_upper
                                && next_meta.is_some_and(|(_, _, next_lower, _, _)| next_lower))
                            || (prev_digit != curr_digit)
                            || curr_cjk
                    }
                };

            let before_apostrophe =
                next_ch == Some('\'') && i + 2 < len && orig_meta[i + 2].0;
            word_ends[i] = (curr_alnum || curr_sym)
                && !before_apostrophe
                && match next_meta {
                    None => true,
                    Some((next_alnum, _, _, next_upper, next_digit)) => {
                        let (_, _, curr_lower, _, _) = orig_meta[i];
                        let next_cjk = next_ch.is_some_and(is_cjk_ideograph_or_kana);
                        !next_alnum
                            || (curr_lower && next_upper)
                            || (curr_upper
                                && next_upper
                                && i + 2 < len
                                && orig_meta[i + 2].2)
                            || (curr_digit != next_digit)
                            || curr_cjk
                            || next_cjk
                    }
                };
        }

        Self {
            chars,
            byte_starts,
            byte_ends,
            word_starts,
            word_ends,
        }
    }
}

fn match_text(text: &str, prepared: &PreparedQuery) -> Option<TextMatch> {
    if text.is_empty() {
        return None;
    }
    if text.is_ascii() && prepared.all_have_ascii_folded {
        return match_ascii_text(text, prepared);
    }
    match_unicode_text(text, prepared)
}

fn match_ascii_text(text: &str, prepared: &PreparedQuery) -> Option<TextMatch> {
    let bytes = text.as_bytes();
    let lower: Vec<u8> = bytes.iter().map(|b| b.to_ascii_lowercase()).collect();
    let mut min_quality = QUALITY_WHOLE_WORD;
    let mut all_positions: Vec<Vec<(usize, usize)>> = Vec::with_capacity(prepared.tokens.len());

    for token in &prepared.tokens {
        let needle = token.folded.as_bytes();
        let needle_len = needle.len();
        if needle_len == 0 || needle_len > lower.len() {
            return None;
        }
        let mut best_q = 0u32;
        let mut positions = Vec::new();
        let mut word = HexWord::default();
        let mut pos = 0usize;
        while pos + needle_len <= lower.len() {
            if let Some(rel) = find_subslice(&lower[pos..], needle) {
                let start = pos + rel;
                let end = start + needle_len;
                pos = start + 1;
                if word.is_interior_hit(bytes, start, end) {
                    continue;
                }
                let q = if token.own_boundary || is_ascii_word_start(bytes, start) {
                    if is_ascii_word_end(bytes, end) {
                        QUALITY_WHOLE_WORD
                    } else {
                        QUALITY_PREFIX
                    }
                } else {
                    QUALITY_MID_WORD
                };
                if q > best_q {
                    best_q = q;
                    positions.clear();
                    positions.push((start, end));
                } else if q == best_q {
                    positions.push((start, end));
                }
            } else {
                break;
            }
        }
        if positions.is_empty() {
            return None;
        }
        min_quality = min_quality.min(best_q);
        all_positions.push(positions);
    }

    if prepared.tokens.len() > 1 {
        if let Some((p_start, p_end)) = find_ascii_phrase(bytes, &lower, prepared) {
            return Some(TextMatch {
                tier: TIER_PHRASE_OR_EXACT,
                quality: min_quality + BONUS_PHRASE,
                byte_start: p_start,
                byte_end: p_end,
            });
        }
        if prepared.exact_phrase {
            return None;
        }
        let (span_start, span_end, span_chars) = shortest_span_bytes(&all_positions, text);
        let quality = if span_chars <= MESSAGE_NEAR_SPAN_CHARS {
            min_quality + BONUS_NEAR
        } else {
            min_quality
        };
        let tier = if min_quality >= QUALITY_PREFIX {
            TIER_WORD_START
        } else {
            TIER_MID_WORD
        };
        return Some(TextMatch {
            tier,
            quality,
            byte_start: span_start,
            byte_end: span_end,
        });
    }

    if prepared.exact_phrase && min_quality < QUALITY_WHOLE_WORD {
        return None;
    }
    let &(byte_start, byte_end) = all_positions[0].first()?;
    let tier = if min_quality >= QUALITY_PREFIX {
        TIER_WORD_START
    } else {
        TIER_MID_WORD
    };
    Some(TextMatch {
        tier,
        quality: min_quality,
        byte_start,
        byte_end,
    })
}

fn find_ascii_phrase(
    orig: &[u8],
    lower: &[u8],
    prepared: &PreparedQuery,
) -> Option<(usize, usize)> {
    let first = prepared.tokens[0].folded.as_bytes();
    let first_own = prepared.tokens[0].own_boundary;
    let mut pos = 0usize;
    while pos + first.len() <= lower.len() {
        let rel = find_subslice(&lower[pos..], first)?;
        let start = pos + rel;
        pos = start + 1;
        if !first_own && !is_ascii_word_start(orig, start) {
            continue;
        }
        let mut cursor = start + first.len();
        let mut matched = true;
        for token in &prepared.tokens[1..] {
            let mut newline_count = 0usize;
            let ws_start = cursor;
            while cursor < lower.len() && lower[cursor].is_ascii_whitespace() {
                if lower[cursor] == b'\n' {
                    newline_count += 1;
                }
                cursor += 1;
            }
            if cursor == ws_start || newline_count >= 2 {
                matched = false;
                break;
            }
            let needle = token.folded.as_bytes();
            if cursor + needle.len() > lower.len()
                || &lower[cursor..cursor + needle.len()] != needle
            {
                matched = false;
                break;
            }
            cursor += needle.len();
        }
        if matched && is_ascii_word_end(orig, cursor) {
            return Some((start, cursor));
        }
    }
    None
}

fn match_unicode_text(text: &str, prepared: &PreparedQuery) -> Option<TextMatch> {
    let folded = FoldedText::from_str(text);
    let mut min_quality = QUALITY_WHOLE_WORD;
    let mut all_positions: Vec<Vec<(usize, usize)>> = Vec::with_capacity(prepared.tokens.len());

    for token in &prepared.tokens {
        let needle: Vec<char> = token.folded.chars().collect();
        let needle_len = needle.len();
        if needle_len == 0 || needle_len > folded.chars.len() {
            return None;
        }
        let mut best_q = 0u32;
        let mut positions = Vec::new();
        let mut word = HexWord::default();
        for start in 0..=(folded.chars.len() - needle_len) {
            if folded.chars[start..start + needle_len] != needle[..] {
                continue;
            }
            let end_idx = start + needle_len - 1;
            let byte_start = folded.byte_starts[start];
            let byte_end = folded.byte_ends[end_idx];
            if word.is_interior_hit(text.as_bytes(), byte_start, byte_end) {
                continue;
            }
            let q = if token.own_boundary || folded.word_starts[start] {
                if folded.word_ends[end_idx]
                    || !is_alnum(folded.chars[end_idx])
                {
                    QUALITY_WHOLE_WORD
                } else {
                    QUALITY_PREFIX
                }
            } else {
                QUALITY_MID_WORD
            };
            if q > best_q {
                best_q = q;
                positions.clear();
                positions.push((byte_start, byte_end));
            } else if q == best_q {
                positions.push((byte_start, byte_end));
            }
        }
        if positions.is_empty() {
            return None;
        }
        min_quality = min_quality.min(best_q);
        all_positions.push(positions);
    }

    if prepared.tokens.len() > 1 {
        if let Some((p_start, p_end)) = find_unicode_phrase(&folded, prepared) {
            return Some(TextMatch {
                tier: TIER_PHRASE_OR_EXACT,
                quality: min_quality + BONUS_PHRASE,
                byte_start: p_start,
                byte_end: p_end,
            });
        }
        if prepared.exact_phrase {
            return None;
        }
        let (span_start, span_end, span_chars) = shortest_span_bytes(&all_positions, text);
        let quality = if span_chars <= MESSAGE_NEAR_SPAN_CHARS {
            min_quality + BONUS_NEAR
        } else {
            min_quality
        };
        let tier = if min_quality >= QUALITY_PREFIX {
            TIER_WORD_START
        } else {
            TIER_MID_WORD
        };
        return Some(TextMatch {
            tier,
            quality,
            byte_start: span_start,
            byte_end: span_end,
        });
    }

    if prepared.exact_phrase && min_quality < QUALITY_WHOLE_WORD {
        return None;
    }
    let &(byte_start, byte_end) = all_positions[0].first()?;
    let tier = if min_quality >= QUALITY_PREFIX {
        TIER_WORD_START
    } else {
        TIER_MID_WORD
    };
    Some(TextMatch {
        tier,
        quality: min_quality,
        byte_start,
        byte_end,
    })
}

fn find_unicode_phrase(folded: &FoldedText, prepared: &PreparedQuery) -> Option<(usize, usize)> {
    let token_chars: Vec<Vec<char>> = prepared
        .tokens
        .iter()
        .map(|t| t.folded.chars().collect())
        .collect();
    let first = &token_chars[0];
    if first.is_empty() || first.len() > folded.chars.len() {
        return None;
    }
    let first_own = prepared.tokens[0].own_boundary;

    for start in 0..=(folded.chars.len() - first.len()) {
        if folded.chars[start..start + first.len()] != first[..] {
            continue;
        }
        if !first_own && !folded.word_starts[start] {
            continue;
        }
        let mut cursor = start + first.len();
        let mut matched = true;
        for token in &token_chars[1..] {
            let ws_start = cursor;
            let mut newline_count = 0usize;
            while cursor < folded.chars.len() && folded.chars[cursor].is_whitespace() {
                if folded.chars[cursor] == '\n' {
                    newline_count += 1;
                }
                cursor += 1;
            }
            if cursor == ws_start || newline_count >= 2 {
                matched = false;
                break;
            }
            if cursor + token.len() > folded.chars.len()
                || folded.chars[cursor..cursor + token.len()] != token[..]
            {
                matched = false;
                break;
            }
            cursor += token.len();
        }
        if matched {
            let end_idx = cursor - 1;
            if folded.word_ends[end_idx] || !is_alnum(folded.chars[end_idx]) {
                return Some((folded.byte_starts[start], folded.byte_ends[end_idx]));
            }
        }
    }
    None
}

fn shortest_span_bytes(positions: &[Vec<(usize, usize)>], text: &str) -> (usize, usize, usize) {
    let mut events: Vec<(usize, usize, usize)> = Vec::new(); // (start, end, token_idx)
    for (token_idx, list) in positions.iter().enumerate() {
        for &(start, end) in list {
            events.push((start, end, token_idx));
        }
    }
    events.sort_by_key(|&(start, end, _)| (start, end));

    let mut counts = vec![0usize; positions.len()];
    let mut covered = 0usize;
    let mut left = 0usize;
    let mut best = (events[0].0, events[0].1, usize::MAX);

    for right in 0..events.len() {
        let (_, r_end, r_tok) = events[right];
        counts[r_tok] += 1;
        if counts[r_tok] == 1 {
            covered += 1;
        }
        while covered == positions.len() {
            let (l_start, _, l_tok) = events[left];
            let span_len = r_end.saturating_sub(l_start);
            if span_len < best.2 {
                best = (l_start, r_end, span_len);
            }
            counts[l_tok] -= 1;
            if counts[l_tok] == 0 {
                covered -= 1;
            }
            left += 1;
        }
    }

    let safe_start = floor_char_boundary(text, best.0);
    let safe_end = ceil_char_boundary(text, best.1.max(safe_start));
    let span_chars = text[safe_start..safe_end].chars().count();
    (safe_start, safe_end, span_chars)
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn is_ascii_word_start(bytes: &[u8], idx: usize) -> bool {
    if idx >= bytes.len() {
        return false;
    }
    let curr = bytes[idx];
    if !curr.is_ascii_alphanumeric() {
        return false;
    }
    if idx == 0 {
        return true;
    }
    let prev = bytes[idx - 1];
    if prev == b'\'' && idx >= 2 && bytes[idx - 2].is_ascii_alphanumeric() {
        return false;
    }
    if !prev.is_ascii_alphanumeric() {
        return true;
    }
    (prev.is_ascii_lowercase() && curr.is_ascii_uppercase())
        || (prev.is_ascii_uppercase()
            && curr.is_ascii_uppercase()
            && bytes.get(idx + 1).is_some_and(u8::is_ascii_lowercase))
        || (prev.is_ascii_digit() != curr.is_ascii_digit())
}

fn is_ascii_word_end(bytes: &[u8], end: usize) -> bool {
    if end == 0 {
        return false;
    }
    if end >= bytes.len() {
        return true;
    }
    let prev = bytes[end - 1];
    let next = bytes[end];
    if !prev.is_ascii_alphanumeric() {
        return true;
    }
    if next == b'\'' && bytes.get(end + 1).is_some_and(u8::is_ascii_alphanumeric) {
        return false;
    }
    if !next.is_ascii_alphanumeric() {
        return true;
    }
    (prev.is_ascii_lowercase() && next.is_ascii_uppercase())
        || (prev.is_ascii_uppercase()
            && next.is_ascii_uppercase()
            && bytes.get(end + 1).is_some_and(u8::is_ascii_lowercase))
        || (prev.is_ascii_digit() != next.is_ascii_digit())
}

// Hits arrive in ascending order. Classify long words once per token,
// even when a single repeated character matches at every byte.
#[derive(Default)]
struct HexWord {
    start: usize,
    end: usize,
    is_hex_id: bool,
}

impl HexWord {
    fn is_interior_hit(&mut self, bytes: &[u8], start: usize, end: usize) -> bool {
        if start == 0 || !bytes[start - 1].is_ascii_alphanumeric() {
            return false;
        }
        if start >= self.end {
            self.start = start;
            while self.start > 0 && bytes[self.start - 1].is_ascii_alphanumeric() {
                self.start -= 1;
            }
            self.end = start;
            while self.end < bytes.len() && bytes[self.end].is_ascii_alphanumeric() {
                self.end += 1;
            }
            let word = &bytes[self.start..self.end];
            self.is_hex_id = word.len() >= 7
                && word.iter().all(u8::is_ascii_hexdigit)
                && word.iter().any(u8::is_ascii_digit);
        }
        end <= self.end && self.is_hex_id
    }
}

pub(crate) fn extract_match_snippet(
    text: &str,
    match_byte_start: usize,
    match_byte_end: usize,
    max_chars: usize,
) -> String {
    if text.is_empty() || max_chars == 0 {
        return String::new();
    }
    let m_start = floor_char_boundary(text, match_byte_start.min(text.len()));
    let m_end = ceil_char_boundary(text, match_byte_end.max(m_start).min(text.len()));

    // Bound window around the match so huge messages do not allocate proportionally to length.
    let byte_pad = (max_chars.saturating_mul(8)).clamp(512, SNIPPET_WINDOW_MAX_BYTES);
    let mut raw_start = floor_char_boundary(text, m_start.saturating_sub(byte_pad));
    let mut raw_end = ceil_char_boundary(text, m_end.saturating_add(byte_pad).min(text.len()));

    // Expand window edges outward across grapheme extenders / ZWJ joins so slicing never splits a cluster.
    while raw_start > 0 {
        let Some(prev_ch) = text[..raw_start].chars().next_back() else {
            break;
        };
        let Some(curr_ch) = text[raw_start..].chars().next() else {
            break;
        };
        if is_zwj(prev_ch) || is_grapheme_join_or_extend(curr_ch) || is_regional_indicator(curr_ch)
        {
            raw_start -= prev_ch.len_utf8();
        } else {
            break;
        }
    }
    while raw_end < text.len() {
        let Some(prev_ch) = text[..raw_end].chars().next_back() else {
            break;
        };
        let Some(curr_ch) = text[raw_end..].chars().next() else {
            break;
        };
        if is_zwj(prev_ch) || is_grapheme_join_or_extend(curr_ch) || is_regional_indicator(curr_ch)
        {
            raw_end += curr_ch.len_utf8();
        } else {
            break;
        }
    }

    let prefix_has_content = text[..raw_start].chars().any(|c| !c.is_whitespace());
    let suffix_has_content = text[raw_end..].chars().any(|c| !c.is_whitespace());

    let slice = &text[raw_start..raw_end];
    let rel_m_start = m_start.saturating_sub(raw_start);
    let rel_m_end = m_end.saturating_sub(raw_start);

    // Collapse whitespace while tracking the match character range.
    let mut collapsed = String::with_capacity(slice.len().min(max_chars * 8));
    let mut collapsed_chars: Vec<char> = Vec::new();
    let mut prev_space = true;
    let mut match_char_start: Option<usize> = None;
    let mut match_char_end: Option<usize> = None;

    for (rel_idx, ch) in slice.char_indices() {
        if match_char_start.is_none() && rel_idx >= rel_m_start {
            match_char_start = Some(collapsed_chars.len());
        }
        if match_char_end.is_none() && rel_idx >= rel_m_end {
            match_char_end = Some(collapsed_chars.len());
        }
        if ch.is_whitespace() {
            if !prev_space {
                collapsed.push(' ');
                collapsed_chars.push(' ');
                prev_space = true;
            }
        } else {
            collapsed.push(ch);
            collapsed_chars.push(ch);
            prev_space = false;
        }
    }
    if collapsed_chars.last() == Some(&' ') {
        collapsed.pop();
        collapsed_chars.pop();
    }
    let total_chars = collapsed_chars.len();
    if total_chars == 0 {
        return String::new();
    }

    if !prefix_has_content && !suffix_has_content && total_chars <= max_chars {
        return collapsed;
    }

    let m_char_start = match_char_start.unwrap_or(0).min(total_chars.saturating_sub(1));
    let m_char_end = match_char_end
        .unwrap_or(total_chars)
        .max(m_char_start + 1)
        .min(total_chars);

    let clusters = grapheme_cluster_ranges(&collapsed_chars);
    let match_c_start = clusters
        .iter()
        .position(|r| r.end > m_char_start)
        .unwrap_or(0);
    let match_c_end = clusters
        .iter()
        .position(|r| r.start >= m_char_end)
        .unwrap_or(clusters.len())
        .max(match_c_start + 1);

    // Anchor shortly before the match so single-line result rows keep it visible.
    let target_start_char = m_char_start.saturating_sub(SNIPPET_LEAD_CHARS);
    let mut win_c_start = clusters
        .iter()
        .position(|r| r.start >= target_start_char)
        .unwrap_or(match_c_start)
        .min(match_c_start);

    // Snap forward past the first whitespace cluster between lead start and match.
    if (prefix_has_content || win_c_start > 0) && win_c_start < match_c_start {
        if let Some(ws_offset) = (win_c_start..match_c_start).find(|&idx| {
            let r = &clusters[idx];
            r.end - r.start == 1 && collapsed_chars[r.start] == ' '
        }) {
            let after_ws = ws_offset + 1;
            if after_ws <= match_c_start {
                win_c_start = after_ws;
            }
        }
    }

    // Advance window end up to `max_chars` without splitting a grapheme cluster.
    let start_char = clusters[win_c_start].start;
    let mut win_c_end = win_c_start;
    while win_c_end < clusters.len() {
        let next_len = clusters[win_c_end].end - start_char;
        if next_len > max_chars && win_c_end > win_c_start {
            break;
        }
        win_c_end += 1;
        if next_len >= max_chars {
            break;
        }
    }

    // If match ends past the window and match fits, keep the match start pinned.
    if win_c_end < match_c_end {
        let match_char_len = clusters[match_c_end - 1].end - clusters[match_c_start].start;
        if match_char_len <= max_chars {
            win_c_start = match_c_start;
            let new_start_char = clusters[win_c_start].start;
            win_c_end = win_c_start;
            while win_c_end < clusters.len() {
                let next_len = clusters[win_c_end].end - new_start_char;
                if next_len > max_chars && win_c_end > win_c_start {
                    break;
                }
                win_c_end += 1;
                if next_len >= max_chars {
                    break;
                }
            }
        }
    }

    // If we hit the tail of the message with unused budget, pull start backward to fill context.
    if !suffix_has_content && win_c_end == clusters.len() && win_c_start > 0 {
        let end_char = clusters[win_c_end - 1].end;
        while win_c_start > 0 {
            let candidate_start = clusters[win_c_start - 1].start;
            if end_char - candidate_start > max_chars {
                break;
            }
            win_c_start -= 1;
        }
    }

    // Trim any leading/trailing space cluster introduced by snapping.
    while win_c_start < win_c_end {
        let r = &clusters[win_c_start];
        if r.end - r.start == 1 && collapsed_chars[r.start] == ' ' {
            win_c_start += 1;
        } else {
            break;
        }
    }
    while win_c_end > win_c_start {
        let r = &clusters[win_c_end - 1];
        if r.end - r.start == 1 && collapsed_chars[r.start] == ' ' {
            win_c_end -= 1;
        } else {
            break;
        }
    }

    let leading_cut = prefix_has_content || win_c_start > 0;
    let trailing_cut = suffix_has_content || win_c_end < clusters.len();

    let body_start = clusters[win_c_start].start;
    let body_end = clusters[win_c_end - 1].end;

    let mut out = String::with_capacity((body_end - body_start) + 6);
    if leading_cut {
        out.push('…');
    }
    for &ch in &collapsed_chars[body_start..body_end] {
        out.push(ch);
    }
    if trailing_cut {
        out.push('…');
    }
    out
}

fn grapheme_cluster_ranges(chars: &[char]) -> Vec<Range<usize>> {
    let mut clusters = Vec::with_capacity(chars.len());
    let mut i = 0usize;
    while i < chars.len() {
        let start = i;
        let ch = chars[i];
        i += 1;

        if is_regional_indicator(ch)
            && i < chars.len()
            && is_regional_indicator(chars[i])
        {
            i += 1;
        }

        loop {
            if i < chars.len() && is_zwj(chars[i]) {
                i += 1;
                if i < chars.len() {
                    let joined = chars[i];
                    i += 1;
                    if is_regional_indicator(joined)
                        && i < chars.len()
                        && is_regional_indicator(chars[i])
                    {
                        i += 1;
                    }
                    continue;
                }
            }
            if i < chars.len() && is_grapheme_extend(chars[i]) {
                i += 1;
                continue;
            }
            break;
        }

        clusters.push(start..i);
    }
    clusters
}

fn floor_char_boundary(text: &str, mut idx: usize) -> usize {
    idx = idx.min(text.len());
    while idx > 0 && !text.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn ceil_char_boundary(text: &str, mut idx: usize) -> usize {
    idx = idx.min(text.len());
    while idx < text.len() && !text.is_char_boundary(idx) {
        idx += 1;
    }
    idx
}

fn is_curly_apostrophe(ch: char) -> bool {
    matches!(ch, '\u{2018}' | '\u{2019}')
}

fn is_zwj(ch: char) -> bool {
    ch == '\u{200D}'
}

fn is_regional_indicator(ch: char) -> bool {
    matches!(ch, '\u{1F1E6}'..='\u{1F1FF}')
}

fn is_grapheme_join_or_extend(ch: char) -> bool {
    is_zwj(ch) || is_grapheme_extend(ch)
}

fn is_grapheme_extend(ch: char) -> bool {
    is_combining_accent(ch)
        || matches!(
            ch,
            '\u{0483}'..='\u{0489}'
                | '\u{0591}'..='\u{05BD}'
                | '\u{05BF}'
                | '\u{05C1}'..='\u{05C2}'
                | '\u{05C4}'..='\u{05C5}'
                | '\u{05C7}'
                | '\u{0610}'..='\u{061A}'
                | '\u{064B}'..='\u{065F}'
                | '\u{0670}'
                | '\u{06D6}'..='\u{06DC}'
                | '\u{06DF}'..='\u{06E4}'
                | '\u{06E7}'..='\u{06E8}'
                | '\u{06EA}'..='\u{06ED}'
                | '\u{0900}'..='\u{0903}'
                | '\u{093A}'..='\u{094F}'
                | '\u{0951}'..='\u{0957}'
                | '\u{0962}'..='\u{0963}'
                | '\u{0E31}'
                | '\u{0E34}'..='\u{0E3A}'
                | '\u{0E47}'..='\u{0E4E}'
                | '\u{20D0}'..='\u{20FF}'
                | '\u{3099}'..='\u{309A}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{1F3FB}'..='\u{1F3FF}'
                | '\u{E0020}'..='\u{E007F}'
                | '\u{E0100}'..='\u{E01EF}'
        )
}

fn is_combining_accent(ch: char) -> bool {
    matches!(
        ch,
        '\u{0300}'..='\u{036F}'
            | '\u{1AB0}'..='\u{1AFF}'
            | '\u{1DC0}'..='\u{1DFF}'
            | '\u{FE20}'..='\u{FE2F}'
    )
}

fn is_alnum(ch: char) -> bool {
    ch.is_alphanumeric()
}

fn is_symbol(ch: char) -> bool {
    matches!(
        ch,
        '\u{2600}'..='\u{27BF}' | '\u{1F000}'..='\u{1FAFF}'
    )
}

fn is_cjk_ideograph_or_kana(ch: char) -> bool {
    matches!(
        ch,
        '\u{3040}'..='\u{30FF}'
            | '\u{3400}'..='\u{4DBF}'
            | '\u{4E00}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
    )
}

fn is_prefilter_safe_han(ch: char) -> bool {
    matches!(ch, '\u{3400}'..='\u{4DBF}' | '\u{4E00}'..='\u{9FFF}')
}

fn fold_single_char(ch: char) -> char {
    match ch {
        // Greek final sigma and monotonic/tonos vowel accents fold to base letters.
        '\u{03C2}' => '\u{03C3}',
        'ά' | 'ὰ' | 'ᾶ' => 'α',
        'έ' | 'ὲ' => 'ε',
        'ή' | 'ὴ' | 'ῆ' => 'η',
        'ί' | 'ὶ' | 'ῖ' | 'ϊ' | 'ΐ' => 'ι',
        'ό' | 'ὸ' => 'ο',
        'ύ' | 'ὺ' | 'ῦ' | 'ϋ' | 'ΰ' => 'υ',
        'ώ' | 'ὼ' | 'ῶ' => 'ω',
        // Latin-1 Supplement (lowercase after to_lowercase).
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' => 'a',
        'ç' => 'c',
        'è' | 'é' | 'ê' | 'ë' => 'e',
        'ì' | 'í' | 'î' | 'ï' => 'i',
        'ñ' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' => 'o',
        'ù' | 'ú' | 'û' | 'ü' => 'u',
        'ý' | 'ÿ' => 'y',
        // Latin Extended-A common lowercase forms.
        'ā' | 'ă' | 'ą' => 'a',
        'ć' | 'ĉ' | 'ċ' | 'č' => 'c',
        'ď' | 'đ' => 'd',
        'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
        'ĝ' | 'ğ' | 'ġ' | 'ģ' => 'g',
        'ĥ' | 'ħ' => 'h',
        'ĩ' | 'ī' | 'ĭ' | 'į' | 'ı' => 'i',
        'ĵ' => 'j',
        'ķ' => 'k',
        'ĺ' | 'ļ' | 'ľ' | 'ŀ' | 'ł' => 'l',
        'ń' | 'ņ' | 'ň' | 'ŉ' => 'n',
        'ō' | 'ŏ' | 'ő' => 'o',
        'ŕ' | 'ŗ' | 'ř' => 'r',
        'ś' | 'ŝ' | 'ş' | 'š' => 's',
        'ţ' | 'ť' | 'ŧ' => 't',
        'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' | 'ų' => 'u',
        'ŵ' => 'w',
        'ŷ' => 'y',
        'ź' | 'ż' | 'ž' => 'z',
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Database;
    use cgear_contracts::{
        Actor, CreationSource, InteractionMode, IsoDateTime, ModelSelection, ProjectShell,
        ProviderInstanceId, RuntimeMode, ThreadLineage, ThreadShell, ThreadStatus, TurnItem,
    };

    #[test]
    fn repeated_interior_hex_hits_do_not_hide_the_next_word() {
        let text = format!("1{} a", "a".repeat(100_000));
        let hit = match_text(&text, &prepare_query("a").unwrap()).unwrap();
        assert_eq!(hit.byte_start, text.len() - 1);
    }

    fn seed_project_and_threads(db: &mut Database, count: usize) {
        db.transaction(|tx| {
            crate::ProjectionStore::upsert_project(
                tx,
                &ProjectShell {
                    id: ProjectId::new("p1"),
                    title: "P1".to_owned(),
                    workspace_root: "/tmp/p1".to_owned(),
                    project_kind: cgear_contracts::ProjectKind::User,
                    default_model_selection: None,
                    created_at: IsoDateTime::new("2026-01-01T00:00:00Z"),
                    updated_at: IsoDateTime::new("2026-01-01T00:00:00Z"),
                    archived_at: None,
                },
            )?;
            for i in 1..=count {
                let tid = format!("t_{i:02}");
                let ts = format!("2026-01-{i:02}T00:00:00Z");
                crate::ProjectionStore::upsert_thread(
                    tx,
                    &ThreadShell {
                        id: ThreadId::new(&tid),
                        project_id: Some(ProjectId::new("p1")),
                        title: format!("budgettitle {i}"),
                        created_by: Actor::User,
                        creation_source: CreationSource::Client,
                        provider_instance_id: ProviderInstanceId::new("pi"),
                        model_selection: ModelSelection {
                            instance_id: ProviderInstanceId::new("pi"),
                            model: "m".to_owned(),
                            options: Vec::new(),
                        },
                        runtime_mode: RuntimeMode::ApprovalRequired,
                        interaction_mode: InteractionMode::Default,
                        lineage: ThreadLineage::root(ThreadId::new(&tid)),
                        forked_from_thread_id: None,
                        forked_from_run_id: None,
                        status: ThreadStatus::Idle,
                        active_activity: None,
                        active_run_id: None,
                        latest_run_id: None,
                        active_provider_thread_id: None,
                        pending_request_count: 0,
                        item_count: 0,
                        last_error: None,
                        latest_message_preview: None,
                        created_at: IsoDateTime::new(&ts),
                        updated_at: IsoDateTime::new(&ts),
                        archived_at: None,
                        pinned_at: None,
                        settled_override: None,
                        settled_at: None,
                        unsettled_at: None,
                        snoozed_until: None,
                        last_visited_at: None,
                        last_activity_at: None,
                        unread_override: false,
                        tags: Vec::new(),
                        group: None,
                        workspace: None,
                        link_origin: None,
                        handoff: None,
                        goal: None,
                        side_chat: false,
                        queue_held: false,
                        limit_recovery: None,
                        issues: Vec::new(),
                        pull_requests: Vec::new(),
                        session_epoch: 1,
                        attached_topic_id: None,
                        context_policy: cgear_contracts::ThreadContextPolicy::Normal,
                    },
                )?;
                crate::ProjectionStore::upsert_turn_item(
                    tx,
                    &TurnItem::AssistantMessage {
                        id: TurnItemId::new(format!("m_{i:02}")),
                        thread_id: ThreadId::new(&tid),
                        run_id: None,
                        text: format!("budgetmsg {i}"),
                        streaming: false,
                        created_at: IsoDateTime::new(&ts),
                        updated_at: IsoDateTime::new(&ts),
                    },
                )?;
            }
            Ok::<_, anyhow::Error>(())
        })
        .expect("seed");
    }

    #[test]
    fn search_budget_caps_message_and_title_scans() {
        let mut db = Database::open_in_memory().expect("db");
        seed_project_and_threads(&mut db, 6);

        let limited_msg = search_threads_with_budget(
            db.connection(),
            "budgetmsg",
            None,
            30,
            SearchBudget {
                max_message_scan_rows: 2,
                max_message_match_candidates: 10,
                max_title_scan_rows: 10,
                snippet_max_chars: 140,
            },
        )
        .expect("limited msg");
        assert_eq!(limited_msg.hits.len(), 2);
        let ids: Vec<&str> = limited_msg
            .hits
            .iter()
            .map(|h| h.thread_id.as_str())
            .collect();
        assert_eq!(ids, vec!["t_06", "t_05"]);

        let limited_candidates = search_threads_with_budget(
            db.connection(),
            "budgetmsg",
            None,
            30,
            SearchBudget {
                max_message_scan_rows: 10,
                max_message_match_candidates: 1,
                max_title_scan_rows: 10,
                snippet_max_chars: 140,
            },
        )
        .expect("limited candidates");
        assert_eq!(limited_candidates.hits.len(), 1);
        assert_eq!(limited_candidates.hits[0].thread_id.as_str(), "t_06");

        let limited_title = search_threads_with_budget(
            db.connection(),
            "budgettitle",
            None,
            30,
            SearchBudget {
                max_message_scan_rows: 0,
                max_message_match_candidates: 0,
                max_title_scan_rows: 2,
                snippet_max_chars: 140,
            },
        )
        .expect("limited title");
        assert_eq!(limited_title.hits.len(), 2);
        assert_eq!(limited_title.hits[0].thread_id.as_str(), "t_06");
        assert_eq!(limited_title.hits[1].thread_id.as_str(), "t_05");
    }

    #[test]
    fn grapheme_clusters_preserve_combining_marks_zwj_and_flags() {
        let s = "e\u{0301}👩🏽\u{200d}💻🇺🇸🇯🇵⚠️";
        let chars: Vec<char> = s.chars().collect();
        let clusters = grapheme_cluster_ranges(&chars);
        let parts: Vec<String> = clusters
            .into_iter()
            .map(|r| chars[r].iter().collect())
            .collect();
        assert_eq!(parts, vec!["e\u{0301}", "👩🏽\u{200d}💻", "🇺🇸", "🇯🇵", "⚠️"]);
    }
}
