use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use cli::{Runner, availability};

pub(super) enum Keyring {
    Mac(Arc<dyn Runner>),
    Linux(Arc<dyn Runner>),
    Unsupported,
}

impl Keyring {
    pub(super) fn native(runner: Arc<dyn Runner>) -> Self {
        if cfg!(target_os = "macos") {
            Self::Mac(runner)
        } else if cfg!(target_os = "linux") {
            Self::Linux(runner)
        } else {
            Self::Unsupported
        }
    }
}

fn validate(key: &str) -> Result<()> {
    if key.is_empty()
        || key.len() > 120
        || key.starts_with(['-', '.'])
        || !key
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c))
    {
        return Err(SecretError::InvalidReference);
    }
    Ok(())
}

#[async_trait]
impl SecretProvider for Keyring {
    fn id(&self) -> &'static str {
        "keyring"
    }
    fn display_name(&self) -> &'static str {
        "OS Keyring"
    }
    fn kind(&self) -> SecretProviderKind {
        SecretProviderKind::Keyring
    }
    fn reference_syntax(&self) -> &'static [&'static str] {
        &["secret://keyring/<key>"]
    }
    fn capabilities(&self) -> SecretProviderCapabilities {
        let supported = !matches!(self, Self::Unsupported);
        SecretProviderCapabilities {
            read: supported,
            write: supported,
            delete: supported,
        }
    }

    async fn health_check(&self) -> SecretProviderHealth {
        availability(match self {
            Self::Mac(cli) => cli
                .run("security", &["default-keychain"], None)
                .await
                .is_ok(),
            Self::Linux(cli) => cli
                .run(
                    "secret-tool",
                    &["search", "cgear-probe", "availability"],
                    None,
                )
                .await
                .is_ok(),
            Self::Unsupported => false,
        })
    }

    async fn resolve(&self, key: &str) -> Result<Secret> {
        validate(key)?;
        match self {
            Self::Linux(cli) => {
                cli.run(
                    "secret-tool",
                    &["lookup", "service", "cgear", "account", key],
                    None,
                )
                .await
            }
            Self::Mac(cli) => {
                let encoded = cli
                    .run(
                        "security",
                        &["find-generic-password", "-s", "cgear", "-a", key, "-w"],
                        None,
                    )
                    .await?;
                let bytes = Zeroizing::new(
                    STANDARD
                        .decode(encoded.trim_end())
                        .map_err(|_| SecretError::InvalidValue)?,
                );
                Ok(Zeroizing::new(
                    std::str::from_utf8(&bytes)
                        .map_err(|_| SecretError::InvalidValue)?
                        .to_owned(),
                ))
            }
            Self::Unsupported => Err(SecretError::Unavailable),
        }
    }

    async fn put(&self, key: &str, secret: &str) -> Result<()> {
        validate(key)?;
        if secret.is_empty()
            || secret.contains('\0')
            || secret.len() > crate::saved_secrets::MAX_SECRET_VALUE_BYTES
        {
            return Err(SecretError::InvalidValue);
        }
        match self {
            Self::Linux(cli) => {
                cli.run(
                    "secret-tool",
                    &[
                        "store",
                        "--label=C-Gear",
                        "service",
                        "cgear",
                        "account",
                        key,
                    ],
                    Some(secret),
                )
                .await?;
            }
            Self::Mac(cli) => {
                // security -i reads a 4096-byte line. Base64 keeps arbitrary input (including
                // newlines and quotes) a single token and avoids binary output conversion.
                let mut line =
                    Zeroizing::new(format!("add-generic-password -U -s cgear -a {key} -w "));
                line.reserve(secret.len().div_ceil(3) * 4 + 1);
                STANDARD.encode_string(secret, &mut line);
                line.push('\n');
                if line.len() >= 4096 {
                    return Err(SecretError::InvalidValue);
                }
                cli.run("security", &["-i"], Some(&line)).await?;
            }
            Self::Unsupported => return Err(SecretError::Unavailable),
        }
        Ok(())
    }

    async fn delete(&self, key: &str) -> Result<()> {
        validate(key)?;
        match self {
            Self::Linux(cli) => {
                cli.run(
                    "secret-tool",
                    &["clear", "service", "cgear", "account", key],
                    None,
                )
                .await?
            }
            Self::Mac(cli) => {
                cli.run(
                    "security",
                    &["delete-generic-password", "-s", "cgear", "-a", key],
                    None,
                )
                .await?
            }
            Self::Unsupported => return Err(SecretError::Unavailable),
        };
        Ok(())
    }
}
