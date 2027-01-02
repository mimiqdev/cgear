//! Server-local secret sources. Only references cross the settings boundary.
pub(crate) mod api;
mod cli;
mod keyring;
pub mod launch;
mod managers;

use std::sync::Arc;

use async_trait::async_trait;
use cgear_contracts::{
    SecretProviderCapabilities, SecretProviderHealth, SecretProviderInfo, SecretProviderKind,
};
use zeroize::Zeroizing;

#[derive(Debug, PartialEq, Eq)]
pub enum SecretError {
    InvalidReference,
    InvalidValue,
    Unavailable,
    ReadOnly,
}

pub type Secret = Zeroizing<String>;
pub type Result<T> = std::result::Result<T, SecretError>;

#[async_trait]
pub trait SecretProvider: Send + Sync {
    fn id(&self) -> &'static str;
    fn kind(&self) -> SecretProviderKind;
    fn display_name(&self) -> &'static str;
    fn reference_syntax(&self) -> &'static [&'static str];
    fn capabilities(&self) -> SecretProviderCapabilities {
        SecretProviderCapabilities {
            read: true,
            write: false,
            delete: false,
        }
    }
    async fn health_check(&self) -> SecretProviderHealth;
    async fn resolve(&self, reference: &str) -> Result<Secret>;
    async fn put(&self, _key: &str, _secret: &str) -> Result<()> {
        Err(SecretError::ReadOnly)
    }
    async fn delete(&self, _key: &str) -> Result<()> {
        Err(SecretError::ReadOnly)
    }
}

#[derive(Clone)]
pub struct SecretProviderRegistry(Vec<Arc<dyn SecretProvider>>);

impl Default for SecretProviderRegistry {
    fn default() -> Self {
        Self::with_runner(Arc::new(cli::Process))
    }
}

impl SecretProviderRegistry {
    pub fn new(providers: Vec<Arc<dyn SecretProvider>>) -> Self {
        Self(providers)
    }

    fn with_runner(runner: Arc<dyn cli::Runner>) -> Self {
        Self::new(vec![
            Arc::new(keyring::Keyring::native(runner.clone())),
            Arc::new(managers::OnePassword(runner.clone())),
            Arc::new(managers::Bitwarden(runner)),
        ])
    }

    pub fn get(&self, id: &str) -> Result<&dyn SecretProvider> {
        self.0
            .iter()
            .find(|p| p.id() == id)
            .map(Arc::as_ref)
            .ok_or(SecretError::InvalidReference)
    }

    pub async fn probe(&self, id: &str) -> Result<SecretProviderInfo> {
        Ok(Self::describe(self.get(id)?).await)
    }

    async fn describe(p: &dyn SecretProvider) -> SecretProviderInfo {
        SecretProviderInfo {
            id: p.id().into(),
            kind: p.kind(),
            display_name: p.display_name().into(),
            capabilities: p.capabilities(),
            health: p.health_check().await,
            reference_syntax: p.reference_syntax().iter().map(|s| s.to_string()).collect(),
        }
    }

    pub async fn list(&self) -> Vec<SecretProviderInfo> {
        futures_util::future::join_all(self.0.iter().map(|p| Self::describe(p.as_ref()))).await
    }

    pub async fn resolve(&self, reference: &str) -> Result<Secret> {
        let (id, path) = route(reference).ok_or(SecretError::InvalidReference)?;
        let secret = self.get(id)?.resolve(path).await?;
        if secret.is_empty() || secret.contains('\0') {
            return Err(SecretError::InvalidValue);
        }
        Ok(secret)
    }
}

// Keep the bw:// form distinct from Secrets Manager IDs.
fn route(reference: &str) -> Option<(&str, &str)> {
    let (scheme, path) = reference.split_once("://")?;
    match scheme {
        "secret" => Some(path.split_once('/').unwrap_or((path, ""))),
        "op" => Some(("1password", path)),
        "bws" => Some(("bitwarden", path)),
        "bw" => Some(("bitwarden", reference)),
        _ => None,
    }
}

fn parts<const N: usize>(path: &str) -> Result<[&str; N]> {
    let parts: [&str; N] = path
        .split('/')
        .collect::<Vec<_>>()
        .try_into()
        .map_err(|_| SecretError::InvalidReference)?;
    if parts
        .iter()
        .any(|s| s.trim().is_empty() || s.starts_with('-') || s.contains(char::is_control))
    {
        return Err(SecretError::InvalidReference);
    }
    Ok(parts)
}

#[cfg(test)]
mod tests;
