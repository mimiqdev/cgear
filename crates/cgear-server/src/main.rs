mod cli;

use std::io::{Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use anyhow::Context;
use clap::{Args, Parser, Subcommand};
use cgear_contracts::{
    CommandId, CommandReceiptStatus, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderInstanceId, RuntimeMode, SessionId,
};
use cgear_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService,
};
use cgear_provider_antigravity::{AntigravityAdapterConfig, AntigravityProviderAdapter};
use cgear_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use cgear_provider_pi::{PI_INHERIT_MODEL_SLUG, PiAdapterConfig, PiProviderAdapter};
use cgear_server::provider_stream::streaming_provider;
use cgear_server::auth::{
    create_invite, default_scopes, revoke_session, runtime_mode_from_str, runtime_mode_to_str,
};
use cgear_server::lock::ServerLock;
use cgear_server::{AppState, start_server_with_shutdown};

use crate::cli::CliOutcome;

#[derive(Debug, Parser)]
#[command(
    name = "cgear",
    version,
    about = "Headless direct-IP c-gear server",
    after_help = "Exit codes:\n  0  Success (for `doctor`, no failing checks; warnings also fail with --strict)\n  1  Runtime error, missing/invalid database, or failed diagnostic check\n  2  Invalid CLI arguments or usage error"
)]
struct Cli {
    /// Directory containing cgear.db and server-local state.
    #[arg(long, global = true)]
    data_dir: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Run the HTTP + WebSocket + MCP server.
    Serve(ServeArgs),
    /// Create a single-use pairing invite code.
    Invite(InviteArgs),
    /// Print environment, projects, and pairing sessions (read-only).
    Status(StatusArgs),
    /// Inspect local data directory, database integrity, schema, and headless readiness (read-only).
    Doctor(DoctorArgs),
    /// Revoke a paired session.
    Revoke(RevokeArgs),
    /// Pair this server with a remote peer using a single-use invite code.
    PeerPair(PeerPairArgs),
    /// Check for or install a verified cgear server release update.
    Update(UpdateArgs),
}

#[derive(Debug, Args)]
struct ServeArgs {
    #[arg(long, default_value = "127.0.0.1")]
    host: String,
    #[arg(long, default_value_t = 7319)]
    port: u16,
    /// Display name stored in environment metadata on first run.
    #[arg(long)]
    name: Option<String>,
    /// Project directory to register idempotently at startup (repeatable).
    #[arg(long = "project")]
    projects: Vec<PathBuf>,
    /// Host-wide runtime mode ceiling.
    #[arg(long = "max-permission", value_parser = parse_runtime_mode_arg, default_value = "full-access")]
    max_permission: RuntimeMode,
    /// Allow full-access administrators to apply saved executable paths on explicit refresh.
    #[arg(long)]
    allow_provider_path_refresh: bool,
    /// Path to the `pi` executable.
    #[arg(long)]
    pi_bin: Option<String>,
    /// Path to the `codex` executable.
    #[arg(long)]
    codex_bin: Option<String>,
    /// Path to the `agy` (Antigravity) executable.
    #[arg(long)]
    agy_bin: Option<String>,
    /// Register the optional Claude Code driver with this executable.
    #[arg(long)]
    claude_bin: Option<String>,
    /// Register an optional generic ACP agent (`id[\\:display_name]=command` or JSON with `instanceId`; repeatable).
    #[arg(long = "acp-agent")]
    acp_agents: Vec<String>,
    /// Optional Antigravity `--gemini-dir` profile directory (also read from `CGEAR_AGY_GEMINI_DIR`).
    #[arg(long)]
    agy_gemini_dir: Option<PathBuf>,
    /// Optional directory containing packaged NSH Web UI assets (auto-detected next to the binary or in `<data_dir>/web` when omitted).
    #[arg(long)]
    web_dir: Option<PathBuf>,
    /// Optional Chromium binary path for server-side `preview_*` tools (also read from `CGEAR_PREVIEW_BROWSER_BIN`).
    #[arg(long)]
    preview_browser_bin: Option<PathBuf>,
    /// Idle timeout in seconds before reaping the lazy preview Chromium process (default: 600).
    #[arg(long)]
    preview_idle_timeout_secs: Option<u64>,
    /// Comma-separated additional allowed origins (`scheme://host[:port]`) for `preview_*` tools.
    #[arg(long)]
    preview_allowed_origins: Option<String>,
    /// Emit a single structured JSON readiness line to stdout once bound and ready (logs go to stderr).
    #[arg(long)]
    ready_json: bool,
}

#[derive(Debug, Args)]
struct InviteArgs {
    /// Reachable host, IP, or DNS name to advertise in the pairing link or --json payload (must not be 0.0.0.0 or ::).
    #[arg(long, value_parser = cli::invite::parse_invite_host_arg)]
    host: Option<String>,
    /// Port to advertise in the pairing link or --json payload (defaults to the active server port, or 7319).
    #[arg(long, value_parser = clap::value_parser!(u16).range(1..=65535))]
    port: Option<u16>,
    /// Advertise an HTTPS/WSS endpoint (`https://` in the pairing link, `"useTls": true` in --json).
    #[arg(long)]
    tls: bool,
    /// Allow workspace reads and terminal observation only. Applies to all threads in this environment.
    #[arg(long, conflicts_with = "max_permission")]
    read_only_with_terminals: bool,
    #[arg(long)]
    label: Option<String>,
    /// Invite lifetime in seconds, from 1 second through 30 days.
    #[arg(long, default_value_t = cgear_server::auth::DEFAULT_INVITE_TTL_SECS,
        value_parser = clap::value_parser!(u64).range(1..=cgear_server::auth::MAX_INVITE_TTL_SECS))]
    ttl_secs: u64,
    #[arg(long = "max-permission", value_parser = parse_runtime_mode_arg, default_value = "full-access")]
    max_permission: RuntimeMode,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct StatusArgs {
    /// Emit machine-readable JSON to stdout (including on errors).
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
#[command(
    after_help = "Exit codes:\n  0  No failing checks (warnings allowed unless --strict is passed)\n  1  One or more checks failed (or warnings present with --strict)\n  2  Invalid CLI arguments"
)]
struct DoctorArgs {
    /// Emit a structured JSON diagnostic report to stdout (never prints secrets).
    #[arg(long)]
    json: bool,
    /// Treat warnings as failures (exit code 1).
    #[arg(long)]
    strict: bool,
}

#[derive(Debug, Args)]
struct RevokeArgs {
    session_id: String,
}

#[derive(Debug, Args)]
struct PeerPairArgs {
    #[arg(long)]
    host: String,
    #[arg(long)]
    port: u16,
    /// Connect to the peer using HTTPS/WSS.
    #[arg(long)]
    tls: bool,
    /// Single-use pairing invite code. Reads from stdin when omitted.
    #[arg(long)]
    code: Option<String>,
    /// Friendly label for the linked peer.
    #[arg(long)]
    label: Option<String>,
    /// Maximum runtime mode permitted over this peer link.
    #[arg(long = "max-permission", value_parser = parse_runtime_mode_arg)]
    max_permission: Option<RuntimeMode>,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct UpdateArgs {
    /// Update channel to check or install (`stable` or `nightly`).
    #[arg(long, default_value = "stable", value_parser = parse_update_channel_arg)]
    channel: cgear_contracts::UpdateChannel,
    /// Release tag to check or install (e.g. v0.2.0). Overrides --channel.
    #[arg(long)]
    version: Option<String>,
    /// Check for an available update without downloading or replacing files.
    #[arg(long)]
    check: bool,
    /// Restart managed systemd user `cgear.service` after replacing the binary.
    #[arg(long)]
    restart: bool,
    /// Emit machine-readable JSON to stdout.
    #[arg(long)]
    json: bool,
}

fn parse_update_channel_arg(raw: &str) -> Result<cgear_contracts::UpdateChannel, String> {
    cgear_server::updater::parse_update_channel(raw).map_err(|err| format!("{err:#}"))
}

fn parse_runtime_mode_arg(raw: &str) -> Result<RuntimeMode, String> {
    runtime_mode_from_str(raw).ok_or_else(|| {
        format!(
            "invalid runtime mode `{raw}`; expected one of: approval-required, auto-accept-edits, auto, full-access"
        )
    })
}

fn default_data_dir() -> PathBuf {
    if let Ok(home) = std::env::var("HOME")
        && !home.is_empty()
    {
        return PathBuf::from(home).join(".local/share/cgear");
    }
    PathBuf::from(".cgear")
}

/// Resolve the Web UI directory for `cgear serve`.
///
/// An explicit `--web-dir` is always honored as-is. Otherwise, probe standard
/// bundled locations in order for a directory containing `index.html`:
/// 1. `<exe_dir>/web`
/// 2. `<exe_dir>/../share/cgear/web`
/// 3. `<data_dir>/web`
///
/// Returns `None` when no bundled Web UI is found (API-only mode).
fn resolve_web_dir(
    explicit: Option<PathBuf>,
    exe_dir: Option<&Path>,
    data_dir: &Path,
) -> Option<PathBuf> {
    if let Some(path) = explicit {
        return Some(path);
    }
    let mut candidates = Vec::with_capacity(3);
    if let Some(dir) = exe_dir {
        candidates.push(dir.join("web"));
        candidates.push(dir.join("..").join("share").join("cgear").join("web"));
    }
    candidates.push(data_dir.join("web"));
    candidates
        .into_iter()
        .find(|candidate| candidate.join("index.html").is_file())
}

fn main() -> ExitCode {
    if let Some(status) = cgear_server::secrets::launch::run_if_requested() {
        return status;
    }
    let cli = match Cli::try_parse() {
        Ok(cli) => cli,
        Err(err) => {
            let code = if err.use_stderr() {
                cli::EXIT_USAGE
            } else {
                cli::EXIT_OK
            };
            let _ = err.print();
            return ExitCode::from(u8::try_from(code).unwrap_or(2));
        }
    };
    if matches!(cli.command, Commands::Serve(_)) {
        // Resolve login-shell PATH before starting the multithreaded Tokio runtime.
        cgear_server::login_path::ensure_macos_login_shell_path();
    }
    let data_dir = cli.data_dir.unwrap_or_else(default_data_dir);

    let outcome = match cli.command {
        Commands::Serve(args) => {
            let rt = match tokio::runtime::Runtime::new() {
                Ok(rt) => rt,
                Err(err) => {
                    return CliOutcome::error(format!("failed to start async runtime: {err}"))
                        .into_exit_code();
                }
            };
            from_result(rt.block_on(run_serve(data_dir, args)))
        }
        Commands::Invite(args) => from_result(run_invite(data_dir, args)),
        Commands::Status(args) => cli::run_status(&data_dir, args.json),
        Commands::Doctor(args) => cli::doctor::run_doctor(&data_dir, args.json, args.strict),
        Commands::Revoke(args) => from_result(run_revoke(data_dir, args)),
        Commands::PeerPair(args) => {
            let rt = match tokio::runtime::Runtime::new() {
                Ok(rt) => rt,
                Err(err) => {
                    return CliOutcome::error(format!("failed to start async runtime: {err}"))
                        .into_exit_code();
                }
            };
            from_result(rt.block_on(run_peer_pair(data_dir, args)))
        }
        Commands::Update(args) => cli::update::run_update(
            &data_dir,
            args.channel,
            args.version.as_deref(),
            args.check,
            args.restart,
            args.json,
        ),
    };
    outcome.into_exit_code()
}

fn from_result(result: anyhow::Result<()>) -> CliOutcome {
    match result {
        Ok(()) => CliOutcome::ok(),
        Err(err) => CliOutcome::error(format!("{err:#}")),
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ReadyEvent {
    #[serde(rename = "type")]
    kind: &'static str,
    host: String,
    port: u16,
    environment_id: cgear_contracts::EnvironmentId,
    server_public_key: String,
    version: String,
}

// Settings must stay reachable to repair a broken provider. Discard its saved
// command, arguments and environment together, preserving the host's executable.
fn startup_config<T>(
    resolved: Result<T, cgear_core::effect_worker::ProviderRefreshError>,
    host_binary: Option<&str>,
    default_binary: &str,
    fallback: impl FnOnce(&str) -> T,
) -> T {
    resolved.unwrap_or_else(|error| {
        tracing::warn!(%error, "Invalid provider configuration, using startup defaults");
        fallback(host_binary.unwrap_or(default_binary))
    })
}

async fn run_serve(data_dir: PathBuf, args: ServeArgs) -> anyhow::Result<()> {
    if args.ready_json {
        // Keep stdout reserved for the structured readiness JSON line.
        let _ = tracing_subscriber::fmt()
            .with_target(false)
            .with_writer(std::io::stderr)
            .try_init();
    } else {
        let _ = tracing_subscriber::fmt().with_target(false).try_init();
    }
    cgear_core::persistence::ensure_private_dir(&data_dir)
        .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
    let mut server_lock = ServerLock::acquire(&data_dir, &args.host, args.port)?;
    let db_path = data_dir.join("cgear.db");
    let db = Database::open(&db_path)?;

    let display_name = args
        .name
        .clone()
        .unwrap_or_else(cgear_core::default_server_display_name);
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: args.max_permission,
            display_name,
            ..Default::default()
        },
    );
    orchestrator.set_topic_cwd_root(data_dir.join("topic-cwd"));
    let meta = orchestrator.get_or_init_environment_meta()?;
    if let Some(ref name) = args.name {
        orchestrator.set_environment_display_name(name)?;
    }
    let recovery = ProviderRuntimeRecoveryService::recover_on_startup(&orchestrator).await?;
    tracing::info!(
        interrupted_runs = recovery.interrupted_runs,
        interrupted_threads = recovery.interrupted_threads,
        cancelled_requests = recovery.cancelled_requests,
        interrupted_tasks = recovery.interrupted_tasks,
        settled_effects = recovery.settled_effects,
        stopped_sessions = recovery.stopped_sessions,
        continued_threads = recovery.continued_threads,
        "startup recovery complete"
    );

    let saved_settings = {
        let db = orchestrator.db().lock().expect("database mutex poisoned");
        cgear_core::SettingsStore::get_server_settings(db.connection())?
    };
    let allow_persisted_provider_overrides =
        args.allow_provider_path_refresh && args.max_permission == RuntimeMode::FullAccess;

    use cgear_server::provider_config::{
        AntigravityLaunchSpec, CodexLaunchSpec, PiLaunchSpec, resolve_antigravity_config,
        resolve_codex_config, resolve_pi_config,
    };
    // A reference must travel with its intended executable and arguments. Keep
    // unrelated built-ins on their normal CLI defaults until explicit refresh.
    let defaults = cgear_contracts::ServerSettings::default();
    let startup_settings = |id: &str| {
        if allow_persisted_provider_overrides
            && saved_settings.providers.get(id)
                .is_some_and(|entry| cgear_server::secrets::launch::has_references(&entry.env))
        {
            &saved_settings
        } else {
            &defaults
        }
    };
    let pi_instance_id = ProviderInstanceId::new("pi");
    let pi_spec = PiLaunchSpec::from_startup(
        pi_instance_id.clone(), args.pi_bin, data_dir.join("pi-extensions"),
    );
    let codex_spec = CodexLaunchSpec::from_startup(ProviderInstanceId::new("codex"), args.codex_bin);
    let agy_override = args.agy_gemini_dir.clone()
        .or_else(|| std::env::var_os("CGEAR_AGY_GEMINI_DIR").map(PathBuf::from));
    let agy_spec = AntigravityLaunchSpec::from_startup(
        ProviderInstanceId::new("antigravity"), args.agy_bin, agy_override,
    );
    let pi_config = startup_config(
        resolve_pi_config(&pi_spec, startup_settings("pi")),
        pi_spec.launch_binary_override.as_deref(),
        &pi_spec.default_binary,
        |bin| PiAdapterConfig::new(pi_instance_id.clone())
            .with_binary_path(bin)
            .with_extension_cache_dir(pi_spec.extension_cache_dir.clone()),
    );
    let codex_config = startup_config(
        resolve_codex_config(&codex_spec, startup_settings("codex")),
        codex_spec.launch_binary_override.as_deref(),
        &codex_spec.default_binary,
        |bin| CodexAdapterConfig::new(codex_spec.instance_id.clone()).with_binary_path(bin),
    );
    let agy_config = startup_config(
        resolve_antigravity_config(&agy_spec, startup_settings("antigravity")),
        agy_spec.launch_binary_override.as_deref(),
        &agy_spec.default_binary,
        |bin| AntigravityAdapterConfig::new(agy_spec.instance_id.clone()).with_binary_path(bin),
    );
    let pi_adapter = Arc::new(PiProviderAdapter::new(pi_config));
    let codex_adapter = Arc::new(CodexProviderAdapter::new(codex_config));
    let agy_adapter = Arc::new(AntigravityProviderAdapter::new(agy_config));

    let pi_enabled = saved_settings
        .providers
        .get("pi")
        .map(|e| e.enabled)
        .unwrap_or(true);
    let codex_enabled = saved_settings
        .providers
        .get("codex")
        .map(|e| e.enabled)
        .unwrap_or(true);
    let agy_enabled = saved_settings
        .providers
        .get("antigravity")
        .map(|e| e.enabled)
        .unwrap_or(true);

    let registry = ProviderRegistry::new();
    registry.register(streaming_provider(pi_adapter), "Pi", pi_enabled);
    registry.register(streaming_provider(codex_adapter), "Codex", codex_enabled);
    registry.register(streaming_provider(agy_adapter), "Antigravity", agy_enabled);
    let claude_config = |spec: &cgear_server::ClaudeLaunchSpec, settings: &cgear_contracts::ServerSettings| {
        startup_config(
            cgear_server::provider_config::resolve_claude_config(spec, settings),
            spec.launch_binary_override.as_deref(),
            &spec.default_binary,
            |bin| (bin.to_owned(), Vec::new(), Default::default()),
        )
    };
    let mut claude_is_persisted = false;
    let claude_spec = if let Some(binary) = args.claude_bin.clone() {
        let instance_id = ProviderInstanceId::new(cgear_server::CLAUDE_INSTANCE_ID);
        let claude_enabled = saved_settings
            .providers
            .get(cgear_server::CLAUDE_INSTANCE_ID)
            .map(|e| e.enabled)
            .unwrap_or(true);
        let spec = cgear_server::ClaudeLaunchSpec::from_startup(instance_id.clone(), Some(binary));
        let (binary, extra_args, env) = claude_config(&spec, startup_settings(instance_id.as_str()));
        let adapter = cgear_provider_claude::ClaudeAdapter::new(instance_id, binary)
            .with_extra_args(extra_args)
            .with_extra_env(env);
        registry.register(streaming_provider(Arc::new(adapter)), "Claude", claude_enabled);
        Some(spec)
    } else if allow_persisted_provider_overrides
        && let Some(claude_entry) = saved_settings.providers.get(cgear_server::CLAUDE_INSTANCE_ID)
        // driver-branch-ok: startup adapter registration for persisted optional Claude entry.
        && claude_entry.driver == cgear_contracts::ProviderDriverKind::ClaudeAgent
    {
        claude_is_persisted = true;
        let instance_id = ProviderInstanceId::new(cgear_server::CLAUDE_INSTANCE_ID);
        let spec = cgear_server::ClaudeLaunchSpec::from_startup(instance_id.clone(), None);
        let (binary, extra_args, env) = claude_config(&spec, &saved_settings);
        let display_name = claude_entry
            .display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("Claude")
            .to_owned();
        let adapter = cgear_provider_claude::ClaudeAdapter::new(instance_id, binary)
            .with_extra_args(extra_args)
            .with_extra_env(env);
        registry.register(streaming_provider(Arc::new(adapter)), display_name, claude_entry.enabled);
        Some(spec)
    } else {
        None
    };

    let mut cli_acp_agents = std::collections::BTreeMap::new();
    for raw in &args.acp_agents {
        let (id, entry) =
            cgear_server::parse_acp_agent_arg(raw).map_err(|msg| anyhow::anyhow!("{msg}"))?;
        if cli_acp_agents.contains_key(&id) {
            return Err(anyhow::anyhow!("duplicate --acp-agent instanceId `{id}`"));
        }
        cli_acp_agents.insert(id, entry);
    }
    cgear_server::validate_acp_agent_configs(&cli_acp_agents)
        .map_err(|msg| anyhow::anyhow!("{msg}"))?;
    let cli_acp_ids: std::collections::HashSet<String> = cli_acp_agents
        .keys()
        .map(|id| id.trim().to_owned())
        .collect();

    let (merged_acp_agents, acp_warnings) = cgear_server::resolve_startup_acp_agents(
        &cli_acp_agents,
        &saved_settings.providers,
        args.allow_provider_path_refresh,
        args.max_permission,
    );
    for warning in acp_warnings {
        tracing::warn!("{warning}");
    }

    let mut cli_acp_specs = Vec::new();
    let mut persisted_acp_specs = Vec::new();
    for (id, entry) in &merged_acp_agents {
        let spec = cgear_server::AcpLaunchSpec::from_entry(id, entry)
            .map_err(|err| anyhow::anyhow!("{err}"))?;
        let adapter = cgear_provider_acp::AcpProviderAdapter::new(spec.to_adapter_config());
        registry.register(streaming_provider(Arc::new(adapter)), spec.display_name.clone(), entry.enabled);
        if cli_acp_ids.contains(spec.instance_id.as_str()) {
            cli_acp_specs.push(spec);
        } else {
            persisted_acp_specs.push(spec);
        }
    }

    // The same host opt-in gates subsequent refreshes.
    if allow_persisted_provider_overrides {
        use cgear_server::{ConfiguredProviderRebuilder, ProviderLaunchSpec};
        let rebuilder = ConfiguredProviderRebuilder::new()
            .with_spec(ProviderLaunchSpec::Pi(pi_spec))
            .with_spec(ProviderLaunchSpec::Codex(codex_spec))
            .with_spec(ProviderLaunchSpec::Antigravity(agy_spec));
        if let Some(spec) = claude_spec {
            if claude_is_persisted {
                rebuilder.register_persisted(ProviderLaunchSpec::Claude(spec));
            } else {
                rebuilder.register(ProviderLaunchSpec::Claude(spec));
            }
        }
        for spec in cli_acp_specs {
            rebuilder.register_cli_acp(spec);
        }
        for spec in persisted_acp_specs {
            rebuilder.register_persisted_acp(spec);
        }
        registry.set_instance_rebuilder(Arc::new(rebuilder));
    }

    for project in &args.projects {
        let workspace_root = std::fs::canonicalize(project).unwrap_or_else(|_| project.clone());
        let workspace_root_str = workspace_root.to_string_lossy().into_owned();
        let already_registered = {
            let db = orchestrator.db().lock().expect("database mutex poisoned");
            ProjectionStore::list_projects(db.connection(), true)?
                .iter()
                .any(|existing| existing.workspace_root == workspace_root_str)
        };
        if already_registered {
            continue;
        }
        let title = workspace_root
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| workspace_root_str.clone());
        let receipt = orchestrator
            .dispatch(OrchestrationCommand::ProjectCreate {
                command_id: CommandId::generate(),
                project_id: ProjectId::generate(),
                title,
                workspace_root: workspace_root_str,
                default_model_selection: Some(ModelSelection {
                    instance_id: pi_instance_id.clone(),
                    model: PI_INHERIT_MODEL_SLUG.to_owned(),
                    options: Vec::new(),
                }),
            })
            .await?;
        if receipt.status == CommandReceiptStatus::Rejected {
            tracing::warn!(
                workspace = %workspace_root.display(),
                error = receipt.error.as_deref().unwrap_or("rejected"),
                "failed to register project"
            );
        }
    }

    let listener = tokio::net::TcpListener::bind((args.host.as_str(), args.port))
        .await
        .with_context(|| format!("failed to bind {}:{}", args.host, args.port))?;
    let addr = listener.local_addr()?;
    server_lock.update_endpoint(&addr.ip().to_string(), addr.port())?;
    let mut preview_config =
        cgear_server::preview_browser::PreviewBrowserConfig::from_env(addr.port());
    if let Some(bin) = args.preview_browser_bin.clone() {
        preview_config.browser_bin = Some(bin);
    }
    if let Some(secs) = args.preview_idle_timeout_secs {
        preview_config.idle_timeout = std::time::Duration::from_secs(secs.max(1));
    }
    if let Some(raw_origins) = args.preview_allowed_origins.as_deref() {
        preview_config.allowed_origins =
            cgear_server::preview_browser::parse_allowed_origins_env(raw_origins);
    }
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf));
    let resolved_web_dir = resolve_web_dir(args.web_dir.clone(), exe_dir.as_deref(), &data_dir);
    if let Some(ref dir) = resolved_web_dir {
        tracing::info!(
            web_dir = %dir.display(),
            auto_detected = args.web_dir.is_none(),
            "serving web UI"
        );
    }
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        data_dir.join("worktrees"),
    )
    .with_data_dir(data_dir.clone())
    .with_web_dir(resolved_web_dir)
    .with_preview_browser_config(preview_config);
    let worker = EffectWorker::start(orchestrator.clone(), registry.clone());
    let warm_registry = registry.clone();
    tokio::spawn(async move {
        warm_registry.warm_descriptors().await;
    });
    let shutdown_handle = worker.shutdown_handle();
    let shutdown_orch = orchestrator.clone();
    let reconciled_on_signal = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let reconciled_flag = Arc::clone(&reconciled_on_signal);

    tracing::info!(
        %addr,
        mcp_endpoint = state.mcp_registry.endpoint(),
        "cgear listening"
    );

    if args.ready_json {
        let event = ReadyEvent {
            kind: "ready",
            host: addr.ip().to_string(),
            port: addr.port(),
            environment_id: meta.environment_id.clone(),
            server_public_key: state.identity.public_key_b64().to_owned(),
            version: state.version.clone(),
        };
        let line = serde_json::to_string(&event)?;
        let mut stdout = std::io::stdout().lock();
        writeln!(stdout, "{line}")?;
        stdout.flush()?;
    }

    let result = start_server_with_shutdown(listener, state, async move {
        shutdown_signal().await;
        // Stop lanes, freeze/abort provider event ingestion, and commit shutdown
        // reconciliation BEFORE Axum drains HTTP/WS connections or provider children exit.
        shutdown_handle.prepare_for_shutdown().await;
        match ProviderRuntimeRecoveryService::recover_on_shutdown(&shutdown_orch) {
            Ok(summary) => {
                reconciled_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                tracing::info!(
                    interrupted_runs = summary.interrupted_runs,
                    interrupted_threads = summary.interrupted_threads,
                    cancelled_requests = summary.cancelled_requests,
                    interrupted_tasks = summary.interrupted_tasks,
                    settled_effects = summary.settled_effects,
                    stopped_sessions = summary.stopped_sessions,
                    "shutdown recovery complete"
                );
            }
            Err(err) => {
                tracing::warn!(error = %err, "shutdown recovery failed");
            }
        }
    })
    .await;
    if !reconciled_on_signal.load(std::sync::atomic::Ordering::SeqCst) {
        worker.prepare_for_shutdown().await;
        if let Err(err) = ProviderRuntimeRecoveryService::recover_on_shutdown(&orchestrator) {
            tracing::warn!(error = %err, "shutdown recovery failed");
        }
    }
    worker.shutdown().await;
    drop(server_lock);
    result?;
    Ok(())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct CliInviteOutput {
    #[serde(flatten)]
    invite: cgear_contracts::PairingInvite,
    environment_id: cgear_contracts::EnvironmentId,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    use_tls: Option<bool>,
}

fn run_invite(data_dir: PathBuf, args: InviteArgs) -> anyhow::Result<()> {
    let db_path = data_dir.join("cgear.db");
    let mut db = Database::open(&db_path)?;
    let default_name = cgear_core::default_server_display_name();
    let meta = ProjectionStore::get_or_init_environment_meta(db.connection(), &default_name)?;
    let (scopes, mode) = if args.read_only_with_terminals {
        use cgear_contracts::AuthScope;
        (
            vec![AuthScope::OrchestrationRead, AuthScope::TerminalRead],
            RuntimeMode::ApprovalRequired,
        )
    } else {
        (default_scopes(), args.max_permission)
    };
    let active_lock = cgear_server::lock::read_active_lock_info(&data_dir);
    let lan_ipv4s: Vec<std::net::Ipv4Addr> = if args.host.is_none()
        && active_lock
            .as_ref()
            .is_some_and(|info| cli::invite::is_unspecified_host(&info.host))
    {
        cgear_server::exposure::list_lan_ipv4_addresses()
            .into_iter()
            .map(|(_, ip)| ip)
            .collect()
    } else {
        Vec::new()
    };
    let resolution = cli::invite::resolve_invite_endpoint(
        args.host.as_deref(),
        args.port,
        args.tls,
        active_lock.as_ref(),
        &lan_ipv4s,
    );
    let invite = create_invite(
        &mut db,
        args.label,
        scopes,
        mode,
        args.ttl_secs,
    )?;
    let Some(server_public_key) = invite
        .server_public_key
        .as_deref()
        .filter(|key| !key.is_empty())
    else {
        anyhow::bail!("failed to initialize server X25519 identity public key");
    };
    let server_public_key = server_public_key.to_owned();
    if args.json {
        let (host, port, use_tls) = match resolution {
            cli::invite::EndpointResolution::Resolved(endpoint) => {
                (Some(endpoint.host), Some(endpoint.port), Some(endpoint.use_tls))
            }
            cli::invite::EndpointResolution::Unresolved { hint } => {
                if let Some(msg) = hint {
                    eprintln!("hint: {msg}");
                }
                (None, None, None)
            }
        };
        let output = CliInviteOutput {
            invite,
            environment_id: meta.environment_id,
            host,
            port,
            use_tls,
        };
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        match resolution {
            cli::invite::EndpointResolution::Resolved(endpoint) => {
                println!(
                    "{}",
                    cli::invite::format_pairing_url(&endpoint, &invite.code, &server_public_key)
                );
            }
            cli::invite::EndpointResolution::Unresolved { hint } => {
                if let Some(msg) = hint {
                    eprintln!("hint: {msg}");
                }
                println!("{}", invite.code);
            }
        }
    }
    Ok(())
}

fn run_revoke(data_dir: PathBuf, args: RevokeArgs) -> anyhow::Result<()> {
    let db_path = data_dir.join("cgear.db");
    if !db_path.is_file() {
        anyhow::bail!("database file not found: {}", db_path.display());
    }
    let db = Database::open(&db_path)?;
    let session_id = SessionId::new(args.session_id);
    if revoke_session(&db, &session_id)? {
        println!("revoked {session_id}");
        Ok(())
    } else {
        anyhow::bail!("session {session_id} not found")
    }
}

async fn run_peer_pair(data_dir: PathBuf, args: PeerPairArgs) -> anyhow::Result<()> {
    let code = match args.code {
        Some(code) => code,
        None => {
            let mut buf = String::new();
            std::io::stdin()
                .read_to_string(&mut buf)
                .context("failed to read invite code from stdin")?;
            buf
        }
    };
    let db_path = data_dir.join("cgear.db");
    let db = Database::open(&db_path)?;
    let default_name = cgear_core::default_server_display_name();
    let local_label = ProjectionStore::get_or_init_environment_meta(db.connection(), &default_name)?
        .display_name;
    let db_mutex = std::sync::Mutex::new(db);
    let client = cgear_server::peer::build_http_client();
    let record = cgear_server::peer::pair_with_remote(
        &client,
        &db_mutex,
        &args.host,
        args.port,
        args.tls,
        &code,
        args.label,
        args.max_permission,
        local_label,
        &[],
        None,
    )
    .await?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&record)?);
    } else {
        println!(
            "paired {}  env={}  url={}  max={}  hint={}",
            record.id,
            record.peer_environment_id,
            record.peer_base_url,
            runtime_mode_to_str(record.max_runtime_mode),
            record.access_token_hint
        );
    }
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use super::resolve_web_dir;
    use std::path::PathBuf;

    struct TestDir(PathBuf);

    impl TestDir {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("cgear-web-dir-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&path).expect("create temp dir");
            Self(path)
        }

        fn path(&self) -> &std::path::Path {
            &self.0
        }

        fn write_index(&self, rel: &str) -> PathBuf {
            let dir = self.0.join(rel);
            std::fs::create_dir_all(&dir).expect("create web dir");
            std::fs::write(dir.join("index.html"), "<!doctype html>").expect("write index.html");
            dir
        }
    }

    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn resolve_web_dir_prefers_explicit_path() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        let data_dir = tmp.path().join("data");
        tmp.write_index("bin/web");
        tmp.write_index("share/cgear/web");
        tmp.write_index("data/web");

        let explicit = tmp.path().join("custom-web");
        let resolved = resolve_web_dir(Some(explicit.clone()), Some(&exe_dir), &data_dir);
        assert_eq!(resolved, Some(explicit));
    }

    #[test]
    fn resolve_web_dir_finds_exe_sibling_web() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        let data_dir = tmp.path().join("data");
        let expected = tmp.write_index("bin/web");
        tmp.write_index("share/cgear/web");
        tmp.write_index("data/web");

        let resolved = resolve_web_dir(None, Some(&exe_dir), &data_dir);
        assert_eq!(resolved, Some(expected));
    }

    #[test]
    fn resolve_web_dir_finds_share_cgear_web() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        std::fs::create_dir_all(&exe_dir).expect("create bin dir");
        let data_dir = tmp.path().join("data");
        tmp.write_index("share/cgear/web");
        tmp.write_index("data/web");

        let resolved = resolve_web_dir(None, Some(&exe_dir), &data_dir);
        assert_eq!(
            resolved,
            Some(exe_dir.join("..").join("share").join("cgear").join("web"))
        );
    }

    #[test]
    fn resolve_web_dir_finds_data_dir_web() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        let data_dir = tmp.path().join("data");
        let expected = tmp.write_index("data/web");

        let resolved = resolve_web_dir(None, Some(&exe_dir), &data_dir);
        assert_eq!(resolved, Some(expected));
    }

    #[test]
    fn resolve_web_dir_skips_directories_without_index_html() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(exe_dir.join("web")).expect("create empty exe web dir");
        std::fs::write(exe_dir.join("web").join("app.js"), "// not index").expect("write dummy");
        std::fs::create_dir_all(tmp.path().join("share/cgear/web"))
            .expect("create empty share web dir");
        let expected = tmp.write_index("data/web");

        let resolved = resolve_web_dir(None, Some(&exe_dir), &data_dir);
        assert_eq!(resolved, Some(expected.clone()));

        // If data_dir/web also lacks index.html, return None.
        std::fs::remove_file(expected.join("index.html")).expect("remove index.html");
        assert_eq!(resolve_web_dir(None, Some(&exe_dir), &data_dir), None);
    }

    #[test]
    fn resolve_web_dir_returns_none_when_no_candidate_matches() {
        let tmp = TestDir::new();
        let exe_dir = tmp.path().join("bin");
        let data_dir = tmp.path().join("data");
        assert_eq!(resolve_web_dir(None, Some(&exe_dir), &data_dir), None);
        assert_eq!(resolve_web_dir(None, None, &data_dir), None);
    }
}
