use super::*;
use cli::{Runner, availability};
use serde::{Deserialize, Deserializer};

pub(super) struct OnePassword(pub Arc<dyn Runner>);

#[async_trait]
impl SecretProvider for OnePassword {
    fn id(&self) -> &'static str {
        "1password"
    }
    fn display_name(&self) -> &'static str {
        "1Password"
    }
    fn kind(&self) -> SecretProviderKind {
        SecretProviderKind::OnePassword
    }
    fn reference_syntax(&self) -> &'static [&'static str] {
        &[
            "secret://1password/<vault>/<item>/<field>",
            "op://<vault>/<item>/<field>",
        ]
    }
    async fn health_check(&self) -> SecretProviderHealth {
        availability(self.0.run("op", &["whoami"], None).await.is_ok())
    }
    async fn resolve(&self, path: &str) -> Result<Secret> {
        parts::<3>(path)?;
        self.0
            .run(
                "op",
                &["read", "--no-newline", &format!("op://{path}")],
                None,
            )
            .await
    }
}

pub(super) struct Bitwarden(pub Arc<dyn Runner>);

// Deserialize only the fields we need. The original JSON buffer and all extracted
// values are cleared on drop, including when no requested field exists.
fn optional_secret<'de, D: Deserializer<'de>>(
    d: D,
) -> std::result::Result<Option<Secret>, D::Error> {
    Ok(Option::<String>::deserialize(d)?.map(Zeroizing::new))
}

#[derive(Deserialize)]
struct Item {
    #[serde(default, deserialize_with = "optional_secret")]
    value: Option<Secret>,
    #[serde(default, deserialize_with = "optional_secret")]
    notes: Option<Secret>,
    login: Option<Login>,
    fields: Option<Vec<Field>>,
}
#[derive(Deserialize)]
struct Login {
    #[serde(default, deserialize_with = "optional_secret")]
    username: Option<Secret>,
    #[serde(default, deserialize_with = "optional_secret")]
    password: Option<Secret>,
}
#[derive(Deserialize)]
struct Field {
    name: Option<String>,
    #[serde(default, deserialize_with = "optional_secret")]
    value: Option<Secret>,
}

#[async_trait]
impl SecretProvider for Bitwarden {
    fn id(&self) -> &'static str {
        "bitwarden"
    }
    fn display_name(&self) -> &'static str {
        "Bitwarden"
    }
    fn kind(&self) -> SecretProviderKind {
        SecretProviderKind::Bitwarden
    }
    fn reference_syntax(&self) -> &'static [&'static str] {
        &[
            "secret://bitwarden/<id>",
            "bws://<id>",
            "bw://<item>/<field>",
        ]
    }
    async fn health_check(&self) -> SecretProviderHealth {
        availability(
            self.0.run("bws", &["--version"], None).await.is_ok()
                || self.0.run("bw", &["--version"], None).await.is_ok(),
        )
    }
    async fn resolve(&self, path: &str) -> Result<Secret> {
        let (json, field) = if let Some(path) = path.strip_prefix("bw://") {
            let [id, field] = parts(path)?;
            (
                self.0.run("bw", &["get", "item", id], None).await?,
                Some(field),
            )
        } else {
            let [id] = parts(path)?;
            (
                self.0
                    .run("bws", &["secret", "get", id, "--output", "json"], None)
                    .await?,
                None,
            )
        };
        let item: Item = serde_json::from_str(&json).map_err(|_| SecretError::InvalidValue)?;
        match field {
            None => item.value,
            Some("username") => item.login.and_then(|l| l.username),
            Some("password") => item.login.and_then(|l| l.password),
            Some("notes") => item.notes,
            Some(name) => item
                .fields
                .unwrap_or_default()
                .into_iter()
                .find(|f| f.name.as_deref() == Some(name))
                .and_then(|f| f.value),
        }
        .ok_or(SecretError::InvalidValue)
    }
}
