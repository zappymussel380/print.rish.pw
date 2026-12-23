import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, constants, createWriteStream, openSync, readSync } from "node:fs";
import { chmod, chown, mkdir, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import { extractZipEntry, PREARRANGED_PLATE_STL_HEADER } from "@print/geometry";
import { supportGramsOf } from "./gcode-support";
import type { SliceSettings } from "@print/shared";
import { BASE_PROFILE_SET, config, filamentProfile, processProfile, type ProfileSet } from "./config.js";
import { runStubSlice } from "./stub-slicer.js";

export interface SliceOutcome {
  ok: boolean;
  filamentGrams?: number;
  filamentMm?: number;
  printSeconds?: number;
  supportGrams?: number | null;
  slicerVersion: string;
  rawMeta: Record<string, unknown>;
  errorCode?: string;
  errorMessage?: string;
}

export interface OrcaProgress {
  percent: number;
  message: string;
}

export interface SlicerIdentity {
  uid: number;
  gid: number;
}

export interface SlicerInput {
  storedPath: string;
  fileHash: string;
  sizeBytes: number;
  format: string;
}

const MAX_SLICER_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_SLICER_RESULT_BYTES = 64 * 1024;
const MAX_SLICE_INFO_BYTES = 512 * 1024;
/** G-code read back only to measure supports; a bigger plate just goes unmeasured. */
const MAX_GCODE_BYTES = 256 * 1024 * 1024;
const MAX_ORCA_LOG_BYTES = 4 * 1024 * 1024;
/** Kept small: this rides along in every successful slice's stored metadata. */
const ORCA_LOG_TAIL_CHARS = 2000;
const MAX_FILAMENT_GRAMS = 50_000;
const MAX_FILAMENT_METRES = 100_000;
const MAX_PRINT_SECONDS = 365 * 24 * 60 * 60;

export function parseOrcaProgressLine(line: string): OrcaProgress | null {
  try {
    const value = JSON.parse(line) as { total_percent?: unknown; message?: unknown };
    if (typeof value.total_percent !== "number" || !Number.isFinite(value.total_percent)) return null;
    const message =
      typeof value.message === "string"
        ? value.message.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120)
        : "Slicing model";
    return {
      percent: Math.min(95, Math.max(1, Math.round(value.total_percent))),
      message: message || "Slicing model",
    };
  } catch {
    return null;
  }
}

/** Build the per-job process profile: the flattened base for the chosen layer
 *  height with the customer's infill/support overrides merged in. The Orca CLI
 *  does NOT resolve `inherits`, so we always hand it a complete profile. */
async function writeJobProcess(workDir: string, settings: SliceSettings, set: ProfileSet): Promise<string> {
  const base = JSON.parse(
    await readFile(join(set.dir, processProfile(settings.layerHeightUm)), "utf8"),
  ) as Record<string, unknown>;

  base.name = "job-process";
  base.sparse_infill_density = `${settings.infillPct}%`;
  // The flattened profiles do not carry a bed selection, and Orca defaults to
  // Cool Plate — invalid for PETG. Use the plate the printer spec picked for
  // this material (one its filament profile has a bed temperature for).
  base.curr_bed_type = set.spec.plates[settings.material];

  if (settings.supports === "off") {
    base.enable_support = "0";
  } else {
    base.enable_support = "1";
    if (settings.supports === "always") base.support_threshold_angle = "80";
  }

  const path = join(workDir, "job-process.json");
  await writeFile(path, JSON.stringify(base));
  return path;
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdoutTail: string;
  stderrTail: string;
}

/** Build the Orca launch command. When root, the setpriv chain also runs Orca
 * through `choom -n 1000` so the cgroup OOM killer always selects the slicer
 * tree and never the orchestrator — on 2026-07-15 a complex model pushed the
 * cgroup over its limit and the kernel killed the node worker instead. */
export function orcaCommand(
  runningAsRoot: boolean,
  orcaArgs: string[],
  identity: SlicerIdentity,
): { command: string; args: string[] } {
  if (!runningAsRoot) return { command: "xvfb-run", args: ["-a", config.orcaBin, ...orcaArgs] };
  return {
    command: "setpriv",
    args: [
      `--reuid=${identity.uid}`,
      `--regid=${identity.gid}`,
      "--clear-groups",
      "--bounding-set=-all",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--no-new-privs",
      "choom",
      "-n",
      "1000",
      "--",
      "xvfb-run",
      "-a",
      config.orcaBin,
      ...orcaArgs,
    ],
  };
}

/** The child environment for one Orca run, rooted entirely in that run's work
 * directory (`cwd`).
 *
 * Minimal and explicit — never `...process.env`: the worker's own environment
 * holds the database path and mail/API secrets, and Orca parses untrusted uploads, so a slicer
 * exploit must find nothing to exfiltrate. Everything Orca needs beyond this
 * (datadir, profiles, output dir) travels as CLI args.
 *
 * Every directory here must also be per-run, not shared. Orca stages each 3MF
 * project export through a backup tree at `$TMPDIR/orcaslicer_model` before
 * zipping it, so on the default temp dir that path is the shared
 * `/tmp/orcaslicer_model`: whichever uid runs Orca first owns it, and every
 * later run under a different uid then fails at the export step with "Failed to
 * create backup path ... Permission denied" — *after* slicing successfully, at
 * 97%. Keeping it under `cwd` makes it unshared, and means the trees are
 * removed with the work directory instead of accumulating in a 3 GiB tmpfs. */
export function orcaChildEnv(cwd: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    HOME: join(cwd, "home"),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "en_US.UTF-8",
    XDG_RUNTIME_DIR: join(cwd, "xdg"),
    TMPDIR: join(cwd, "tmp"),
    // Not sensitive.
    NODE_ENV: process.env.NODE_ENV,
  };
}

async function createProgressPipe(path: string): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn("mkfifo", ["-m", "600", path], { stdio: "ignore" });
    child.once("error", rejectPromise);
    child.once("close", (code) => {
      if (code === 0) resolvePromise();
      else rejectPromise(new Error(`mkfifo exited with status ${code}`));
    });
  });
}

const PROGRESS_POLL_MS = 200;

/** Follow a progress FIFO until the returned function is called.
 *
 * Polled, never a createReadStream: opening a FIFO for reading blocks a libuv
 * threadpool thread until something opens the other end, and an Orca that dies
 * first never does. Destroying the stream doesn't free that thread, so the
 * default pool of four is gone after four such runs and every async file call
 * in the worker hangs. O_RDWR returns at once with no writer present, and
 * O_NONBLOCK keeps an empty pipe from stalling the event loop. */
export function followProgressPipe(path: string, onText: (text: string) => void): () => void {
  const fd = openSync(path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.alloc(8192);
  const drain = () => {
    // At most one full pipe (64 KiB) a turn: the writer is untrusted and could
    // otherwise keep this loop, and with it the orchestrator, busy.
    for (let reads = 0; reads < 8; reads++) {
      let bytes: number;
      try {
        bytes = readSync(fd, buffer, 0, buffer.length, null);
      } catch {
        return; // EAGAIN: nothing written since the last look
      }
      if (bytes === 0) return;
      onText(decoder.write(buffer.subarray(0, bytes)));
    }
  };
  const timer = setInterval(drain, PROGRESS_POLL_MS);
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    drain();
    closeSync(fd);
  };
}

async function runOrca(
  args: string[],
  cwd: string,
  identity: SlicerIdentity,
  onProgress?: (progress: OrcaProgress) => void,
): Promise<RunResult> {
  const pipePath = join(cwd, "orca-progress.pipe");
  await createProgressPipe(pipePath);
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    await chown(pipePath, identity.uid, identity.gid);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let progressBuffer = "";
    const stopProgress = followProgressPipe(pipePath, (text) => {
      progressBuffer += text;
      if (progressBuffer.length > 8192) progressBuffer = progressBuffer.slice(-8192);
      let newline = progressBuffer.indexOf("\n");
      while (newline >= 0) {
        const line = progressBuffer.slice(0, newline).trim();
        progressBuffer = progressBuffer.slice(newline + 1);
        const progress = line ? parseOrcaProgressLine(line) : null;
        if (progress) onProgress?.(progress);
        newline = progressBuffer.indexOf("\n");
      }
    });

    const orcaArgs = [...args.slice(0, -1), "--pipe", pipePath, args.at(-1)!];
    const runningAsRoot = typeof process.getuid === "function" && process.getuid() === 0;
    const { command, args: commandArgs } = orcaCommand(runningAsRoot, orcaArgs, identity);
    const child = spawn(command, commandArgs, {
      cwd,
      // New process group so the timeout can kill Orca and any children.
      detached: true,
      env: orcaChildEnv(cwd),
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => {
      stdout += b.toString();
      if (stdout.length > 8000) stdout = stdout.slice(-8000);
    });
    child.stderr.on("data", (b: Buffer) => {
      stderr += b.toString();
      if (stderr.length > 8000) stderr = stderr.slice(-8000);
    });

    let finished = false;
    let timedOut = false;
    // Declared before `finish` because that callback can run before the timer
    // is armed (for example, on an immediate child-process error).
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = async (code: number | null, signal: NodeJS.Signals | null = null) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      stopProgress();
      // Do not wait for `close`: an escaped descendant can inherit these pipe
      // descriptors and keep Node waiting forever after the original process
      // exits. Closing our readers plus UID reaping makes completion independent
      // of attacker-controlled descriptor lifetimes.
      child.stdout.destroy();
      child.stderr.destroy();
      await rm(pipePath, { force: true }).catch(() => {});
      // A compromised native child can call setsid() and escape its original
      // process group. Unique per-job UIDs let the trusted orchestrator reap
      // any such descendants before that identity is reused.
      if (runningAsRoot) {
        try {
          await killIdentityProcesses(identity.uid);
        } catch (err) {
          // Reusing this UID would restore cross-job/credential exposure. Reject
          // the job and terminate the orchestrator so Compose gives us a clean
          // process namespace before any more untrusted work starts.
          rejectPromise(err);
          setImmediate(() => process.exit(1));
          return;
        }
      }
      resolvePromise({
        code,
        signal,
        timedOut,
        stdoutTail: stdout.slice(-1200),
        stderrTail: stderr.slice(-1200),
      });
    };
    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone or escaped its original process group */
      }
      void finish(child.exitCode);
    }, config.sliceTimeoutMs);

    child.on("error", () => void finish(-1));
    // `exit` is independent of inherited stdio handles; `close` is not.
    child.on("exit", (code, signal) => void finish(code, signal));
  });
}

export async function killIdentityProcesses(uid: number): Promise<void> {
  for (let pass = 0; pass < 8; pass++) {
    let found = false;
    const entries = await readdir("/proc");
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const pid = Number(entry);
      if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
      let status: string;
      try {
        status = await readFile(`/proc/${entry}/status`, "utf8");
      } catch (err) {
        // The pid list is a snapshot, so a task can exit between readdir and
        // this read. Linux reports that as ENOENT when the entry is already
        // gone, or ESRCH when the task dies mid-read. Both mean the pid is no
        // longer running, which is the state this reap is trying to reach —
        // and the kill below already treats ESRCH as success for the same
        // reason. Letting either escape aborts the job and, via the caller,
        // exits the orchestrator over an unrelated process exiting at an
        // unlucky moment.
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") continue;
        throw err;
      }
      const processUid = Number(status.match(/^Uid:\s+(\d+)/m)?.[1]);
      if (processUid !== uid) continue;
      found = true;
      try {
        process.kill(pid, "SIGKILL");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
      }
    }
    if (!found) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`Could not reap every process for isolated slicer uid ${uid}`);
}

/** Slice one model at the given settings. The original upload is never exposed
 * to Orca; a verified private copy is staged into this job's scratch directory. */
export async function runSlice(
  input: SlicerInput,
  settings: SliceSettings,
  workDir: string,
  identity: SlicerIdentity,
  onProgress?: (progress: OrcaProgress) => void,
  /** Profiles to slice with; advanced mode passes the owner's live set. */
  set: ProfileSet = BASE_PROFILE_SET,
): Promise<SliceOutcome> {
  onProgress?.({ percent: 1, message: "Preparing model" });
  await mkdir(config.workRoot, { recursive: true, mode: 0o711 });
  await chmod(config.workRoot, 0o711);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { mode: 0o700 });
  // Must stay in step with orcaChildEnv: every directory it names has to exist
  // and be owned by the slicer identity before the child starts. "tmp" backs
  // TMPDIR, without which Orca falls back to the shared /tmp — see that
  // function's comment for what breaks then.
  const runtimeDirs = [
    join(workDir, "home"),
    join(workDir, "xdg"),
    join(workDir, "orca-data"),
    join(workDir, "tmp"),
  ];
  for (const dir of runtimeDirs) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    await chown(workDir, identity.uid, identity.gid);
    for (const dir of runtimeDirs) await chown(dir, identity.uid, identity.gid);
  }

  const inputDir = join(workDir, "input");
  // Production creates this read-only because the root orchestrator can still
  // place the staged file. The non-root test stub keeps its private directory
  // owner-writable so processJob can recursively remove it; no child is spawned.
  await mkdir(inputDir, { mode: config.stubSlicer ? 0o700 : 0o550 });
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    await chown(inputDir, 0, identity.gid);
  }
  if (!config.stubSlicer) await chmod(inputDir, 0o550);
  const stagedPath = join(inputDir, `model.${input.format}`);
  await stageModel(input, stagedPath, identity);

  // The HTTP funnel test replaces only native Orca execution. Keeping staging
  // above this branch exercises the worker's no-follow, size, and hash checks
  // against the file produced by the real upload route.
  if (config.stubSlicer) {
    return runStubSlice(onProgress);
  }

  const jobProcess = await writeJobProcess(workDir, settings, set);
  const profiles: OrcaSliceProfiles = {
    jobProcess,
    machine: join(set.dir, set.machineFile),
    filament: join(set.dir, filamentProfile(settings.material)),
    identity,
  };
  const prearrangedPlate = await isPrearrangedPlateStl(stagedPath);

  // Primary path: let Orca auto-orient — it already evaluates many orientations
  // and picks the lowest-support one. A prearranged plate keeps its authored
  // orientation and placement untouched.
  const primary = await runOrcaSlice(
    stagedPath,
    { orient: !prearrangedPlate, arrange: !prearrangedPlate, ensureOnBed: prearrangedPlate },
    workDir,
    profiles,
    onProgress,
  );

  if (primary.ok || prearrangedPlate || !shouldRetryOrientation(primary)) {
    return primary;
  }

  // Auto-orient can settle on a pose it then cannot place on the bed (typical of
  // large flat panels). Fall back to a single re-slice in the model's submitted
  // orientation, letting Orca only arrange it onto the plate — for flat panels
  // this is already the low-support pose the customer authored in their slicer.
  onProgress?.({ percent: 20, message: "Retrying in the submitted orientation" });
  const fallback = await runOrcaSlice(
    stagedPath,
    { orient: false, arrange: true, ensureOnBed: false },
    workDir,
    profiles,
    onProgress,
  );
  return fallback.ok ? fallback : primary;
}

interface OrcaSliceProfiles {
  jobProcess: string;
  machine: string;
  filament: string;
  identity: SlicerIdentity;
}

interface OrcaSliceOpts {
  orient: boolean;
  arrange: boolean;
  ensureOnBed: boolean;
}

/** Run one Orca slice of `modelPath` inside `runDir` (which must already hold
 * the orca-data/home/xdg/tmp subdirs Orca writes into) and map its output to a
 * SliceOutcome. Shared by the primary slice and the submitted-orientation retry. */
async function runOrcaSlice(
  modelPath: string,
  opts: OrcaSliceOpts,
  runDir: string,
  profiles: OrcaSliceProfiles,
  onProgress?: (progress: OrcaProgress) => void,
): Promise<SliceOutcome> {
  const args = [
    "--datadir",
    join(runDir, "orca-data"),
    "--load-settings",
    `${profiles.machine};${profiles.jobProcess}`,
    "--load-filaments",
    profiles.filament,
    "--orient",
    opts.orient ? "1" : "0",
    "--arrange",
    opts.arrange ? "1" : "0",
    "--slice",
    "0",
    "--export-3mf",
    "out.3mf",
    "--outputdir",
    runDir,
    "--debug",
    "1",
    "--logfile",
    join(runDir, "orca.log"),
  ];
  if (opts.ensureOnBed) args.push("--ensure-on-bed");
  args.push(modelPath);

  const run = await runOrca(args, runDir, profiles.identity, onProgress);

  if (run.timedOut) {
    return fail("TIMEOUT", `Slicing exceeded ${Math.round(config.sliceTimeoutMs / 1000)}s`, run);
  }

  try {
    onProgress?.({ percent: 97, message: "Reading slice results" });
    const archive = await readRegularFile(
      join(runDir, "out.3mf"),
      MAX_SLICER_ARCHIVE_BYTES,
      "Slicer output archive",
    );
    // The run directory is deleted as soon as the job finishes, taking the
    // slicer's own log with it. Keep a tail on the successful result too: a
    // slice that quietly covers less of the plate than it should reports
    // perfectly plausible grams and seconds, so the log is the only evidence
    // left to diagnose it after the fact.
    return parseSliceInfo(archive, run, await readLogTail(runDir));
  } catch {
    const detail = await describeMissingOutput(runDir, run);
    return fail(detail.code, detail.message, run, detail.rawMeta);
  }
}

/** A timeout or OOM will not be cured by re-slicing in the submitted orientation
 * (and would only double the cost), so those failures stop here. Anything else —
 * an unplaceable auto-orient, empty plate, no output — is worth one retry. */
function shouldRetryOrientation(outcome: SliceOutcome): boolean {
  return outcome.errorCode !== "TIMEOUT" && outcome.errorCode !== "OUT_OF_MEMORY";
}

async function stageModel(
  input: SlicerInput,
  destination: string,
  identity: SlicerIdentity,
): Promise<void> {
  const source = await open(input.storedPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  const hash = createHash("sha256");
  let copiedBytes = 0;
  try {
    const info = await source.stat();
    if (!info.isFile() || info.size !== input.sizeBytes || info.size > config.maxUploadBytes) {
      throw new Error("Stored model failed the worker input integrity check");
    }
    const reader = source.createReadStream({ autoClose: false });
    reader.on("data", (chunk: string | Buffer) => {
      const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      copiedBytes += data.length;
      hash.update(data);
    });
    const writer = createWriteStream(destination, { flags: "wx", mode: 0o440 });
    await pipeline(reader, writer);
  } finally {
    await source.close().catch(() => {});
  }

  if (copiedBytes !== input.sizeBytes || hash.digest("hex") !== input.fileHash) {
    await rm(destination, { force: true });
    throw new Error("Stored model hash changed before slicing");
  }
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    await chown(destination, 0, identity.gid);
  }
  await chmod(destination, 0o440);
}

async function readRegularFile(path: string, maxBytes: number, label: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > maxBytes) {
      throw new Error(`${label} has an invalid size or type`);
    }
    const data = Buffer.allocUnsafe(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (bytesRead === 0) throw new Error(`${label} changed while being read`);
      offset += bytesRead;
    }
    return data;
  } finally {
    await handle.close().catch(() => {});
  }
}

async function isPrearrangedPlateStl(storedPath: string): Promise<boolean> {
  if (!storedPath.toLowerCase().endsWith(".stl")) return false;
  const header = Buffer.alloc(80);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(storedPath, "r");
    await handle.read(header, 0, header.length, 0);
    return header.toString("ascii").startsWith(PREARRANGED_PLATE_STL_HEADER);
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function fail(
  code: string,
  message: string,
  run: RunResult,
  rawMeta: Record<string, unknown> = {},
): SliceOutcome {
  return {
    ok: false,
    slicerVersion: config.slicerVersion,
    errorCode: code,
    errorMessage: message,
    rawMeta: {
      returnCode: run.code,
      stdoutTail: run.stdoutTail,
      stderrTail: run.stderrTail,
      ...rawMeta,
    },
  };
}

export async function describeMissingOutput(
  workDir: string,
  run: RunResult,
): Promise<{ code: string; message: string; rawMeta?: Record<string, unknown> }> {
  // Our own timeout also SIGKILLs, but that path returns before reaching here.
  // An uncommanded SIGKILL with no output is the cgroup OOM killer.
  if (run.signal === "SIGKILL" && !run.timedOut) {
    return {
      code: "OUT_OF_MEMORY",
      message:
        "The slicer ran out of memory — this model is too complex to slice automatically",
    };
  }
  const result = await readOrcaResult(workDir);
  const errorString =
    result && typeof result.error_string === "string"
      ? cleanChildMessage(result.error_string, 500)
      : "";
  const stdoutDetail = usefulStdoutDetail(run.stdoutTail);

  if (errorString) {
    return {
      code: "SLICER_REJECTED_MODEL",
      message: stdoutDetail ? `${sentence(errorString)} ${stdoutDetail}` : sentence(errorString),
      rawMeta: { orcaError: errorString },
    };
  }
  if (stdoutDetail) {
    return {
      code: "SLICER_NO_OUTPUT",
      message: `Slicer produced no output. ${stdoutDetail}`,
      rawMeta: errorString ? { orcaError: errorString } : undefined,
    };
  }
  return {
    code: "NO_OUTPUT",
    message: "Slicer produced no output",
    rawMeta: errorString ? { orcaError: errorString } : undefined,
  };
}

async function readOrcaResult(workDir: string): Promise<Record<string, unknown> | null> {
  try {
    const data = await readRegularFile(
      join(workDir, "result.json"),
      MAX_SLICER_RESULT_BYTES,
      "Slicer result",
    );
    return JSON.parse(data.toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function cleanChildMessage(value: string, maxLength: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function usefulStdoutDetail(stdout: string): string {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const paramHeader = lines.findIndex((line) => line.includes("Param values"));
  if (paramHeader >= 0 && lines[paramHeader + 1]) return lines[paramHeader + 1]!;
  return "";
}

function sentence(message: string): string {
  return /[.!?]$/.test(message) ? message : `${message}.`;
}

const attr = (xml: string, re: RegExp, maxLength = 128): string | undefined => {
  const value = xml.match(re)?.[1];
  return value === undefined ? undefined : cleanChildMessage(value, maxLength);
};

/** Last few KiB of the slicer's own debug log, or "" when it is unreadable. */
async function readLogTail(runDir: string): Promise<string> {
  try {
    const data = await readRegularFile(join(runDir, "orca.log"), MAX_ORCA_LOG_BYTES, "Slicer log");
    return cleanChildMessage(data.toString("utf8"), ORCA_LOG_TAIL_CHARS);
  } catch {
    return "";
  }
}

function parseSliceInfo(archive: Uint8Array, run: RunResult, logTail = ""): SliceOutcome {
  let xml: string;
  try {
    const entry = extractZipEntry(
      Buffer.from(archive),
      (name) => name === "Metadata/slice_info.config",
      { maxEntryBytes: MAX_SLICE_INFO_BYTES, maxExtractedBytes: MAX_SLICE_INFO_BYTES },
    );
    if (!entry) return fail("NO_SLICE_INFO", "Slice metadata missing from output", run);
    xml = entry.toString("utf8");
  } catch {
    return fail("BAD_OUTPUT", "Could not read slicer output archive", run);
  }

  const prediction = attr(xml, /key="prediction"\s+value="([^"]*)"/);
  const weight = attr(xml, /key="weight"\s+value="([^"]*)"/);
  const usedG = attr(xml, /used_g="([^"]*)"/);
  const usedM = attr(xml, /used_m="([^"]*)"/);
  const supportUsed = attr(xml, /key="support_used"\s+value="([^"]*)"/);
  const version = attr(xml, /OrcaSlicer-Version"\s+value="([^"]*)"/, 64) ?? config.slicerVersion;

  const grams = num(weight) ?? num(usedG);
  const seconds = num(prediction);

  if (
    grams == null ||
    grams <= 0 ||
    grams > MAX_FILAMENT_GRAMS ||
    seconds == null ||
    seconds <= 0 ||
    seconds > MAX_PRINT_SECONDS
  ) {
    return fail("EMPTY_RESULT", "Slicer returned no filament/time data", run);
  }

  const metres = num(usedM) ?? 0;
  if (metres < 0 || metres > MAX_FILAMENT_METRES) {
    return fail("INVALID_RESULT", "Slicer returned implausible filament data", run);
  }
  return {
    ok: true,
    filamentGrams: grams,
    filamentMm: metres * 1000,
    printSeconds: Math.round(seconds),
    // slice_info's support_used only says supports were enabled, so measure
    // what was actually generated from the plate's G-code.
    supportGrams: supportUsed === "true" ? measureSupportGrams(archive, grams) : 0,
    slicerVersion: version,
    rawMeta: {
      prediction,
      weight,
      usedG,
      usedM,
      supportUsed: supportUsed === "true",
      returnCode: run.code,
      ...(logTail ? { logTail } : {}),
    },
  };
}

/** Grams of supports the slice generated, from the G-code inside the output
 *  3MF; null when it can't be read (never fails the slice). */
function measureSupportGrams(archive: Uint8Array, filamentGrams: number): number | null {
  try {
    const gcode = extractZipEntry(Buffer.from(archive), (name) => /^Metadata\/plate_\d+\.gcode$/.test(name), {
      maxEntryBytes: MAX_GCODE_BYTES,
      maxExtractedBytes: MAX_GCODE_BYTES,
    });
    return gcode ? supportGramsOf(gcode.toString("latin1"), filamentGrams) : null;
  } catch {
    return null;
  }
}

function num(v: string | undefined): number | undefined {
  if (v == null || v === "") return undefined;
  const n = Number.parseFloat(v);
  return Number.isFinite(n) ? n : undefined;
}
