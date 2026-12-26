//! Deliver configuration exclusively through the CLI's stdin control channel.
use super::*;
use tokio::io::Lines;

pub(super) fn servers(
    policy: &ProviderRuntimePolicy,
    extra: &[McpServerConfig],
) -> Result<serde_json::Map<String, Value>, Error> {
    let mut servers = serde_json::Map::new();
    match (
        policy.env.get("CGEAR_MCP_URL"),
        policy.env.get("CGEAR_MCP_BEARER_TOKEN"),
    ) {
        (None, None) => {}
        (Some(url), Some(token)) if !url.is_empty() && !token.is_empty() => {
            servers.insert(
                "cgear".into(),
                json!({"type":"http","url":url,
                "headers":{"Authorization":format!("Bearer {token}")}}),
            );
        }
        _ => {
            return Err(Error::TurnStartFailed(
                "Incomplete Claude MCP binding".into(),
            ));
        }
    }
    if policy.lead_gating == Some(LeadGatingPolicy::CoordinatorReadOnly)
        || policy.isolate_external_mcp
    {
        return Ok(servers);
    }
    for s in extra.iter().filter(|s| s.enabled) {
        let key: String = s
            .name
            .trim()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        if key.is_empty() || key.eq_ignore_ascii_case("cgear") || servers.contains_key(&key) {
            return Err(Error::TurnStartFailed(
                "Reserved or duplicate Claude MCP server name".into(),
            ));
        }
        let value = match &s.transport {
            McpTransport::Http { url, headers } => {
                json!({"type":"http","url":url,"headers":headers})
            }
            McpTransport::Stdio { command, args, env } => {
                json!({"type":"stdio","command":command,"args":args,"env":env})
            }
        };
        servers.insert(key, value);
    }
    Ok(servers)
}

pub(super) async fn control(
    stdin: &mut ChildStdin,
    lines: &mut Lines<BufReader<tokio::process::ChildStdout>>,
    request: Value,
) -> Result<Value, String> {
    let id = Uuid::new_v4().to_string();
    stream::write(
        stdin,
        json!({"type":"control_request","request_id":id,"request":request}),
    )
    .await?;
    loop {
        let line = lines
            .next_line()
            .await
            .map_err(|_| "Claude control stream error")?
            .ok_or("Claude exited during initialization")?;
        if line.trim().is_empty() {
            continue;
        }
        let mut frame: Value =
            serde_json::from_str(&line).map_err(|_| "Invalid Claude control response")?;
        if frame["type"] == "system" {
            continue;
        }
        let reply = &frame["response"];
        if frame["type"] != "control_response"
            || reply["request_id"] != id
            || reply["subtype"] != "success"
        {
            return Err("Claude rejected control request".into());
        }
        return Ok(frame["response"]["response"].take());
    }
}

pub(super) async fn configure(
    stdin: &mut ChildStdin,
    lines: &mut Lines<BufReader<tokio::process::ChildStdout>>,
    servers: serde_json::Map<String, Value>,
) -> Result<(), String> {
    if servers.is_empty() {
        return Ok(());
    }

    control(stdin, lines, json!({"subtype":"initialize"})).await?;
    let data = control(
        stdin,
        lines,
        json!({"subtype":"mcp_set_servers","servers":servers}),
    )
    .await?;
    // Claude can report transport errors even in a successful control response.
    if !data["errors"].as_object().is_some_and(|m| m.is_empty())
        || !data["added"]
            .as_array()
            .is_some_and(|a| servers.keys().all(|k| a.iter().any(|v| v == k)))
    {
        return Err("Claude could not connect to configured MCP servers".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_servers_are_scoped_and_cannot_shadow_cgear() {
        let mut policy = ProviderRuntimePolicy {
            runtime_mode: RuntimeMode::ApprovalRequired,
            interaction_mode: InteractionMode::Default,
            cwd: None,
            max_runtime_mode: None,
            env: Default::default(),
            lead_gating: None,
            isolate_external_mcp: false,
        };
        let mut extra = McpServerConfig {
            id: "fixture".into(),
            name: "local tool".into(),
            enabled: true,
            created_at: IsoDateTime::now(),
            updated_at: IsoDateTime::now(),
            transport: McpTransport::Stdio {
                command: "worker".into(),
                args: vec!["--test".into()],
                env: [("PROFILE".into(), "test".into())].into(),
            },
        };
        let mut remote = extra.clone();
        remote.name = "remote".into();
        remote.transport = McpTransport::Http {
            url: "http://localhost/mcp".into(),
            headers: [("X-Test".into(), "value".into())].into(),
        };
        let map = servers(&policy, &[extra.clone(), remote.clone()]).unwrap();
        assert_eq!(
            map["local_tool"],
            json!({"type":"stdio","command":"worker","args":["--test"],"env":{"PROFILE":"test"}})
        );
        assert_eq!(map["remote"]["headers"]["X-Test"], "value");
        remote.name = "local_tool".into();
        assert!(servers(&policy, &[extra.clone(), remote]).is_err());
        extra.name = "Cgear".into();
        assert!(servers(&policy, std::slice::from_ref(&extra)).is_err());
        extra.enabled = false;
        assert!(servers(&policy, &[extra]).unwrap().is_empty());
        policy
            .env
            .insert("CGEAR_MCP_URL".into(), "http://localhost/mcp".into());
        assert!(servers(&policy, &[]).is_err());
    }
}
