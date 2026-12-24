use serde_json::Value;

/// Maximum serialized UTF-8 byte length for a run's declared JSON Schema.
pub const MAX_OUTPUT_SCHEMA_BYTES: usize = 32 * 1024;

const VALID_JSON_TYPES: &[&str] = &[
    "object", "array", "string", "number", "integer", "boolean", "null",
];

/// Validates that a run's declared `output_schema` is a JSON object within the size limit
/// and has well-formed structural keywords.
pub fn validate_output_schema(schema: &Value) -> Result<(), String> {
    if !schema.is_object() {
        return Err("outputSchema must be a JSON object.".to_owned());
    }
    let serialized = serde_json::to_vec(schema)
        .map_err(|err| format!("outputSchema could not be serialized: {err}"))?;
    if serialized.len() > MAX_OUTPUT_SCHEMA_BYTES {
        return Err(format!(
            "outputSchema exceeds maximum serialized size of {MAX_OUTPUT_SCHEMA_BYTES} bytes (got {} bytes).",
            serialized.len()
        ));
    }
    validate_schema_node(schema, "$")
}

fn validate_schema_node(schema: &Value, path: &str) -> Result<(), String> {
    let Some(obj) = schema.as_object() else {
        return Err(format!("{path}: schema must be a JSON object."));
    };
    if let Some(ty) = obj.get("type") {
        match ty {
            Value::String(s) if VALID_JSON_TYPES.contains(&s.as_str()) => {}
            Value::Array(arr)
                if !arr.is_empty()
                    && arr
                        .iter()
                        .all(|item| item.as_str().is_some_and(|s| VALID_JSON_TYPES.contains(&s))) => {}
            _ => {
                return Err(format!(
                    "{path}.type: expected a valid JSON Schema type string or non-empty array of types."
                ));
            }
        }
    }
    if let Some(props) = obj.get("properties") {
        let Some(props_obj) = props.as_object() else {
            return Err(format!("{path}.properties: must be a JSON object."));
        };
        for (key, subschema) in props_obj {
            validate_schema_node(subschema, &format!("{path}.properties.{key}"))?;
        }
    }
    if let Some(required) = obj.get("required") {
        let Some(arr) = required.as_array() else {
            return Err(format!("{path}.required: must be an array of strings."));
        };
        if !arr.iter().all(Value::is_string) {
            return Err(format!("{path}.required: every entry must be a string."));
        }
    }
    if let Some(enum_vals) = obj.get("enum") {
        let Some(arr) = enum_vals.as_array() else {
            return Err(format!("{path}.enum: must be a non-empty array."));
        };
        if arr.is_empty() {
            return Err(format!("{path}.enum: must not be empty."));
        }
    }
    if let Some(items) = obj.get("items") {
        if items.is_object() {
            validate_schema_node(items, &format!("{path}.items"))?;
        } else {
            return Err(format!("{path}.items: must be a JSON object."));
        }
    }
    if let Some(additional) = obj.get("additionalProperties")
        && additional.is_object()
    {
        validate_schema_node(additional, &format!("{path}.additionalProperties"))?;
    }
    Ok(())
}

/// Validates a submitted `output` value against a run's declared JSON Schema.
pub fn validate_output_against_schema(schema: &Value, output: &Value) -> Result<(), String> {
    validate_value(schema, output, "$")
}

fn validate_value(schema: &Value, value: &Value, path: &str) -> Result<(), String> {
    let Some(obj) = schema.as_object() else {
        return Err(format!("{path}: schema is not a JSON object."));
    };

    if let Some(ty) = obj.get("type") {
        let matches = match ty {
            Value::String(expected) => value_matches_type(value, expected),
            Value::Array(types) => types
                .iter()
                .filter_map(Value::as_str)
                .any(|expected| value_matches_type(value, expected)),
            _ => false,
        };
        if !matches {
            return Err(format!(
                "{path}: expected type {ty}, got {}.",
                json_type_name(value)
            ));
        }
    }

    if let Some(expected) = obj.get("const")
        && value != expected
    {
        return Err(format!("{path}: expected constant value {expected}, got {value}."));
    }

    if let Some(Value::Array(enum_vals)) = obj.get("enum")
        && !enum_vals.iter().any(|candidate| candidate == value)
    {
        return Err(format!(
            "{path}: value {value} is not one of the allowed enum values."
        ));
    }

    match value {
        Value::Object(map) => {
            if let Some(Value::Array(required)) = obj.get("required") {
                for key in required.iter().filter_map(Value::as_str) {
                    if !map.contains_key(key) {
                        return Err(format!("{path}: missing required property `{key}`."));
                    }
                }
            }
            let props = obj.get("properties").and_then(Value::as_object);
            if let Some(props_obj) = props {
                for (key, subschema) in props_obj {
                    if let Some(prop_val) = map.get(key) {
                        validate_value(subschema, prop_val, &format!("{path}.{key}"))?;
                    }
                }
            }
            if let Some(additional) = obj.get("additionalProperties") {
                for (key, prop_val) in map {
                    let is_declared = props.is_some_and(|p| p.contains_key(key));
                    if is_declared {
                        continue;
                    }
                    match additional {
                        Value::Bool(false) => {
                            return Err(format!("{path}: unexpected additional property `{key}`."));
                        }
                        Value::Object(_) => {
                            validate_value(additional, prop_val, &format!("{path}.{key}"))?;
                        }
                        _ => {}
                    }
                }
            }
        }
        Value::Array(items_val) => {
            if let Some(min_items) = obj.get("minItems").and_then(Value::as_u64)
                && (items_val.len() as u64) < min_items
            {
                return Err(format!(
                    "{path}: expected at least {min_items} items, got {}.",
                    items_val.len()
                ));
            }
            if let Some(max_items) = obj.get("maxItems").and_then(Value::as_u64)
                && (items_val.len() as u64) > max_items
            {
                return Err(format!(
                    "{path}: expected at most {max_items} items, got {}.",
                    items_val.len()
                ));
            }
            if let Some(item_schema) = obj.get("items").filter(|v| v.is_object()) {
                for (idx, elem) in items_val.iter().enumerate() {
                    validate_value(item_schema, elem, &format!("{path}[{idx}]"))?;
                }
            }
        }
        Value::String(s) => {
            let char_len = s.chars().count() as u64;
            if let Some(min_len) = obj.get("minLength").and_then(Value::as_u64)
                && char_len < min_len
            {
                return Err(format!(
                    "{path}: expected string length >= {min_len}, got {char_len}."
                ));
            }
            if let Some(max_len) = obj.get("maxLength").and_then(Value::as_u64)
                && char_len > max_len
            {
                return Err(format!(
                    "{path}: expected string length <= {max_len}, got {char_len}."
                ));
            }
        }
        Value::Number(n) => {
            if let Some(num) = n.as_f64() {
                if let Some(min) = obj.get("minimum").and_then(Value::as_f64)
                    && num < min
                {
                    return Err(format!("{path}: expected number >= {min}, got {num}."));
                }
                if let Some(max) = obj.get("maximum").and_then(Value::as_f64)
                    && num > max
                {
                    return Err(format!("{path}: expected number <= {max}, got {num}."));
                }
            }
        }
        Value::Bool(_) | Value::Null => {}
    }

    Ok(())
}

fn value_matches_type(value: &Value, expected: &str) -> bool {
    match expected {
        "null" => value.is_null(),
        "boolean" => value.is_boolean(),
        "string" => value.is_string(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "number" => value.is_number(),
        "integer" => match value {
            Value::Number(n) => {
                n.is_i64()
                    || n.is_u64()
                    || n.as_f64().is_some_and(|f| f.is_finite() && f.fract() == 0.0)
            }
            _ => false,
        },
        _ => false,
    }
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

/// Appended to the turn prompt when a run declares an `output_schema`.
pub fn output_instructions(schema: &Value) -> String {
    [
        "A program reads the result of this turn, not a person.",
        "When the work is done, call the `cgear_submit_output` tool once with `output` set to JSON matching this JSON Schema:",
        &serde_json::to_string(schema).unwrap_or_else(|_| "{}".to_owned()),
        "If you could not finish, still submit, with the fields that say so. A rejected submission names what did not fit: correct it and submit again.",
    ]
    .join("\n")
}
