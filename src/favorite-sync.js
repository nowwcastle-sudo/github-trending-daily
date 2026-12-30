import { isValidSlug, readFavs, writeFavs } from "./favorites.js";

const LIMIT = 500;

const FALLBACK_MESSAGES = {
  "sync.stopError": "Could not clean up the previous favorites subscription.",
  "sync.invalidData": "Synced favorites data is invalid.",
  "sync.interrupted": "Real-time favorites sync was interrupted.",
  "sync.startFailed": "Could not start real-time favorites sync.",
  "sync.readCacheFallback": "Could not read cloud favorites; showing the last cached state for this account.",
  "sync.saveReverted": "Could not save favorites, so the previous state was restored.",
  "sync.syncReverted": "Could not sync favorites, so the previous state was restored.",
};

function translate(tOption, key) {
  const translator = typeof tOption === "function"
    ? tOption
    : typeof globalThis.pageI18n?.t === "function"
      ? globalThis.pageI18n.t.bind(globalThis.pageI18n)
      : null;
  if (translator) {
    const value = translator(key);
    if (typeof value === "string" && value && value !== key) return value;
  }
  return FALLBACK_MESSAGES[key] || key;
}

function validUnique(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(isValidSlug))];
}

function checked(values) {
  const normalized = validUnique(values);
  if (normalized.length > LIMIT) throw new Error("favorites cannot exceed 500");
  return normalized;
}

function readAll(storage, key) {
  const stored = storage.getItem(key);
  if (stored === null) return [];
  try {
    return validUnique(JSON.parse(stored));
  } catch {
    return [];
  }
}

export function createController({
  storage,
  cloud,
  onState = () => {},
  onBusy = () => {},
  onMessage = () => {},
  t,
}) {
  let current = readFavs(storage, "gh-favs-guest");
  let uid = null;
  let busy = false;
  let generation = 0;
  let revision = 0;
  let unsubscribe = null;
  let disposed = false;
  let writeTail = Promise.resolve();

  function notify(callback, ...args) {
    try {
      callback(...args);
    } catch {}
  }

  function message(key) {
    return translate(t, key);
  }

  function isCurrent(capturedGeneration, capturedUid) {
    return !disposed && generation === capturedGeneration && uid === capturedUid;
  }

  function setCurrent(values) {
    current = checked(values);
    revision += 1;
    notify(onState, [...current]);
  }

  function setBusy(value) {
    busy = value;
    notify(onBusy, value);
  }

  function stopWatching() {
    if (!unsubscribe) return;
    const stop = unsubscribe;
    unsubscribe = null;
    try {
      stop();
    } catch {
      notify(onMessage, message("sync.stopError"), "error");
    }
  }

  function writeCache(accountUid, values) {
    try {
      writeFavs(storage, `gh-favs-cache:${accountUid}`, values);
    } catch {}
  }

  function watch(capturedGeneration, capturedUid) {
    try {
      const stop = cloud.watch(capturedUid, values => {
        if (!isCurrent(capturedGeneration, capturedUid)) return;
        try {
          const normalized = checked(values);
          setCurrent(normalized);
          writeCache(capturedUid, normalized);
        } catch {
          notify(onMessage, message("sync.invalidData"), "error");
        }
      }, () => {
        if (isCurrent(capturedGeneration, capturedUid)) {
          notify(onMessage, message("sync.interrupted"), "error");
        }
      });
      if (isCurrent(capturedGeneration, capturedUid) && typeof stop === "function") {
        unsubscribe = stop;
      } else if (typeof stop === "function") {
        stop();
      }
    } catch {
      if (isCurrent(capturedGeneration, capturedUid)) {
        notify(onMessage, message("sync.startFailed"), "error");
      }
    }
  }

  async function setUser(user) {
    if (disposed) throw new Error("favorite synchronization is disposed");
    const nextUid = user === null ? null : user?.uid;
    if (nextUid !== null && (typeof nextUid !== "string" || !nextUid)) {
      throw new Error("invalid favorite user");
    }

    generation += 1;
    const capturedGeneration = generation;
    writeTail = Promise.resolve();
    stopWatching();
    uid = nextUid;

    if (!uid) {
      setBusy(false);
      setCurrent(readFavs(storage, "gh-favs-guest"));
      return;
    }

    const capturedUid = uid;
    setBusy(true);
    setCurrent([]);
    try {
      const imported = storage.getItem(`gh-favs-imported:${capturedUid}`) === "1";

      let accepted;
      if (!imported) {
        const guest = checked(readAll(storage, "gh-favs-guest"));
        accepted = checked(await cloud.importUnion(capturedUid, guest));
        if (!isCurrent(capturedGeneration, capturedUid)) return;
        storage.setItem(`gh-favs-imported:${capturedUid}`, "1");
      } else {
        try {
          accepted = checked(await cloud.read(capturedUid));
        } catch {
          if (!isCurrent(capturedGeneration, capturedUid)) return;
          const cached = readFavs(storage, `gh-favs-cache:${capturedUid}`);
          setCurrent(cached);
          watch(capturedGeneration, capturedUid);
          notify(onMessage, message("sync.readCacheFallback"), "error");
          return;
        }
      }
      if (!isCurrent(capturedGeneration, capturedUid)) return;
      setCurrent(accepted);
      writeCache(capturedUid, accepted);
      watch(capturedGeneration, capturedUid);
    } finally {
      if (isCurrent(capturedGeneration, capturedUid)) setBusy(false);
    }
  }

  async function applyToggle(slug, capturedGeneration, capturedUid) {
    if (capturedUid && !isCurrent(capturedGeneration, capturedUid)) {
      throw new Error("favorite account changed");
    }
    if (busy) throw new Error("favorites are still synchronizing");
    const before = [...current];
    const adding = !before.includes(slug);
    if (adding && before.length >= LIMIT) throw new Error("favorites cannot exceed 500");
    setCurrent(adding ? [...before, slug] : before.filter(value => value !== slug));
    const optimisticRevision = revision;

    if (!capturedUid) {
      try {
        writeFavs(storage, "gh-favs-guest", current);
        return adding;
      } catch (error) {
        if (revision === optimisticRevision) setCurrent(before);
        notify(onMessage, message("sync.saveReverted"), "error");
        throw error;
      }
    }

    try {
      await (adding ? cloud.add(capturedUid, slug) : cloud.remove(capturedUid, slug));
      if (isCurrent(capturedGeneration, capturedUid)) writeCache(capturedUid, current);
      return adding;
    } catch (error) {
      if (isCurrent(capturedGeneration, capturedUid)) {
        if (revision === optimisticRevision) setCurrent(before);
        notify(onMessage, message("sync.syncReverted"), "error");
      }
      throw error;
    }
  }

  async function toggle(slug) {
    if (disposed) throw new Error("favorite synchronization is disposed");
    if (!isValidSlug(slug)) throw new Error("invalid favorite slug");
    if (busy) throw new Error("favorites are still synchronizing");
    if (!uid) return applyToggle(slug, generation, null);

    const capturedGeneration = generation;
    const capturedUid = uid;
    const operation = writeTail.then(() => applyToggle(slug, capturedGeneration, capturedUid));
    writeTail = operation.catch(() => {});
    return operation;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    generation += 1;
    writeTail = Promise.resolve();
    uid = null;
    busy = false;
    stopWatching();
  }

  return {
    setUser,
    toggle,
    favorites: () => [...current],
    mode: () => (uid ? "account" : "guest"),
    dispose,
  };
}

export const FavoriteSync = { createController };
