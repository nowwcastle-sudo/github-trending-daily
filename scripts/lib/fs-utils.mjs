import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export function slugToFile(slug) {
  return `${slug.replaceAll("/", "__")}.json`;
}

export async function atomicWriteFile(filePath, content, encoding = "utf8") {
  const resolved = path.resolve(filePath);
  await mkdir(path.dirname(resolved), { recursive: true });
  const pending = `${resolved}.pending-${process.pid}-${randomUUID()}`;
  try {
    await writeFile(pending, content, encoding);
    await rename(pending, resolved);
  } finally {
    await rm(pending, { force: true }).catch(() => {});
  }
}

export async function atomicWriteFiles(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return;
  const suffix = `${process.pid}-${randomUUID()}`;
  const staged = [];
  const backedUp = [];
  const installed = [];

  try {
    for (const entry of entries) {
      const target = path.resolve(entry.path);
      const pending = `${target}.pending-${suffix}`;
      const backup = `${target}.backup-${suffix}`;
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(pending, entry.content, entry.encoding ?? "utf8");
      staged.push({ target, pending, backup });
    }

    for (const item of staged) {
      let exists = true;
      try {
        await readFile(item.target);
      } catch (error) {
        if (error?.code === "ENOENT") exists = false;
        else throw error;
      }
      if (exists) {
        await rename(item.target, item.backup);
        backedUp.push(item);
      }
    }

    for (const item of staged) {
      await rename(item.pending, item.target);
      installed.push(item);
    }

    await Promise.all(backedUp.map(item => rm(item.backup, { force: true }).catch(() => {})));
  } catch (error) {
    const rollbackErrors = [];
    for (const item of [...installed].reverse()) {
      await rm(item.target, { force: true }).catch(err => rollbackErrors.push(err));
    }
    for (const item of [...backedUp].reverse()) {
      await rename(item.backup, item.target).catch(err => rollbackErrors.push(err));
    }
    await Promise.all(staged.map(item => rm(item.pending, { force: true }).catch(() => {})));
    if (rollbackErrors.length > 0) {
      throw new AggregateError([error, ...rollbackErrors], "Atomic multi-file write and rollback failed");
    }
    throw error;
  }
}
