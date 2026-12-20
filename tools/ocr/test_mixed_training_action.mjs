import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  CHECKPOINT_FILENAMES,
  copyConsistentSnapshot,
  readCheckpointMarker,
  runTrainingAction,
  snapshotArtifactName,
} from './mixed-training-action/index.mjs';

const fingerprint = 'a'.repeat(64);

async function createCheckpoint(directory, { withPrivateField = false } = {}) {
  await mkdir(directory, { recursive: true });
  const checkpointPath = path.join(directory, 'training-resume.pt');
  const progressPath = path.join(directory, 'training-progress.json');
  const eventLogPath = path.join(directory, 'training-step-events.jsonl');
  const markerPath = path.join(directory, 'training-checkpoint-ready.json');
  const checkpointBytes = Buffer.from('atomic optimizer checkpoint fixture');
  await writeFile(checkpointPath, checkpointBytes);
  const progress = {
    status: 'in_epoch',
    checkpoint_format_version: 2,
    completed_epochs: 0,
    target_epochs: 1,
    current_epoch: 1,
    completed_batches: 1,
    current_epoch_batch_total: 2,
    epoch_rows_seen: 2,
    training_rows: 4,
    batch_size: 2,
    seed: 42,
    epoch_loss_sum: 1.25,
    epoch_elapsed_seconds: 2.5,
    elapsed_training_seconds: 2.5,
    dataset_fingerprint: fingerprint,
    source_revisions: { source: 'revision' },
    source_split_rows: { 'source/train': 4 },
    history: [],
  };
  await writeFile(progressPath, `${JSON.stringify(progress, null, 2)}\n`);
  const event = {
    recorded_at_utc: '2026-11-05T12:00:00+00:00',
    event: 'optimizer_step_checkpointed',
    completed_epochs: 0,
    current_epoch: 1,
    completed_batches: 1,
    rows_seen: 2,
    training_rows: 4,
    dataset_fingerprint: fingerprint,
    epoch: 1,
    target_epochs: 1,
    batch: 1,
    batch_total: 2,
    average_in_sample_loss: 0.625,
    epoch_loss_sum: 1.25,
    elapsed_epoch_seconds: 2.5,
    elapsed_training_seconds: 2.5,
  };
  if (withPrivateField) event.text = 'private transcription';
  const eventBytes = Buffer.from(`${JSON.stringify(event)}\n`);
  await writeFile(eventLogPath, eventBytes);
  const checkpointStat = await stat(checkpointPath, { bigint: true });
  const manifest = {
    format_version: 1,
    completed_epochs: 0,
    current_epoch: 1,
    completed_batches: 1,
    epoch_rows_seen: 2,
    training_rows: 4,
    dataset_fingerprint: fingerprint,
    checkpoint: {
      inode: checkpointStat.ino.toString(),
      size_bytes: Number(checkpointStat.size),
      mtime_ns: checkpointStat.mtimeNs.toString(),
    },
    progress_size_bytes: (await stat(progressPath)).size,
    step_event_count: 1,
    step_event_log_bytes: eventBytes.length,
  };
  await writeFile(markerPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return { checkpointBytes, eventBytes, manifest };
}

async function withTemporaryDirectory(callback) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mixed-ocr-action-test-'));
  try {
    await callback(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function setEnvironment(values) {
  const previous = new Map();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('copies an immutable checkpoint set only when the ready manifest matches all files', async () => {
  await withTemporaryDirectory(async (root) => {
    const output = path.join(root, 'output');
    const fixture = await createCheckpoint(output);
    const snapshot = await copyConsistentSnapshot(output, root);
    assert.ok(snapshot);
    assert.equal(snapshot.manifest.completed_batches, 1);
    assert.deepEqual(snapshot.files.map((file) => path.basename(file)), [...CHECKPOINT_FILENAMES]);
    assert.deepEqual(await readFile(path.join(snapshot.directory, 'training-resume.pt')), fixture.checkpointBytes);
    assert.deepEqual(await readFile(path.join(snapshot.directory, 'training-step-events.jsonl')), fixture.eventBytes);
    await rm(snapshot.directory, { recursive: true, force: true });
  });
});

test('rejects an event log that contains transcription fields', async () => {
  await withTemporaryDirectory(async (root) => {
    const output = path.join(root, 'output');
    await createCheckpoint(output, { withPrivateField: true });
    await assert.rejects(copyConsistentSnapshot(output, root), /prohibited field/);
  });
});

test('does not snapshot a checkpoint when the ready marker points at another atomic generation', async () => {
  await withTemporaryDirectory(async (root) => {
    const output = path.join(root, 'output');
    const fixture = await createCheckpoint(output);
    fixture.manifest.checkpoint.inode = String(Number(fixture.manifest.checkpoint.inode) + 1);
    await writeFile(path.join(output, 'training-checkpoint-ready.json'), `${JSON.stringify(fixture.manifest)}\n`);
    await assert.rejects(readCheckpointMarker(output), /between atomic updates/);
  });
});

test('builds unique artifact names and rejects nonnumeric workflow IDs', () => {
  assert.equal(snapshotArtifactName('12345', 8, 2), 'mixed-persian-ocr-resume-12345-attempt-1-snapshot-0008-a2');
  assert.equal(snapshotArtifactName('12345', 8, 1, 3), 'mixed-persian-ocr-resume-12345-attempt-3-snapshot-0008-a1');
  assert.throws(() => snapshotArtifactName('wrong-id', 1, 1), /numeric/);
});

test('the trainer action uploads a ready optimizer-step snapshot through the artifact client', async () => {
  await withTemporaryDirectory(async (root) => {
    const runnerTemp = path.join(root, 'runner-temp');
    const workspace = path.join(root, 'workspace');
    const output = path.join(runnerTemp, 'persian-mixed-crnn');
    const data = path.join(runnerTemp, 'persian-ocr-mixed-data');
    await mkdir(data, { recursive: true });
    await mkdir(workspace, { recursive: true });
    const outputs = path.join(root, 'github-output');
    await writeFile(outputs, '');
    const restore = setEnvironment({
      RUNNER_TEMP: runnerTemp,
      GITHUB_WORKSPACE: workspace,
      GITHUB_RUN_ID: '987654321',
      GITHUB_RUN_ATTEMPT: '2',
      GITHUB_OUTPUT: outputs,
      ACTIONS_RUNTIME_TOKEN: 'test-runtime-token',
      ACTIONS_RESULTS_URL: 'https://results.example.invalid',
      RESUME_RUN_ID: '',
      TRAIN_EPOCHS: '1',
      TRAIN_BATCH_SIZE: '2',
      TRAIN_SEED: '42',
    });
    const uploads = [];
    const artifactClient = {
      async uploadArtifact(name, files, rootDirectory, options) {
        uploads.push({ name, files, rootDirectory, options });
        return { id: 55, size: 1234, digest: 'sha256:test' };
      },
    };
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(async () => {
        await createCheckpoint(output);
        child.emit('close', 0, null);
      });
      return child;
    };
    try {
      const exitCode = await runTrainingAction({
        client: artifactClient,
        spawnProcess: fakeSpawn,
        pollIntervalMs: 5,
        snapshotIntervalMs: 0,
      });
      assert.equal(exitCode, 0);
      assert.equal(uploads.length, 1);
      assert.equal(uploads[0].name, 'mixed-persian-ocr-resume-987654321-attempt-2-snapshot-0001-a1');
      assert.equal(uploads[0].files.length, 4);
      assert.equal(uploads[0].options.compressionLevel, 0);
      assert.equal((await readFile(outputs, 'utf8')).trim(), 'checkpoint_artifact_count=1');
    } finally {
      restore();
    }
  });
});
