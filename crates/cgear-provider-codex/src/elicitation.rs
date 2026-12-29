//! Codex `mcpServer/elicitation/request` parsing, validation, redaction, and response mapping.
//!
//! Mirrors upstream T3 Code `apps/server/src/provider/CodexMcpElicitation.ts`
//! (`739704f19f2800bba80974f4b0fb28f8ecee43d6`) while adapting strictly to c-gear's existing
//! `RuntimeRequestKind::{Permission, UserInput}` and `UserInputQuestion` contracts without
//! auto-approval or persistence of sensitive fields.

use std::collections::{BTreeMap, HashSet};

use cgear_contracts::adapter::ProviderRespondRequestInput;
use cgear_contracts::orchestration::{
    ApprovalDecision, RuntimeRequestKind, UserInputOption, UserInputQuestion,
};
use serde_json::{Map, Value, json};

/// Describes an MCP elicitation approval option (mirrors upstream `ProviderApprovalOption`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpApprovalOption {
    pub decision: ApprovalDecision,
    pub label: String,
}

/// High-level description derived from an MCP elicitation request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpElicitationDescription {
    pub app_name: String,
    pub options: Vec<McpApprovalOption>,
}

/// Reason an MCP elicitation request was rejected with `{ "action": "cancel" }`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpElicitationRejection {
    pub code: &'static str,
    /// Safe, non-sensitive diagnostic summary (never contains raw values, defaults, or message text).
    pub reason: String,
}

impl McpElicitationRejection {
    fn new(code: &'static str, reason: impl Into<String>) -> Self {
        Self {
            code,
            reason: reason.into(),
        }
    }
}

/// Validated, redacted conversion of an incoming `mcpServer/elicitation/request`.
#[derive(Debug, Clone)]
pub struct PreparedMcpElicitation {
    pub kind: RuntimeRequestKind,
    pub prompt: Option<String>,
    pub reason: Option<String>,
    pub tool_name: Option<String>,
    pub sanitized_input: Value,
    pub questions: Vec<UserInputQuestion>,
    pub question_ids: Vec<String>,
    pub pending: PendingMcpElicitation,
}

/// Non-sensitive state retained in-memory while awaiting the user's response.
#[derive(Debug, Clone)]
pub struct PendingMcpElicitation {
    mode: String,
    kind: McpElicitationFormKind,
}

#[derive(Debug, Clone)]
enum McpElicitationFormKind {
    Approval {
        allowed_decisions: Vec<ApprovalDecision>,
        fields: Vec<ApprovalFieldSpec>,
        required: HashSet<String>,
    },
    Questions {
        fields: Vec<QuestionFieldSpec>,
    },
}

#[derive(Debug, Clone)]
struct OptionSpec {
    value: String,
    label: Option<String>,
}

#[derive(Debug, Clone)]
enum ApprovalFieldSpec {
    ChoiceEnum {
        key: String,
        options: Vec<OptionSpec>,
        default: Option<Value>,
    },
    PersistenceBool {
        key: String,
    },
    DefaultOnly {
        key: String,
        default: Value,
    },
}

#[derive(Debug, Clone)]
enum QuestionFieldKind {
    SingleSelect {
        allowed: HashSet<String>,
    },
    MultiSelect {
        allowed: HashSet<String>,
        min_items: Option<usize>,
        max_items: Option<usize>,
    },
    Boolean,
    PlainString,
}

#[derive(Debug, Clone)]
struct QuestionFieldSpec {
    key: String,
    required: bool,
    default: Option<Value>,
    kind: QuestionFieldKind,
}

const SESSION_SCOPE_WORDS: &[&str] = &[
    "current", "during", "entire", "for", "in", "only", "session", "the", "this", "whole",
];

const ALWAYS_SCOPE_WORDS: &[&str] = &[
    "all",
    "always",
    "every",
    "for",
    "forever",
    "future",
    "in",
    "permanent",
    "permanently",
    "persistent",
    "persistently",
    "project",
    "the",
    "this",
    "time",
    "times",
    "workspace",
];

const APPROVING_CHOICE_WORDS: &[&str] = &[
    "accept",
    "accepted",
    "allow",
    "allowed",
    "approve",
    "approved",
    "enable",
    "enabled",
    "grant",
    "granted",
    "ok",
    "permit",
    "permitted",
    "persist",
    "remember",
    "trust",
    "trusted",
    "unblock",
    "unblocked",
    "yes",
];

const NEGATED_CHOICE_WORDS: &[&str] = &[
    "ban",
    "banned",
    "block",
    "blocked",
    "cancel",
    "canceled",
    "cancelled",
    "cannot",
    "cant",
    "decline",
    "declined",
    "deny",
    "denied",
    "disable",
    "disabled",
    "disallow",
    "disallowed",
    "dismiss",
    "dismissed",
    "dont",
    "forbid",
    "forbidden",
    "never",
    "no",
    "not",
    "prevent",
    "prevented",
    "prohibit",
    "prohibited",
    "refuse",
    "refused",
    "reject",
    "rejected",
    "revoke",
    "revoked",
    "skip",
    "skipped",
    "stop",
    "wont",
];

const SENSITIVE_SINGLE_WORDS: &[&str] = &[
    "apikey",
    "auth",
    "authorization",
    "bearer",
    "cert",
    "certificate",
    "cookie",
    "cookies",
    "credential",
    "credentials",
    "cvc",
    "cvv",
    "jwt",
    "mfa",
    "oauth",
    "otp",
    "passcode",
    "passphrase",
    "passwd",
    "password",
    "pem",
    "pin",
    "pwd",
    "secret",
    "secrets",
    "ssn",
    "token",
    "tokens",
    "totp",
];

const SENSITIVE_WORD_PAIRS: &[(&str, &str)] = &[
    ("access", "key"),
    ("api", "key"),
    ("card", "number"),
    ("client", "secret"),
    ("credit", "card"),
    ("encryption", "key"),
    ("private", "key"),
    ("refresh", "key"),
    ("secret", "key"),
    ("session", "cookie"),
    ("session", "id"),
    ("session", "key"),
    ("session", "secret"),
    ("session", "token"),
    ("signing", "key"),
    ("webhook", "secret"),
];

const UNSUPPORTED_TOP_LEVEL_KEYS: &[&str] = &[
    "allOf",
    "anyOf",
    "oneOf",
    "not",
    "if",
    "then",
    "else",
    "patternProperties",
    "dependentRequired",
    "dependentSchemas",
    "$defs",
    "definitions",
];

const UNSUPPORTED_FIELD_KEYS: &[&str] = &[
    "allOf",
    "anyOf",
    "not",
    "if",
    "then",
    "else",
    "pattern",
    "const",
    "multipleOf",
    "contentEncoding",
    "contentMediaType",
    "properties",
    "prefixItems",
    "contains",
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
];

fn split_words(value: &str) -> Vec<String> {
    let mut normalized = String::with_capacity(value.len());
    let chars: Vec<char> = value.chars().collect();
    for i in 0..chars.len() {
        let ch = chars[i];
        if ch == '\'' || ch == '\u{2019}' {
            continue;
        }
        if i > 0 && chars[i - 1].is_ascii_lowercase() && ch.is_ascii_uppercase() {
            normalized.push(' ');
        }
        normalized.push(ch.to_ascii_lowercase());
    }
    normalized
        .split(|c: char| !c.is_ascii_alphabetic())
        .filter(|w| !w.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

fn contains_sensitive_term(text: &str) -> bool {
    let words = split_words(text);
    if words
        .iter()
        .any(|w| SENSITIVE_SINGLE_WORDS.contains(&w.as_str()))
    {
        return true;
    }
    for pair in words.windows(2) {
        if SENSITIVE_WORD_PAIRS.contains(&(pair[0].as_str(), pair[1].as_str())) {
            return true;
        }
    }
    false
}

fn is_sensitive_field(key: &str, field: &Map<String, Value>) -> bool {
    if field.get("writeOnly").and_then(Value::as_bool) == Some(true)
        || field.get("sensitive").and_then(Value::as_bool) == Some(true)
        || field.get("x-sensitive").and_then(Value::as_bool) == Some(true)
        || field.get("x-secret").and_then(Value::as_bool) == Some(true)
    {
        return true;
    }
    if let Some(format) = field.get("format").and_then(Value::as_str)
        && format.eq_ignore_ascii_case("password")
    {
        return true;
    }
    if contains_sensitive_term(key) {
        return true;
    }
    if let Some(title) = field.get("title").and_then(Value::as_str)
        && contains_sensitive_term(title)
    {
        return true;
    }
    if let Some(desc) = field.get("description").and_then(Value::as_str)
        && contains_sensitive_term(desc)
    {
        return true;
    }
    false
}

fn mcp_elicitation_persistence_decision(value: &str) -> Option<ApprovalDecision> {
    let normalized = value.to_ascii_lowercase();
    if normalized.contains("session") {
        return Some(ApprovalDecision::AcceptForSession);
    }
    if normalized.contains("always")
        || normalized.contains("permanent")
        || normalized.contains("forever")
        || normalized.contains("persistent")
    {
        return Some(ApprovalDecision::AcceptAlways);
    }
    None
}

fn is_approving_persistence_choice(value: &str, expected: ApprovalDecision) -> bool {
    if mcp_elicitation_persistence_decision(value) != Some(expected) {
        return false;
    }
    let words = split_words(value);
    if words.is_empty()
        || words
            .iter()
            .any(|w| NEGATED_CHOICE_WORDS.contains(&w.as_str()))
    {
        return false;
    }
    let scope_words = match expected {
        ApprovalDecision::AcceptForSession => SESSION_SCOPE_WORDS,
        ApprovalDecision::AcceptAlways => ALWAYS_SCOPE_WORDS,
        _ => return false,
    };
    words.iter().all(|w| scope_words.contains(&w.as_str()))
        || words
            .iter()
            .any(|w| APPROVING_CHOICE_WORDS.contains(&w.as_str()))
}

/// Returns `true` when the request's form schema offers an approving session-scoped choice.
pub fn mcp_elicitation_offers_session_approval(params: &Value) -> bool {
    let Some(props) = form_properties(params) else {
        return false;
    };
    props.values().any(|field| {
        field
            .as_object()
            .and_then(|obj| parse_field_options(obj).ok().flatten())
            .is_some_and(|options| {
                options.iter().any(|opt| {
                    is_approving_persistence_choice(&opt.value, ApprovalDecision::AcceptForSession)
                })
            })
    })
}

fn is_once_approval_value(value: &str) -> bool {
    if mcp_elicitation_persistence_decision(value).is_some() {
        return false;
    }
    let trimmed = value.trim().to_ascii_lowercase();
    let rest = if let Some(r) = trimmed.strip_prefix("once") {
        r
    } else if let Some(r) = trimmed.strip_prefix("accept") {
        r
    } else if let Some(r) = trimmed.strip_prefix("approve") {
        r
    } else if let Some(r) = trimmed.strip_prefix("allow") {
        r
    } else {
        return false;
    };
    if rest.is_empty() {
        return true;
    }
    let after_sep = rest.trim_start_matches(|c: char| c == '_' || c == '-' || c.is_whitespace());
    if let Some(tail) = after_sep.strip_prefix("once") {
        if tail.is_empty() {
            return true;
        }
        let tail_sep = tail.trim_start_matches(|c: char| c == '_' || c == '-' || c.is_whitespace());
        return tail_sep == "only";
    }
    if let Some(tail) = after_sep.strip_prefix("this") {
        let tail_sep = tail.trim_start_matches(|c: char| c == '_' || c == '-' || c.is_whitespace());
        return tail_sep == "time";
    }
    false
}

fn is_non_approving_decision_value(value: &str) -> bool {
    let words = split_words(value);
    if words.is_empty() {
        return false;
    }
    matches!(
        words.first().map(String::as_str),
        Some("decline" | "deny" | "cancel" | "reject" | "refuse" | "no" | "skip")
    ) && mcp_elicitation_persistence_decision(value).is_none()
}

fn is_persistence_field(key: &str, field: &Map<String, Value>) -> bool {
    mcp_elicitation_persistence_decision(key).is_some()
        || key.eq_ignore_ascii_case("persist")
        || field
            .get("title")
            .and_then(Value::as_str)
            .is_some_and(|t| mcp_elicitation_persistence_decision(t).is_some())
        || field
            .get("description")
            .and_then(Value::as_str)
            .is_some_and(|d| mcp_elicitation_persistence_decision(d).is_some())
}

fn is_supported_form_mode(mode: &str) -> bool {
    matches!(mode, "form" | "openai/form" | "openaiForm")
}

fn is_valid_mcp_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn extract_allow_chatgpt_app_name(message: &str) -> Option<String> {
    let trimmed = message.trim();
    let prefix = "allow chatgpt to use ";
    if trimmed.len() <= prefix.len() + 1 {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with(prefix) || !trimmed.ends_with('?') {
        return None;
    }
    let inner = trimmed[prefix.len()..trimmed.len() - 1].trim();
    if inner.is_empty() {
        None
    } else {
        Some(inner.to_owned())
    }
}

fn non_empty_str(val: Option<&Value>) -> Option<&str> {
    val.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn form_properties(params: &Value) -> Option<&Map<String, Value>> {
    let mode = params.get("mode").and_then(Value::as_str)?;
    if mode == "url" {
        return None;
    }
    params
        .get("requestedSchema")
        .and_then(Value::as_object)
        .and_then(|s| s.get("properties"))
        .and_then(Value::as_object)
}

fn form_required(params: &Value) -> Vec<String> {
    params
        .get("requestedSchema")
        .and_then(Value::as_object)
        .and_then(|s| s.get("required"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_option_objects(arr: &[Value], field_key: &str) -> Result<Vec<OptionSpec>, McpElicitationRejection> {
    if arr.is_empty() {
        return Err(McpElicitationRejection::new(
            "unsupported_field",
            format!("field `{field_key}` has an empty option list"),
        ));
    }
    let mut seen = HashSet::new();
    let mut options = Vec::with_capacity(arr.len());
    for entry in arr {
        let obj = entry.as_object().ok_or_else(|| {
            McpElicitationRejection::new(
                "unsupported_field",
                format!("field `{field_key}` contains a non-object option entry"),
            )
        })?;
        let value = obj
            .get("const")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{field_key}` contains an option without a string const value"),
                )
            })?
            .to_owned();
        if !seen.insert(value.clone()) {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                format!("field `{field_key}` contains duplicate option values"),
            ));
        }
        let label = match obj.get("title") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{field_key}` contains a non-string option title"),
                ));
            }
        };
        options.push(OptionSpec { value, label });
    }
    Ok(options)
}

fn parse_field_options(field: &Map<String, Value>) -> Result<Option<Vec<OptionSpec>>, McpElicitationRejection> {
    let has_one_of = field.get("oneOf").is_some_and(|v| !v.is_null());
    let has_enum = field.get("enum").is_some_and(|v| !v.is_null());
    if has_one_of && has_enum {
        return Err(McpElicitationRejection::new(
            "unsupported_field",
            "field defines both `oneOf` and `enum`",
        ));
    }
    if has_one_of {
        let arr = field.get("oneOf").and_then(Value::as_array).ok_or_else(|| {
            McpElicitationRejection::new("unsupported_field", "`oneOf` must be an array")
        })?;
        return parse_option_objects(arr, "oneOf").map(Some);
    }
    if has_enum {
        let arr = field.get("enum").and_then(Value::as_array).ok_or_else(|| {
            McpElicitationRejection::new("unsupported_field", "`enum` must be an array")
        })?;
        if arr.is_empty() {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                "`enum` option list cannot be empty",
            ));
        }
        let enum_names = match field.get("enumNames") {
            None | Some(Value::Null) => None,
            Some(Value::Array(names)) => {
                if names.len() != arr.len() {
                    return Err(McpElicitationRejection::new(
                        "unsupported_field",
                        "`enumNames` length must match `enum` length",
                    ));
                }
                let mut parsed = Vec::with_capacity(names.len());
                for name in names {
                    let s = name.as_str().ok_or_else(|| {
                        McpElicitationRejection::new(
                            "unsupported_field",
                            "`enumNames` entries must be strings",
                        )
                    })?;
                    parsed.push(s.to_owned());
                }
                Some(parsed)
            }
            Some(_) => {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    "`enumNames` must be an array of strings",
                ));
            }
        };
        let mut seen = HashSet::new();
        let mut options = Vec::with_capacity(arr.len());
        for (idx, val) in arr.iter().enumerate() {
            let value = val
                .as_str()
                .ok_or_else(|| {
                    McpElicitationRejection::new(
                        "unsupported_field",
                        "`enum` entries must be strings",
                    )
                })?
                .to_owned();
            if !seen.insert(value.clone()) {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    "`enum` contains duplicate values",
                ));
            }
            let label = enum_names.as_ref().map(|names| names[idx].clone());
            options.push(OptionSpec { value, label });
        }
        return Ok(Some(options));
    }
    if field.get("enumNames").is_some_and(|v| !v.is_null()) {
        return Err(McpElicitationRejection::new(
            "unsupported_field",
            "`enumNames` provided without `enum`",
        ));
    }
    Ok(None)
}

fn parse_multi_select_items(
    field_key: &str,
    field: &Map<String, Value>,
) -> Result<Vec<OptionSpec>, McpElicitationRejection> {
    if field.get("uniqueItems").and_then(Value::as_bool) == Some(false) {
        return Err(McpElicitationRejection::new(
            "unsupported_field",
            format!("field `{field_key}` sets `uniqueItems: false` which cannot be represented"),
        ));
    }
    let items = field
        .get("items")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            McpElicitationRejection::new(
                "unsupported_field",
                format!("array field `{field_key}` must define an `items` object schema"),
            )
        })?;
    let has_any_of = items.get("anyOf").is_some_and(|v| !v.is_null());
    let has_enum = items.get("enum").is_some_and(|v| !v.is_null());
    if has_any_of && has_enum {
        return Err(McpElicitationRejection::new(
            "unsupported_field",
            format!("array field `{field_key}` defines both `items.anyOf` and `items.enum`"),
        ));
    }
    if has_any_of {
        let arr = items.get("anyOf").and_then(Value::as_array).ok_or_else(|| {
            McpElicitationRejection::new(
                "unsupported_field",
                format!("array field `{field_key}` `items.anyOf` must be an array"),
            )
        })?;
        return parse_option_objects(arr, field_key);
    }
    if has_enum {
        if let Some(item_type) = items.get("type")
            && item_type.as_str() != Some("string")
        {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                format!("array field `{field_key}` `items.type` must be `string`"),
            ));
        }
        let arr = items.get("enum").and_then(Value::as_array).ok_or_else(|| {
            McpElicitationRejection::new(
                "unsupported_field",
                format!("array field `{field_key}` `items.enum` must be an array"),
            )
        })?;
        if arr.is_empty() {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                format!("array field `{field_key}` has an empty `items.enum` list"),
            ));
        }
        let mut seen = HashSet::new();
        let mut options = Vec::with_capacity(arr.len());
        for val in arr {
            let value = val
                .as_str()
                .ok_or_else(|| {
                    McpElicitationRejection::new(
                        "unsupported_field",
                        format!("array field `{field_key}` `items.enum` entries must be strings"),
                    )
                })?
                .to_owned();
            if !seen.insert(value.clone()) {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("array field `{field_key}` contains duplicate option values"),
                ));
            }
            options.push(OptionSpec { value, label: None });
        }
        return Ok(options);
    }
    Err(McpElicitationRejection::new(
        "unsupported_field",
        format!("array field `{field_key}` must use string enum `items`"),
    ))
}

/// Returns the tool name when an MCP elicitation matches Codex's persistable tool approval shape.
pub fn persistable_codex_mcp_tool(params: &Value) -> Option<String> {
    let mode = params.get("mode").and_then(Value::as_str)?;
    if mode == "url" {
        return None;
    }
    let meta = params.get("_meta")?.as_object()?;
    if meta.get("codex_approval_kind").and_then(Value::as_str) != Some("mcp_tool_call") {
        return None;
    }
    let tool_name = meta.get("tool_name").and_then(Value::as_str)?;
    if !is_valid_mcp_tool_name(tool_name) {
        return None;
    }
    let persists_always = meta
        .get("persist")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(|v| v.as_str() == Some("always")));
    if !persists_always {
        return None;
    }
    let schema = params.get("requestedSchema")?.as_object()?;
    let props_empty = schema
        .get("properties")
        .and_then(Value::as_object)
        .is_some_and(Map::is_empty);
    let required_empty = schema
        .get("required")
        .and_then(Value::as_array)
        .is_none_or(Vec::is_empty);
    if !props_empty || !required_empty {
        return None;
    }
    Some(tool_name.to_owned())
}

/// Describes an MCP elicitation's display app name and advertised approval options.
///
/// Mirrors upstream `describeMcpElicitation`.
pub fn describe_mcp_elicitation(params: &Value) -> McpElicitationDescription {
    let meta = params.get("_meta").and_then(Value::as_object);
    let server_name = params
        .get("serverName")
        .and_then(Value::as_str)
        .unwrap_or("mcp");
    let message = params
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("");

    let app_name = meta
        .and_then(|m| {
            non_empty_str(m.get("app_name"))
                .or_else(|| non_empty_str(m.get("appName")))
                .or_else(|| non_empty_str(m.get("app")))
                .or_else(|| {
                    m.get("target")
                        .and_then(Value::as_object)
                        .and_then(|t| non_empty_str(t.get("app")).or_else(|| non_empty_str(t.get("name"))))
                })
                .or_else(|| {
                    m.get("tool_params")
                        .and_then(Value::as_object)
                        .and_then(|t| non_empty_str(t.get("app_name")).or_else(|| non_empty_str(t.get("app"))))
                })
        })
        .map(ToOwned::to_owned)
        .or_else(|| extract_allow_chatgpt_app_name(message))
        .or_else(|| {
            meta.and_then(|m| {
                non_empty_str(m.get("connector_name"))
                    .or_else(|| non_empty_str(m.get("connectorName")))
                    .map(ToOwned::to_owned)
            })
        })
        .unwrap_or_else(|| server_name.to_owned());

    let mut persistence_labels: BTreeMap<u8, String> = BTreeMap::new();
    let insert_persistence = |map: &mut BTreeMap<u8, String>, d: ApprovalDecision, label: String| {
        let key = match d {
            ApprovalDecision::AcceptForSession => 0,
            ApprovalDecision::AcceptAlways => 1,
            _ => return,
        };
        map.insert(key, label);
    };

    if let Some(m) = meta {
        match m.get("persist") {
            Some(Value::String(s)) => {
                if let Some(d) = mcp_elicitation_persistence_decision(s) {
                    insert_persistence(&mut persistence_labels, d, String::new());
                }
            }
            Some(Value::Array(arr)) => {
                for entry in arr {
                    if let Some(s) = entry.as_str()
                        && let Some(d) = mcp_elicitation_persistence_decision(s)
                    {
                        insert_persistence(&mut persistence_labels, d, String::new());
                    }
                }
            }
            _ => {}
        }
        if m.get("allowPersistentApproval").and_then(Value::as_bool) == Some(true) {
            insert_persistence(
                &mut persistence_labels,
                ApprovalDecision::AcceptAlways,
                String::new(),
            );
        }
    }

    if let Some(props) = form_properties(params) {
        for (key, value) in props {
            let Some(field) = value.as_object() else {
                continue;
            };
            if let Ok(Some(opts)) = parse_field_options(field) {
                for opt in opts {
                    if let Some(d) = mcp_elicitation_persistence_decision(&opt.value)
                        && is_approving_persistence_choice(&opt.value, d)
                    {
                        insert_persistence(
                            &mut persistence_labels,
                            d,
                            opt.label.unwrap_or_default(),
                        );
                    }
                }
            }
            if field.get("type").and_then(Value::as_str) == Some("boolean")
                && is_persistence_field(key, field)
            {
                let label = field
                    .get("title")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                insert_persistence(&mut persistence_labels, ApprovalDecision::AcceptAlways, label);
            }
        }
    }

    let mut options = vec![
        McpApprovalOption {
            decision: ApprovalDecision::Cancel,
            label: "Cancel".to_owned(),
        },
        McpApprovalOption {
            decision: ApprovalDecision::Decline,
            label: "Decline".to_owned(),
        },
    ];
    if let Some(label) = persistence_labels.get(&0)
        && to_mcp_elicitation_response(params, ApprovalDecision::AcceptForSession)
            .get("action")
            .and_then(Value::as_str)
            == Some("accept")
    {
        options.push(McpApprovalOption {
            decision: ApprovalDecision::AcceptForSession,
            label: if label.is_empty() {
                "Always allow this session".to_owned()
            } else {
                label.clone()
            },
        });
    }
    if let Some(label) = persistence_labels.get(&1)
        && to_mcp_elicitation_response(params, ApprovalDecision::AcceptAlways)
            .get("action")
            .and_then(Value::as_str)
            == Some("accept")
    {
        options.push(McpApprovalOption {
            decision: ApprovalDecision::AcceptAlways,
            label: if label.is_empty() {
                "Always allow".to_owned()
            } else {
                label.clone()
            },
        });
    }
    options.push(McpApprovalOption {
        decision: ApprovalDecision::Accept,
        label: "Approve".to_owned(),
    });

    McpElicitationDescription { app_name, options }
}

/// Converts an MCP elicitation request and approval decision into Codex's response envelope.
///
/// Mirrors upstream `toMcpElicitationResponse`, while failing closed on negated persistence options.
pub fn to_mcp_elicitation_response(params: &Value, decision: ApprovalDecision) -> Value {
    match decision {
        ApprovalDecision::Decline => return json!({ "action": "decline" }),
        ApprovalDecision::Cancel => return json!({ "action": "cancel" }),
        ApprovalDecision::Accept
        | ApprovalDecision::AcceptForSession
        | ApprovalDecision::AcceptAlways => {}
    }

    let mode = params.get("mode").and_then(Value::as_str).unwrap_or("");
    if mode == "url" {
        return json!({ "action": "cancel" });
    }

    let persist = match decision {
        ApprovalDecision::AcceptForSession => Some("session"),
        ApprovalDecision::AcceptAlways => Some("always"),
        _ => None,
    };

    let has_form = params
        .get("requestedSchema")
        .and_then(Value::as_object)
        .is_some();
    let mut content = Map::new();
    if let Some(props) = form_properties(params) {
        for (key, val) in props {
            let Some(field) = val.as_object() else {
                continue;
            };
            let chosen = parse_field_options(field)
                .ok()
                .flatten()
                .and_then(|opts| {
                    opts.into_iter().find(|opt| match persist {
                        Some(_) => is_approving_persistence_choice(&opt.value, decision),
                        None => is_once_approval_value(&opt.value),
                    })
                });
            if let Some(opt) = chosen {
                content.insert(key.clone(), Value::String(opt.value));
            } else if field.get("type").and_then(Value::as_str) == Some("boolean")
                && is_persistence_field(key, field)
            {
                content.insert(
                    key.clone(),
                    Value::Bool(decision == ApprovalDecision::AcceptAlways),
                );
            } else if let Some(default) = field.get("default")
                && !default.is_null()
            {
                content.insert(key.clone(), default.clone());
            }
        }
    }

    for req_key in form_required(params) {
        if !content.contains_key(&req_key) {
            return json!({ "action": "cancel" });
        }
    }

    let mut out = Map::new();
    out.insert("action".to_owned(), Value::String("accept".to_owned()));
    if let Some(p) = persist {
        out.insert("_meta".to_owned(), json!({ "persist": p }));
    }
    if has_form {
        out.insert("content".to_owned(), Value::Object(content));
    }
    Value::Object(out)
}

fn validate_default_value(
    key: &str,
    field_type: &str,
    options: Option<&[OptionSpec]>,
    default: &Value,
) -> Result<(), McpElicitationRejection> {
    if default.is_null() {
        return Ok(());
    }
    match field_type {
        "boolean" => {
            if !default.is_boolean() {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("boolean field `{key}` has a non-boolean default value"),
                ));
            }
        }
        "string" => {
            let s = default.as_str().ok_or_else(|| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("string field `{key}` has a non-string default value"),
                )
            })?;
            if let Some(opts) = options
                && !opts.iter().any(|o| o.value == s)
            {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("enum field `{key}` has a default value outside its allowed options"),
                ));
            }
        }
        "array" => {
            let arr = default.as_array().ok_or_else(|| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("array field `{key}` has a non-array default value"),
                )
            })?;
            let allowed: HashSet<&str> = options
                .unwrap_or(&[])
                .iter()
                .map(|o| o.value.as_str())
                .collect();
            for item in arr {
                let s = item.as_str().ok_or_else(|| {
                    McpElicitationRejection::new(
                        "unsupported_field",
                        format!("array field `{key}` default contains non-string entry"),
                    )
                })?;
                if !allowed.contains(s) {
                    return Err(McpElicitationRejection::new(
                        "unsupported_field",
                        format!("array field `{key}` default contains an option outside `items`"),
                    ));
                }
            }
        }
        _ => {}
    }
    Ok(())
}

fn parse_optional_usize(
    field_key: &str,
    field: &Map<String, Value>,
    name: &str,
) -> Result<Option<usize>, McpElicitationRejection> {
    match field.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(n)) => {
            let v = n.as_u64().ok_or_else(|| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{field_key}` `{name}` must be a non-negative integer"),
                )
            })?;
            usize::try_from(v).map(Some).map_err(|_| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{field_key}` `{name}` exceeds supported range"),
                )
            })
        }
        Some(_) => Err(McpElicitationRejection::new(
            "unsupported_field",
            format!("field `{field_key}` `{name}` must be an integer"),
        )),
    }
}

/// Validates and converts an incoming `mcpServer/elicitation/request` into either an existing
/// approval (`RuntimeRequestKind::Permission`) or structured Q&A (`RuntimeRequestKind::UserInput`).
///
/// Never auto-approves, never persists raw `_meta` / `requestedSchema` / defaults, and rejects
/// sensitive or unsupported fields explicitly.
pub fn prepare_mcp_elicitation(
    params: &Value,
    active_native_thread_id: &str,
    active_native_turn_id: Option<&str>,
) -> Result<PreparedMcpElicitation, McpElicitationRejection> {
    let obj = params.as_object().ok_or_else(|| {
        McpElicitationRejection::new("invalid_params", "elicitation params must be an object")
    })?;
    let mode = obj
        .get("mode")
        .and_then(Value::as_str)
        .ok_or_else(|| McpElicitationRejection::new("invalid_params", "missing `mode` field"))?;
    if !is_supported_form_mode(mode) {
        return Err(McpElicitationRejection::new(
            "unsupported_mode",
            format!("MCP elicitation mode `{mode}` cannot be answered by approval or Q&A"),
        ));
    }

    let server_name = non_empty_str(obj.get("serverName")).ok_or_else(|| {
        McpElicitationRejection::new("invalid_params", "missing or empty `serverName`")
    })?;
    let message = obj
        .get("message")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            McpElicitationRejection::new("invalid_params", "missing or empty `message`")
        })?;

    if let Some(req_thread_id) = obj.get("threadId").and_then(Value::as_str)
        && req_thread_id != active_native_thread_id
    {
        return Err(McpElicitationRejection::new(
            "thread_mismatch",
            "MCP elicitation threadId does not match active Codex session",
        ));
    }
    if let Some(req_turn_id) = obj.get("turnId").and_then(Value::as_str)
        && let Some(active_turn_id) = active_native_turn_id
        && req_turn_id != active_turn_id
    {
        return Err(McpElicitationRejection::new(
            "turn_mismatch",
            "MCP elicitation turnId does not match active Codex turn",
        ));
    }

    let (props, required_list): (Vec<(String, &Map<String, Value>)>, Vec<String>) =
        match obj.get("requestedSchema") {
            None | Some(Value::Null) => (Vec::new(), Vec::new()),
            Some(Value::Object(schema)) => {
                if let Some(schema_type) = schema.get("type")
                    && schema_type.as_str() != Some("object")
                {
                    return Err(McpElicitationRejection::new(
                        "unsupported_schema",
                        "MCP elicitation `requestedSchema.type` must be `object`",
                    ));
                }
                for key in UNSUPPORTED_TOP_LEVEL_KEYS {
                    if schema.contains_key(*key) {
                        return Err(McpElicitationRejection::new(
                            "unsupported_schema",
                            format!("unsupported schema keyword `{key}`"),
                        ));
                    }
                }
                if let Some(addl) = schema.get("additionalProperties")
                    && addl.as_bool() != Some(false)
                {
                    return Err(McpElicitationRejection::new(
                        "unsupported_schema",
                        "unsupported `additionalProperties` schema constraint",
                    ));
                }
                let props_map = match schema.get("properties") {
                    None | Some(Value::Null) => None,
                    Some(Value::Object(map)) => Some(map),
                    Some(_) => {
                        return Err(McpElicitationRejection::new(
                            "unsupported_schema",
                            "`requestedSchema.properties` must be an object",
                        ));
                    }
                };
                let mut entries = Vec::new();
                if let Some(map) = props_map {
                    for (k, v) in map {
                        let field_obj = v.as_object().ok_or_else(|| {
                            McpElicitationRejection::new(
                                "unsupported_field",
                                format!("field `{k}` schema must be an object"),
                            )
                        })?;
                        entries.push((k.clone(), field_obj));
                    }
                }
                let required = match schema.get("required") {
                    None | Some(Value::Null) => Vec::new(),
                    Some(Value::Array(arr)) => {
                        let mut out = Vec::with_capacity(arr.len());
                        for item in arr {
                            let s = item.as_str().ok_or_else(|| {
                                McpElicitationRejection::new(
                                    "unsupported_schema",
                                    "`requestedSchema.required` entries must be strings",
                                )
                            })?;
                            out.push(s.to_owned());
                        }
                        out
                    }
                    Some(_) => {
                        return Err(McpElicitationRejection::new(
                            "unsupported_schema",
                            "`requestedSchema.required` must be an array of strings",
                        ));
                    }
                };
                (entries, required)
            }
            Some(_) => {
                return Err(McpElicitationRejection::new(
                    "unsupported_schema",
                    "MCP elicitation `requestedSchema` must be an object",
                ));
            }
        };

    let prop_keys: HashSet<&str> = props.iter().map(|(k, _)| k.as_str()).collect();
    for req in &required_list {
        if !prop_keys.contains(req.as_str()) {
            return Err(McpElicitationRejection::new(
                "unsupported_schema",
                format!("required field `{req}` is missing from `properties`"),
            ));
        }
    }
    let required_set: HashSet<String> = required_list.into_iter().collect();

    // Validate every field strictly (sensitive + unsupported checks run before classification).
    enum ValidatedField {
        SingleEnum {
            key: String,
            title: Option<String>,
            description: Option<String>,
            options: Vec<OptionSpec>,
            default: Option<Value>,
            is_approval_choice: bool,
        },
        MultiEnum {
            key: String,
            title: Option<String>,
            description: Option<String>,
            options: Vec<OptionSpec>,
            min_items: Option<usize>,
            max_items: Option<usize>,
            default: Option<Value>,
        },
        Boolean {
            key: String,
            title: Option<String>,
            description: Option<String>,
            default: Option<Value>,
            is_persistence: bool,
        },
        PlainString {
            key: String,
            title: Option<String>,
            description: Option<String>,
            default: Option<Value>,
        },
    }

    let mut validated = Vec::with_capacity(props.len());
    for (key, field) in props {
        if is_sensitive_field(&key, field) {
            return Err(McpElicitationRejection::new(
                "sensitive_field",
                "MCP elicitation requests a sensitive field that cannot be safely persisted or prompted",
            ));
        }
        for unsupported in UNSUPPORTED_FIELD_KEYS {
            if field.contains_key(*unsupported) {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{key}` uses unsupported schema keyword `{unsupported}`"),
                ));
            }
        }
        if field.get("format").is_some_and(|v| !v.is_null()) {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                format!("field `{key}` uses formatted input which existing Q&A cannot enforce"),
            ));
        }
        let field_type = field
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(|| {
                McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{key}` is missing a supported string `type`"),
                )
            })?;
        let title = match field.get("title") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{key}` `title` must be a string"),
                ));
            }
        };
        let description = match field.get("description") {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) => Some(s.clone()),
            Some(_) => {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{key}` `description` must be a string"),
                ));
            }
        };
        let default = field.get("default").cloned().filter(|v| !v.is_null());

        match field_type {
            "string" => {
                if let Some(options) = parse_field_options(field)? {
                    if let Some(ref d) = default {
                        validate_default_value(&key, "string", Some(&options), d)?;
                    }
                    let has_once = options.iter().any(|o| is_once_approval_value(&o.value));
                    let all_known_approval = options.iter().all(|o| {
                        is_once_approval_value(&o.value)
                            || is_approving_persistence_choice(
                                &o.value,
                                ApprovalDecision::AcceptForSession,
                            )
                            || is_approving_persistence_choice(
                                &o.value,
                                ApprovalDecision::AcceptAlways,
                            )
                            || is_non_approving_decision_value(&o.value)
                    });
                    validated.push(ValidatedField::SingleEnum {
                        key,
                        title,
                        description,
                        options,
                        default,
                        is_approval_choice: has_once && all_known_approval,
                    });
                } else {
                    if let Some(ref d) = default {
                        validate_default_value(&key, "string", None, d)?;
                    }
                    validated.push(ValidatedField::PlainString {
                        key,
                        title,
                        description,
                        default,
                    });
                }
            }
            "array" => {
                let options = parse_multi_select_items(&key, field)?;
                let min_items = parse_optional_usize(&key, field, "minItems")?;
                let max_items = parse_optional_usize(&key, field, "maxItems")?;
                if let Some(min) = min_items
                    && min > options.len()
                {
                    return Err(McpElicitationRejection::new(
                        "unsupported_field",
                        format!("array field `{key}` `minItems` exceeds available option count"),
                    ));
                }
                if let (Some(min), Some(max)) = (min_items, max_items)
                    && min > max
                {
                    return Err(McpElicitationRejection::new(
                        "unsupported_field",
                        format!("array field `{key}` `minItems` exceeds `maxItems`"),
                    ));
                }
                if let Some(ref d) = default {
                    validate_default_value(&key, "array", Some(&options), d)?;
                }
                validated.push(ValidatedField::MultiEnum {
                    key,
                    title,
                    description,
                    options,
                    min_items,
                    max_items,
                    default,
                });
            }
            "boolean" => {
                if let Some(ref d) = default {
                    validate_default_value(&key, "boolean", None, d)?;
                }
                let is_persistence = is_persistence_field(&key, field);
                validated.push(ValidatedField::Boolean {
                    key,
                    title,
                    description,
                    default,
                    is_persistence,
                });
            }
            other => {
                return Err(McpElicitationRejection::new(
                    "unsupported_field",
                    format!("field `{key}` has unsupported type `{other}`"),
                ));
            }
        }
    }

    let description = describe_mcp_elicitation(params);
    let app_name = description.app_name.clone();

    let is_approval_mode = validated.iter().all(|field| match field {
        ValidatedField::SingleEnum {
            is_approval_choice, ..
        } => *is_approval_choice,
        ValidatedField::Boolean { is_persistence, .. } => *is_persistence,
        ValidatedField::MultiEnum { key, default, .. }
        | ValidatedField::PlainString { key, default, .. } => {
            !required_set.contains(key) && default.is_some()
        }
    }) && validated.iter().all(|field| match field {
        ValidatedField::SingleEnum {
            key,
            options,
            is_approval_choice,
            ..
        } => {
            if !*is_approval_choice {
                return false;
            }
            if required_set.contains(key) {
                options.iter().any(|o| is_once_approval_value(&o.value))
            } else {
                true
            }
        }
        _ => true,
    });

    if is_approval_mode {
        let approval_fields: Vec<ApprovalFieldSpec> = validated
            .into_iter()
            .filter_map(|f| match f {
                ValidatedField::SingleEnum {
                    key,
                    options,
                    default,
                    ..
                } => Some(ApprovalFieldSpec::ChoiceEnum {
                    key,
                    options,
                    default,
                }),
                ValidatedField::Boolean {
                    key,
                    is_persistence: true,
                    ..
                } => Some(ApprovalFieldSpec::PersistenceBool { key }),
                ValidatedField::MultiEnum {
                    key,
                    default: Some(default),
                    ..
                }
                | ValidatedField::PlainString {
                    key,
                    default: Some(default),
                    ..
                } => Some(ApprovalFieldSpec::DefaultOnly { key, default }),
                _ => None,
            })
            .collect();

        // Confirm `Accept` actually satisfies all required fields before surfacing as approval.
        let accept_check = build_approval_response(
            &approval_fields,
            &required_set,
            ApprovalDecision::Accept,
        );
        if accept_check.get("action").and_then(Value::as_str) != Some("accept") {
            return Err(McpElicitationRejection::new(
                "unsupported_field",
                "required fields cannot be satisfied by an approval response",
            ));
        }

        let allowed_decisions: Vec<ApprovalDecision> =
            description.options.iter().map(|o| o.decision).collect();
        let options_json: Vec<Value> = description
            .options
            .iter()
            .map(|o| json!({ "decision": o.decision, "label": o.label }))
            .collect();
        let reason = if app_name != server_name {
            Some(format!("App: {app_name}"))
        } else {
            None
        };
        let sanitized_input = json!({
            "mode": mode,
            "serverName": server_name,
            "appName": app_name,
            "options": options_json,
        });

        return Ok(PreparedMcpElicitation {
            kind: RuntimeRequestKind::Permission,
            prompt: Some(message.to_owned()),
            reason,
            tool_name: Some(server_name.to_owned()),
            sanitized_input,
            questions: Vec::new(),
            question_ids: Vec::new(),
            pending: PendingMcpElicitation {
                mode: mode.to_owned(),
                kind: McpElicitationFormKind::Approval {
                    allowed_decisions,
                    fields: approval_fields,
                    required: required_set,
                },
            },
        });
    }

    // Q&A mode (`RuntimeRequestKind::UserInput`).
    let total_fields = validated.len();
    let mut questions = Vec::with_capacity(total_fields);
    let mut question_ids = Vec::with_capacity(total_fields);
    let mut q_specs = Vec::with_capacity(total_fields);
    let mut sanitized_fields = Vec::with_capacity(total_fields);

    for field in validated {
        match field {
            ValidatedField::SingleEnum {
                key,
                title,
                description: desc,
                options,
                default,
                ..
            } => {
                let is_req = required_set.contains(&key);
                let header = title.clone().unwrap_or_else(|| key.clone());
                let question_text = desc
                    .clone()
                    .or_else(|| {
                        if total_fields == 1 {
                            Some(message.to_owned())
                        } else {
                            title.clone()
                        }
                    })
                    .unwrap_or_else(|| key.clone());
                let ui_options: Vec<UserInputOption> = options
                    .iter()
                    .map(|opt| UserInputOption {
                        label: opt.label.clone().unwrap_or_else(|| opt.value.clone()),
                        description: String::new(),
                        value: Some(opt.value.clone()),
                    })
                    .collect();
                let allowed: HashSet<String> = options.into_iter().map(|o| o.value).collect();
                sanitized_fields.push(json!({
                    "key": key,
                    "type": "enum",
                    "required": is_req,
                }));
                questions.push(UserInputQuestion {
                    id: key.clone(),
                    header,
                    question: question_text,
                    options: ui_options,
                    allow_custom_answer: Some(false),
                    multi_select: false,
                    is_secret: None,
                });
                question_ids.push(key.clone());
                q_specs.push(QuestionFieldSpec {
                    key,
                    required: is_req,
                    default,
                    kind: QuestionFieldKind::SingleSelect { allowed },
                });
            }
            ValidatedField::MultiEnum {
                key,
                title,
                description: desc,
                options,
                min_items,
                max_items,
                default,
            } => {
                let is_req = required_set.contains(&key);
                let header = title.clone().unwrap_or_else(|| key.clone());
                let question_text = desc
                    .clone()
                    .or_else(|| {
                        if total_fields == 1 {
                            Some(message.to_owned())
                        } else {
                            title.clone()
                        }
                    })
                    .unwrap_or_else(|| key.clone());
                let ui_options: Vec<UserInputOption> = options
                    .iter()
                    .map(|opt| UserInputOption {
                        label: opt.label.clone().unwrap_or_else(|| opt.value.clone()),
                        description: String::new(),
                        value: Some(opt.value.clone()),
                    })
                    .collect();
                let allowed: HashSet<String> = options.into_iter().map(|o| o.value).collect();
                sanitized_fields.push(json!({
                    "key": key,
                    "type": "multi-enum",
                    "required": is_req,
                    "minItems": min_items,
                    "maxItems": max_items,
                }));
                questions.push(UserInputQuestion {
                    id: key.clone(),
                    header,
                    question: question_text,
                    options: ui_options,
                    allow_custom_answer: Some(false),
                    multi_select: true,
                    is_secret: None,
                });
                question_ids.push(key.clone());
                q_specs.push(QuestionFieldSpec {
                    key,
                    required: is_req,
                    default,
                    kind: QuestionFieldKind::MultiSelect {
                        allowed,
                        min_items,
                        max_items,
                    },
                });
            }
            ValidatedField::Boolean {
                key,
                title,
                description: desc,
                default,
                ..
            } => {
                let is_req = required_set.contains(&key);
                let header = title.clone().unwrap_or_else(|| key.clone());
                let question_text = desc
                    .clone()
                    .or_else(|| {
                        if total_fields == 1 {
                            Some(message.to_owned())
                        } else {
                            title.clone()
                        }
                    })
                    .unwrap_or_else(|| key.clone());
                let ui_options = vec![
                    UserInputOption {
                        label: "Yes".to_owned(),
                        description: String::new(),
                        value: Some("true".to_owned()),
                    },
                    UserInputOption {
                        label: "No".to_owned(),
                        description: String::new(),
                        value: Some("false".to_owned()),
                    },
                ];
                sanitized_fields.push(json!({
                    "key": key,
                    "type": "boolean",
                    "required": is_req,
                }));
                questions.push(UserInputQuestion {
                    id: key.clone(),
                    header,
                    question: question_text,
                    options: ui_options,
                    allow_custom_answer: Some(false),
                    multi_select: false,
                    is_secret: None,
                });
                question_ids.push(key.clone());
                q_specs.push(QuestionFieldSpec {
                    key,
                    required: is_req,
                    default,
                    kind: QuestionFieldKind::Boolean,
                });
            }
            ValidatedField::PlainString {
                key,
                title,
                description: desc,
                default,
            } => {
                let is_req = required_set.contains(&key);
                let header = title.clone().unwrap_or_else(|| key.clone());
                let question_text = desc
                    .clone()
                    .or_else(|| {
                        if total_fields == 1 {
                            Some(message.to_owned())
                        } else {
                            title.clone()
                        }
                    })
                    .unwrap_or_else(|| key.clone());
                sanitized_fields.push(json!({
                    "key": key,
                    "type": "string",
                    "required": is_req,
                }));
                questions.push(UserInputQuestion {
                    id: key.clone(),
                    header,
                    question: question_text,
                    options: Vec::new(),
                    allow_custom_answer: Some(true),
                    multi_select: false,
                    is_secret: None,
                });
                question_ids.push(key.clone());
                q_specs.push(QuestionFieldSpec {
                    key,
                    required: is_req,
                    default,
                    kind: QuestionFieldKind::PlainString,
                });
            }
        }
    }

    let reason = if app_name != server_name {
        Some(format!("App: {app_name}"))
    } else {
        None
    };
    let sanitized_input = json!({
        "mode": mode,
        "serverName": server_name,
        "appName": app_name,
        "fields": sanitized_fields,
    });

    Ok(PreparedMcpElicitation {
        kind: RuntimeRequestKind::UserInput,
        prompt: Some(message.to_owned()),
        reason,
        tool_name: Some(server_name.to_owned()),
        sanitized_input,
        questions,
        question_ids,
        pending: PendingMcpElicitation {
            mode: mode.to_owned(),
            kind: McpElicitationFormKind::Questions { fields: q_specs },
        },
    })
}

fn build_approval_response(
    fields: &[ApprovalFieldSpec],
    required: &HashSet<String>,
    decision: ApprovalDecision,
) -> Value {
    match decision {
        ApprovalDecision::Decline => return json!({ "action": "decline" }),
        ApprovalDecision::Cancel => return json!({ "action": "cancel" }),
        ApprovalDecision::Accept
        | ApprovalDecision::AcceptForSession
        | ApprovalDecision::AcceptAlways => {}
    }
    let persist = match decision {
        ApprovalDecision::AcceptForSession => Some("session"),
        ApprovalDecision::AcceptAlways => Some("always"),
        _ => None,
    };
    let mut content = Map::new();
    for field in fields {
        match field {
            ApprovalFieldSpec::ChoiceEnum {
                key,
                options,
                default,
            } => {
                let chosen = options.iter().find(|opt| match persist {
                    Some(_) => is_approving_persistence_choice(&opt.value, decision),
                    None => is_once_approval_value(&opt.value),
                });
                if let Some(opt) = chosen {
                    content.insert(key.clone(), Value::String(opt.value.clone()));
                } else if let Some(d) = default {
                    content.insert(key.clone(), d.clone());
                }
            }
            ApprovalFieldSpec::PersistenceBool { key } => {
                content.insert(
                    key.clone(),
                    Value::Bool(decision == ApprovalDecision::AcceptAlways),
                );
            }
            ApprovalFieldSpec::DefaultOnly { key, default } => {
                content.insert(key.clone(), default.clone());
            }
        }
    }
    for req_key in required {
        if !content.contains_key(req_key) {
            return json!({ "action": "cancel" });
        }
    }
    let mut out = Map::new();
    out.insert("action".to_owned(), Value::String("accept".to_owned()));
    if let Some(p) = persist {
        out.insert("_meta".to_owned(), json!({ "persist": p }));
    }
    out.insert("content".to_owned(), Value::Object(content));
    Value::Object(out)
}

fn unwrap_answer_value(raw: &Value) -> &Value {
    if let Some(obj) = raw.as_object()
        && obj.len() == 1
        && let Some(inner) = obj.get("answers")
    {
        return inner;
    }
    raw
}

fn extract_single_string<'a>(raw: &'a Value, key: &str) -> Result<&'a str, String> {
    let val = unwrap_answer_value(raw);
    if let Some(s) = val.as_str() {
        return Ok(s);
    }
    if let Some(arr) = val.as_array()
        && arr.len() == 1
        && let Some(s) = arr[0].as_str()
    {
        return Ok(s);
    }
    Err(format!("answer for `{key}` must be a single string value"))
}

fn extract_bool(raw: &Value, key: &str) -> Result<bool, String> {
    let val = unwrap_answer_value(raw);
    if let Some(b) = val.as_bool() {
        return Ok(b);
    }
    if let Some(s) = val.as_str() {
        return match s {
            "true" => Ok(true),
            "false" => Ok(false),
            _ => Err(format!("answer for boolean field `{key}` must be `true` or `false`")),
        };
    }
    if let Some(arr) = val.as_array()
        && arr.len() == 1
    {
        return extract_bool(&arr[0], key);
    }
    Err(format!("answer for boolean field `{key}` must be a boolean"))
}

fn extract_string_list(raw: &Value, key: &str) -> Result<Vec<String>, String> {
    let val = unwrap_answer_value(raw);
    let arr = val.as_array().ok_or_else(|| {
        format!("answer for multi-select field `{key}` must be an array of strings")
    })?;
    let mut out = Vec::with_capacity(arr.len());
    let mut seen = HashSet::new();
    for item in arr {
        let s = item.as_str().ok_or_else(|| {
            format!("answer for multi-select field `{key}` must contain only strings")
        })?;
        if !seen.insert(s.to_owned()) {
            return Err(format!(
                "answer for multi-select field `{key}` contains duplicate selections"
            ));
        }
        out.push(s.to_owned());
    }
    Ok(out)
}

impl PendingMcpElicitation {
    pub fn mode(&self) -> &str {
        &self.mode
    }

    /// Validates a user's response and produces the Codex `mcpServer/elicitation/request` result.
    ///
    /// Returns `Err(safe_message)` without leaking answer values so the pending request can remain
    /// open for retry with a valid response.
    pub fn build_response(&self, input: &ProviderRespondRequestInput) -> Result<Value, String> {
        match &self.kind {
            McpElicitationFormKind::Approval {
                allowed_decisions,
                fields,
                required,
            } => {
                if input.decision.is_none() {
                    return Err(
                        "MCP elicitation approval requires an explicit approval decision"
                            .to_owned(),
                    );
                }
                let decision = input.decision.expect("checked is_some");
                if !allowed_decisions.contains(&decision) {
                    return Err(format!(
                        "approval decision `{decision:?}` is not offered by this MCP elicitation"
                    ));
                }
                let response = build_approval_response(fields, required, decision);
                if matches!(
                    decision,
                    ApprovalDecision::Accept
                        | ApprovalDecision::AcceptForSession
                        | ApprovalDecision::AcceptAlways
                ) && response.get("action").and_then(Value::as_str) != Some("accept")
                {
                    return Err(format!(
                        "approval decision `{decision:?}` cannot satisfy all required fields"
                    ));
                }
                Ok(response)
            }
            McpElicitationFormKind::Questions { fields } => {
                match input.decision {
                    Some(ApprovalDecision::Cancel) => return Ok(json!({ "action": "cancel" })),
                    Some(ApprovalDecision::Decline) => return Ok(json!({ "action": "decline" })),
                    Some(
                        ApprovalDecision::Accept
                        | ApprovalDecision::AcceptForSession
                        | ApprovalDecision::AcceptAlways,
                    ) => {
                        return Err(
                            "MCP elicitation form requires structured answers, not a bare approval decision"
                                .to_owned(),
                        );
                    }
                    None => {}
                }

                let answers_map = input
                    .answers
                    .as_ref()
                    .and_then(Value::as_object)
                    .ok_or_else(|| "MCP elicitation form requires an answers object".to_owned())?;

                let known_keys: HashSet<&str> = fields.iter().map(|f| f.key.as_str()).collect();
                for key in answers_map.keys() {
                    if !known_keys.contains(key.as_str()) {
                        return Err(format!("unknown answer field `{key}` in MCP elicitation response"));
                    }
                }

                let mut content = Map::new();
                for spec in fields {
                    let Some(raw) = answers_map.get(&spec.key) else {
                        if spec.required {
                            return Err(format!("missing required answer for field `{}`", spec.key));
                        }
                        if let Some(ref d) = spec.default {
                            content.insert(spec.key.clone(), d.clone());
                        }
                        continue;
                    };
                    if raw.is_null() {
                        if spec.required {
                            return Err(format!("missing required answer for field `{}`", spec.key));
                        }
                        if let Some(ref d) = spec.default {
                            content.insert(spec.key.clone(), d.clone());
                        }
                        continue;
                    }
                    match &spec.kind {
                        QuestionFieldKind::SingleSelect { allowed } => {
                            let val = extract_single_string(raw, &spec.key)?;
                            if !allowed.contains(val) {
                                return Err(format!(
                                    "selected option for field `{}` is not in allowed enum values",
                                    spec.key
                                ));
                            }
                            content.insert(spec.key.clone(), Value::String(val.to_owned()));
                        }
                        QuestionFieldKind::MultiSelect {
                            allowed,
                            min_items,
                            max_items,
                        } => {
                            let values = extract_string_list(raw, &spec.key)?;
                            if let Some(min) = min_items
                                && values.len() < *min
                            {
                                return Err(format!(
                                    "field `{}` requires at least {min} selections",
                                    spec.key
                                ));
                            }
                            if let Some(max) = max_items
                                && values.len() > *max
                            {
                                return Err(format!(
                                    "field `{}` allows at most {max} selections",
                                    spec.key
                                ));
                            }
                            if spec.required && values.is_empty() && min_items.is_none() {
                                return Err(format!(
                                    "missing required selection for field `{}`",
                                    spec.key
                                ));
                            }
                            for v in &values {
                                if !allowed.contains(v) {
                                    return Err(format!(
                                        "selected option for field `{}` is not in allowed enum values",
                                        spec.key
                                    ));
                                }
                            }
                            content.insert(
                                spec.key.clone(),
                                Value::Array(values.into_iter().map(Value::String).collect()),
                            );
                        }
                        QuestionFieldKind::Boolean => {
                            let b = extract_bool(raw, &spec.key)?;
                            content.insert(spec.key.clone(), Value::Bool(b));
                        }
                        QuestionFieldKind::PlainString => {
                            let s = extract_single_string(raw, &spec.key)?;
                            if spec.required && s.trim().is_empty() {
                                return Err(format!(
                                    "required field `{}` cannot be empty",
                                    spec.key
                                ));
                            }
                            content.insert(spec.key.clone(), Value::String(s.to_owned()));
                        }
                    }
                }

                Ok(json!({
                    "action": "accept",
                    "content": Value::Object(content),
                }))
            }
        }
    }
}
