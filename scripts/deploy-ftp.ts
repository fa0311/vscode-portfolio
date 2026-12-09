#!/usr/bin/env node
/**
 * Uploads dist-site/ to an FTP host, sending only what changed since the last
 * deploy and using several connections at once.
 *
 * The remote directory may be shared with other sites, so nothing is ever
 * listed or cleaned up: the script only touches paths it uploaded itself,
 * which it remembers in a state file next to them (path -> sha256).
 *
 * Env vars:
 *   FTP_HOST, FTP_USER, FTP_PASSWORD   connection (plain FTP)
 *   FTP_REMOTE_DIR                     target directory (default: "public_html")
 *   FTP_CONCURRENCY                    parallel connections (default: 8)
 *   FTP_DRY_RUN                        "1" prints the plan without changing anything
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, posix, relative, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { styleText } from "node:util";
import { Client, FTPError } from "basic-ftp";
import { z } from "zod";

const env = z
  .object({
    FTP_HOST: z.string().min(1),
    FTP_USER: z.string().min(1),
    FTP_PASSWORD: z.string().min(1),
    FTP_REMOTE_DIR: z.string().min(1).default("public_html"),
    FTP_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(8),
    FTP_DRY_RUN: z.string().optional(),
  })
  .parse(process.env);

const STATE_NAME = ".vscode-portfolio-deploy-state.json";
// The page is switched over last, once everything it points at is in place.
const ENTRY = "index.html";
const ATTEMPTS = 4;

const localRoot = fileURLToPath(new URL("../dist-site/", import.meta.url));
const remoteRoot = env.FTP_REMOTE_DIR.replace(/\/+$/, "");
const remote = (path: string) => `${remoteRoot}/${path}`;
const dryRun = env.FTP_DRY_RUN === "1";

/** path -> sha256 of every file this script has put on the server. */
type State = Record<string, string>;

const stateSchema = z.union([
  z.object({ files: z.record(z.string(), z.string()) }).transform((s) => s.files),
  // Written by SamKirkland/FTP-Deploy-Action, which deployed this site before.
  z
    .object({
      data: z.array(z.object({ type: z.string(), name: z.string(), hash: z.string().optional() })),
    })
    .transform((s) =>
      Object.fromEntries(
        s.data.filter((e) => e.type === "file").map((e) => [e.name, e.hash ?? ""]),
      ),
    ),
]);

async function connect(): Promise<Client> {
  const client = new Client(60_000);
  await client.access({ host: env.FTP_HOST, user: env.FTP_USER, password: env.FTP_PASSWORD });
  return client;
}

/** Runs `task` over `items` on `env.FTP_CONCURRENCY` connections, reconnecting on failure. */
async function parallel<T>(
  label: string,
  items: readonly T[],
  task: (client: Client, item: T) => Promise<void>,
): Promise<{ done: T[]; failed: T[] }> {
  const queue = [...items];
  const done: T[] = [];
  const failed: T[] = [];
  const report = setInterval(() => {
    console.log(`${label}: ${done.length + failed.length}/${items.length}`);
  }, 15_000);
  const worker = async () => {
    let client: Client | undefined;
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
      for (let attempt = 1; ; attempt++) {
        try {
          client ??= await connect();
          await task(client, item);
          done.push(item);
          break;
        } catch (error) {
          client?.close();
          client = undefined;
          console.error(`retry ${attempt}: ${String(item)} (${String(error)})`);
          if (attempt === ATTEMPTS) {
            console.error(styleText("red", `failed: ${String(item)} (${String(error)})`));
            failed.push(item);
            break;
          }
          await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        }
      }
    }
    client?.close();
  };
  await Promise.all(Array.from({ length: Math.min(env.FTP_CONCURRENCY, items.length) }, worker));
  clearInterval(report);
  return { done, failed };
}

/** Succeeds when the server answers with one of `codes` instead of success. */
async function tolerate(codes: readonly number[], action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof FTPError && codes.includes(error.code))) throw error;
  }
}

async function hashLocalFiles(): Promise<State> {
  const entries = await readdir(localRoot, { recursive: true, withFileTypes: true });
  const state: State = {};
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const absolute = join(entry.parentPath, entry.name);
    const hash = createHash("sha256");
    await pipeline(createReadStream(absolute), hash);
    state[relative(localRoot, absolute).split(sep).join("/")] = hash.digest("hex");
  }
  return state;
}

async function readRemoteState(client: Client): Promise<State> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  try {
    await client.downloadTo(sink, remote(STATE_NAME));
  } catch (error) {
    if (error instanceof FTPError && error.code === 550) return {}; // first deploy
    throw error;
  }
  return stateSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

async function writeRemoteState(client: Client, state: State): Promise<void> {
  const body = JSON.stringify({ files: state });
  await client.uploadFrom(Readable.from([body]), remote(STATE_NAME));
}

/** Every directory above the given files, parents before children. */
function directoriesOf(paths: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const path of paths) {
    for (let dir = posix.dirname(path); dir !== "."; dir = posix.dirname(dir)) dirs.add(dir);
  }
  return [...dirs].sort((a, b) => a.split("/").length - b.split("/").length);
}

const local = await hashLocalFiles();
const control = await connect();
const previous = await readRemoteState(control);

const uploads = Object.keys(local)
  .filter((path) => previous[path] !== local[path])
  .sort();
const removals = Object.keys(previous).filter((path) => !(path in local));
console.log(
  `${Object.keys(local).length} files: ${uploads.length} to upload, ${removals.length} to remove`,
);
if (dryRun) {
  for (const path of uploads.slice(0, 20)) console.log(`  upload ${path}`);
  for (const path of removals.slice(0, 20)) console.log(`  remove ${path}`);
  control.close();
  process.exit(0);
}

// Directories go level by level so a parent always exists before its children.
// 550 = already there.
const knownDirs = new Set(directoriesOf(Object.keys(previous)));
const newDirs = directoriesOf(uploads).filter((dir) => !knownDirs.has(dir));
const levels = Map.groupBy(newDirs, (dir) => dir.split("/").length);
for (const depth of [...levels.keys()].sort((a, b) => a - b)) {
  const made = await parallel("directories", levels.get(depth) ?? [], (client, dir) =>
    tolerate([550], () => client.send(`MKD ${remote(dir)}`)),
  );
  if (made.failed.length > 0) throw new Error("could not create remote directories");
}

const uploaded = await parallel(
  "upload",
  uploads.filter((path) => path !== ENTRY),
  async (client, path) => {
    await client.uploadFrom(join(localRoot, path), remote(path));
  },
);

// Whatever happens next, record what is on the server now, so that a rerun
// after a failure only sends the rest.
const current: State = { ...previous };
for (const path of uploaded.done) current[path] = local[path] ?? "";
const finish = async (state: State, ok: boolean): Promise<never> => {
  await writeRemoteState(control, state);
  control.close();
  process.exit(ok ? 0 : 1);
};

if (uploaded.failed.length > 0) {
  console.error(styleText("red", `${uploaded.failed.length} uploads failed; site left as is`));
  await finish(current, false);
}

if (uploads.includes(ENTRY)) {
  await control.uploadFrom(join(localRoot, ENTRY), remote(ENTRY));
  current[ENTRY] = local[ENTRY] ?? "";
}

// Files that left the build, then the directories they emptied. A directory
// that still holds anything (550) stays. 550 on a file = already gone.
const removed = await parallel("remove", removals, (client, path) =>
  tolerate([550], () => client.remove(remote(path))),
);
for (const path of removed.done) delete current[path];
const liveDirs = new Set(directoriesOf(Object.keys(local)));
const staleDirs = directoriesOf(removed.done)
  .filter((dir) => !liveDirs.has(dir))
  .reverse();
for (const dir of staleDirs) {
  await tolerate([550], () => control.removeEmptyDir(remote(dir)));
}

console.log(
  styleText("green", `Deployed: ${uploaded.done.length} uploaded, ${removed.done.length} removed`),
);
await finish(current, removed.failed.length === 0);
