import { DefaultArtifactClient } from '@actions/artifact';
import { spawn } from 'node:child_process';
import {
  copyFile,
  lstat,
  mkdtemp,
  readFile,
  rm,
  stat,
  appendFile,
  mkdir,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CHECKPOINT_FILENAMES = Object.freeze([
  'training-resume.pt',
  'training-progress.json',
  'training-step-events.jsonl',
  'training-checkpoint-ready.json',
]);
export const SNAPSHOT_INTERVAL_MS = 60_000;
export const MAX_SNAPSHOTS_PER_RUN = 450;
const EVENT_TYPES = new Set([
  'run_started',
  'epoch_started',
  'optimizer_step_checkpointed',
  'epoch_completed',
  'training_stopped',
  'training_completed',
]);
const EVENT_FIELDS = new Set([
  'recorded_at_utc',
  'event',
  'epoch',
  'target_epochs',
  'batch',
  'batch_total',
  'completed_epochs',
  'current_epoch',
  'completed_batches',
  'rows_seen',
  'training_rows',
  'average_in_sample_loss',
  'epoch_loss_sum',
  'elapsed_epoch_seconds',
  'elapsed_training_seconds',
  'resumed_from_epoch',
  'resumed_from_batch',
  'dataset_fingerprint',
]);
const INTEGER_EVENT_FIELDS = new Set([
  'epoch',
  'target_epochs',
  'batch',
  'batch_total',
  'completed_epochs',
  'completed_batches',
  'rows_seen',
  'training_rows',
  'resumed_from_epoch',
  'resumed_from_batch',
]);
const FLOAT_EVENT_FIELDS = new Set([
  'average_in_sample_loss',
  'epoch_loss_sum',
  'elapsed_epoch_seconds',
  'elapsed_training_seconds',
]);
const PROHIBITED_FIELDS = new Set([
  'image',
  'image_path',
  'sample_id',
  'text',
  'transcript',
  'prediction',
  'raw_image',
]);

export class SnapshotNotReadyError extends Error {}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function progressMatchesManifest(progress, manifest) {
  const expected = {
    checkpoint_format_version: 2,
    completed_epochs: manifest.completed_epochs,
    current_epoch: manifest.current_epoch,
    completed_batches: manifest.completed_batches,
    epoch_rows_seen: manifest.epoch_rows_seen,
    training_rows: manifest.training_rows,
    dataset_fingerprint: manifest.dataset_fingerprint,
  };
  return Object.entries(expected).every(([key, value]) => progress[key] === value);
}

function checkpointMatchesLastEvent(last, manifest) {
  const expected = {
    completed_epochs: manifest.completed_epochs,
    current_epoch: manifest.current_epoch,
    completed_batches: manifest.completed_batches,
    rows_seen: manifest.epoch_rows_seen,
    training_rows: manifest.training_rows,
    dataset_fingerprint: manifest.dataset_fingerprint,
  };
  return Object.entries(expected).every(([key, value]) => last[key] === value);
}

function validateEventLog(buffer, manifest) {
  const text = buffer.toString('utf8');
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  assert(lines.length === manifest.step_event_count, 'checkpoint step log count disagrees with its manifest');
  assert(lines.length > 0, 'checkpoint step log is empty');
  let last = null;
  for (let index = 0; index < lines.length; index += 1) {
    let event;
    try {
      event = JSON.parse(lines[index]);
    } catch {
      throw new SnapshotNotReadyError(`checkpoint step log is not stable at line ${index + 1}`);
    }
    assert(event && typeof event === 'object' && !Array.isArray(event), 'checkpoint step log contains an invalid record');
    assert(EVENT_TYPES.has(event.event), 'checkpoint step log contains an unknown event');
    assert(typeof event.recorded_at_utc === 'string' && event.recorded_at_utc.length > 0, 'checkpoint step log is missing a timestamp');
    for (const key of Object.keys(event)) {
      assert(EVENT_FIELDS.has(key) && !PROHIBITED_FIELDS.has(key.toLowerCase()), 'checkpoint step log contains a prohibited field');
    }
    for (const key of INTEGER_EVENT_FIELDS) {
      if (Object.hasOwn(event, key)) {
        assert(Number.isSafeInteger(event[key]) && event[key] >= 0, `checkpoint event has an invalid ${key}`);
      }
    }
    for (const key of FLOAT_EVENT_FIELDS) {
      if (Object.hasOwn(event, key)) {
        assert(typeof event[key] === 'number' && Number.isFinite(event[key]) && event[key] >= 0, `checkpoint event has an invalid ${key}`);
      }
    }
    if (Object.hasOwn(event, 'current_epoch') && event.current_epoch !== null) {
      assert(Number.isSafeInteger(event.current_epoch) && event.current_epoch >= 1, 'checkpoint event has an invalid current epoch');
    }
    if (Object.hasOwn(event, 'dataset_fingerprint')) {
      assert(typeof event.dataset_fingerprint === 'string' && /^[0-9a-f]{64}$/.test(event.dataset_fingerprint), 'checkpoint event has an invalid dataset fingerprint');
    }
    last = event;
  }
  assert(last && checkpointMatchesLastEvent(last, manifest), 'last checkpoint event does not match the ready checkpoint');
}

async function regularFile(pathname) {
  let fileStat;
  try {
    fileStat = await lstat(pathname, { bigint: true });
  } catch (error) {
    if (error?.code === 'ENOENT') throw new SnapshotNotReadyError('a checkpoint file is not ready yet');
    throw error;
  }
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) {
    throw new Error('recovery snapshots may contain only regular files');
  }
  return fileStat;
}

export async function readCheckpointMarker(outputDirectory) {
  const directory = path.resolve(outputDirectory);
  const readyPath = path.join(directory, 'training-checkpoint-ready.json');
  let markerBytes;
  try {
    markerBytes = await readFile(readyPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  let manifest;
  try {
    manifest = JSON.parse(markerBytes.toString('utf8'));
  } catch {
    throw new SnapshotNotReadyError('checkpoint-ready manifest is not stable yet');
  }
  assert(manifest && typeof manifest === 'object' && manifest.format_version === 1, 'checkpoint-ready manifest format is unsupported');
  assert(Number.isSafeInteger(manifest.completed_epochs) && manifest.completed_epochs >= 0, 'checkpoint manifest has an invalid completed-epoch count');
  assert(manifest.current_epoch === null || (Number.isSafeInteger(manifest.current_epoch) && manifest.current_epoch >= 1), 'checkpoint manifest has an invalid current epoch');
  assert(Number.isSafeInteger(manifest.completed_batches) && manifest.completed_batches >= 0, 'checkpoint manifest has an invalid batch count');
  assert(Number.isSafeInteger(manifest.epoch_rows_seen) && manifest.epoch_rows_seen >= 0, 'checkpoint manifest has an invalid row count');
  assert(Number.isSafeInteger(manifest.training_rows) && manifest.training_rows >= 1, 'checkpoint manifest has an invalid training size');
  assert(typeof manifest.dataset_fingerprint === 'string' && /^[0-9a-f]{64}$/.test(manifest.dataset_fingerprint), 'checkpoint manifest has an invalid dataset fingerprint');
  assert(Number.isSafeInteger(manifest.progress_size_bytes) && manifest.progress_size_bytes > 0, 'checkpoint manifest has an invalid progress size');
  assert(Number.isSafeInteger(manifest.step_event_count) && manifest.step_event_count >= 1, 'checkpoint manifest has an invalid event count');
  assert(Number.isSafeInteger(manifest.step_event_log_bytes) && manifest.step_event_log_bytes > 0, 'checkpoint manifest has an invalid event-log size');
  const checkpointIdentity = manifest.checkpoint;
  assert(checkpointIdentity && typeof checkpointIdentity === 'object', 'checkpoint manifest has no checkpoint identity');
  assert(typeof checkpointIdentity.inode === 'string' && /^\d+$/.test(checkpointIdentity.inode), 'checkpoint manifest has an invalid inode');
  assert(typeof checkpointIdentity.mtime_ns === 'string' && /^\d+$/.test(checkpointIdentity.mtime_ns), 'checkpoint manifest has an invalid modification time');
  assert(Number.isSafeInteger(checkpointIdentity.size_bytes) && checkpointIdentity.size_bytes > 0, 'checkpoint manifest has an invalid checkpoint size');

  const sourcePaths = Object.fromEntries(CHECKPOINT_FILENAMES.map((name) => [name, path.join(directory, name)]));
  const sourceStats = {};
  for (const name of CHECKPOINT_FILENAMES) sourceStats[name] = await regularFile(sourcePaths[name]);
  const checkpointStat = sourceStats['training-resume.pt'];
  const progressStat = sourceStats['training-progress.json'];
  const eventStat = sourceStats['training-step-events.jsonl'];
  if (
    checkpointStat.ino.toString() !== checkpointIdentity.inode
    || checkpointStat.size !== BigInt(checkpointIdentity.size_bytes)
    || checkpointStat.mtimeNs.toString() !== checkpointIdentity.mtime_ns
    || progressStat.size !== BigInt(manifest.progress_size_bytes)
    || eventStat.size !== BigInt(manifest.step_event_log_bytes)
  ) {
    throw new SnapshotNotReadyError('local checkpoint files are between atomic updates');
  }
  return {
    directory,
    manifest,
    markerText: markerBytes.toString('utf8'),
    sourcePaths,
    sourceStats,
    signature: [
      checkpointStat.dev,
      checkpointStat.ino,
      checkpointStat.size,
      checkpointStat.mtimeNs,
      manifest.step_event_count,
    ].join(':'),
  };
}

export async function copyConsistentSnapshot(outputDirectory, temporaryRoot = os.tmpdir()) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    let snapshotDirectory;
    try {
      const before = await readCheckpointMarker(outputDirectory);
      if (!before) return null;
      snapshotDirectory = await mkdtemp(path.join(temporaryRoot, 'mixed-ocr-snapshot-'));
      for (const name of CHECKPOINT_FILENAMES) {
        await copyFile(before.sourcePaths[name], path.join(snapshotDirectory, name));
      }
      const after = await readCheckpointMarker(outputDirectory);
      if (!after || before.markerText !== after.markerText || before.signature !== after.signature) {
        throw new SnapshotNotReadyError('checkpoint advanced while a recovery snapshot was being copied');
      }
      for (const name of CHECKPOINT_FILENAMES) {
        const copiedStat = await stat(path.join(snapshotDirectory, name), { bigint: true });
        assert(copiedStat.isFile(), `snapshot copy is not a regular file: ${name}`);
      }
      const progress = JSON.parse(await readFile(path.join(snapshotDirectory, 'training-progress.json'), 'utf8'));
      assert(progress && typeof progress === 'object' && progressMatchesManifest(progress, before.manifest), 'checkpoint progress disagrees with the ready manifest');
      const eventBytes = await readFile(path.join(snapshotDirectory, 'training-step-events.jsonl'));
      if (eventBytes.length !== before.manifest.step_event_log_bytes) {
        throw new SnapshotNotReadyError('checkpoint step log changed while being copied');
      }
      validateEventLog(eventBytes, before.manifest);
      const copiedManifest = await readFile(path.join(snapshotDirectory, 'training-checkpoint-ready.json'), 'utf8');
      assert(copiedManifest === before.markerText, 'ready manifest copy does not match the selected checkpoint');
      return {
        directory: snapshotDirectory,
        files: CHECKPOINT_FILENAMES.map((name) => path.join(snapshotDirectory, name)),
        manifest: before.manifest,
        signature: before.signature,
      };
    } catch (error) {
      if (snapshotDirectory) await rm(snapshotDirectory, { recursive: true, force: true });
      if (error instanceof SnapshotNotReadyError) {
        await delay(100);
        continue;
      }
      throw error;
    }
  }
  throw new SnapshotNotReadyError('checkpoint did not reach a stable state after repeated checks');
}

export function snapshotArtifactName(runId, sequence, uploadAttempt, workflowAttempt = 1) {
  assert(/^\d{1,20}$/.test(String(runId)), 'workflow run ID must be numeric');
  assert(Number.isSafeInteger(sequence) && sequence >= 1, 'snapshot sequence must be positive');
  assert(Number.isSafeInteger(uploadAttempt) && uploadAttempt >= 1, 'snapshot upload attempt must be positive');
  assert(Number.isSafeInteger(workflowAttempt) && workflowAttempt >= 1, 'workflow attempt must be positive');
  return `mixed-persian-ocr-resume-${runId}-attempt-${workflowAttempt}-snapshot-${String(sequence).padStart(4, '0')}-a${uploadAttempt}`;
}

async function writeActionOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  await appendFile(outputPath, `${name}=${value}\n`, 'utf8');
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function safeMessage(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/https?:\/\/\S+/g, '[redacted URL]').slice(0, 500);
}

async function uploadSnapshot(client, snapshot, runId, workflowAttempt, sequence, firstAttempt = 1) {
  let lastError;
  for (let attempt = firstAttempt; attempt < firstAttempt + 2; attempt += 1) {
    const name = snapshotArtifactName(runId, sequence, attempt, workflowAttempt);
    try {
      const result = await client.uploadArtifact(name, snapshot.files, snapshot.directory, {
        retentionDays: 90,
        compressionLevel: 0,
      });
      if (!Number.isSafeInteger(result?.id) || result.id < 1) {
        throw new Error('artifact upload returned no valid ID');
      }
      return { name, id: result.id, size: result.size ?? null, digest: result.digest ?? null };
    } catch (error) {
      lastError = error;
      console.warn(`CHECKPOINT_UPLOAD state=retry sequence=${sequence} attempt=${attempt} error=${safeMessage(error)}`);
    }
  }
  throw new Error(`recovery snapshot upload failed after retries: ${safeMessage(lastError)}`);
}

async function buildTrainingCommand() {
  const runId = process.env.GITHUB_RUN_ID ?? '';
  assert(/^\d{1,20}$/.test(runId), 'GITHUB_RUN_ID is missing or invalid');
  const runAttempt = Number(process.env.GITHUB_RUN_ATTEMPT ?? '1');
  assert(Number.isSafeInteger(runAttempt) && runAttempt >= 1, 'GITHUB_RUN_ATTEMPT is missing or invalid');
  assert(process.env.ACTIONS_RUNTIME_TOKEN, 'Actions artifact runtime token is not available to the local Node action');
  assert(process.env.ACTIONS_RESULTS_URL, 'Actions artifact results service URL is not available to the local Node action');
  const runnerTemp = process.env.RUNNER_TEMP;
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  assert(runnerTemp, 'RUNNER_TEMP is not set');
  const dataDirectory = path.join(runnerTemp, 'persian-ocr-mixed-data');
  const outputDirectory = path.join(runnerTemp, 'persian-mixed-crnn');
  const trainer = path.join(workspace, 'tools', 'ocr', 'train_mixed_crnn.py');
  const dataStat = await stat(dataDirectory);
  assert(dataStat.isDirectory(), 'the complete prepared OCR data directory is missing');
  await mkdir(outputDirectory, { recursive: true });
  const args = [
    '-u',
    trainer,
    '--data-dir', dataDirectory,
    '--output-dir', outputDirectory,
    '--epochs', process.env.TRAIN_EPOCHS ?? '20',
    '--batch-size', process.env.TRAIN_BATCH_SIZE ?? '8',
    '--seed', process.env.TRAIN_SEED ?? '42',
  ];
  const resumeRunId = process.env.RESUME_RUN_ID ?? '';
  if (resumeRunId) {
    assert(/^\d{1,20}$/.test(resumeRunId), 'RESUME_RUN_ID is invalid');
    const resumePath = path.join(runnerTemp, 'mixed-ocr-resume', 'training-resume.pt');
    const resumeStat = await stat(resumePath).catch(() => null);
    assert(resumeStat?.isFile(), `requested run ${resumeRunId} has no validated recovery checkpoint`);
    args.push('--resume-from', resumePath);
  }
  return { runId, runAttempt, runnerTemp, workspace, outputDirectory, args };
}

export async function runTrainingAction({
  client = new DefaultArtifactClient(),
  spawnProcess = spawn,
  pollIntervalMs = 5_000,
  snapshotIntervalMs = SNAPSHOT_INTERVAL_MS,
  maxSnapshots = MAX_SNAPSHOTS_PER_RUN,
} = {}) {
  const command = await buildTrainingCommand();
  const python = process.env.TRAIN_PYTHON ?? 'python';
  const child = spawnProcess(python, command.args, {
    cwd: command.workspace,
    env: process.env,
    stdio: 'inherit',
  });
  let childResult;
  let childError;
  let childClosed = false;
  const closed = new Promise((resolve) => {
    child.once('error', (error) => {
      childError = error;
    });
    child.once('close', (code, signal) => {
      childResult = { code, signal };
      childClosed = true;
      resolve();
    });
  });
  let artifactCount = 0;
  let reportedArtifactCount = null;
  let sequence = 1;
  let firstArtifactAttempt = 1;
  let lastUploadedSignature = null;
  let lastUploadedAt = 0;
  let fatalUploadError = null;
  let terminatingSignal = null;
  let uploadInProgress = false;

  const forwardSignal = (signalName) => {
    if (terminatingSignal) return;
    terminatingSignal = signalName;
    console.log(`CHECKPOINT_UPLOAD state=stop_requested signal=${signalName}; waiting for the last completed optimizer step`);
    if (!childClosed) child.kill(signalName);
  };
  const onSigint = () => forwardSignal('SIGINT');
  const onSigterm = () => forwardSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  async function uploadLatest({ force = false, finalRecoveryAttempt = false } = {}) {
    if (uploadInProgress || (fatalUploadError && !finalRecoveryAttempt) || artifactCount >= maxSnapshots) return false;
    let marker;
    try {
      marker = await readCheckpointMarker(command.outputDirectory);
    } catch (error) {
      if (error instanceof SnapshotNotReadyError) return false;
      throw error;
    }
    if (!marker) return false;
    if (marker.manifest.completed_epochs === 0 && marker.manifest.completed_batches === 0) return false;
    if (marker.signature === lastUploadedSignature) return false;
    if (!force && Date.now() - lastUploadedAt < snapshotIntervalMs) return false;
    uploadInProgress = true;
    let snapshot;
    try {
      snapshot = await copyConsistentSnapshot(command.outputDirectory, command.runnerTemp);
      if (!snapshot || snapshot.signature === lastUploadedSignature) return false;
      const uploaded = await uploadSnapshot(client, snapshot, command.runId, command.runAttempt, sequence, firstArtifactAttempt);
      artifactCount += 1;
      sequence += 1;
      lastUploadedSignature = snapshot.signature;
      lastUploadedAt = Date.now();
      try {
        await writeActionOutput('checkpoint_artifact_count', artifactCount);
        reportedArtifactCount = artifactCount;
      } catch (error) {
        console.warn(`CHECKPOINT_UPLOAD state=output_warning error=${safeMessage(error)}`);
      }
      console.log(
        `CHECKPOINT_UPLOAD state=durable artifact=${uploaded.name} id=${uploaded.id} `
        + `epochs=${snapshot.manifest.completed_epochs} `
        + `current_epoch=${snapshot.manifest.current_epoch ?? 'complete'} `
        + `batches=${snapshot.manifest.completed_batches} `
        + `rows=${snapshot.manifest.epoch_rows_seen}/${snapshot.manifest.training_rows} `
        + `events=${snapshot.manifest.step_event_count} bytes=${uploaded.size ?? 'unknown'}`,
      );
      return true;
    } catch (error) {
      firstArtifactAttempt += 2;
      fatalUploadError = error;
      console.error(`CHECKPOINT_UPLOAD state=failed error=${safeMessage(error)}`);
      if (!childClosed) child.kill('SIGTERM');
      return false;
    } finally {
      if (snapshot?.directory) await rm(snapshot.directory, { recursive: true, force: true });
      uploadInProgress = false;
    }
  }

  try {
    while (!childClosed) {
      await Promise.race([closed, delay(pollIntervalMs)]);
      if (childClosed) break;
      try {
        await uploadLatest();
      } catch (error) {
        fatalUploadError = error;
        console.error(`CHECKPOINT_UPLOAD state=failed error=${safeMessage(error)}`);
        child.kill('SIGTERM');
      }
    }
    await closed;
    await uploadLatest({ force: true, finalRecoveryAttempt: true });
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }

  if (reportedArtifactCount !== artifactCount) {
    try {
      await writeActionOutput('checkpoint_artifact_count', artifactCount);
    } catch (error) {
      console.warn(`CHECKPOINT_UPLOAD state=output_warning error=${safeMessage(error)}`);
    }
  }
  if (childError) throw new Error(`could not start the OCR trainer: ${safeMessage(childError)}`);
  if (fatalUploadError) throw new Error(`training stopped because no durable recovery snapshot could be uploaded: ${safeMessage(fatalUploadError)}`);
  if (childResult?.code !== 0) {
    if (childResult?.signal) throw new Error(`OCR training was terminated by ${childResult.signal}; the latest uploaded snapshot remains available`);
    process.exitCode = childResult?.code ?? 1;
    return childResult?.code ?? 1;
  }
  if (terminatingSignal) {
    throw new Error(`OCR training received ${terminatingSignal}; it saved a resumable checkpoint and exited without publishing a final model`);
  }
  return 0;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  runTrainingAction().then((code) => {
    process.exitCode = code;
  }).catch((error) => {
    console.error(`MIXED_OCR_ACTION state=failed error=${safeMessage(error)}`);
    process.exitCode = 1;
  });
}
