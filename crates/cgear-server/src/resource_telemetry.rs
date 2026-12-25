//! Host resource telemetry sampling and pressure monitoring.
//!
//! Aligned with upstream T3 Code (`/tmp/t3code` @ `739704f1`,
//! `apps/server/src/resourceTelemetry/HostResources.ts`), adapted to C-Gear's
//! zero-extra-dependency Rust + `libc` server architecture.

use std::collections::VecDeque;
use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::Json;
use axum::extract::State;
use axum::http::HeaderMap;
use cgear_contracts::{
    AuthScope, HostDiskMetrics, HostPressure, HostPressureKind, HostPressureLevel,
    HostResourceSample, HostResourcesResponse,
};
use cgear_core::Orchestrator;
use chrono::{SecondsFormat, Utc};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::http_ws::{ApiResult, AppState, authenticate_with_scope};

/// Default background sampling interval.
pub const SAMPLE_INTERVAL: Duration = Duration::from_secs(15);

/// Maximum number of recent samples retained in the in-memory ring buffer.
pub const MAX_HISTORY_SAMPLES: usize = 30;

pub const GIB: u64 = 1024 * 1024 * 1024;

pub const DISK_ELEVATED_USED_PERCENT: f64 = 85.0;
pub const DISK_SEVERE_USED_PERCENT: f64 = 93.0;
pub const DISK_ELEVATED_AVAILABLE_BYTES: u64 = 10 * GIB;
pub const DISK_SEVERE_AVAILABLE_BYTES: u64 = 3 * GIB;

pub const MEMORY_ELEVATED_USED_PERCENT: f64 = 85.0;
pub const MEMORY_SEVERE_USED_PERCENT: f64 = 94.0;

pub const CPU_ELEVATED_PERCENT: f64 = 88.0;
pub const CPU_SEVERE_PERCENT: f64 = 96.0;
pub const CPU_ELEVATED_LOAD_PER_CORE: f64 = 1.5;
pub const CPU_SEVERE_LOAD_PER_CORE: f64 = 2.5;

/// Aggregate CPU jiffies read from `/proc/stat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CpuTimes {
    pub idle: u64,
    pub total: u64,
}

/// Host memory metrics computed from `/proc/meminfo`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct MemoryMetrics {
    pub total_bytes: u64,
    pub available_bytes: u64,
    pub used_bytes: u64,
    pub used_percent: f64,
}

/// Parses the aggregate `cpu ` line from Linux `/proc/stat`.
///
/// Columns after `cpu`: `user nice system idle iowait irq softirq steal [guest guest_nice]`.
/// `guest` and `guest_nice` are already accounted for in `user` and `nice` by Linux.
pub fn parse_proc_stat_cpu(text: &str) -> Option<CpuTimes> {
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        if parts.next() != Some("cpu") {
            continue;
        }
        let values: Vec<u64> = parts.filter_map(|tok| tok.parse::<u64>().ok()).collect();
        if values.len() < 4 {
            return None;
        }
        let user = values[0];
        let nice = values[1];
        let system = values[2];
        let idle_col = values[3];
        let iowait = values.get(4).copied().unwrap_or(0);
        let irq = values.get(5).copied().unwrap_or(0);
        let softirq = values.get(6).copied().unwrap_or(0);
        let steal = values.get(7).copied().unwrap_or(0);

        let idle = idle_col.saturating_add(iowait);
        let total = user
            .saturating_add(nice)
            .saturating_add(system)
            .saturating_add(idle)
            .saturating_add(irq)
            .saturating_add(softirq)
            .saturating_add(steal);
        return Some(CpuTimes { idle, total });
    }
    None
}

/// Computes CPU utilization percentage between two `/proc/stat` snapshots.
///
/// Returns `0.0` on the first sample (`prev == None`) or when counters wrap/do not advance.
pub fn compute_cpu_percent(prev: Option<CpuTimes>, curr: CpuTimes) -> f64 {
    let Some(prev) = prev else {
        return 0.0;
    };
    if curr.total <= prev.total || curr.idle < prev.idle {
        return 0.0;
    }
    let delta_total = curr.total - prev.total;
    let delta_idle = curr.idle - prev.idle;
    if delta_total == 0 {
        return 0.0;
    }
    let busy = delta_total.saturating_sub(delta_idle);
    ((busy as f64 / delta_total as f64) * 100.0).clamp(0.0, 100.0)
}

/// Parses Linux `/proc/meminfo` preferring `MemAvailable` and falling back to
/// `MemFree + Buffers + Cached` when `MemAvailable` is absent.
pub fn parse_proc_meminfo(text: &str) -> Option<MemoryMetrics> {
    let mut mem_total_kib: Option<u64> = None;
    let mut mem_available_kib: Option<u64> = None;
    let mut mem_free_kib: u64 = 0;
    let mut buffers_kib: u64 = 0;
    let mut cached_kib: u64 = 0;

    for line in text.lines() {
        let Some((key, rest)) = line.split_once(':') else {
            continue;
        };
        let Some(value_kib) = rest.split_whitespace().next().and_then(|v| v.parse::<u64>().ok())
        else {
            continue;
        };
        match key.trim() {
            "MemTotal" => mem_total_kib = Some(value_kib),
            "MemAvailable" => mem_available_kib = Some(value_kib),
            "MemFree" => mem_free_kib = value_kib,
            "Buffers" => buffers_kib = value_kib,
            "Cached" => cached_kib = value_kib,
            _ => {}
        }
    }

    let total_kib = mem_total_kib?;
    let total_bytes = total_kib.saturating_mul(1024);
    let available_kib = mem_available_kib
        .unwrap_or_else(|| mem_free_kib.saturating_add(buffers_kib).saturating_add(cached_kib))
        .min(total_kib);
    let available_bytes = available_kib.saturating_mul(1024);
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let used_percent = if total_bytes > 0 {
        ((used_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0)
    } else {
        0.0
    };

    Some(MemoryMetrics {
        total_bytes,
        available_bytes,
        used_bytes,
        used_percent,
    })
}

/// Parses Linux `/proc/loadavg` returning `(1m, 5m, 15m)`.
pub fn parse_proc_loadavg(text: &str) -> (f64, f64, f64) {
    let mut parts = text.split_whitespace();
    let l1 = parts.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    let l5 = parts.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    let l15 = parts.next().and_then(|v| v.parse::<f64>().ok()).unwrap_or(0.0);
    (
        if l1.is_finite() && l1 >= 0.0 { l1 } else { 0.0 },
        if l5.is_finite() && l5 >= 0.0 { l5 } else { 0.0 },
        if l15.is_finite() && l15 >= 0.0 { l15 } else { 0.0 },
    )
}

fn format_gib(bytes: u64) -> String {
    let gib = bytes as f64 / GIB as f64;
    if gib >= 10.0 {
        format!("{gib:.0} GiB")
    } else {
        format!("{gib:.1} GiB")
    }
}

fn kind_priority(kind: HostPressureKind) -> u8 {
    match kind {
        HostPressureKind::Disk => 0,
        HostPressureKind::Memory => 1,
        HostPressureKind::Cpu => 2,
    }
}

/// Evaluates host resource pressure across disk, memory, and CPU.
///
/// Overall `level` is the worst across all kinds. `kinds` contains only active
/// (non-`calm`) kinds ordered most severe first, with ties broken as
/// `disk`, `memory`, `cpu`.
pub fn evaluate_host_pressure(
    cpu_percent: f64,
    cpu_cores: u32,
    load_avg_1m: f64,
    memory_used_percent: f64,
    disk: &HostDiskMetrics,
    sampled_at: &str,
) -> HostPressure {
    let disk_level = if disk.total_bytes == 0 {
        HostPressureLevel::Calm
    } else if disk.used_percent >= DISK_SEVERE_USED_PERCENT
        || disk.available_bytes < DISK_SEVERE_AVAILABLE_BYTES
    {
        HostPressureLevel::Severe
    } else if disk.used_percent >= DISK_ELEVATED_USED_PERCENT
        || disk.available_bytes < DISK_ELEVATED_AVAILABLE_BYTES
    {
        HostPressureLevel::Elevated
    } else {
        HostPressureLevel::Calm
    };

    let memory_level = if memory_used_percent >= MEMORY_SEVERE_USED_PERCENT {
        HostPressureLevel::Severe
    } else if memory_used_percent >= MEMORY_ELEVATED_USED_PERCENT {
        HostPressureLevel::Elevated
    } else {
        HostPressureLevel::Calm
    };

    let load_per_core = if cpu_cores > 0 {
        load_avg_1m / cpu_cores as f64
    } else {
        0.0
    };
    let cpu_level = if cpu_percent >= CPU_SEVERE_PERCENT || load_per_core >= CPU_SEVERE_LOAD_PER_CORE
    {
        HostPressureLevel::Severe
    } else if cpu_percent >= CPU_ELEVATED_PERCENT || load_per_core >= CPU_ELEVATED_LOAD_PER_CORE {
        HostPressureLevel::Elevated
    } else {
        HostPressureLevel::Calm
    };

    let mut active: Vec<(HostPressureKind, HostPressureLevel)> = [
        (HostPressureKind::Disk, disk_level),
        (HostPressureKind::Memory, memory_level),
        (HostPressureKind::Cpu, cpu_level),
    ]
    .into_iter()
    .filter(|(_, level)| *level != HostPressureLevel::Calm)
    .collect();

    active.sort_by(|(ka, la), (kb, lb)| {
        lb.cmp(la).then_with(|| kind_priority(*ka).cmp(&kind_priority(*kb)))
    });

    let level = active
        .first()
        .map(|(_, lvl)| *lvl)
        .unwrap_or(HostPressureLevel::Calm);
    let kinds: Vec<HostPressureKind> = active.iter().map(|(kind, _)| *kind).collect();

    let summary = if active.is_empty() {
        None
    } else {
        let parts: Vec<String> = active
            .iter()
            .map(|(kind, lvl)| match (kind, lvl) {
                (HostPressureKind::Disk, HostPressureLevel::Severe) => format!(
                    "Disk space critically low ({:.0}% used, {} free)",
                    disk.used_percent,
                    format_gib(disk.available_bytes)
                ),
                (HostPressureKind::Disk, HostPressureLevel::Elevated) => format!(
                    "Disk space running low ({:.0}% used, {} free)",
                    disk.used_percent,
                    format_gib(disk.available_bytes)
                ),
                (HostPressureKind::Memory, HostPressureLevel::Severe) => {
                    format!("Memory critically high ({memory_used_percent:.0}% used)")
                }
                (HostPressureKind::Memory, HostPressureLevel::Elevated) => {
                    format!("Memory usage elevated ({memory_used_percent:.0}% used)")
                }
                (HostPressureKind::Cpu, HostPressureLevel::Severe) => {
                    if cpu_percent >= CPU_SEVERE_PERCENT {
                        format!("CPU saturated ({cpu_percent:.0}% used)")
                    } else {
                        format!(
                            "CPU load critically high ({load_avg_1m:.1} across {cpu_cores} cores)"
                        )
                    }
                }
                (HostPressureKind::Cpu, HostPressureLevel::Elevated) => {
                    if cpu_percent >= CPU_ELEVATED_PERCENT {
                        format!("CPU usage elevated ({cpu_percent:.0}% used)")
                    } else {
                        format!("CPU load elevated ({load_avg_1m:.1} across {cpu_cores} cores)")
                    }
                }
                (_, HostPressureLevel::Calm) => String::new(),
            })
            .filter(|s| !s.is_empty())
            .collect();
        Some(parts.join(" · "))
    };

    HostPressure {
        level,
        kinds,
        summary,
        sampled_at: sampled_at.to_owned(),
    }
}

/// Resolves `path` to the nearest existing ancestor (falling back to `"/"`)
/// and queries filesystem capacity via `libc::statvfs`.
pub fn sample_disk_metrics(path: &Path) -> HostDiskMetrics {
    let target = resolve_existing_path(path);
    let mount_path = target.to_string_lossy().into_owned();
    let Ok(c_path) = CString::new(target.as_os_str().as_bytes()) else {
        return empty_disk_metrics(mount_path);
    };

    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) };
    if rc != 0 {
        return empty_disk_metrics(mount_path);
    }

    let block_size = if stat.f_frsize > 0 {
        stat.f_frsize as u64
    } else {
        stat.f_bsize as u64
    };
    let total_bytes = (stat.f_blocks as u64).saturating_mul(block_size);
    let available_bytes = (stat.f_bavail as u64).saturating_mul(block_size);
    let used_bytes = total_bytes.saturating_sub(available_bytes);
    let used_percent = if total_bytes > 0 {
        ((used_bytes as f64 / total_bytes as f64) * 100.0).clamp(0.0, 100.0)
    } else {
        0.0
    };

    HostDiskMetrics {
        mount_path,
        total_bytes,
        available_bytes,
        used_bytes,
        used_percent,
    }
}

fn empty_disk_metrics(mount_path: String) -> HostDiskMetrics {
    HostDiskMetrics {
        mount_path,
        total_bytes: 0,
        available_bytes: 0,
        used_bytes: 0,
        used_percent: 0.0,
    }
}

fn resolve_existing_path(path: &Path) -> PathBuf {
    let mut candidate = path;
    loop {
        if candidate.exists() {
            return std::fs::canonicalize(candidate).unwrap_or_else(|_| candidate.to_path_buf());
        }
        match candidate.parent() {
            Some(parent) if !parent.as_os_str().is_empty() => candidate = parent,
            _ => return PathBuf::from("/"),
        }
    }
}

fn sample_cpu_cores() -> u32 {
    std::thread::available_parallelism()
        .map(|n| n.get() as u32)
        .unwrap_or(1)
}

#[cfg(target_os = "linux")]
fn sample_platform_metrics(
    prev_cpu: &mut Option<CpuTimes>,
) -> (f64, u32, (f64, f64, f64), MemoryMetrics) {
    let cpu_cores = sample_cpu_cores();
    let curr_cpu = std::fs::read_to_string("/proc/stat")
        .ok()
        .and_then(|text| parse_proc_stat_cpu(&text));
    let cpu_percent = match curr_cpu {
        Some(curr) => {
            let pct = compute_cpu_percent(*prev_cpu, curr);
            *prev_cpu = Some(curr);
            pct
        }
        None => 0.0,
    };

    let load = std::fs::read_to_string("/proc/loadavg")
        .ok()
        .map(|text| parse_proc_loadavg(&text))
        .unwrap_or((0.0, 0.0, 0.0));

    let memory = std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|text| parse_proc_meminfo(&text))
        .unwrap_or(MemoryMetrics {
            total_bytes: 0,
            available_bytes: 0,
            used_bytes: 0,
            used_percent: 0.0,
        });

    (cpu_percent, cpu_cores, load, memory)
}

#[cfg(not(target_os = "linux"))]
fn sample_platform_metrics(
    _prev_cpu: &mut Option<CpuTimes>,
) -> (f64, u32, (f64, f64, f64), MemoryMetrics) {
    let cpu_cores = sample_cpu_cores();
    let memory = MemoryMetrics {
        total_bytes: 0,
        available_bytes: 0,
        used_bytes: 0,
        used_percent: 0.0,
    };
    (0.0, cpu_cores, (0.0, 0.0, 0.0), memory)
}

/// In-memory ring buffer retaining the most recent host resource samples.
#[derive(Debug, Default)]
pub struct ResourceTelemetryStore {
    prev_cpu: Option<CpuTimes>,
    history: VecDeque<HostResourceSample>,
}

impl ResourceTelemetryStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn record_sample(&mut self, sample: HostResourceSample) {
        if self.history.len() >= MAX_HISTORY_SAMPLES {
            self.history.pop_front();
        }
        self.history.push_back(sample);
    }

    pub fn snapshot(&self) -> Option<HostResourcesResponse> {
        let current = self.history.back()?.clone();
        let history = self.history.iter().cloned().collect();
        Some(HostResourcesResponse { current, history })
    }

    pub fn len(&self) -> usize {
        self.history.len()
    }

    pub fn is_empty(&self) -> bool {
        self.history.is_empty()
    }

    /// Takes a fresh host sample, updates the CPU delta baseline, stores it in
    /// the ring buffer, and returns the sampled snapshot.
    pub fn sample_now(&mut self, data_dir: &Path, active_runs: u32) -> HostResourceSample {
        let sampled_at = Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true);
        let (cpu_percent, cpu_cores, (load_avg_1m, load_avg_5m, load_avg_15m), memory) =
            sample_platform_metrics(&mut self.prev_cpu);
        let disk = sample_disk_metrics(data_dir);
        let pressure = evaluate_host_pressure(
            cpu_percent,
            cpu_cores,
            load_avg_1m,
            memory.used_percent,
            &disk,
            &sampled_at,
        );
        let sample = HostResourceSample {
            sampled_at,
            cpu_percent,
            cpu_cores,
            load_avg_1m,
            load_avg_5m,
            load_avg_15m,
            memory_total_bytes: memory.total_bytes,
            memory_used_bytes: memory.used_bytes,
            memory_available_bytes: memory.available_bytes,
            memory_used_percent: memory.used_percent,
            disk,
            active_runs,
            pressure,
        };
        self.record_sample(sample.clone());
        sample
    }
}

pub fn count_active_runs(orchestrator: &Orchestrator) -> u32 {
    let db = orchestrator.db().lock().expect("database mutex poisoned");
    let conn = db.connection();
    conn.query_row(
        "SELECT COUNT(*) FROM runs WHERE status IN ('preparing', 'starting', 'running')",
        [],
        |row| row.get::<_, i64>(0),
    )
    .ok()
    .and_then(|count| u32::try_from(count.max(0)).ok())
    .unwrap_or(0)
}

fn collect_and_store_sample(
    store: &Arc<RwLock<ResourceTelemetryStore>>,
    orchestrator: &Orchestrator,
    data_dir: &Path,
) -> HostResourcesResponse {
    let active_runs = count_active_runs(orchestrator);
    let mut guard = store.write().expect("resource telemetry lock poisoned");
    let current = guard.sample_now(data_dir, active_runs);
    let history = guard.history.iter().cloned().collect();
    HostResourcesResponse { current, history }
}

/// Background sampler that populates `ResourceTelemetryStore` on a fixed cadence.
pub struct ResourceTelemetrySampler {
    shutdown_tx: watch::Sender<bool>,
    handle: Option<JoinHandle<()>>,
}

impl ResourceTelemetrySampler {
    pub fn start(
        store: Arc<RwLock<ResourceTelemetryStore>>,
        orchestrator: Orchestrator,
        data_dir: PathBuf,
    ) -> Self {
        Self::start_with_interval(store, orchestrator, data_dir, SAMPLE_INTERVAL)
    }

    pub fn start_with_interval(
        store: Arc<RwLock<ResourceTelemetryStore>>,
        orchestrator: Orchestrator,
        data_dir: PathBuf,
        interval_duration: Duration,
    ) -> Self {
        let (shutdown_tx, mut shutdown_rx) = watch::channel(false);
        let handle = tokio::spawn(async move {
            let mut ticker = tokio::time::interval_at(
                tokio::time::Instant::now() + interval_duration,
                interval_duration,
            );
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                let store_clone = store.clone();
                let orch_clone = orchestrator.clone();
                let dir_clone = data_dir.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    collect_and_store_sample(&store_clone, &orch_clone, &dir_clone);
                })
                .await;

                tokio::select! {
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            break;
                        }
                    }
                    _ = ticker.tick() => {}
                }
            }
        });
        Self {
            shutdown_tx,
            handle: Some(handle),
        }
    }

    pub async fn shutdown(mut self) {
        let _ = self.shutdown_tx.send(true);
        if let Some(handle) = self.handle.take() {
            let _ = handle.await;
        }
    }
}

/// `GET /api/host/resources` (`AuthScope::OrchestrationRead`).
///
/// Serves the cached snapshot immediately when the background sampler has
/// populated it, or takes an immediate sample if the buffer is still empty.
pub(crate) async fn get_host_resources(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> ApiResult<HostResourcesResponse> {
    authenticate_with_scope(&state, &headers, AuthScope::OrchestrationRead)?;

    let cached = state
        .resource_telemetry
        .read()
        .expect("resource telemetry lock poisoned")
        .snapshot();
    if let Some(snapshot) = cached {
        return Ok(Json(snapshot));
    }

    let store = state.resource_telemetry.clone();
    let orchestrator = state.orchestrator.clone();
    let data_dir = state.telemetry_data_dir();
    let snapshot = tokio::task::spawn_blocking(move || {
        collect_and_store_sample(&store, &orchestrator, &data_dir)
    })
    .await
    .map_err(|err| crate::http_ws::ApiError::internal(format!("telemetry task failed: {err}")))?;

    Ok(Json(snapshot))
}
