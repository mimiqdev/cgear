//! Read per-installation capabilities without sending a user turn.
use super::*;
use std::collections::HashSet;

pub(super) async fn probe(adapter: &ClaudeAdapter) -> Result<Vec<ProviderModelInfo>, Error> {
    let mut child = adapter
        .command()
        .arg("--no-session-persistence")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|_| Error::SessionOpenFailed("Claude CLI unavailable".into()))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let result = timeout(
        Duration::from_secs(25),
        mcp::control(&mut stdin, &mut lines, json!({"subtype":"initialize"})),
    )
    .await;
    drop(stdin);
    if !matches!(
        timeout(Duration::from_secs(1), child.wait()).await,
        Ok(Ok(_))
    ) {
        terminate(&mut child).await;
    }
    let data = result
        .map_err(|_| Error::SessionOpenFailed("Claude capability probe timed out".into()))?
        .map_err(Error::SessionOpenFailed)?;
    let custom_endpoint = adapter
        .extra_env
        .get("ANTHROPIC_BASE_URL")
        .is_some_and(|s| !s.trim().is_empty())
        || std::env::var("ANTHROPIC_BASE_URL").is_ok_and(|s| !s.trim().is_empty());
    parse(&data, custom_endpoint)
}

fn field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)?
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn parse(data: &Value, custom_endpoint: bool) -> Result<Vec<ProviderModelInfo>, Error> {
    let account = &data["account"];
    if !custom_endpoint
        && field(account, "apiProvider").is_none_or(|v| v == "firstParty")
        && field(account, "tokenSource") == Some("none")
        && field(account, "apiKeySource").is_none_or(|v| v == "none")
        && field(account, "email").is_none()
        && field(account, "subscriptionType").is_none()
    {
        return Err(Error::SessionOpenFailed(
            "Claude Code is signed out. Run claude auth login on the host.".into(),
        ));
    }
    let mut models = vec![];
    let mut ids = HashSet::new();
    for row in data["models"].as_array().into_iter().flatten() {
        let Some(id) = field(row, "value") else {
            continue;
        };
        if id.starts_with('-') || id.chars().any(char::is_control) || !ids.insert(id) {
            continue;
        }
        let mut options = vec![];
        if row["supportsEffort"] == true {
            let mut seen = HashSet::new();
            let values: Vec<_> = row["supportedEffortLevels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .filter(|s| valid_effort(s) && seen.insert(*s))
                .map(|v| ProviderOptionValue::String(v.into()))
                .collect();
            if !values.is_empty() {
                options.push(ProviderModelOption {
                    id: "effort".into(),
                    values,
                    default: None,
                })
            }
        }
        models.push(ProviderModelInfo {
            id: id.into(),
            label: field(row, "displayName").map(str::to_owned),
            description: field(row, "description").map(str::to_owned),
            options,
            context_window: None,
            is_default: Some(id == "default"),
        });
    }
    if models.is_empty() {
        return Err(Error::SessionOpenFailed(
            "Claude Code reported no models".into(),
        ));
    }
    Ok(models)
}

pub(super) fn valid_effort(s: &str) -> bool {
    matches!(s, "low" | "medium" | "high" | "xhigh" | "max")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_signed_out_signal_respects_provider_and_key_sources() {
        let mut data = json!({"account":{"tokenSource":"none","apiKeySource":"none","apiProvider":"firstParty"},
          "models":[{"value":"sonnet"}]});
        assert!(
            parse(&data, false)
                .unwrap_err()
                .to_string()
                .contains("auth login")
        );
        assert!(parse(&data, true).is_ok());
        for (key, value) in [
            ("tokenSource", "oauth"),
            ("apiKeySource", "ANTHROPIC_API_KEY"),
            ("subscriptionType", "team"),
            ("email", "test@example.invalid"),
            ("apiProvider", "bedrock"),
        ] {
            let mut candidate = data.clone();
            candidate["account"][key] = json!(value);
            assert!(parse(&candidate, false).is_ok());
        }
        data["account"] = Value::Null;
        assert!(parse(&data, false).is_ok());
    }

    #[test]
    fn malformed_or_duplicate_models_never_create_synthetic_options() {
        let mut data =
            json!({"models":[{},{"value":"  "},{"value":"--bad"},{"value":"broken\nname"}]});
        assert!(parse(&data, false).is_err());
        data["models"] = json!([{"value":"a","supportsEffort":false,"supportedEffortLevels":["max"]},
         {"value":" a "},{"value":"b","supportsEffort":true}]);
        let rows = parse(&data, false).unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|row| row.options.is_empty()));
    }
}
