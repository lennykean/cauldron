mod common;

use common::World;
use serde_json::json;
use wci_core::host::{CheckpointRefusal, Output, Runtime, RuntimeError, Stream};
use wci_core::{
    KeptEditorBackups, KeptEditorCopy, KeptEditorView, OpenOutcome, Settings, StartMode,
};

fn resume(world: World, expected_generation: Option<u64>) -> (World, OpenOutcome) {
    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);
    let (resumed, outcome) = simulation
        .open_with_mode(Settings::default(), StartMode::Resume { expected_generation })
        .expect("resume should not panic");
    let engine = resumed.expect("expected resumed engine");
    (World { simulation, engine }, outcome)
}

#[test]
fn suspend_and_resume_preserves_running_paused_volume_and_terminal_identity() {
    let world = World::new();
    // 1. Running service container with a named volume.
    let active_id = world.run(
        "active",
        "echo booted; sleep 100",
        json!({ "HostConfig": { "Binds": ["data:/data"] } }),
    );
    world.pass(0.05);
    assert_eq!(world.state("active"), "running 0");
    let pid_before = world.inspect("active")["State"]["Pid"].as_u64().unwrap();
    assert!(pid_before > 0);
    assert_eq!(world.logs("active", ""), "out: booted\n");

    // 2. Independently paused container — must stay paused across Suspend and Resume.
    let _paused_id = world.run("paused", "sleep 100", json!({}));
    world.pass(0.05);
    world.post("/containers/paused/pause");
    assert_eq!(world.state("paused"), "paused 0");

    // 3. Live /cauldron/v1/terminals session inside `active` — must reattach with the same ID and
    //    screen contents without spawning a duplicate shell.
    let (status, created) = world.call(
        "POST",
        "/cauldron/v1/terminals",
        json!({
            "container": "active",
            "exec": { "Cmd": ["sh"], "AttachStdin": true, "AttachStdout": true, "Tty": true },
            "labels": { "role": "work" }
        }),
    );
    assert_eq!(status, 201, "{created}");
    let term_id = created["Id"].as_str().unwrap().to_owned();
    let mut attached =
        world.connect(&format!("/cauldron/v1/terminals/{term_id}/attach"), json!({}));
    world.type_in(&mut attached, "echo before-suspend\n");
    world.pass(0.05);
    assert!(attached.text().contains("before-suspend"), "screen should have pre-suspend output");
    drop(attached);

    // Manual Suspend commits one generation with freeze=true and holds engine tasks frozen.
    let saved = world.simulation.run(world.engine.suspend()).expect("suspend should succeed");
    assert_eq!(saved.generation, 1);
    assert!(world.engine.is_suspended());
    assert_eq!(world.simulation.runtime().last_checkpoint_froze(), Some(true));

    // Replay overlapping bytes (`at: 0`) plus a new post-resume line on reattach of run 1 to prove
    // Running<P> deduplicates already-received bytes and delivers only new output.
    world.simulation.runtime().replay_on_reattach(
        1,
        vec![
            Output { stream: Stream::Stdout, data: b"booted\n".to_vec(), at: 0 },
            Output { stream: Stream::Stdout, data: b"after-resume\n".to_vec(), at: 7 },
        ],
    );

    // Kill the old browser/engine completely and Resume in a brand-new engine.
    let (world, outcome) = resume(world, Some(1));
    assert!(
        matches!(outcome, OpenOutcome::Resumed { generation: 1, ref lost_runs, .. } if lost_runs.is_empty()),
        "unexpected outcome: {outcome:?}"
    );
    world.pass(0.05);

    // Same container identity, same PID, still running (NOT exited 255!), deduplicated logs.
    let inspected = world.inspect("active");
    assert_eq!(inspected["Id"].as_str().unwrap(), active_id);
    assert_eq!(inspected["State"]["Status"], "running");
    assert_eq!(inspected["State"]["Pid"].as_u64().unwrap(), pid_before);
    assert_eq!(world.logs("active", ""), "out: booted\nout: after-resume\n");

    // Individually paused container stays paused — NOT unpaused and NOT exited.
    assert_eq!(world.state("paused"), "paused 0");

    // Surviving terminal keeps the EXACT same ID, labels, and screen picture (zero duplicate shell).
    let terminals = world.get("/cauldron/v1/terminals");
    let list = terminals.as_array().unwrap();
    assert_eq!(list.len(), 1, "must not spawn a duplicate terminal: {terminals}");
    assert_eq!(list[0]["id"], term_id);
    assert_eq!(list[0]["labels"]["role"], "work");
    assert_eq!(list[0]["state"], "running");

    let reattached = world.connect(&format!("/cauldron/v1/terminals/{term_id}/attach"), json!({}));
    world.pass(0.05);
    assert!(
        reattached.text().contains("before-suspend"),
        "reattached terminal should carry preserved screen picture: {:?}",
        reattached.text()
    );
    // Verify no extra `exec` call happened during Resume.
    assert!(
        !world
            .simulation
            .runtime()
            .calls()
            .iter()
            .any(|c| c.starts_with("exec ") || c.starts_with("start ")),
        "Resume must reattach via program(), never start/exec anew: {:?}",
        world.simulation.runtime().calls()
    );
}

#[test]
fn failed_suspend_keeps_running_and_paused_containers_usable() {
    let world = World::new();
    world.run("active", "sleep 100", json!({}));
    world.run("paused", "sleep 100", json!({}));
    world.pass(0.05);
    world.post("/containers/paused/pause");

    world
        .simulation
        .runtime()
        .fail_next_checkpoint(RuntimeError::Failed("There is no space left".into()));
    let error = world.simulation.run(world.engine.suspend()).unwrap_err();
    assert!(error.contains("no space left"), "unexpected error: {error}");
    assert!(!world.engine.is_suspended());
    assert_eq!(world.state("active"), "running 0");
    assert_eq!(world.state("paused"), "paused 0");

    // Engine remains usable: we can still unpause and run a new container after failed Suspend.
    world.post("/containers/paused/unpause");
    assert_eq!(world.state("paused"), "running 0");
    world.run("after", "echo ok", json!({}));
    world.pass(0.05);
    assert_eq!(world.logs("after", ""), "out: ok\n");
}

#[test]
fn refused_resume_does_not_mutate_journal_or_start_containers() {
    let world = World::new();
    world.run(
        "svc",
        "sleep 100",
        json!({ "HostConfig": { "RestartPolicy": { "Name": "always" } } }),
    );
    world.pass(0.05);
    world.simulation.run(world.engine.suspend()).unwrap();
    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);

    for (refusal, expected_kind) in [
        (
            CheckpointRefusal::DiskNewer {
                generation: 1,
                saved_at: 1000,
                reason: "Files changed after checkpoint".into(),
            },
            "conflict-disk-newer",
        ),
        (
            CheckpointRefusal::Incompatible {
                generation: 1,
                reason: "Kernel build changed".into(),
            },
            "incompatible",
        ),
        (CheckpointRefusal::Damaged { reason: "Manifest checksum mismatch".into() }, "failed"),
        (CheckpointRefusal::None, "fresh-no-checkpoint"),
    ] {
        simulation.runtime().refuse_next_restore(refusal);
        let (resumed, outcome) = simulation
            .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: None })
            .expect("refusal must return typed outcome, not Err");
        assert!(resumed.is_none(), "refused resume must not return a live engine");
        let serialized = serde_json::to_value(&outcome).unwrap();
        assert_eq!(serialized["kind"], expected_kind, "outcome: {serialized}");
        assert!(
            !simulation.runtime().calls().iter().any(|c| c.starts_with("start ")),
            "refused resume must never start containers: {:?}",
            simulation.runtime().calls()
        );
    }

    // Wrong engine formatVersion is also rejected cleanly as Incompatible without starting containers.
    simulation.runtime().replace_checkpoint_engine(Some(
        br#"{"formatVersion":999,"engineId":"x","savedAt":0,"containers":[],"execs":[],"networks":[],"volumes":[],"projects":[]}"#.to_vec(),
    ));
    let (resumed, outcome) = simulation
        .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: None })
        .unwrap();
    assert!(resumed.is_none());
    assert!(matches!(outcome, OpenOutcome::Incompatible { generation: 1, .. }), "{outcome:?}");
    assert!(
        !simulation.runtime().calls().iter().any(|c| c.starts_with("start ")),
        "incompatible engine format must never start containers"
    );
}

#[test]
fn lost_wasm_runs_refuse_save_and_restore_without_replacing_the_last_complete_generation() {
    let world = World::new();
    world.run("wasm-tool", "sleep 100", json!({}));
    world.pass(0.05);
    let saved = world.simulation.run(world.engine.checkpoint()).unwrap().unwrap();
    assert_eq!(saved.generation, 1);
    world.simulation.runtime().set_lost_runs(vec![1]);
    world.simulation.runtime().advance_cpu_time(1);
    assert!(world.simulation.run(world.engine.checkpoint()).is_err());
    assert!(world.simulation.run(world.engine.suspend()).is_err());
    assert_eq!(world.simulation.runtime().abort_checkpoint_count(), 2);
    assert!(!world.simulation.runtime().are_guests_frozen());
    assert!(!world.engine.is_suspended());
    assert_eq!(world.state("wasm-tool"), "running 0");

    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);
    let mode = StartMode::Resume { expected_generation: Some(1) };
    let (resumed, outcome) = simulation.open_with_mode(Settings::default(), mode).unwrap();
    assert!(resumed.is_none());
    assert!(matches!(outcome, OpenOutcome::Failed { .. }), "{outcome:?}");
    assert_eq!(simulation.runtime().abort_restore_count(), 1);
    assert_eq!(simulation.runtime().finish_restore_count(), 0);

    simulation.runtime().set_lost_runs(vec![]);
    let (resumed, outcome) = simulation.open_with_mode(Settings::default(), mode).unwrap();
    assert!(matches!(outcome, OpenOutcome::Resumed { generation: 1, .. }), "{outcome:?}");
    let world = World { simulation, engine: resumed.unwrap() };
    assert_eq!(world.state("wasm-tool"), "running 0");
}

#[test]
fn periodic_checkpoint_respects_unless_still_and_leaves_engine_running() {
    let world = World::new();
    world.run("svc", "sleep 100", json!({}));
    world.pass(0.05);

    let first = world.simulation.run(world.engine.checkpoint()).unwrap().expect("first checkpoint");
    assert_eq!(first.generation, 1);
    assert!(!world.engine.is_suspended());
    assert_eq!(world.simulation.runtime().last_checkpoint_froze(), Some(false));

    // No CPU progress -> skipped cleanly.
    let skipped = world.simulation.run(world.engine.checkpoint()).unwrap();
    assert!(skipped.is_none());

    // CPU advances -> periodic checkpoint writes generation 2.
    world.simulation.runtime().advance_cpu_time(500);
    let second =
        world.simulation.run(world.engine.checkpoint()).unwrap().expect("second checkpoint");
    assert_eq!(second.generation, 2);

    // Manual Suspend ALWAYS takes a fresh capture even if CPU time did not advance.
    let manual = world.simulation.run(world.engine.suspend()).unwrap();
    assert_eq!(manual.generation, 3);
    assert!(world.engine.is_suspended());
    assert_eq!(world.simulation.runtime().last_checkpoint_froze(), Some(true));
}

#[test]
fn idle_pause_and_rename_trigger_periodic_checkpoint_despite_idle_cpu() {
    let world = World::new();
    world.run("svc", "sleep 100", json!({}));
    world.pass(0.05);

    let g1 = world.simulation.run(world.engine.checkpoint()).unwrap().expect("gen 1");
    assert_eq!(g1.generation, 1);

    // Zero CPU advance and zero engine mutation -> skipped.
    assert!(world.simulation.run(world.engine.checkpoint()).unwrap().is_none());

    // Idle rename ONLY (zero guest CPU advance!) -> periodic checkpoint MUST NOT skip.
    world.post("/containers/svc/rename?name=svc-renamed");
    let g2 = world
        .simulation
        .run(world.engine.checkpoint())
        .unwrap()
        .expect("idle rename must force a new checkpoint even with idle CPU");
    assert_eq!(g2.generation, 2);

    // Idle pause ONLY (zero guest CPU advance!) -> periodic checkpoint MUST NOT skip.
    world.post("/containers/svc-renamed/pause");
    let g3 = world
        .simulation
        .run(world.engine.checkpoint())
        .unwrap()
        .expect("idle pause must force a new checkpoint even with idle CPU");
    assert_eq!(g3.generation, 3);

    // Reopen from generation 3: renamed & paused container is preserved accurately.
    let (world, outcome) = resume(world, Some(3));
    assert!(matches!(outcome, OpenOutcome::Resumed { generation: 3, .. }));
    assert_eq!(world.state("svc-renamed"), "paused 0");
}

#[test]
fn failed_commit_aborts_checkpoint_releases_guests_and_keeps_prior_generation() {
    let world = World::new();
    world.run("svc", "echo v1; sleep 100", json!({}));
    world.pass(0.05);

    let g1 = world.simulation.run(world.engine.checkpoint()).unwrap().expect("gen 1");
    assert_eq!(g1.generation, 1);
    assert!(!world.simulation.runtime().are_guests_frozen());

    // Fail commit_checkpoint on manual Suspend: guests must be released, abort_checkpoint called,
    // and generation 1 must remain intact and resumable.
    world
        .simulation
        .runtime()
        .fail_next_commit(RuntimeError::Failed("There is no space left".into()));
    let err = world.simulation.run(world.engine.suspend()).unwrap_err();
    assert!(err.contains("no space left"));
    assert!(!world.engine.is_suspended());
    assert!(!world.simulation.runtime().are_guests_frozen());
    assert_eq!(world.simulation.runtime().abort_checkpoint_count(), 1);
    assert_eq!(world.state("svc"), "running 0");

    // Previous complete generation 1 is still intact and resumable.
    let (world, outcome) = resume(world, Some(1));
    assert!(matches!(outcome, OpenOutcome::Resumed { generation: 1, .. }));
    assert_eq!(world.state("svc"), "running 0");
}

#[test]
fn failed_engine_decode_and_failed_run_reattach_keep_guests_frozen_abort_and_allow_retry() {
    let world = World::new();
    let id = world.run("svc", "echo hi; sleep 100", json!({}));
    world.pass(0.05);
    world.simulation.run(world.engine.suspend()).unwrap();
    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);

    // 1. Corrupt engine bytes: restore_checkpoint prepares with guests FROZEN, engine decode fails,
    //    abort_restore is called, finish_restore is NEVER called (zero guest progress).
    let good_snapshot_test = {
        simulation.runtime().fail_program_reattach(1);
        let (resumed, outcome) = simulation
            .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: Some(1) })
            .unwrap();
        assert!(resumed.is_none());
        assert!(
            matches!(outcome, OpenOutcome::Failed { ref reason } if reason.contains("reattach")),
            "{outcome:?}"
        );
        assert_eq!(
            simulation.runtime().finish_restore_count(),
            0,
            "guests must never unfreeze on failed reattach"
        );
        assert_eq!(
            simulation.runtime().abort_restore_count(),
            1,
            "abort_restore must run on failed reattach"
        );
        assert!(!simulation.runtime().are_guests_frozen());

        // Retry with the same intact generation 1 succeeds cleanly!
        let (resumed, outcome) = simulation
            .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: Some(1) })
            .unwrap();
        assert!(
            matches!(outcome, OpenOutcome::Resumed { generation: 1, .. }),
            "retry outcome: {outcome:?}"
        );
        assert_eq!(simulation.runtime().finish_restore_count(), 1);
        resumed.unwrap()
    };
    let world = World { simulation, engine: good_snapshot_test };
    assert_eq!(world.inspect("svc")["Id"].as_str().unwrap(), id);
    assert_eq!(world.state("svc"), "running 0");

    // 2. Now corrupt engine JSON directly and verify abort_restore runs with ZERO finish_restore.
    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);
    let finish_before = simulation.runtime().finish_restore_count();
    let abort_before = simulation.runtime().abort_restore_count();
    simulation.runtime().replace_checkpoint_engine(Some(b"{not-valid-json".to_vec()));
    let (resumed, outcome) = simulation
        .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: Some(1) })
        .unwrap();
    assert!(resumed.is_none());
    assert!(matches!(outcome, OpenOutcome::Failed { ref reason } if reason.contains("damaged")));
    assert_eq!(simulation.runtime().finish_restore_count(), finish_before);
    assert_eq!(simulation.runtime().abort_restore_count(), abort_before + 1);
}

#[test]
fn alternating_streams_and_multibyte_chunks_deduplicate_across_resume() {
    let world = World::new();
    // Emit "a\n" on stdout (2 bytes) before suspend.
    world.run("loggy", "echo a; sleep 100", json!({}));
    world.pass(0.05);
    assert_eq!(world.logs("loggy", ""), "out: a\n");
    world.simulation.run(world.engine.suspend()).unwrap();

    // Replay partial overlap at byte 1 plus alternating stderr and multibyte UTF-8 split across chunks.
    let euro = "€\n".as_bytes(); // [0xe2, 0x82, 0xac, 0x0a]
    world.simulation.runtime().replay_on_reattach(
        1,
        vec![
            Output { stream: Stream::Stdout, data: b"\n".to_vec(), at: 1 }, // already received (end=2)
            Output { stream: Stream::Stderr, data: b"err\n".to_vec(), at: 2 },
            Output { stream: Stream::Stdout, data: euro[..2].to_vec(), at: 6 },
            Output { stream: Stream::Stdout, data: euro[2..].to_vec(), at: 8 },
        ],
    );
    let (world, _) = resume(world, Some(1));
    world.pass(0.05);
    let response =
        world.send("GET", "/containers/loggy/logs?stdout=1&stderr=1", json!(null), false);
    assert_eq!(response.status, 200);
    let raw = world.read(response.body);
    let mut slice = raw.as_slice();
    let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
    while !slice.is_empty() {
        let (header, rest) = slice.split_at(8);
        let len = u32::from_be_bytes(header[4..].try_into().unwrap()) as usize;
        let (data, rest) = rest.split_at(len);
        if header[0] == 1 {
            stdout.extend_from_slice(data);
        } else {
            stderr.extend_from_slice(data);
        }
        slice = rest;
    }
    assert_eq!(String::from_utf8(stdout).unwrap(), "a\n€\n");
    assert_eq!(String::from_utf8(stderr).unwrap(), "err\n");
}

#[test]
fn queued_periodic_checkpoint_behind_manual_suspend_never_thaws_on_success_and_succeeds_on_failure()
{
    use futures::future::join;

    // Case A: Manual suspend fails commit -> engine stays usable and queued periodic checkpoint succeeds.
    {
        let world = World::new();
        world.run("svc", "echo hi; sleep 100", json!({}));
        world.pass(0.05);
        world
            .simulation
            .runtime()
            .fail_next_checkpoint(RuntimeError::Failed("disk full during manual suspend".into()));

        let (manual, periodic) =
            world.simulation.run(join(world.engine.suspend(), world.engine.checkpoint()));
        assert!(manual.is_err(), "manual suspend must report failure: {manual:?}");
        let saved = periodic
            .expect("periodic checkpoint must succeed after failed manual suspend")
            .expect("periodic checkpoint should produce a generation");
        assert_eq!(saved.generation, 1);
        assert!(!world.engine.is_suspended());
        assert!(!world.simulation.runtime().are_guests_frozen());
    }

    // Case B: Manual suspend succeeds -> queued periodic checkpoint returns Ok(None) without
    // starting another capture, replacing the generation, or thawing frozen guests.
    {
        let world = World::new();
        world.run("svc", "echo hi; sleep 100", json!({}));
        world.pass(0.05);

        let (manual, periodic) =
            world.simulation.run(join(world.engine.suspend(), world.engine.checkpoint()));
        let saved = manual.expect("manual suspend must succeed");
        assert_eq!(saved.generation, 1);
        assert!(
            periodic.expect("queued periodic behind manual suspend must not error").is_none(),
            "queued periodic behind successful manual suspend must be a no-op"
        );
        assert!(world.engine.is_suspended());
        assert!(
            world.simulation.runtime().are_guests_frozen(),
            "queued periodic checkpoint must never thaw guests frozen by manual suspend"
        );
        let (resumed, outcome) = resume(world, Some(1));
        assert!(matches!(outcome, OpenOutcome::Resumed { generation: 1, .. }));
        assert_eq!(resumed.state("svc"), "running 0");
    }
}

fn copy(id: &str, revision: u64, untitled: bool) -> KeptEditorCopy {
    KeptEditorCopy {
        view_id: None,
        id: id.into(),
        revision,
        untitled,
        backup_key: None,
        sha256: None,
        byte_length: None,
    }
}

#[test]
fn open_outcome_wire_serialization_uses_exact_camel_case_keys_for_empty_and_populated_lost_runs() {
    // 1. Resumed with empty lost_runs must serialize exact camelCase keys (`savedAt`, `lostRuns: []`).
    let empty = serde_json::to_value(OpenOutcome::Resumed {
        generation: 3,
        saved_at: 1_700_000_123,
        pause: 42.5,
        lost_runs: vec![],
        editor_backups: None,
    })
    .unwrap();
    assert_eq!(empty["kind"], "resumed");
    assert_eq!(empty["generation"], 3);
    assert_eq!(empty["savedAt"], 1_700_000_123);
    assert_eq!(empty["pause"], 42.5);
    assert_eq!(empty["lostRuns"], json!([]));
    assert!(empty.get("editorBackups").is_none(), "omitted when None: {empty}");
    assert!(empty.get("saved_at").is_none(), "must not emit snake_case saved_at: {empty}");
    assert!(empty.get("lost_runs").is_none(), "must not emit snake_case lost_runs: {empty}");

    // 2. Resumed with populated lost_runs and bound editor_backups must serialize exact camelCase keys.
    let populated = serde_json::to_value(OpenOutcome::Resumed {
        generation: 4,
        saved_at: 1_700_000_456,
        pause: 11.25,
        lost_runs: vec![1, 7],
        editor_backups: Some(KeptEditorBackups {
            barrier_request_id: "backup-req-4".into(),
            captured_at: 1_700_000_450,
            views: vec![KeptEditorView {
                view_id: "view-A".into(),
                request_id: "backup-req-4".into(),
                copies: vec![
                    KeptEditorCopy {
                        view_id: None,
                        id: "file:///workspaces/app/main.ts".into(),
                        revision: 9,
                        untitled: false,
                        backup_key: Some("view-A::main.ts::r9".into()),
                        sha256: Some("abc123".into()),
                        byte_length: Some(42),
                    },
                    copy("untitled:Untitled-1", 3, true),
                ],
            }],
            restorable: None,
        }),
    })
    .unwrap();
    assert_eq!(populated["kind"], "resumed");
    assert_eq!(populated["savedAt"], 1_700_000_456);
    assert_eq!(populated["lostRuns"], json!([1, 7]));
    assert_eq!(populated["editorBackups"]["barrierRequestId"], "backup-req-4");
    assert_eq!(populated["editorBackups"]["capturedAt"], 1_700_000_450);
    assert_eq!(populated["editorBackups"]["views"][0]["viewId"], "view-A");
    assert_eq!(populated["editorBackups"]["views"][0]["requestId"], "backup-req-4");
    assert_eq!(populated["editorBackups"]["views"][0]["copies"][0]["revision"], 9);
    assert_eq!(
        populated["editorBackups"]["views"][0]["copies"][0]["backupKey"],
        "view-A::main.ts::r9"
    );
    assert_eq!(populated["editorBackups"]["views"][0]["copies"][0]["byteLength"], 42);
    assert_eq!(populated["editorBackups"]["views"][0]["copies"][1]["untitled"], true);
    assert!(populated.get("editor_backups").is_none());

    // 3. ConflictDiskNewer must serialize exact `generation` and `savedAt`.
    let conflict = serde_json::to_value(OpenOutcome::ConflictDiskNewer {
        generation: 2,
        saved_at: 1_700_000_789,
        reason: "Files changed after checkpoint".into(),
    })
    .unwrap();
    assert_eq!(conflict["kind"], "conflict-disk-newer");
    assert_eq!(conflict["generation"], 2);
    assert_eq!(conflict["savedAt"], 1_700_000_789);
    assert_eq!(conflict["reason"], "Files changed after checkpoint");
    assert!(conflict.get("saved_at").is_none(), "must not emit snake_case saved_at: {conflict}");
}

#[test]
fn editor_backup_versions_bind_to_checkpoint_generation_and_reject_stale_acknowledgements() {
    let world = World::new();
    world.run("svc", "echo alive; sleep 100", json!({}));
    world.pass(0.05);

    // 1. Stale view requestId (mismatched against barrierRequestId) is rejected BEFORE freezing guests!
    let mismatched = KeptEditorBackups {
        barrier_request_id: "backup-req-1".into(),
        captured_at: 1_700_000_100,
        views: vec![
            KeptEditorView {
                view_id: "view-A".into(),
                request_id: "backup-req-1".into(),
                copies: vec![copy("file:///a.ts", 2, false)],
            },
            KeptEditorView {
                view_id: "view-B".into(),
                request_id: "backup-OLD-0".into(),
                copies: vec![copy("untitled:Untitled-1", 1, true)],
            },
        ],
        restorable: None,
    };
    let err =
        world.simulation.run(world.engine.suspend_with_backups(Some(mismatched))).unwrap_err();
    assert!(err.contains("Stale editor backup acknowledgement"), "got: {err}");
    assert!(!world.engine.is_suspended());
    assert!(!world.simulation.runtime().are_guests_frozen());

    // 2. Valid multi-view manifest binds cleanly to generation 1 alongside container + disk + memory.
    let valid_g1 = KeptEditorBackups {
        barrier_request_id: "backup-req-1".into(),
        captured_at: 1_700_000_100,
        views: vec![
            KeptEditorView {
                view_id: "view-A".into(),
                request_id: "backup-req-1".into(),
                copies: vec![copy("file:///workspaces/app/a.ts", 5, false)],
            },
            KeptEditorView {
                view_id: "view-B".into(),
                request_id: "backup-req-1".into(),
                copies: vec![copy("untitled:Untitled-1", 2, true)],
            },
        ],
        restorable: None,
    };
    let saved_g1 = world
        .simulation
        .run(world.engine.suspend_with_backups(Some(valid_g1.clone())))
        .expect("valid manifest must commit");
    assert_eq!(saved_g1.generation, 1);

    // 3. Resume returns the exact bound editor backup versions on OpenOutcome::Resumed.
    let (world, outcome) = resume(world, Some(1));
    match outcome {
        OpenOutcome::Resumed { generation: 1, editor_backups, .. } => {
            assert_eq!(editor_backups, Some(valid_g1.clone()));
        }
        other => panic!("expected Resumed with bound editor_backups, got {other:?}"),
    }

    // 4. Replaying the already-committed barrierRequestId after Resume is rejected without freezing!
    let replay_err =
        world.simulation.run(world.engine.suspend_with_backups(Some(valid_g1))).unwrap_err();
    assert!(replay_err.contains("already committed"), "got: {replay_err}");
    assert!(!world.engine.is_suspended());
    assert!(!world.simulation.runtime().are_guests_frozen());

    // 5. Regressed capturedAt (< previous 1_700_000_100) is also rejected without freezing!
    let regressed = KeptEditorBackups {
        barrier_request_id: "backup-req-2".into(),
        captured_at: 1_700_000_050,
        views: vec![],
        restorable: None,
    };
    let regressed_err =
        world.simulation.run(world.engine.suspend_with_backups(Some(regressed))).unwrap_err();
    assert!(regressed_err.contains("predates"), "got: {regressed_err}");
    assert!(!world.engine.is_suspended());

    // 6. Fresh newer barrierRequestId commits generation 2 cleanly!
    let valid_g2 = KeptEditorBackups {
        barrier_request_id: "backup-req-2".into(),
        captured_at: 1_700_000_200,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "backup-req-2".into(),
            copies: vec![copy("file:///workspaces/app/a.ts", 6, false)],
        }],
        restorable: None,
    };
    let saved_g2 = world
        .simulation
        .run(world.engine.suspend_with_backups(Some(valid_g2.clone())))
        .expect("fresh barrier manifest must commit");
    assert_eq!(saved_g2.generation, 2);

    // 7. Damaged restored checkpoint with mismatched view requestId aborts BEFORE finish_restore!
    let World { simulation, engine } = world;
    simulation.kill_browser();
    drop(engine);
    // Keep the live container and its run intact so validation reaches the editor manifest.
    let runtime = simulation.runtime();
    let saved = simulation.run(runtime.restore_checkpoint(Some(2))).unwrap();
    simulation.run(runtime.abort_restore()).unwrap();
    let mut checkpoint: serde_json::Value = serde_json::from_slice(&saved.engine.unwrap()).unwrap();
    checkpoint["editorBackups"]["views"][0]["requestId"] = json!("stale");
    runtime.replace_checkpoint_engine(Some(serde_json::to_vec(&checkpoint).unwrap()));
    let finish_before = runtime.finish_restore_count();
    let abort_before = runtime.abort_restore_count();
    let (resumed, outcome) = simulation
        .open_with_mode(Settings::default(), StartMode::Resume { expected_generation: Some(2) })
        .unwrap();
    assert!(resumed.is_none());
    assert!(
        matches!(outcome, OpenOutcome::Failed { ref reason } if reason.contains("Stale editor backup acknowledgement")),
        "{outcome:?}"
    );
    assert_eq!(simulation.runtime().finish_restore_count(), finish_before);
    assert_eq!(simulation.runtime().abort_restore_count(), abort_before + 1);
}

#[test]
fn periodic_checkpoint_captures_idle_dirty_editor_and_preserves_editor_record_across_later_engine_saves()
 {
    let world = World::new();
    world.run("svc", "echo hi; sleep 100", json!({}));
    world.pass(0.05);

    // 1. Initial periodic checkpoint binds named + untitled editor copies at generation 1.
    let m1 = KeptEditorBackups {
        barrier_request_id: "auto-1".into(),
        captured_at: 1_700_001_000,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "auto-1".into(),
            copies: vec![
                copy("file:///workspaces/app/a.ts", 1, false),
                copy("untitled:Untitled-1", 1, true),
            ],
        }],
        restorable: None,
    };
    let g1 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m1.clone())))
        .unwrap()
        .expect("g1 must commit");
    assert_eq!(g1.generation, 1);

    // 2. Same editor copies + idle CPU + no engine change -> skipped cleanly.
    let m1_same = KeptEditorBackups {
        barrier_request_id: "auto-2-same".into(),
        captured_at: 1_700_001_010,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "auto-2-same".into(),
            copies: m1.views[0].copies.clone(),
        }],
        restorable: None,
    };
    assert!(
        world
            .simulation
            .run(world.engine.checkpoint_with_backups(Some(m1_same)))
            .unwrap()
            .is_none(),
        "identical editor state on idle guest must skip"
    );

    // 3. Isolated dirty named + untitled editor revision change while guest CPU & engine are IDLE
    //    MUST NOT be skipped!
    let m2 = KeptEditorBackups {
        barrier_request_id: "auto-3-dirty".into(),
        captured_at: 1_700_001_020,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "auto-3-dirty".into(),
            copies: vec![
                copy("file:///workspaces/app/a.ts", 2, false),
                copy("untitled:Untitled-1", 3, true),
            ],
        }],
        restorable: None,
    };
    let g2 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m2.clone())))
        .unwrap()
        .expect("dirty editor change alone on idle guest MUST trigger periodic checkpoint");
    assert_eq!(g2.generation, 2);

    // 4. Subsequent engine/CPU change with fresh confirmed manifest MUST preserve editor record
    //    (never overwrite with None!).
    world.simulation.runtime().advance_cpu_time(250);
    let m3 = KeptEditorBackups {
        barrier_request_id: "auto-4-after-cmd".into(),
        captured_at: 1_700_001_030,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "auto-4-after-cmd".into(),
            copies: m2.views[0].copies.clone(),
        }],
        restorable: None,
    };
    let g3 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m3.clone())))
        .unwrap()
        .expect("CPU progress must commit g3");
    assert_eq!(g3.generation, 3);

    // 5. Stale/replayed ack on periodic checkpoint fails cleanly WITHOUT losing g3!
    let stale_err =
        world.simulation.run(world.engine.checkpoint_with_backups(Some(m3.clone()))).unwrap_err();
    assert!(stale_err.contains("already committed"), "got: {stale_err}");

    // 6. Reopen g3 -> exact bound editor backup versions survive!
    let (world, outcome) = resume(world, Some(3));
    match outcome {
        OpenOutcome::Resumed { generation: 3, editor_backups, .. } => {
            assert_eq!(editor_backups, Some(m3));
        }
        other => panic!("expected Resumed g3 with preserved editor_backups, got {other:?}"),
    }

    // 7. Timer save with `views: []` and `restorable: None` MUST NOT silently discard closed
    //    editors' restorable buffers — it carries them into `restorable: Some(...)`!
    let m4_no_views = KeptEditorBackups {
        barrier_request_id: "auto-5-no-views".into(),
        captured_at: 1_700_001_040,
        views: vec![],
        restorable: None,
    };
    let g4 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m4_no_views)))
        .unwrap()
        .expect("transition to closed-view restorable state must commit g4");
    assert_eq!(g4.generation, 4);
    let (world, outcome4) = resume(world, Some(4));
    match outcome4 {
        OpenOutcome::Resumed { generation: 4, editor_backups: Some(backups), .. } => {
            assert!(backups.views.is_empty());
            let expected: Vec<KeptEditorCopy> = m2.views[0]
                .copies
                .iter()
                .cloned()
                .map(|mut c| {
                    c.view_id = Some("view-A".into());
                    c
                })
                .collect();
            assert_eq!(backups.restorable, Some(expected));
        }
        other => panic!("expected Resumed g4 preserving closed restorable buffers, got {other:?}"),
    }

    // 8. Only an explicit `restorable: Some(vec![])` from the ONE backup store clears them!
    let m5_cleared = KeptEditorBackups {
        barrier_request_id: "auto-6-explicit-clear".into(),
        captured_at: 1_700_001_050,
        views: vec![],
        restorable: Some(vec![]),
    };
    let g5 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m5_cleared.clone())))
        .unwrap()
        .expect("explicit restorable: Some([]) must commit g5");
    assert_eq!(g5.generation, 5);
    let (_world, outcome5) = resume(world, Some(5));
    match outcome5 {
        OpenOutcome::Resumed { generation: 5, editor_backups, .. } => {
            assert_eq!(editor_backups, Some(m5_cleared));
        }
        other => panic!("expected Resumed g5 with explicit empty restorable, got {other:?}"),
    }
}

#[test]
fn manual_suspend_and_periodic_preserve_closed_views_and_respect_intentional_discard() {
    let world = World::new();
    world.run("svc", "echo hi; sleep 100", json!({}));
    world.pass(0.05);

    let copy_a = KeptEditorCopy {
        view_id: None,
        id: "file:///workspaces/app/shared.ts".into(),
        revision: 2,
        untitled: false,
        backup_key: Some("k-a-r2".into()),
        sha256: Some("a".repeat(64)),
        byte_length: Some(12),
    };
    let copy_b = KeptEditorCopy {
        view_id: None,
        id: "file:///workspaces/app/shared.ts".into(),
        revision: 4,
        untitled: false,
        backup_key: Some("k-b-r4".into()),
        sha256: Some("b".repeat(64)),
        byte_length: Some(18),
    };
    let mut copy_b_restorable = copy_b.clone();
    copy_b_restorable.view_id = Some("view-B".into());
    let mut copy_a_restorable = copy_a.clone();
    copy_a_restorable.view_id = Some("view-A".into());

    // 1. Two open views with private unsaved text commit at g1.
    let m1 = KeptEditorBackups {
        barrier_request_id: "s-1".into(),
        captured_at: 1_700_002_000,
        views: vec![
            KeptEditorView {
                view_id: "view-A".into(),
                request_id: "s-1".into(),
                copies: vec![copy_a.clone()],
            },
            KeptEditorView {
                view_id: "view-B".into(),
                request_id: "s-1".into(),
                copies: vec![copy_b.clone()],
            },
        ],
        restorable: Some(vec![]),
    };
    let g1 = world.simulation.run(world.engine.checkpoint_with_backups(Some(m1))).unwrap().unwrap();
    assert_eq!(g1.generation, 1);

    // 2. Close view-B while retaining its backup -> MANUAL Suspend with view-A still open and
    //    `restorable: None` MUST still retain view-B in `restorable`!
    let m2_close_b_manual = KeptEditorBackups {
        barrier_request_id: "s-2".into(),
        captured_at: 1_700_002_010,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "s-2".into(),
            copies: vec![copy_a.clone()],
        }],
        restorable: None,
    };
    let g2 = world
        .simulation
        .run(world.engine.suspend_with_backups(Some(m2_close_b_manual)))
        .expect("manual Suspend with 1 of 2 views closed must commit g2");
    assert_eq!(g2.generation, 2);
    let (world, out2) = resume(world, Some(2));
    match out2 {
        OpenOutcome::Resumed { generation: 2, editor_backups: Some(backups), .. } => {
            assert_eq!(backups.views.len(), 1);
            assert_eq!(backups.views[0].view_id, "view-A");
            assert_eq!(backups.restorable, Some(vec![copy_b_restorable.clone()]));
        }
        other => panic!("expected Resumed g2 retaining closed view-B, got {other:?}"),
    }

    // 3. Close view-A too -> MANUAL Suspend with ZERO open tabs (`views: []`) retains BOTH closed
    //    views in `restorable`!
    let m3_zero_views_manual = KeptEditorBackups {
        barrier_request_id: "s-3".into(),
        captured_at: 1_700_002_020,
        views: vec![],
        restorable: None,
    };
    let g3 = world
        .simulation
        .run(world.engine.suspend_with_backups(Some(m3_zero_views_manual)))
        .expect("manual Suspend with 0 open views must commit g3");
    assert_eq!(g3.generation, 3);
    let (world, out3) = resume(world, Some(3));
    match out3 {
        OpenOutcome::Resumed { generation: 3, editor_backups: Some(backups), .. } => {
            assert!(backups.views.is_empty());
            assert_eq!(
                backups.restorable,
                Some(vec![copy_a_restorable.clone(), copy_b_restorable.clone()])
            );
        }
        other => panic!("expected Resumed g3 retaining both closed views, got {other:?}"),
    }

    // 4. Intentional editor discard of view-B (reported by shared store as `restorable: Some([copy_a])`)
    //    MUST stay discarded across manual Suspend and reopen!
    let m4_discard_b = KeptEditorBackups {
        barrier_request_id: "s-4".into(),
        captured_at: 1_700_002_030,
        views: vec![],
        restorable: Some(vec![copy_a_restorable.clone()]),
    };
    let g4 = world
        .simulation
        .run(world.engine.suspend_with_backups(Some(m4_discard_b.clone())))
        .expect("manual Suspend after intentional discard of view-B must commit g4");
    assert_eq!(g4.generation, 4);
    let (world, out4) = resume(world, Some(4));
    match out4 {
        OpenOutcome::Resumed { generation: 4, editor_backups, .. } => {
            assert_eq!(editor_backups, Some(m4_discard_b));
        }
        other => panic!("expected Resumed g4 with view-B staying discarded, got {other:?}"),
    }

    // 5. Open view-A intentionally discards its own copy (`views: [view-A: []]`, `restorable: Some([])`)
    //    -> periodic checkpoint notices editor_dirty on idle guest and commits empty discard!
    let m5_discard_all = KeptEditorBackups {
        barrier_request_id: "s-5".into(),
        captured_at: 1_700_002_040,
        views: vec![KeptEditorView {
            view_id: "view-A".into(),
            request_id: "s-5".into(),
            copies: vec![],
        }],
        restorable: Some(vec![]),
    };
    let g5 = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(m5_discard_all.clone())))
        .unwrap()
        .expect("intentional discard must trigger periodic checkpoint even on idle guest");
    assert_eq!(g5.generation, 5);
    let (_world, out5) = resume(world, Some(5));
    match out5 {
        OpenOutcome::Resumed { generation: 5, editor_backups, .. } => {
            assert_eq!(editor_backups, Some(m5_discard_all));
        }
        other => panic!("expected Resumed g5 keeping all discards discarded, got {other:?}"),
    }
}

#[test]
fn engine_only_saves_keep_the_last_confirmed_editor_backups() {
    let world = World::new();
    let backups = KeptEditorBackups {
        barrier_request_id: "edit".into(),
        captured_at: 123,
        views: vec![KeptEditorView {
            view_id: "v".into(),
            request_id: "edit".into(),
            copies: vec![copy("untitled:notes", 4, true)],
        }],
        restorable: Some(vec![copy("file:///closed.txt", 3, false)]),
    };
    let saved = world
        .simulation
        .run(world.engine.checkpoint_with_backups(Some(backups.clone())))
        .unwrap()
        .unwrap();
    assert_eq!(saved.generation, 1);
    assert!(world.simulation.run(world.engine.checkpoint()).unwrap().is_none());

    // No editor coordinator was supplied. Only an explicit discard may clear these copies.
    world.simulation.runtime().advance_cpu_time(1);
    let saved = world.simulation.run(world.engine.checkpoint()).unwrap().unwrap();
    let (world, outcome) = resume(world, Some(saved.generation));
    let OpenOutcome::Resumed { editor_backups, .. } = outcome else { panic!("{outcome:?}") };
    assert_eq!(editor_backups.as_ref(), Some(&backups));

    let saved = world.simulation.run(world.engine.suspend()).unwrap();
    let (_, outcome) = resume(world, Some(saved.generation));
    let OpenOutcome::Resumed { editor_backups, .. } = outcome else { panic!("{outcome:?}") };
    assert_eq!(editor_backups, Some(backups));
}

#[test]
fn idle_terminal_edits_trigger_periodic_checkpoints_and_survive_resume() {
    let world = World::new();
    world.run("svc", "sleep 100", json!({}));
    world.pass(0.05);
    let checkpoint =
        || world.simulation.run(world.engine.checkpoint()).unwrap().map(|s| s.generation);
    assert_eq!(checkpoint(), Some(1));
    assert_eq!(checkpoint(), None);

    let terminals = "/cauldron/v1/terminals";
    let body = json!({ "container": "svc", "exec": { "Cmd": ["sh"] } });
    let (status, created) = world.call("POST", terminals, body);
    assert_eq!(status, 201, "{created}");
    let id = created["Id"].as_str().unwrap();
    let path = format!("{terminals}/{id}");
    let create = checkpoint();

    let labels = json!({ "labels": { "name": "build" } });
    assert_eq!(world.call("POST", &path, labels).0, 204);
    let label = checkpoint();
    world.post(&format!("/exec/{id}/resize?h=24&w=72"));
    let resize = checkpoint();
    assert_eq!((create, label, resize), (Some(2), Some(3), Some(4)));
    assert_eq!(checkpoint(), None);
    let (world, _) = resume(world, Some(4));
    let terminal = &world.get(terminals)[0];
    assert_eq!(terminal["id"], id);
    assert_eq!(terminal["labels"]["name"], "build");
    assert_eq!(terminal["columns"], 72);

    world.simulation.run(world.engine.checkpoint()).unwrap().unwrap();
    assert_eq!(world.call("DELETE", &path, json!(null)).0, 204);
    let saved = world.simulation.run(world.engine.checkpoint()).unwrap().expect("delete");
    let (world, _) = resume(world, Some(saved.generation));
    assert_eq!(world.get(terminals), json!([]));
}

#[test]
fn cancelling_a_checkpoint_while_draining_reopens_mutating_requests() {
    use futures::{FutureExt, StreamExt, stream};
    use wci_core::{Request, RequestBody};

    let world = World::new();
    world.run("svc", "sleep 100", json!({}));
    let create = |body| {
        world.engine.request(Request {
            method: "POST".into(),
            path: "/cauldron/v1/terminals".into(),
            body,
            ..Request::default()
        })
    };
    // The first request holds a change while waiting for its body. Cancel the checkpoint first.
    let mut pending = Box::pin(create(RequestBody::Stream(stream::pending().boxed_local())));
    assert!(pending.as_mut().now_or_never().is_none());
    assert!(world.engine.checkpoint().now_or_never().is_none());
    drop(pending);

    let body = json!({ "container": "svc", "exec": { "Cmd": ["sh"] } });
    let result = create(body.to_string().into()).now_or_never();
    assert_eq!(result.map(|response| response.status), Some(201));
}

#[test]
fn periodic_checkpoint_skips_a_stalled_stop() {
    stalled_stop(false);
}

#[test]
fn manual_suspend_refuses_a_stalled_stop() {
    stalled_stop(true);
}

fn stalled_stop(manual: bool) {
    use futures::FutureExt;
    use std::pin::pin;
    use wci_core::Request;

    let world = World::new();
    world.run("stubborn", "sleep 1000", json!({}));
    let post = |action| {
        world.engine.request(Request {
            method: "POST".into(),
            path: format!("/v1.45/containers/stubborn/{action}"),
            ..Request::default()
        })
    };
    // PID 1 ignores TERM. Only a second mutation can finish this stop.
    let mut stop = pin!(post("stop?t=-1"));
    assert!(stop.as_mut().now_or_never().is_none());
    world.pass(0.05);
    assert_eq!(world.inspect("stubborn")["State"]["Doing"], "stopping");

    let mut capture = pin!(async {
        if manual {
            world.engine.suspend().await.map(Some)
        } else {
            world.engine.checkpoint().await
        }
    });
    assert!(capture.as_mut().now_or_never().is_none());
    world.pass(1.0);
    let result = capture.now_or_never().expect("checkpoint still blocks kill");
    if manual {
        assert_eq!(result.unwrap_err(), "Cannot suspend while a request is in progress");
    } else {
        assert!(result.unwrap().is_none());
    }
    assert!(!world.engine.is_suspended());
    assert!(!world.simulation.runtime().calls().iter().any(|c| c.starts_with("beginCheckpoint")));
    assert!(stop.as_mut().now_or_never().is_none());
    assert_eq!(world.simulation.run(post("kill")).status, 204);
    assert_eq!(world.simulation.run(stop).status, 204);
    assert_eq!(world.state("stubborn"), "exited 137");
    assert_eq!(world.simulation.run(world.engine.checkpoint()).unwrap().unwrap().generation, 1);
}
