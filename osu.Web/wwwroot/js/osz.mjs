// File slices, ZIP payloads and IndexedDB writes stay on the browser side.
// Only the validated paths and the fields needed to build the catalogue cross into .NET.
import { ZipReader, BlobReader, sha256 } from "./vendor.mjs";
import { put } from "./browserFiles.mjs";
const MiB = 1024 * 1024;
let pending = null;

async function extract(entry) {
  const data = new Uint8Array(entry.uncompressedSize);
  let written = 0;
  await entry.getData(
    new WritableStream({
      write(chunk) {
        if (chunk.length > data.length - written) throw Error("invalid size");
        data.set(chunk, written);
        written += chunk.length;
      },
    }),
    { checkSignature: true, useWebWorkers: false },
  );
  if (written !== data.length) throw Error("invalid length");
  return data;
}

function fields(data) {
  let section = "",
    text = "";
  for (const line of new TextDecoder().decode(data).split("\n")) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      section = trimmed;
      if (section === "[HitObjects]") break;
      if (section === "[General]" || section === "[Metadata]")
        text += section + "\n";
    } else if (
      (section === "[General]" || section === "[Metadata]") &&
      /^(Artist|Title|Creator|Version|AudioFilename|BeatmapSetID|BeatmapID|Mode)\s*:/i.test(
        trimmed,
      )
    ) {
      text += trimmed + "\n";
      if (text.length > 32768) throw Error("header size");
    }
  }
  return text;
}

export async function inspect(input) {
  const file = input?.files?.[0];
  if (!file || file.size > 256 * MiB || pending) throw Error("invalid file");
  // Clearing the picker permits retrying the same file after an error.
  input.value = "";
  const reader = new ZipReader(new BlobReader(file), { useWebWorkers: false });
  const entries = new Map(),
    seen = new Set(),
    headers = [];
  pending = { reader, entries };
  let size = 0,
    budget = 0;
  for await (const entry of reader.getEntriesGenerator()) {
    if (entry.directory) continue;
    const path = entry.filename.replaceAll("\\", "/").replace(/^\/+/, ""),
      key = path.toLowerCase();
    if (
      entry.encrypted ||
      seen.has(key) ||
      path.includes(":") ||
      path.split("/").some((p) => !p || p === "." || p === "..")
    )
      throw Error("invalid path");
    seen.add(key);
    size += entry.uncompressedSize;
    budget += path.length;
    if (size > 512 * MiB || seen.size > 4096 || budget > MiB)
      throw Error("OSZ_LIMIT");
    // Video storyboards are not played by this host. Never inflate their frames.
    if (/\.(mp4|m4v|avi|mov|webm|wmv|flv|mkv|mpg|mpeg)$/i.test(path)) continue;
    if (entry.uncompressedSize > 64 * MiB) throw Error("OSZ_LIMIT");
    entries.set(path, entry);
    if (key.endsWith(".osu")) {
      if (entry.uncompressedSize > 8 * MiB) throw Error("OSZ_LIMIT");
      const header = fields(await extract(entry));
      budget += header.length;
      if (budget > MiB) throw Error("OSZ_LIMIT");
      headers.push(header);
    }
  }
  if (!headers.length) throw Error("no difficulty");
  // Preserve the original byte-for-byte SHA-256 set key for maps without a positive ID.
  const hash = sha256.create();
  for (let offset = 0; offset < file.size; offset += MiB) {
    hash.update(
      new Uint8Array(await file.slice(offset, offset + MiB).arrayBuffer()),
    );
  }
  const id = Array.from(hash.digest(), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  return [[id], Array.from(entries.keys()), headers];
}

export async function save(setId) {
  if (!pending || !/^([1-9][0-9]*|[a-f0-9]{64})$/.test(setId))
    throw Error("invalid set");
  for (const [path, entry] of pending.entries) {
    const data = await extract(entry);
    await put([{ path: "beatmaps/" + setId + "/" + path, data: data.buffer }]);
  }
}

export async function release() {
  const archive = pending;
  pending = null;
  if (archive) await archive.reader.close();
}

export async function inspectStarter() {
  const response = await fetch("media/bloom.osz");
  if (!response.ok) throw Error("Starter map download failed");
  return inspect({ files: [await response.blob()] });
}
