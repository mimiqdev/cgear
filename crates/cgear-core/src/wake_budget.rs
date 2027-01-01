use cgear_contracts::{
    DelegatedAcceptanceState, DelegatedTaskRecord, RunStatus, TaskWorkspaceSnapshot,
};

/// Strict total byte budget for merged/rebuilt delegated completion notifications
/// (including any omitted reference index and pagination footer).
pub const MAX_DELEGATED_COMPLETION_BYTES: usize = 24_000;

/// Maximum pre-delivery coalesce window in seconds when sibling Workers in the same
/// batch are still running.
pub const TOPIC_COMPLETION_COALESCE_SECS: i64 = 8;

const CLIP_MARKER: &str = "\n... [truncated] ...\n";

/// UTF-8 safe head/tail truncation (1/3 head + 2/3 tail) that guarantees `output.len() <= max_bytes`.
pub fn clip_ends_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    if max_bytes == 0 {
        return String::new();
    }
    if max_bytes <= CLIP_MARKER.len() + 4 {
        let mut end = max_bytes;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        return text[..end].to_owned();
    }

    let available = max_bytes - CLIP_MARKER.len();
    let head_budget = available / 3;
    let tail_budget = available - head_budget;

    let mut head_end = head_budget.min(text.len());
    while head_end > 0 && !text.is_char_boundary(head_end) {
        head_end -= 1;
    }

    let mut tail_start = text.len().saturating_sub(tail_budget);
    while tail_start < text.len() && !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }

    if head_end >= tail_start {
        let mut end = max_bytes.min(text.len());
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        return text[..end].to_owned();
    }

    let mut out = String::with_capacity(head_end + CLIP_MARKER.len() + (text.len() - tail_start));
    out.push_str(&text[..head_end]);
    out.push_str(CLIP_MARKER);
    out.push_str(&text[tail_start..]);
    debug_assert!(out.len() <= max_bytes);
    out
}

fn status_label(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Completed => "completed",
        RunStatus::Failed => "failed",
        RunStatus::Interrupted => "interrupted",
        RunStatus::Cancelled => "cancelled",
        RunStatus::Running => "running",
        RunStatus::Queued => "queued",
    }
}

fn compact_ref_line(
    task: &DelegatedTaskRecord,
    snapshot: Option<&TaskWorkspaceSnapshot>,
) -> String {
    let snap_part = snapshot
        .map(|s| format!(" layerfsCommitId={}", s.layerfs_commit_id))
        .unwrap_or_default();
    format!(
        "- taskId={} threadId={} status={}{} title=\"{}\"",
        task.task_id,
        task.child_thread_id,
        status_label(task.status),
        snap_part,
        clip_ends_utf8(&task.title.replace('\n', " "), 80)
    )
}

fn pagination_footer(remaining: usize) -> String {
    format!(
        "\n... 另有 {remaining} 项已完成任务，请调用 cgear_thread_list 或 task_status 分页查看"
    )
}

fn format_single_task_within(
    task: &DelegatedTaskRecord,
    snapshot: Option<&TaskWorkspaceSnapshot>,
    max_bytes: usize,
) -> String {
    // Delivery is not acceptance: say so whenever the task's policy still owes a decision.
    let status = match &task.acceptance {
        Some(a) if a.state == DelegatedAcceptanceState::Pending => format!(
            "{}; acceptance pending, see task_status acceptance",
            status_label(task.status)
        ),
        _ => status_label(task.status).to_owned(),
    };
    let snap_suffix = snapshot
        .map(|s| format!(", layerfsCommitId: {}", s.layerfs_commit_id))
        .unwrap_or_default();
    let title = task.title.split_whitespace().collect::<Vec<_>>().join(" ");
    let header = if title.is_empty() {
        format!(
            "Delegated task [{status}] (taskId: {}, childThreadId: {}{snap_suffix})",
            task.task_id, task.child_thread_id
        )
    } else {
        format!(
            "Delegated task \"{}\" [{status}] (taskId: {}, childThreadId: {}{snap_suffix})",
            clip_ends_utf8(&title, 120),
            task.task_id,
            task.child_thread_id,
        )
    };
    let summary = task.summary.as_deref().unwrap_or("").trim();
    if summary.is_empty() {
        let full = format!(
            "{header}. Read details with task_status {{\"taskId\":\"{}\"}} or cgear_thread_read {{\"threadId\":\"{}\"}}.",
            task.task_id, task.child_thread_id
        );
        return if full.len() <= max_bytes {
            full
        } else {
            clip_ends_utf8(&header, max_bytes)
        };
    }
    let full = format!("{header}:\n{summary}");
    if full.len() <= max_bytes {
        return full;
    }
    let hint = format!(
        "\n\n[Summary truncated. Read full details with task_status {{\"taskId\":\"{}\"}} or cgear_thread_read {{\"threadId\":\"{}\"}}.]",
        task.task_id, task.child_thread_id
    );
    let prefix = format!("{header}:\n");
    if prefix.len() + hint.len() + 32 <= max_bytes {
        let body_budget = max_bytes - prefix.len() - hint.len();
        let clipped_summary = clip_ends_utf8(summary, body_budget);
        return format!("{prefix}{clipped_summary}{hint}");
    }
    if prefix.len() >= max_bytes {
        return clip_ends_utf8(&header, max_bytes);
    }
    let body_budget = max_bytes - prefix.len();
    let clipped_summary = clip_ends_utf8(summary, body_budget);
    format!("{prefix}{clipped_summary}")
}

/// Formats one or more completed delegated tasks into a single Lead wake notification
/// strictly bounded by `max_bytes` (including omitted reference index and pagination footer).
/// Shared by initial delivery, `merge_waiting_completion`, and `withdraw_waiting_completion`.
pub fn format_delegated_completion_batch(
    tasks: &[DelegatedTaskRecord],
    max_bytes: usize,
) -> String {
    format_delegated_completion_batch_with_snapshots(tasks, &[], max_bytes)
}

/// Formats one or more completed delegated tasks along with optional LayerFS snapshot
/// receipts into a single Lead wake notification strictly bounded by `max_bytes`.
pub fn format_delegated_completion_batch_with_snapshots(
    tasks: &[DelegatedTaskRecord],
    snapshots: &[Option<TaskWorkspaceSnapshot>],
    max_bytes: usize,
) -> String {
    if tasks.is_empty() || max_bytes == 0 {
        return String::new();
    }
    let snapshot_at = |idx: usize| snapshots.get(idx).and_then(Option::as_ref);
    if tasks.len() == 1 {
        return format_single_task_within(&tasks[0], snapshot_at(0), max_bytes);
    }

    // Attempt detailed reports when the full cohort can fit with a meaningful per-task slice.
    let min_detail_per_task = 400usize;
    let sep = "\n\n";
    let total_seps = sep.len() * tasks.len().saturating_sub(1);
    if max_bytes > total_seps && (max_bytes - total_seps) / tasks.len() >= min_detail_per_task {
        let per_task_budget = (max_bytes - total_seps) / tasks.len();
        let parts: Vec<String> = tasks
            .iter()
            .enumerate()
            .map(|(idx, t)| format_single_task_within(t, snapshot_at(idx), per_task_budget))
            .collect();
        let joined = parts.join(sep);
        if joined.len() <= max_bytes {
            return joined;
        }
    }

    // Large cohort: emit compact reference index strictly within `max_bytes`,
    // adding a pagination footer if even the compact reference index exceeds `max_bytes`.
    let intro = format!("{} delegated tasks finished:\n", tasks.len());
    if intro.len() >= max_bytes {
        return clip_ends_utf8(&intro, max_bytes);
    }

    let mut out = intro;
    for (idx, task) in tasks.iter().enumerate() {
        let line = compact_ref_line(task, snapshot_at(idx));
        let remaining_after = tasks.len() - idx - 1;
        let needed_footer = if remaining_after > 0 {
            pagination_footer(remaining_after).len()
        } else {
            0
        };
        let extra = if idx == 0 {
            line.len()
        } else {
            1 + line.len()
        };
        if out.len() + extra + needed_footer > max_bytes {
            let remaining = tasks.len() - idx;
            let footer = pagination_footer(remaining);
            if out.len() + footer.len() <= max_bytes {
                out.push_str(&footer);
            } else {
                return clip_ends_utf8(&out, max_bytes);
            }
            debug_assert!(out.len() <= max_bytes);
            return out;
        }
        if idx > 0 {
            out.push('\n');
        }
        out.push_str(&line);
    }

    debug_assert!(out.len() <= max_bytes);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use cgear_contracts::{
        DelegatedTaskId, DelegatedTaskWorkState, DelegatedWakePolicy, InteractionMode, IsoDateTime,
        ModelSelection, ProviderInstanceId, RunId, RuntimeMode, ThreadId,
    };

    fn sample_task(i: usize, summary: String) -> DelegatedTaskRecord {
        DelegatedTaskRecord {
            task_id: DelegatedTaskId::new(format!("task_{i:03}")),
            parent_thread_id: ThreadId::new("thread_lead"),
            parent_run_id: RunId::new("run_lead_1"),
            child_thread_id: ThreadId::new(format!("thread_worker_{i:03}")),
            child_run_id: Some(RunId::new(format!("run_worker_{i:03}"))),
            title: format!("Worker task #{i}"),
            role: Some("implementation".to_owned()),
            model_selection: ModelSelection {
                instance_id: ProviderInstanceId::new("pi"),
                model: "default".to_owned(),
                options: Vec::new(),
            },
            runtime_mode: RuntimeMode::FullAccess,
            interaction_mode: InteractionMode::Default,
            work_state: DelegatedTaskWorkState::ResultAvailable,
            status: RunStatus::Completed,
            summary: Some(summary),
            has_pending_question: false,
            has_pending_approval: false,
            client_request_id: None,
            wake_policy: DelegatedWakePolicy::OnComplete,
            completion_delivery: None,
            observed_by_parent_run_id: None,
            notification_disposed_at: None,
            acceptance: None,
            review_target: None,
            created_at: IsoDateTime::now(),
            updated_at: IsoDateTime::now(),
            completed_at: Some(IsoDateTime::now()),
            preset: None,
        }
    }

    #[test]
    fn clip_ends_utf8_preserves_head_tail_and_respects_multibyte_boundaries() {
        let text = "头".repeat(200) + &"中".repeat(200) + &"尾".repeat(200);
        let clipped = clip_ends_utf8(&text, 120);
        assert!(clipped.len() <= 120);
        assert!(clipped.contains("[truncated]"));
        assert!(clipped.starts_with('头'));
        assert!(clipped.ends_with('尾'));
    }

    #[test]
    fn format_batch_stays_within_24kb_for_15_large_workers_and_paginates_extreme_cohorts() {
        let fifteen: Vec<_> = (0..15)
            .map(|i| sample_task(i, "x".repeat(5_000)))
            .collect();
        let out15 = format_delegated_completion_batch(&fifteen, MAX_DELEGATED_COMPLETION_BYTES);
        assert!(out15.len() <= MAX_DELEGATED_COMPLETION_BYTES);
        assert!(out15.contains("task_000"));
        assert!(out15.contains("task_014"));

        // Extreme cohort (300 workers) where even compact ref index exceeds 24KB -> pagination footer!
        let three_hundred: Vec<_> = (0..300)
            .map(|i| sample_task(i, "done".to_owned()))
            .collect();
        let out300 =
            format_delegated_completion_batch(&three_hundred, MAX_DELEGATED_COMPLETION_BYTES);
        assert!(out300.len() <= MAX_DELEGATED_COMPLETION_BYTES);
        assert!(out300.contains("另有"));
        assert!(out300.contains("task_status"));
    }
}
