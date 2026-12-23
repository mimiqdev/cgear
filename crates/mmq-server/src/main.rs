use std::io::Read as _;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use clap::{Args, Parser, Subcommand};
use mmq_contracts::{
    CommandId, CommandReceiptStatus, ModelSelection, OrchestrationCommand, ProjectId,
    ProviderInstanceId, RuntimeMode, SessionId,
};
use mmq_core::{
    Database, EffectWorker, Orchestrator, OrchestratorConfig, ProjectionStore, ProviderRegistry,
    ProviderRuntimeRecoveryService,
};
use mmq_provider_antigravity::{AntigravityAdapterConfig, AntigravityProviderAdapter};
use mmq_provider_codex::{CodexAdapterConfig, CodexProviderAdapter};
use mmq_provider_pi::{PI_INHERIT_MODEL_SLUG, PiAdapterConfig, PiProviderAdapter};
use mmq_server::auth::{
    auth_scope_to_str, create_invite, default_scopes, list_sessions, revoke_session,
    runtime_mode_from_str, runtime_mode_to_str,
};
use mmq_server::{AppState, start_server_with_shutdown};

#[derive(Debug, Parser)]
#[command(
    name = "mmq-server",
    version,
    about = "Headless direct-IP mmq-studio server"
)]
struct Cli {
    /// Directory containing mmq.db and server-local state.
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
    /// Print environment, projects, and pairing sessions.
    Status(StatusArgs),
    /// Revoke a paired session.
    Revoke(RevokeArgs),
    /// Pair this server with a remote peer using a single-use invite code.
    PeerPair(PeerPairArgs),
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
    /// Path to the `pi` executable.
    #[arg(long)]
    pi_bin: Option<String>,
    /// Path to the `codex` executable.
    #[arg(long)]
    codex_bin: Option<String>,
    /// Path to the `agy` (Antigravity) executable.
    #[arg(long)]
    agy_bin: Option<String>,
    /// Optional Antigravity `--gemini-dir` profile directory (also read from `MMQ_AGY_GEMINI_DIR`).
    #[arg(long)]
    agy_gemini_dir: Option<PathBuf>,
    /// Optional directory containing packaged NSH Web UI assets (e.g. `.nsh/out/web/mmq-studio`).
    #[arg(long)]
    web_dir: Option<PathBuf>,
}

#[derive(Debug, Args)]
struct InviteArgs {
    #[arg(long)]
    label: Option<String>,
    #[arg(long, default_value_t = 600)]
    ttl_secs: u64,
    #[arg(long = "max-permission", value_parser = parse_runtime_mode_arg, default_value = "full-access")]
    max_permission: RuntimeMode,
    #[arg(long)]
    json: bool,
}

#[derive(Debug, Args)]
struct StatusArgs {
    #[arg(long)]
    json: bool,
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
        return PathBuf::from(home).join(".local/share/mmq-server");
    }
    PathBuf::from(".mmq-server")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    let data_dir = cli.data_dir.unwrap_or_else(default_data_dir);

    match cli.command {
        Commands::Serve(args) => run_serve(data_dir, args).await,
        Commands::Invite(args) => run_invite(data_dir, args),
        Commands::Status(args) => run_status(data_dir, args),
        Commands::Revoke(args) => run_revoke(data_dir, args),
        Commands::PeerPair(args) => run_peer_pair(data_dir, args).await,
    }
}

async fn run_serve(data_dir: PathBuf, args: ServeArgs) -> anyhow::Result<()> {
    let _ = tracing_subscriber::fmt().with_target(false).try_init();
    std::fs::create_dir_all(&data_dir)
        .with_context(|| format!("failed to create data dir {}", data_dir.display()))?;
    let db_path = data_dir.join("mmq.db");
    let db = Database::open(&db_path)?;

    let display_name = args.name.clone().unwrap_or_else(|| "mmq-studio".to_owned());
    let orchestrator = Orchestrator::new(
        db,
        OrchestratorConfig {
            host_max_runtime_mode: args.max_permission,
            display_name,
            ..Default::default()
        },
    );
    let _meta = orchestrator.get_or_init_environment_meta()?;
    if let Some(ref name) = args.name {
        let now = mmq_contracts::IsoDateTime::now();
        let db = orchestrator.db().lock().expect("database mutex poisoned");
        db.connection().execute(
            "INSERT INTO environment_meta (key, value, updated_at) VALUES ('environment_name', ?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            rusqlite::params![name, now.as_str()],
        )?;
    }
    let recovery = ProviderRuntimeRecoveryService::recover_on_startup(&orchestrator)?;
    tracing::info!(
        interrupted_runs = recovery.interrupted_runs,
        interrupted_threads = recovery.interrupted_threads,
        cancelled_requests = recovery.cancelled_requests,
        interrupted_tasks = recovery.interrupted_tasks,
        settled_effects = recovery.settled_effects,
        stopped_sessions = recovery.stopped_sessions,
        "startup recovery complete"
    );

    let pi_instance_id = ProviderInstanceId::new("pi");
    let pi_config = PiAdapterConfig::new(pi_instance_id.clone())
        .with_binary_path(args.pi_bin.clone().unwrap_or_else(|| "pi".to_owned()))
        .with_extension_cache_dir(data_dir.join("pi-extensions"));
    let pi_adapter = Arc::new(PiProviderAdapter::new(pi_config));

    let codex_instance_id = ProviderInstanceId::new("codex");
    let codex_config = CodexAdapterConfig::new(codex_instance_id)
        .with_binary_path(args.codex_bin.clone().unwrap_or_else(|| "codex".to_owned()));
    let codex_adapter = Arc::new(CodexProviderAdapter::new(codex_config));

    let agy_instance_id = ProviderInstanceId::new("antigravity");
    let mut agy_config = AntigravityAdapterConfig::new(agy_instance_id)
        .with_binary_path(args.agy_bin.clone().unwrap_or_else(|| "agy".to_owned()));
    if let Some(gemini_dir) = args
        .agy_gemini_dir
        .clone()
        .or_else(|| std::env::var_os("MMQ_AGY_GEMINI_DIR").map(PathBuf::from))
    {
        agy_config = agy_config.with_gemini_dir(gemini_dir);
    }
    let agy_adapter = Arc::new(AntigravityProviderAdapter::new(agy_config));

    let registry = ProviderRegistry::new();
    registry.register(pi_adapter, "Pi", true);
    registry.register(codex_adapter, "Codex", true);
    registry.register(agy_adapter, "Antigravity", true);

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
    let state = AppState::new_with_worktrees_root(
        orchestrator.clone(),
        registry.clone(),
        addr,
        data_dir.join("worktrees"),
    )
    .with_web_dir(args.web_dir.clone());
    let worker = EffectWorker::start(orchestrator.clone(), registry.clone());
    let resumed_goals =
        ProviderRuntimeRecoveryService::resume_active_goals_on_startup(&orchestrator).await?;
    if resumed_goals > 0 {
        tracing::info!(resumed_goals, "auto-resumed active /goal threads after startup");
    }

    tracing::info!(
        %addr,
        mcp_endpoint = state.mcp_registry.endpoint(),
        "mmq-server listening"
    );

    let result = start_server_with_shutdown(listener, state, shutdown_signal()).await;
    // Mark any still-active runs as interrupted before tearing down provider child processes.
    let _ = ProviderRuntimeRecoveryService::recover_on_startup(&orchestrator);
    worker.shutdown().await;
    result?;
    Ok(())
}

fn run_invite(data_dir: PathBuf, args: InviteArgs) -> anyhow::Result<()> {
    let db_path = data_dir.join("mmq.db");
    let mut db = Database::open(&db_path)?;
    let invite = create_invite(
        &mut db,
        args.label,
        default_scopes(),
        args.max_permission,
        args.ttl_secs,
    )?;
    if args.json {
        println!("{}", serde_json::to_string_pretty(&invite)?);
    } else {
        println!("{}", invite.code);
    }
    Ok(())
}

fn run_status(data_dir: PathBuf, args: StatusArgs) -> anyhow::Result<()> {
    let db_path = data_dir.join("mmq.db");
    let db = Database::open(&db_path)?;
    let meta = ProjectionStore::get_or_init_environment_meta(db.connection(), "mmq-studio")?;
    let projects = ProjectionStore::list_projects(db.connection(), true)?;
    let sessions = list_sessions(&db)?;

    if args.json {
        let payload = serde_json::json!({
            "environment": {
                "environmentId": meta.environment_id,
                "name": meta.display_name,
            },
            "projects": projects,
            "sessions": sessions,
        });
        println!("{}", serde_json::to_string_pretty(&payload)?);
        return Ok(());
    }

    println!(
        "Environment: {} ({})",
        meta.display_name, meta.environment_id
    );
    println!("Projects ({}):", projects.len());
    for project in &projects {
        println!(
            "  {}  {}  {}",
            project.id, project.title, project.workspace_root
        );
    }
    println!("Sessions ({}):", sessions.len());
    for session in &sessions {
        let state = if session.revoked_at.is_some() {
            "revoked"
        } else {
            "active"
        };
        let scopes = session
            .scopes
            .iter()
            .map(|scope| auth_scope_to_str(*scope))
            .collect::<Vec<_>>()
            .join(",");
        println!(
            "  {}  {}  scopes=[{}]  max={}  issued={}  expires={}  lastConnected={}  {}",
            session.session_id,
            session.device_label,
            scopes,
            runtime_mode_to_str(session.max_runtime_mode),
            session.issued_at,
            session.expires_at,
            session
                .last_connected_at
                .as_ref()
                .map(|value| value.as_str())
                .unwrap_or("-"),
            state,
        );
    }
    Ok(())
}

fn run_revoke(data_dir: PathBuf, args: RevokeArgs) -> anyhow::Result<()> {
    let db_path = data_dir.join("mmq.db");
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
    let db_path = data_dir.join("mmq.db");
    let db = Database::open(&db_path)?;
    let local_label = ProjectionStore::get_or_init_environment_meta(db.connection(), "mmq-studio")?
        .display_name;
    let db_mutex = std::sync::Mutex::new(db);
    let client = mmq_server::peer::build_http_client();
    let record = mmq_server::peer::pair_with_remote(
        &client,
        &db_mutex,
        &args.host,
        args.port,
        args.tls,
        &code,
        args.label,
        args.max_permission,
        local_label,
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
