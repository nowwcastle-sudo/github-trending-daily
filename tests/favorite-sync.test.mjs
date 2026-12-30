import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createController } from "../src/favorite-sync.js";
import { AuthLifecycle } from "../src/auth-lifecycle.js";

const koBundle = JSON.parse(await readFile(new URL("../data/i18n/ko.json", import.meta.url), "utf8"));
const enBundle = JSON.parse(await readFile(new URL("../data/i18n/en.json", import.meta.url), "utf8"));

function makeTranslator(bundle) {
  return (key, params) => {
    const template = bundle[key] || key;
    if (!params || typeof params !== "object") return template;
    return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ""));
  };
}

const tKo = makeTranslator(koBundle);
const tEn = makeTranslator(enBundle);

function memoryStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  };
}

function recordingStorage(initial = {}) {
  const storage = memoryStorage(initial);
  const writes = [];
  const setItem = storage.setItem;
  storage.setItem = (key, value) => {
    writes.push([key, String(value)]);
    setItem(key, value);
  };
  return { storage, writes };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function fakeCloud(seed = {}) {
  const docs = new Map(Object.entries(seed).map(([uid, values]) => [uid, [...values]]));
  const watchers = new Map();
  const retired = new Map();
  const calls = [];
  const failures = new Map();
  const pending = new Map();
  const cloud = {
    docs,
    watchers,
    retired,
    calls,
    failNext(method, error = new Error("denied")) {
      failures.set(method, error);
    },
    deferNext(method) {
      const wait = deferred();
      pending.set(method, wait);
      return wait;
    },
    async read(uid) {
      calls.push(["read", uid]);
      if (pending.has("read")) {
        const wait = pending.get("read");
        pending.delete("read");
        return wait.promise;
      }
      if (failures.has("read")) {
        const error = failures.get("read");
        failures.delete("read");
        throw error;
      }
      return docs.get(uid) || [];
    },
    async importUnion(uid, guestFavorites) {
      calls.push(["importUnion", uid, [...guestFavorites]]);
      if (pending.has("importUnion")) {
        const wait = pending.get("importUnion");
        pending.delete("importUnion");
        await wait.promise;
      }
      if (failures.has("importUnion")) {
        const error = failures.get("importUnion");
        failures.delete("importUnion");
        throw error;
      }
      const merged = [...new Set([...guestFavorites, ...(docs.get(uid) || [])])];
      if (merged.length > 500) throw new Error("favorites cannot exceed 500");
      docs.set(uid, merged);
      return [...merged];
    },
    async add(uid, slug) {
      calls.push(["add", uid, slug]);
      if (pending.has("add")) {
        const wait = pending.get("add");
        pending.delete("add");
        await wait.promise;
      }
      if (failures.has("add")) {
        const error = failures.get("add");
        failures.delete("add");
        throw error;
      }
      docs.set(uid, [...new Set([...(docs.get(uid) || []), slug])]);
    },
    async remove(uid, slug) {
      calls.push(["remove", uid, slug]);
      if (pending.has("remove")) {
        const wait = pending.get("remove");
        pending.delete("remove");
        await wait.promise;
      }
      if (failures.has("remove")) {
        const error = failures.get("remove");
        failures.delete("remove");
        throw error;
      }
      docs.set(uid, (docs.get(uid) || []).filter(value => value !== slug));
    },
    watch(uid, next, error) {
      calls.push(["watch", uid]);
      watchers.set(uid, { next, error });
      return () => {
        calls.push(["unsubscribe", uid]);
        retired.set(uid, watchers.get(uid));
        watchers.delete(uid);
      };
    },
    emit(uid, values = docs.get(uid) || []) {
      watchers.get(uid)?.next(values);
    },
    emitError(uid, error = new Error("watch denied")) {
      watchers.get(uid)?.error(error);
    },
  };
  return cloud;
}

function controllerOptions(storage, cloud, states = [], busyStates = [], messages = [], t = tKo) {
  return {
    storage,
    cloud,
    t,
    onState: values => states.push([...values]),
    onBusy: value => busyStates.push(value),
    onMessage: (...args) => messages.push(args),
  };
}

let cachedFirebaseClientModule = null;
async function loadFirebaseClientModule() {
  if (cachedFirebaseClientModule) return cachedFirebaseClientModule;
  const source = await readFile(new URL("../src/firebase-client.js", import.meta.url), "utf8");
  const stub = name => {
    const exports = {
      "firebase-app.js": ["initializeApp"],
      "firebase-app-check.js": ["initializeAppCheck", "ReCaptchaEnterpriseProvider"],
      "firebase-auth.js": ["browserLocalPersistence", "getAuth", "GoogleAuthProvider", "onAuthStateChanged", "setPersistence", "signInWithPopup", "signOut"],
      "firebase-firestore.js": ["arrayRemove", "arrayUnion", "doc", "getDoc", "getFirestore", "onSnapshot", "runTransaction", "serverTimestamp", "setDoc"],
    }[name];
    const body = exports.map(sym => `export const ${sym} = () => {};`).join("");
    return `data:text/javascript;base64,${Buffer.from(body).toString("base64")}`;
  };
  const rewritten = source
    .replace(
      /https:\/\/www\.gstatic\.com\/firebasejs\/12\.17\.1\/([a-z-]+\.js)/g,
      (_, file) => stub(file),
    )
    .replace(
      /from\s+"(\.\/[^"]+)"/g,
      (_, rel) => `from "${new URL(`../src/${rel.slice(2)}`, import.meta.url).href}"`,
    )
    .replace(
      /new URL\("\.\.\/firebase-config\.json",\s*import\.meta\.url\)/g,
      JSON.stringify(new URL("../firebase-config.json", import.meta.url).href),
    );
  const mod = await import(`data:text/javascript;base64,${Buffer.from(rewritten).toString("base64")}`);
  cachedFirebaseClientModule = { source, ...mod };
  return cachedFirebaseClientModule;
}

test("first login unions guest and cloud once, then cloud deletion stays deleted", async () => {
  const storage = memoryStorage({ "gh-favs-guest": '["a/one"]' });
  const cloud = fakeCloud({ alice: ["b/two"] });
  const controller = createController(controllerOptions(storage, cloud));

  await controller.setUser({ uid: "alice" });
  assert.deepEqual(cloud.docs.get("alice"), ["a/one", "b/two"]);
  assert.equal(storage.getItem("gh-favs-imported:alice"), "1");
  cloud.docs.set("alice", ["b/two"]);
  cloud.emit("alice");
  await controller.setUser(null);
  await controller.setUser({ uid: "alice" });
  assert.deepEqual(controller.favorites(), ["b/two"]);
  assert.equal(cloud.calls.filter(([method]) => method === "importUnion").length, 1);
  assert.equal(cloud.calls.some(([method]) => method === "read"), true);
});

test("failed first import does not set the imported marker", async () => {
  const storage = memoryStorage({ "gh-favs-guest": '["a/one"]' });
  const cloud = fakeCloud();
  cloud.failNext("importUnion");
  const controller = createController(controllerOptions(storage, cloud));

  await assert.rejects(controller.setUser({ uid: "alice" }), /denied/);
  assert.equal(storage.getItem("gh-favs-imported:alice"), null);
});

test("first import refuses an over-limit case-sensitive union without overwriting cloud", async () => {
  const guest = ["Owner/Repo", ...Array.from({ length: 299 }, (_, index) => `guest/r${index}`)];
  const remote = ["owner/repo", ...Array.from({ length: 299 }, (_, index) => `cloud/r${index}`)];
  const storage = memoryStorage({ "gh-favs-guest": JSON.stringify(guest) });
  const cloud = fakeCloud({ alice: remote });
  const controller = createController(controllerOptions(storage, cloud));

  await assert.rejects(controller.setUser({ uid: "alice" }), /500/);
  assert.deepEqual(cloud.docs.get("alice"), remote);
  assert.equal(storage.getItem("gh-favs-imported:alice"), null);
  assert.equal(cloud.calls.filter(([method]) => method === "importUnion").length, 1);
});

test("501 raw unique guest favorites reject before any cloud import or marker write", async () => {
  const guest = Array.from({ length: 501 }, (_, index) => `guest/r${index}`);
  const storage = memoryStorage({ "gh-favs-guest": JSON.stringify(guest) });
  const cloud = fakeCloud({ alice: ["cloud/one"] });
  const controller = createController(controllerOptions(storage, cloud));

  await assert.rejects(controller.setUser({ uid: "alice" }), /500/);
  assert.deepEqual(cloud.calls, []);
  assert.deepEqual(cloud.docs.get("alice"), ["cloud/one"]);
  assert.equal(storage.getItem("gh-favs-imported:alice"), null);
});

test("atomic first import preserves a concurrent remote add and removal", async () => {
  const storage = memoryStorage({ "gh-favs-guest": '["guest/one"]' });
  const cloud = fakeCloud({ alice: ["remote/keep", "remote/remove"] });
  const wait = cloud.deferNext("importUnion");
  const controller = createController(controllerOptions(storage, cloud));
  const login = controller.setUser({ uid: "alice" });
  await Promise.resolve();

  cloud.docs.set("alice", ["remote/keep", "remote/add"]);
  wait.resolve();
  await login;
  assert.deepEqual(controller.favorites(), ["guest/one", "remote/keep", "remote/add"]);
  assert.deepEqual(cloud.docs.get("alice"), ["guest/one", "remote/keep", "remote/add"]);
  assert.equal(cloud.calls.some(([method]) => method === "read"), false);
  assert.equal(storage.getItem("gh-favs-imported:alice"), "1");
});

test("logout restores guest favorites without copying account values", async () => {
  const storage = memoryStorage({ "gh-favs-guest": '["guest/only"]', "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: ["account/only"] });
  const controller = createController(controllerOptions(storage, cloud));

  await controller.setUser({ uid: "alice" });
  await controller.setUser(null);
  assert.equal(controller.mode(), "guest");
  assert.deepEqual(controller.favorites(), ["guest/only"]);
  assert.equal(storage.getItem("gh-favs-guest"), '["guest/only"]');
  assert.equal(cloud.calls.filter(([method]) => ["add", "remove", "importUnion"].includes(method)).length, 0);
});

test("a restored Alice session replaces the guest list with only Alice's cloud list", async () => {
  const { storage, writes } = recordingStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
  });
  const states = [];
  const cloud = fakeCloud({ alice: ["alice/only"] });
  const controller = createController(controllerOptions(storage, cloud, states));

  assert.equal(controller.mode(), "guest");
  assert.deepEqual(controller.favorites(), ["guest/only"]);
  await controller.setUser({ uid: "alice" });

  assert.equal(controller.mode(), "account");
  assert.deepEqual(controller.favorites(), ["alice/only"]);
  assert.deepEqual(states.at(-1), ["alice/only"]);
  assert.deepEqual(cloud.calls, [["read", "alice"], ["watch", "alice"]]);
  assert.deepEqual(writes, [["gh-favs-cache:alice", '["alice/only"]']]);
  assert.equal(storage.getItem("gh-favs-guest"), '["guest/only"]');
});

test("a pending Alice restore cannot replace Bob after Bob's auth callback wins", async () => {
  const { storage, writes } = recordingStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
    "gh-favs-imported:bob": "1",
  });
  const states = [];
  const cloud = fakeCloud({ bob: ["bob/only"] });
  const lateAliceRead = cloud.deferNext("read");
  const controller = createController(controllerOptions(storage, cloud, states));

  const alice = controller.setUser({ uid: "alice" });
  await Promise.resolve();
  await controller.setUser({ uid: "bob" });
  lateAliceRead.resolve(["alice/late"]);
  await alice;

  assert.equal(controller.mode(), "account");
  assert.deepEqual(controller.favorites(), ["bob/only"]);
  assert.deepEqual(states.at(-1), ["bob/only"]);
  assert.equal(cloud.watchers.has("alice"), false);
  assert.equal(cloud.watchers.has("bob"), true);
  assert.deepEqual(writes, [["gh-favs-cache:bob", '["bob/only"]']]);
  assert.equal(storage.getItem("gh-favs-guest"), '["guest/only"]');
});

test("an Alice listener error retains account mode, cached list, and localized message", async () => {
  const { storage, writes } = recordingStorage({ "gh-favs-imported:alice": "1" });
  const messagesKo = [];
  const cloud = fakeCloud({ alice: ["alice/initial"] });
  const controller = createController(controllerOptions(storage, cloud, [], [], messagesKo, tKo));

  await controller.setUser({ uid: "alice" });
  cloud.emit("alice", ["alice/cached"]);
  cloud.emitError("alice");

  assert.equal(controller.mode(), "account");
  assert.deepEqual(controller.favorites(), ["alice/cached"]);
  assert.equal(storage.getItem("gh-favs-cache:alice"), '["alice/cached"]');
  assert.equal(storage.getItem("gh-favs-guest"), null);
  assert.deepEqual(messagesKo, [[koBundle["sync.interrupted"], "error"]]);
  assert.deepEqual(writes, [
    ["gh-favs-cache:alice", '["alice/initial"]'],
    ["gh-favs-cache:alice", '["alice/cached"]'],
  ]);

  const messagesEn = [];
  const enCtrl = createController(controllerOptions(memoryStorage({ "gh-favs-imported:alice": "1" }), cloud, [], [], messagesEn, tEn));
  await enCtrl.setUser({ uid: "alice" });
  cloud.emitError("alice");
  assert.deepEqual(messagesEn, [[enBundle["sync.interrupted"], "error"]]);
});

test("account switch unsubscribes first and ignores late callbacks from the old UID", async () => {
  const states = [];
  const storage = memoryStorage({ "gh-favs-imported:alice": "1", "gh-favs-imported:bob": "1" });
  const cloud = fakeCloud({ alice: ["alice/one"], bob: ["bob/two"] });
  const controller = createController(controllerOptions(storage, cloud, states));

  await controller.setUser({ uid: "alice" });
  const aliceCallback = cloud.watchers.get("alice");
  await controller.setUser({ uid: "bob" });
  assert.ok(cloud.calls.findIndex(([method, uid]) => method === "unsubscribe" && uid === "alice") < cloud.calls.findIndex(([method, uid]) => method === "watch" && uid === "bob"));
  aliceCallback.next(["alice/late"]);
  assert.deepEqual(controller.favorites(), ["bob/two"]);
  assert.deepEqual(states.at(-1), ["bob/two"]);
});

test("imported read failure displays only its account cache and performs no write", async () => {
  const storage = memoryStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
    "gh-favs-cache:alice": '["cache/one","bad","cache/one"]',
  });
  const messages = [];
  const cloud = fakeCloud();
  cloud.failNext("read", new Error("offline"));
  const controller = createController(controllerOptions(storage, cloud, [], [], messages, tEn));

  await controller.setUser({ uid: "alice" });
  assert.deepEqual(controller.favorites(), ["cache/one"]);
  assert.equal(controller.mode(), "account");
  assert.equal(cloud.calls.some(([method]) => ["importUnion", "add", "remove"].includes(method)), false);
  assert.deepEqual(messages, [[enBundle["sync.readCacheFallback"], "error"]]);
});

test("invalid slugs, busy toggles, and a 501st favorite are rejected before optimistic state", async () => {
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: [] });
  const wait = cloud.deferNext("read");
  const states = [];
  const controller = createController(controllerOptions(storage, cloud, states));
  const login = controller.setUser({ uid: "alice" });

  await assert.rejects(controller.toggle("bad"), /invalid favorite slug/);
  await assert.rejects(controller.toggle("a/one"), /still synchronizing/);
  assert.equal(cloud.calls.some(([method]) => ["add", "remove"].includes(method)), false);
  wait.resolve([]);
  await login;

  const full = Array.from({ length: 500 }, (_, index) => `o/r${index}`);
  cloud.emit("alice", full);
  const stateBefore = states.length;
  await assert.rejects(controller.toggle("new/repo"), /500/);
  assert.deepEqual(controller.favorites(), full);
  assert.equal(states.length, stateBefore);
  assert.equal(cloud.calls.some(([method, , slug]) => method === "add" && slug === "new/repo"), false);
});

test("account toggles use exactly one add or remove and denied writes roll back", async () => {
  const states = [];
  const messages = [];
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: ["a/one"] });
  const controller = createController(controllerOptions(storage, cloud, states, [], messages, tKo));
  await controller.setUser({ uid: "alice" });

  assert.equal(await controller.toggle("b/two"), true);
  assert.equal(await controller.toggle("a/one"), false);
  assert.deepEqual(cloud.calls.filter(([method]) => method === "add"), [["add", "alice", "b/two"]]);
  assert.deepEqual(cloud.calls.filter(([method]) => method === "remove"), [["remove", "alice", "a/one"]]);

  cloud.failNext("add");
  await assert.rejects(controller.toggle("c/three"), /denied/);
  assert.deepEqual(controller.favorites(), ["b/two"]);
  assert.deepEqual(states.at(-1), ["b/two"]);
  assert.deepEqual(messages.at(-1), [koBundle["sync.syncReverted"], "error"]);
});

test("a denied write cannot roll back a newer accepted snapshot", async () => {
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: [] });
  const controller = createController(controllerOptions(storage, cloud));
  await controller.setUser({ uid: "alice" });
  const wait = cloud.deferNext("add");
  const toggle = controller.toggle("a/one");
  cloud.emit("alice", ["remote/newer"]);
  cloud.failNext("add");
  wait.resolve();

  await assert.rejects(toggle, /denied/);
  assert.deepEqual(controller.favorites(), ["remote/newer"]);
});

test("serialized account toggles keep a later successful slug when the first distinct slug fails", async () => {
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: [] });
  const controller = createController(controllerOptions(storage, cloud));
  await controller.setUser({ uid: "alice" });
  const wait = cloud.deferNext("add");
  cloud.failNext("add");

  const failed = assert.rejects(controller.toggle("failed/one"), /denied/);
  const succeeded = controller.toggle("saved/two");
  await Promise.resolve();
  assert.deepEqual(cloud.calls.filter(([method]) => method === "add"), [["add", "alice", "failed/one"]]);
  wait.resolve();
  await failed;
  assert.equal(await succeeded, true);
  assert.deepEqual(controller.favorites(), ["saved/two"]);
  assert.deepEqual(cloud.docs.get("alice"), ["saved/two"]);
  assert.equal(storage.getItem("gh-favs-cache:alice"), '["saved/two"]');
});

test("account changes while read, atomic import, or write is pending cannot publish stale state", async () => {
  const storage = memoryStorage({ "gh-favs-guest": '["guest/one"]', "gh-favs-imported:alice": "1", "gh-favs-imported:bob": "1" });
  const cloud = fakeCloud({ bob: ["bob/one"] });
  const controller = createController(controllerOptions(storage, cloud));

  const readWait = cloud.deferNext("read");
  const aliceLogin = controller.setUser({ uid: "alice" });
  const bobLogin = controller.setUser({ uid: "bob" });
  readWait.resolve(["alice/one"]);
  await Promise.all([aliceLogin, bobLogin]);
  assert.deepEqual(controller.favorites(), ["bob/one"]);
  assert.equal(cloud.watchers.has("alice"), false);

  await controller.setUser(null);
  const importWait = cloud.deferNext("importUnion");
  const importLogin = controller.setUser({ uid: "carol" });
  await Promise.resolve();
  await controller.setUser({ uid: "bob" });
  importWait.resolve();
  await importLogin;
  assert.equal(storage.getItem("gh-favs-imported:carol"), null);
  assert.deepEqual(controller.favorites(), ["bob/one"]);

  const addWait = cloud.deferNext("add");
  const write = controller.toggle("bob/two");
  await Promise.resolve();
  await controller.setUser(null);
  cloud.failNext("add");
  addWait.resolve();
  await assert.rejects(write, /denied/);
  assert.deepEqual(controller.favorites(), ["guest/one"]);
});

test("overlapping same-UID logins accept only the newest generation", async () => {
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: ["alice/new"] });
  const wait = cloud.deferNext("read");
  const states = [];
  const controller = createController(controllerOptions(storage, cloud, states));
  const oldLogin = controller.setUser({ uid: "alice" });
  const newLogin = controller.setUser({ uid: "alice" });
  await newLogin;
  wait.resolve(["alice/old"]);
  await oldLogin;

  assert.deepEqual(controller.favorites(), ["alice/new"]);
  assert.deepEqual(states.at(-1), ["alice/new"]);
  assert.equal(cloud.calls.filter(([method]) => method === "watch").length, 1);
});

test("logout and dispose unsubscribe exactly once and reject late callbacks", async () => {
  const states = [];
  const storage = memoryStorage({ "gh-favs-guest": '["guest/one"]', "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: ["alice/one"] });
  const controller = createController(controllerOptions(storage, cloud, states));
  await controller.setUser({ uid: "alice" });
  const callback = cloud.watchers.get("alice");

  await controller.setUser(null);
  callback.next(["alice/late"]);
  assert.deepEqual(controller.favorites(), ["guest/one"]);
  controller.dispose();
  controller.dispose();
  assert.equal(cloud.calls.filter(([method, uid]) => method === "unsubscribe" && uid === "alice").length, 1);
  await assert.rejects(controller.toggle("guest/two"), /disposed/);
});

test("storage read and write denial cannot leak or leave an unsaved optimistic guest state", async () => {
  const states = [];
  const deniedStorage = {
    getItem() { throw new Error("read denied"); },
    setItem() { throw new Error("write denied"); },
  };
  const controller = createController(controllerOptions(deniedStorage, fakeCloud(), states));
  assert.deepEqual(controller.favorites(), []);

  await assert.rejects(controller.toggle("guest/one"), /write denied/);
  assert.deepEqual(controller.favorites(), []);
  assert.deepEqual(states.at(-1), []);
});

test("throwing callbacks cannot strand busy state or escape watcher errors", async () => {
  const storage = memoryStorage({ "gh-favs-imported:alice": "1" });
  const cloud = fakeCloud({ alice: ["alice/one"] });
  const controller = createController({
    storage,
    cloud,
    t: tEn,
    onBusy() { throw new Error("busy callback"); },
    onState() { throw new Error("state callback"); },
    onMessage() { throw new Error("message callback"); },
  });

  await controller.setUser({ uid: "alice" });
  assert.equal(await controller.toggle("alice/two"), true);
  assert.doesNotThrow(() => cloud.emitError("alice"));
  assert.doesNotThrow(() => cloud.emit("alice", ["alice/after"]));
  assert.deepEqual(controller.favorites(), ["alice/after"]);
});

function makeButton({ hidden = false, failAdd } = {}) {
  const listeners = new Map();
  let addCalls = 0;
  let removeCalls = 0;
  return {
    disabled: false,
    hidden,
    textContent: koBundle["account.login"],
    addEventListener(type, listener) {
      addCalls += 1;
      if (failAdd) throw failAdd;
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      removeCalls += 1;
      if (listeners.get(type) === listener) listeners.delete(type);
    },
    click() {
      return listeners.get("click")?.();
    },
    listenerCount: () => listeners.size,
    get addCalls() { return addCalls; },
    get removeCalls() { return removeCalls; },
  };
}

function createAuthHarness(mod, options = {}) {
  const persistence = options.persistence || options.persistences?.[0] || deferred();
  const persistences = [...(options.persistences || [persistence])];
  const statusAttributes = new Map();
  const statusMutations = [];
  const elements = {
    syncStatus: {
      textContent: "",
      title: "",
      dataset: {},
      setAttribute(name, value) {
        statusAttributes.set(name, String(value));
        statusMutations.push([name, String(value)]);
      },
      getAttribute(name) {
        return statusAttributes.get(name) ?? null;
      },
    },
    loginBtn: makeButton(),
    logoutBtn: makeButton({ hidden: true, failAdd: options.failLogoutAdd }),
  };
  let observerCalls = 0;
  let controllerCreations = 0;
  let unsubscribeCalls = 0;
  let snapshotUnsubscribes = 0;
  const calls = [];
  const controllers = [];
  const observers = [];
  const snapshots = [];
  const applied = [];
  const windowListeners = new Map();
  const guest = {
    disposeCalls: 0,
    dispose() { this.disposeCalls += 1; },
    favorites: () => ["guest/one"],
  };
  let activeController = guest;
  const auth = { currentUser: null, name: "auth-1" };
  const auths = options.auths || [auth];
  const browserLocalPersistence = {};
  const storage = options.storage || memoryStorage();
  let authIndex = 0;

  const initOptions = {
    document: { getElementById: id => elements[id] },
    storage,
    t: options.t ?? tKo,
    fetch: async () => ({
      ok: true,
      json: async () => options.config ?? {
        projectId: "github-trending-nowwcastle",
        authDomain: "github-trending-nowwcastle.firebaseapp.com",
        appCheckSiteKey: "public-site-key",
      },
    }),
    applyFavoriteState: state => applied.push(state),
    getFavoriteController: () => activeController,
    setFavoriteController: value => { activeController = value; },
    createController: ctrlOptions => {
      controllerCreations += 1;
      if (options.controllerError) throw options.controllerError;
      const controller = options.realController
        ? createController(ctrlOptions)
        : {
          id: `controller-${controllerCreations}`,
          disposeCalls: 0,
          dispose() { this.disposeCalls += 1; },
          favorites: () => [`controller-${controllerCreations}/favorite`],
          setUser: async () => {},
        };
      controllers.push(controller);
      return controller;
    },
    target: {
      addEventListener(type, listener) {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set());
        windowListeners.get(type).add(listener);
      },
      removeEventListener(type, listener) {
        windowListeners.get(type)?.delete(listener);
      },
    },
    sdk: {
      initializeApp: config => ({ config }),
      initializeAppCheck: options.appCheck || (() => ({})),
      ReCaptchaEnterpriseProvider: class {},
      getAuth: () => {
        const current = auths[Math.min(authIndex, auths.length - 1)];
        authIndex += 1;
        calls.push({ type: "getAuth", auth: current });
        if (options.authError) throw options.authError;
        return current;
      },
      getFirestore: () => {
        calls.push({ type: "getFirestore" });
        if (options.firestoreError) throw options.firestoreError;
        return {};
      },
      GoogleAuthProvider: class {},
      setPersistence: (receivedAuth, persistenceType) => {
        calls.push({ type: "setPersistence", auth: receivedAuth, persistenceType });
        return persistences.shift().promise;
      },
      browserLocalPersistence,
      onAuthStateChanged: (receivedAuth, callback) => {
        observerCalls += 1;
        observers.push({ auth: receivedAuth, callback });
        return () => { unsubscribeCalls += 1; };
      },
      signInWithPopup: async () => {},
      signOut: options.signOut || (async () => {}),
      arrayRemove: value => value,
      arrayUnion: value => value,
      doc: () => ({}),
      getDoc: options.getDoc || (async () => ({ exists: () => false })),
      onSnapshot: (_reference, _snapshotOptions, next, error) => {
        snapshots.push({ next, error });
        return () => { snapshotUnsubscribes += 1; };
      },
      runTransaction: async (_db, update) => update({ get: async () => ({ exists: () => false }), set() {} }),
      serverTimestamp: () => ({}),
      setDoc: async () => {},
    },
  };
  if (Object.hasOwn(options, "authLifecycle")) initOptions.authLifecycle = options.authLifecycle;
  else initOptions.authLifecycle = AuthLifecycle;

  return {
    start() {
      this.ready = mod.initAuthClient(initOptions);
      return this.ready;
    },
    elements,
    guest,
    persistence,
    get activeController() { return activeController; },
    get observerCalls() { return observerCalls; },
    get controllerCreations() { return controllerCreations; },
    get unsubscribeCalls() { return unsubscribeCalls; },
    get snapshotUnsubscribes() { return snapshotUnsubscribes; },
    get calls() { return calls; },
    get controllers() { return controllers; },
    get observers() { return observers; },
    get snapshots() { return snapshots; },
    get applied() { return applied; },
    get statusMutations() { return statusMutations; },
    windowListenerCount(type) { return windowListeners.get(type)?.size || 0; },
    storage,
    browserLocalPersistence,
    triggerPagehide(event) { for (const listener of windowListeners.get("pagehide") || []) listener(event); },
    triggerPageshow(event) { for (const listener of windowListeners.get("pageshow") || []) listener(event); },
    triggerStorage(event) { for (const listener of windowListeners.get("storage") || []) listener(event); },
  };
}

async function flushBootstrap() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));
}

test("local persistence resolves before observer and popup wiring", async () => {
  const mod = await loadFirebaseClientModule();
  const { source } = mod;
  const persistencePos = source.indexOf("await sdk.setPersistence(auth, sdk.browserLocalPersistence)");
  const authPos = source.indexOf("auth = sdk.getAuth(app)");
  const firestorePos = source.indexOf("db = sdk.getFirestore(app)");
  assert.ok(firestorePos >= 0 && firestorePos < authPos);
  assert.ok(persistencePos > authPos);
  assert.ok(persistencePos < source.indexOf("sdk.onAuthStateChanged(auth"));
  assert.ok(persistencePos < source.indexOf('login.addEventListener("click"'));

  const runtime = createAuthHarness(mod);
  runtime.start();
  await flushBootstrap();
  assert.deepEqual(runtime.calls.map(call => call.type), ["getFirestore", "getAuth", "setPersistence"]);
  assert.equal(runtime.observerCalls, 0);
  assert.equal(runtime.controllerCreations, 0);
  assert.equal(runtime.guest.disposeCalls, 0);
  assert.equal(runtime.elements.loginBtn.disabled, true);
  assert.equal(runtime.elements.loginBtn.listenerCount(), 0);

  runtime.persistence.resolve();
  await flushBootstrap();
  assert.equal(runtime.observerCalls, 1);
  assert.equal(runtime.controllerCreations, 1);
  assert.equal(runtime.guest.disposeCalls, 1);
  assert.equal(runtime.elements.loginBtn.disabled, false);
  assert.equal(runtime.elements.loginBtn.listenerCount(), 1);
});

test("a real null auth observer callback visibly restores only the guest list", async () => {
  const mod = await loadFirebaseClientModule();
  const { storage, writes } = recordingStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
  });
  const runtime = createAuthHarness(mod, {
    realController: true,
    storage,
    getDoc: async () => ({ exists: () => true, data: () => ({ favorites: ["alice/only"] }) }),
  });
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();

  const auth = runtime.observers[0].auth;
  auth.currentUser = { uid: "alice" };
  runtime.observers[0].callback(auth.currentUser);
  await flushBootstrap();

  auth.currentUser = null;
  runtime.observers[0].callback(null);
  await flushBootstrap();

  assert.equal(runtime.activeController.mode(), "guest");
  assert.deepEqual(runtime.applied.at(-1), { favorites: ["guest/only"], busy: false });
  assert.equal(runtime.snapshotUnsubscribes, 1);
  assert.deepEqual(writes, [["gi.account.known", "1"], ["gh-favs-cache:alice", '["alice/only"]']]);
  assert.equal(runtime.elements.loginBtn.hidden, false);
  assert.equal(runtime.elements.loginBtn.disabled, false);
  assert.equal(runtime.elements.logoutBtn.hidden, true);
  assert.equal(runtime.elements.syncStatus.textContent, koBundle["account.modeBrowser"]);
  assert.equal(runtime.elements.syncStatus.dataset.tone, "normal");
});

test("explicit logout publishes a transient same-origin signal after Firebase sign-out", async () => {
  const mod = await loadFirebaseClientModule();
  const storage = memoryStorage();
  const order = [];
  const setItem = storage.setItem;
  const removeItem = storage.removeItem;
  storage.setItem = (key, value) => {
    order.push(["set", key, String(value)]);
    setItem(key, value);
  };
  storage.removeItem = key => {
    order.push(["remove", key]);
    removeItem(key);
  };
  let runtime;
  runtime = createAuthHarness(mod, {
    storage,
    signOut: async auth => {
      order.push(["signOut"]);
      auth.currentUser = null;
      runtime.observers[0].callback(null);
    },
  });
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();

  const auth = runtime.observers[0].auth;
  auth.currentUser = { uid: "alice" };
  runtime.observers[0].callback(auth.currentUser);
  await flushBootstrap();

  await runtime.elements.logoutBtn.click();
  await flushBootstrap();

  assert.deepEqual(order, [
    ["set", "gi.account.known", "1"],
    ["signOut"],
    ["remove", "gi.account.known"],
    ["set", "gh-auth-signout", "1"],
    ["remove", "gh-auth-signout"],
  ]);
  assert.equal(storage.getItem("gh-auth-signout"), null);
});

test("same-origin logout signal restores a peer tab to the guest list without reload", async () => {
  const mod = await loadFirebaseClientModule();
  const storage = memoryStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
  });
  let runtime;
  runtime = createAuthHarness(mod, {
    realController: true,
    storage,
    t: tEn,
    getDoc: async () => ({ exists: () => true, data: () => ({ favorites: ["alice/only"] }) }),
    signOut: async auth => {
      auth.currentUser = null;
      runtime.observers[0].callback(null);
    },
  });
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();

  const auth = runtime.observers[0].auth;
  auth.currentUser = { uid: "alice" };
  runtime.observers[0].callback(auth.currentUser);
  await flushBootstrap();
  assert.equal(runtime.activeController.mode(), "account");

  runtime.triggerStorage({ key: "gh-auth-signout", newValue: "1" });
  await flushBootstrap();

  assert.equal(runtime.activeController.mode(), "guest");
  assert.deepEqual(runtime.applied.at(-1), { favorites: ["guest/only"], busy: false });
  assert.equal(runtime.elements.syncStatus.textContent, enBundle["account.modeBrowser"]);
  assert.equal(runtime.elements.loginBtn.hidden, false);
  assert.equal(runtime.elements.logoutBtn.hidden, true);
});

test("a real Alice Firestore listener error keeps the cached account list visibly labeled", async () => {
  const mod = await loadFirebaseClientModule();
  const { storage, writes } = recordingStorage({
    "gh-favs-guest": '["guest/only"]',
    "gh-favs-imported:alice": "1",
    "gh-favs-cache:alice": '["alice/cached"]',
  });
  const runtime = createAuthHarness(mod, {
    realController: true,
    storage,
    getDoc: async () => { throw new Error("offline"); },
  });
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();

  const auth = runtime.observers[0].auth;
  auth.currentUser = { uid: "alice" };
  runtime.observers[0].callback(auth.currentUser);
  await flushBootstrap();
  runtime.snapshots[0].error(new Error("listener offline"));

  assert.equal(runtime.activeController.mode(), "account");
  assert.deepEqual(runtime.applied.at(-1), { favorites: ["alice/cached"], busy: false });
  assert.deepEqual(writes, [["gi.account.known", "1"]]);
  assert.equal(runtime.elements.syncStatus.textContent, koBundle["sync.interrupted"]);
  assert.equal(runtime.elements.syncStatus.getAttribute("aria-label"), `${koBundle["account.modeGoogle"]}. ${koBundle["sync.interrupted"]}`);
  assert.equal(runtime.elements.syncStatus.dataset.tone, "notice");
});

test("Firestore, Auth, AppCheck, Persistence, and lifecycle failures retain localized guest mode", async () => {
  const mod = await loadFirebaseClientModule();

  const fsFail = createAuthHarness(mod, { firestoreError: new Error("raw Firestore"), t: tEn });
  await fsFail.start();
  assert.equal(fsFail.elements.syncStatus.textContent, enBundle["account.initError"]);
  assert.doesNotMatch(fsFail.elements.syncStatus.textContent, /raw Firestore/);

  const authFail = createAuthHarness(mod, { authError: new Error("raw Auth"), t: tKo });
  await authFail.start();
  assert.equal(authFail.elements.syncStatus.textContent, koBundle["account.initError"]);
  assert.equal(authFail.elements.syncStatus.dataset.tone, "error");

  const appCheckFail = createAuthHarness(mod, {
    appCheck: () => Promise.reject(new Error("raw App Check")),
    t: tKo,
  });
  await appCheckFail.start();
  assert.equal(appCheckFail.elements.syncStatus.textContent, koBundle["account.securityError"]);

  const persistFail = createAuthHarness(mod, { t: tEn });
  persistFail.start();
  await flushBootstrap();
  persistFail.persistence.reject(new Error("raw persistence"));
  await flushBootstrap();
  assert.equal(persistFail.elements.syncStatus.textContent, enBundle["account.persistenceError"]);
  assert.equal(await persistFail.ready, false);

  const badLifecycle = createAuthHarness(mod, { authLifecycle: {}, t: tEn });
  assert.equal(await badLifecycle.start(), false);
  assert.deepEqual(badLifecycle.calls, []);
  assert.equal(badLifecycle.elements.syncStatus.textContent, enBundle["account.initError"]);
});

test("partial account bundle cleanup, BFCache restore, and discard behave idempotently", async () => {
  const mod = await loadFirebaseClientModule();

  const partial = createAuthHarness(mod, { failLogoutAdd: new Error("second handler failure") });
  partial.start();
  await flushBootstrap();
  partial.persistence.resolve();
  await flushBootstrap();
  assert.equal(partial.guest.disposeCalls, 0);
  assert.equal(partial.unsubscribeCalls, 1);
  assert.equal(partial.controllers[0].disposeCalls, 1);
  assert.equal(partial.elements.loginBtn.removeCalls, 1);
  assert.equal(partial.elements.logoutBtn.removeCalls, 1);

  const runtime = createAuthHarness(mod, { t: tEn });
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();
  runtime.calls.find(call => call.type === "getAuth").auth.currentUser = { uid: "alice" };

  runtime.triggerPagehide({ persisted: true });
  assert.equal(runtime.unsubscribeCalls, 0);
  runtime.triggerPageshow({ persisted: true });
  assert.equal(runtime.elements.syncStatus.textContent, enBundle["account.modeGoogle"]);
  assert.equal(runtime.elements.logoutBtn.hidden, false);

  runtime.triggerPagehide({ persisted: false });
  runtime.triggerPagehide({ persisted: false });
  assert.equal(runtime.unsubscribeCalls, 1);
  assert.equal(runtime.controllers[0].disposeCalls, 1);
});

test("App Check uses the pinned Enterprise provider and Firebase config validates strictly", async () => {
  const { source, validateFirebaseConfig } = await loadFirebaseClientModule();
  const config = JSON.parse(await readFile(new URL("../firebase-config.json", import.meta.url), "utf8"));
  assert.match(source, /https:\/\/www\.gstatic\.com\/firebasejs\/12\.17\.1\/firebase-app-check\.js/);
  assert.match(source, /new sdk\.ReCaptchaEnterpriseProvider\(config\.appCheckSiteKey\)/);
  assert.match(source, /isTokenAutoRefreshEnabled:\s*true/);
  assert.equal(validateFirebaseConfig(config), config);
  assert.throws(() => validateFirebaseConfig({ ...config, authDomain: "wrong.example" }), /auth domain/);
  assert.throws(() => validateFirebaseConfig({ ...config, appCheckSiteKey: "" }), /App Check site key/);
});

test("Firebase first import unions against the transaction's latest exact-case document", async () => {
  const { createCloudAdapter } = await loadFirebaseClientModule();
  let remote = ["Remote/Keep", "Remote/Remove"];
  let committed;
  let attempts = 0;
  const timestamp = {};
  const transaction = {
    async get() { return { exists: () => true, data: () => ({ favorites: remote }) }; },
    set(_reference, value) { committed = value; },
  };
  const sdk = {
    doc: (_db, collection, uid) => `${collection}/${uid}`,
    runTransaction: async (_db, update) => {
      attempts += 1;
      await update(transaction);
      remote = ["Remote/Keep", "remote/keep", "Remote/Added"];
      attempts += 1;
      return update(transaction);
    },
    serverTimestamp: () => timestamp,
  };
  const cloud = createCloudAdapter("db", sdk);

  const result = await cloud.importUnion("alice", ["Guest/One", "Remote/Keep"]);
  assert.equal(attempts, 2);
  assert.deepEqual(Array.from(result), ["Guest/One", "Remote/Keep", "remote/keep", "Remote/Added"]);
  assert.deepEqual(Array.from(committed.favorites), Array.from(result));
  assert.equal(committed.updatedAt, timestamp);
});

test("Firebase transaction rejects an over-limit import before writing and add/remove use atomic merge", async () => {
  const { createCloudAdapter } = await loadFirebaseClientModule();
  let writes = 0;
  const sdk = {
    doc: (_db, collection, uid) => `${collection}/${uid}`,
    arrayUnion: slug => ["union", slug],
    arrayRemove: slug => ["remove", slug],
    runTransaction: (_db, update) => update({
      get: async () => ({
        exists: () => true,
        data: () => ({ favorites: Array.from({ length: 500 }, (_, index) => `remote/r${index}`) }),
      }),
      set() { writes += 1; },
    }),
    serverTimestamp: () => "timestamp",
    setDoc: (...args) => calls.push(args),
  };
  const calls = [];
  const cloud = createCloudAdapter("db", sdk);

  await assert.rejects(cloud.importUnion("alice", ["guest/one"]), /500/);
  assert.equal(writes, 0);

  await cloud.add("alice", "Owner/Repo");
  await cloud.remove("alice", "Owner/Repo");
  assert.deepEqual(calls, [
    ["users/alice", { favorites: ["union", "Owner/Repo"], updatedAt: "timestamp" }, { merge: true }],
    ["users/alice", { favorites: ["remove", "Owner/Repo"], updatedAt: "timestamp" }, { merge: true }],
  ]);
});

test("auth errors and sync labels localize cleanly across ko and en without leaking raw details", async () => {
  const { authErrorMessage, syncModeLabel, setSyncStatus } = await loadFirebaseClientModule();
  const codes = [
    ["auth/popup-blocked", "account.err.popupBlocked"],
    ["auth/popup-closed-by-user", "account.err.popupClosed"],
    ["auth/cancelled-popup-request", "account.err.cancelledPopup"],
    ["auth/network-request-failed", "account.err.network"],
    ["auth/unauthorized-domain", "account.err.unauthorizedDomain"],
    ["auth/internal-error", "account.err.internal"],
  ];
  for (const [code, key] of codes) {
    const koMsg = authErrorMessage({ code, message: "SECRET_TOKEN_VALUE" }, tKo);
    const enMsg = authErrorMessage({ code, message: "SECRET_TOKEN_VALUE" }, tEn);
    assert.equal(koMsg, koBundle[key]);
    assert.equal(enMsg, enBundle[key]);
    assert.doesNotMatch(koMsg, /SECRET_TOKEN_VALUE/);
  }
  assert.equal(authErrorMessage({ message: "SECRET" }, tEn), enBundle["account.err.generic"]);
  assert.equal(syncModeLabel(null, tKo), koBundle["account.modeBrowser"]);
  assert.equal(syncModeLabel({ uid: "alice" }, tKo), koBundle["account.modeGoogle"]);
  assert.equal(syncModeLabel(null, tEn), enBundle["account.modeBrowser"]);
  assert.equal(syncModeLabel({ uid: "alice" }, tEn), enBundle["account.modeGoogle"]);

  const element = { textContent: "", title: "", dataset: {}, setAttribute() {} };
  setSyncStatus(element, null, enBundle["account.err.popupBlocked"], "error", tEn);
  assert.equal(element.textContent, enBundle["account.err.popupBlocked"]);
  assert.equal(element.dataset.tone, "error");
});

test("module exports ready, signIn, and initAuthClient with account marker persistence", async () => {
  const mod = await loadFirebaseClientModule();
  assert.equal(typeof mod.initAuthClient, "function");
  assert.equal(typeof mod.signIn, "function");
  assert.equal(await mod.ready, false);

  const runtime = createAuthHarness(mod);
  runtime.start();
  await flushBootstrap();
  runtime.persistence.resolve();
  await flushBootstrap();
  assert.equal(await runtime.ready, true);
  assert.equal(runtime.storage.getItem("gi.account.known"), null);

  const auth = runtime.observers[0].auth;
  auth.currentUser = { uid: "alice" };
  runtime.observers[0].callback(auth.currentUser);
  await flushBootstrap();
  assert.equal(runtime.storage.getItem("gi.account.known"), "1");
  assert.equal(await mod.signIn(), true);

  await runtime.elements.logoutBtn.click();
  await flushBootstrap();
  assert.equal(runtime.storage.getItem("gi.account.known"), null);
});
