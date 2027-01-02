use cgear_contracts::{SecretProviderCapabilities, SecretProviderHealth, SecretProviderKind};
use cgear_server::secrets::{Result, Secret, SecretError, SecretProvider, SecretProviderRegistry};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct Keyring(Mutex<Option<(String, Secret)>>);

pub fn registry() -> SecretProviderRegistry {
    SecretProviderRegistry::new(vec![Arc::new(Keyring::default())])
}

#[async_trait::async_trait]
impl SecretProvider for Keyring {
    fn id(&self) -> &'static str {
        "keyring"
    }
    fn kind(&self) -> SecretProviderKind {
        SecretProviderKind::Keyring
    }
    fn display_name(&self) -> &'static str {
        "Mock Keyring"
    }
    fn reference_syntax(&self) -> &'static [&'static str] {
        &["secret://keyring/<key>"]
    }
    fn capabilities(&self) -> SecretProviderCapabilities {
        SecretProviderCapabilities {
            read: true,
            write: true,
            delete: true,
        }
    }
    async fn health_check(&self) -> SecretProviderHealth {
        SecretProviderHealth::Available
    }
    async fn resolve(&self, key: &str) -> Result<Secret> {
        self.0
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(name, _)| name == key)
            .map(|(_, secret)| secret.clone())
            .ok_or(SecretError::Unavailable)
    }
    async fn put(&self, key: &str, secret: &str) -> Result<()> {
        *self.0.lock().unwrap() = Some((key.into(), Secret::new(secret.into())));
        Ok(())
    }
    async fn delete(&self, key: &str) -> Result<()> {
        self.0.lock().unwrap().take_if(|(name, _)| name == key);
        Ok(())
    }
}
