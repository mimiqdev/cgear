//! Provider adapters retain plain String maps and clone them for each subprocess.
//! Keep only references there. For a launch with references the cgear child resolves
//! them just before exec, so even a long-lived adapter sees rotations on next spawn.
use super::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    process::{Command, ExitCode},
};

pub const LAUNCH_ENV: &str = "CGEAR_SECRET_LAUNCH";

#[derive(Serialize, Deserialize)]
struct Launch {
    binary: String,
    references: BTreeMap<String, String>,
}

pub fn has_references(env: &BTreeMap<String, String>) -> bool {
    env.values().any(|value| route(value).is_some())
}

pub(crate) fn prepare(binary: &mut String, env: &mut BTreeMap<String, String>) {
    let references: BTreeMap<_, _> = env
        .extract_if(.., |_, value| route(value).is_some())
        .collect();
    if references.is_empty() {
        return;
    }
    let launcher = std::env::current_exe().expect("running cgear executable");
    let launch = Launch {
        binary: std::mem::replace(binary, launcher.to_string_lossy().into_owned()),
        references,
    };
    env.insert(LAUNCH_ENV.into(), serde_json::to_string(&launch).unwrap());
}

impl Launch {
    async fn command(&self, registry: &SecretProviderRegistry) -> Result<Command> {
        let mut cmd = Command::new(&self.binary);
        cmd.env_remove(LAUNCH_ENV);
        for (name, reference) in &self.references {
            let secret = registry.resolve(reference).await?;
            cmd.env(name, secret.as_str());
        }
        Ok(cmd)
    }
}

pub fn run_if_requested() -> Option<ExitCode> {
    let raw = std::env::var_os(LAUNCH_ENV)?;
    let run = || -> anyhow::Result<ExitCode> {
        let launch: Launch = serde_json::from_str(&raw.to_string_lossy())?;
        let mut cmd = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(launch.command(&SecretProviderRegistry::default()))
            .map_err(|_| anyhow::anyhow!("secret unavailable"))?;
        cmd.args(std::env::args_os().skip(1));
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            Err(cmd.exec().into())
        }
        #[cfg(not(unix))]
        {
            Ok(ExitCode::from(cmd.status()?.code().unwrap_or(1) as u8))
        }
    };
    Some(run().unwrap_or_else(|_| {
        eprintln!("Provider launch failed. Check the executable and secret providers.");
        ExitCode::FAILURE
    }))
}
