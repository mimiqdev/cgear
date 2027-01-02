use super::*;
use keyring::Keyring;
use std::sync::Mutex;

#[derive(Default)]
struct Manager {
    value: Mutex<String>,
}

#[async_trait]
impl cli::Runner for Manager {
    async fn run(&self, program: &str, args: &[&str], stdin: Option<&str>) -> Result<Secret> {
        let mut stored = self.value.lock().unwrap();
        let output = match (program, args, stdin) {
            ("secret-tool", ["store", "--label=C-Gear", "service", "cgear", "account", "token"], Some(value)) => {
                *stored = value.into();
                String::new()
            }
            ("security", ["-i"], Some(input)) => {
                assert_eq!(input.lines().count(), 1);
                *stored = input.trim_end().strip_prefix("add-generic-password -U -s cgear -a token -w ").unwrap().into();
                String::new()
            }
            ("security", ["find-generic-password", "-s", "cgear", "-a", "token", "-w"], None) => format!("{stored}\n"),
            ("secret-tool", ["lookup", "service", "cgear", "account", "token"], None) => stored.clone(),
            ("security", ["delete-generic-password", "-s", "cgear", "-a", "token"], None)
            | ("secret-tool", ["clear", "service", "cgear", "account", "token"], None) => {
                stored.clear();
                String::new()
            }
            ("op", ["read", "--no-newline", "op://Work/Test Item/api"], None) => " token\n".into(),
            ("bws", ["secret", "get", "abc", "--output", "json"], None) => r#"{"value":"bws token","note":"ignore"}"#.into(),
            ("bw", ["get", "item", "service"], None) => r#"{"login":{"username":"user","password":"pass"},"fields":[{"name":"key","value":"secret"}],"notes":"text"}"#.into(),
            ("bw", ["get", "item", "bad"], None) => "malformed private response".into(),
            ("bws", ["--version"], None) => return Err(SecretError::Unavailable),
            ("bw", ["--version"], None) | ("op", ["whoami"], None)
            | ("security", ["default-keychain"], None) | ("secret-tool", ["search", "cgear-probe", "availability"], None) => "private account metadata".into(),
            _ => panic!("unexpected manager invocation"),
        };
        Ok(Zeroizing::new(output))
    }
}

#[tokio::test]
async fn both_keyrings_use_stdin_and_preserve_whitespace_and_command_characters() {
    let cli = Arc::new(Manager::default());
    for ring in [Keyring::Mac(cli.clone()), Keyring::Linux(cli.clone())] {
        let registry = SecretProviderRegistry::new(vec![Arc::new(ring)]);
        let p = registry.get("keyring").unwrap();
        let value = " \n'abc\" \\ $()\n你好  ";
        p.put("token", value).await.unwrap();
        assert_eq!(
            registry
                .resolve("secret://keyring/token")
                .await
                .unwrap()
                .as_str(),
            value
        );
        p.delete("token").await.unwrap();
        assert!(cli.value.lock().unwrap().is_empty());
        for key in ["", ".", "..", "-w", "bad/name", "abc\nquit", "a b"] {
            assert_eq!(p.put(key, value).await, Err(SecretError::InvalidReference));
            assert_eq!(p.delete(key).await, Err(SecretError::InvalidReference));
        }
        assert_eq!(p.put("token", "").await, Err(SecretError::InvalidValue));
    }
    assert_eq!(
        Keyring::Mac(cli).put("token", &"x".repeat(4096)).await,
        Err(SecretError::InvalidValue)
    );
}

#[tokio::test]
async fn password_manager_aliases_and_health_are_read_only() {
    let registry = SecretProviderRegistry::with_runner(Arc::new(Manager::default()));
    for (reference, expected) in [
        ("op://Work/Test Item/api", " token\n"),
        ("secret://1password/Work/Test Item/api", " token\n"),
        ("secret://bitwarden/abc", "bws token"),
        ("bws://abc", "bws token"),
        ("bw://service/password", "pass"),
        ("bw://service/username", "user"),
        ("bw://service/notes", "text"),
        ("bw://service/key", "secret"),
    ] {
        assert_eq!(
            registry.resolve(reference).await.unwrap().as_str(),
            expected
        );
    }
    for id in ["1password", "bitwarden"] {
        let p = registry.get(id).unwrap();
        assert_eq!(p.put("key", "value").await, Err(SecretError::ReadOnly));
        assert_eq!(p.delete("key").await, Err(SecretError::ReadOnly));
        assert_eq!(p.health_check().await, SecretProviderHealth::Available);
    }
    let rows = registry.list().await;
    assert_eq!(rows.len(), 3);
    assert!(!serde_json::to_string(&rows).unwrap().contains("private"));
}

#[tokio::test]
async fn invalid_refs_and_malformed_manager_responses_never_echo_values() {
    let registry = SecretProviderRegistry::with_runner(Arc::new(Manager::default()));
    for reference in [
        "plain",
        "secret://unknown/path",
        "op://vault//field",
        "bw://--help/password",
        "bws://abc/extra",
        "bw://service/missing",
        "bw://bad/password",
    ] {
        let error = registry.resolve(reference).await.unwrap_err();
        assert!(!format!("{error:?}").contains("private"));
    }
}
