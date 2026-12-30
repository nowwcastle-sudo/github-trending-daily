import { initializeApp } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app.js";
import {
  initializeAppCheck,
  ReCaptchaEnterpriseProvider,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-app-check.js";
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  setPersistence,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js";
import {
  arrayRemove,
  arrayUnion,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  runTransaction,
  serverTimestamp,
  setDoc,
} from "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js";
import { isValidSlug } from "./favorites.js";
import { createController as createFavoriteController } from "./favorite-sync.js";
import { create as createAuthLifecycle } from "./auth-lifecycle.js";

const ACCOUNT_MARKER_KEY = "gi.account.known";

const FALLBACK_MESSAGES = {
  "account.preparing": "Preparing sign-in.",
  "account.signingIn": "Signing in…",
  "account.openingPopup": "Opening Google sign-in window…",
  "account.login": "Sign in with Google",
  "account.logout": "Sign out",
  "account.modeGoogle": "Google account sync",
  "account.modeBrowser": "Browser sync",
  "account.err.popupBlocked": "Pop-up was blocked. Allow pop-ups and try again.",
  "account.err.popupClosed": "Google sign-in was cancelled.",
  "account.err.cancelledPopup": "A Google sign-in window is already opening.",
  "account.err.network": "Google sign-in failed due to a network issue.",
  "account.err.unauthorizedDomain": "Google sign-in is not available on this site domain.",
  "account.err.internal": "Could not verify Google sign-in configuration. Please try again later.",
  "account.err.generic": "Google sign-in failed. Please try again later.",
  "account.initError": "Sign-in could not be initialized, so changes are saved in this browser.",
  "account.securityError": "Sign-in security could not be initialized, so changes are saved in this browser.",
  "account.persistenceError": "Sign-in state cannot be persisted in this browser, so changes are saved locally.",
  "account.syncStartError": "Could not start favorites sync. Please sign in again.",
  "account.logoutError": "Could not sign out. Please try again later.",
};

function resolveTranslator(tOption) {
  if (typeof tOption === "function") return tOption;
  if (typeof globalThis.pageI18n?.t === "function") {
    return globalThis.pageI18n.t.bind(globalThis.pageI18n);
  }
  return null;
}

function tr(tOption, key, params) {
  const translator = resolveTranslator(tOption);
  if (translator) {
    const value = translator(key, params);
    if (typeof value === "string" && value && value !== key) return value;
  }
  const template = FALLBACK_MESSAGES[key] || key;
  if (!params || typeof params !== "object") return template;
  return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? ""));
}

function checkedFavorites(values) {
  if (!Array.isArray(values)) return [];
  const normalized = [...new Set(values.filter(isValidSlug))];
  if (normalized.length > 500) throw new Error("favorites cannot exceed 500");
  return normalized;
}

export function createCloudAdapter(db, sdk) {
  const reference = uid => sdk.doc(db, "users", uid);
  return {
    async read(uid) {
      const snapshot = await sdk.getDoc(reference(uid));
      return snapshot.exists() ? checkedFavorites(snapshot.data().favorites) : [];
    },
    async importUnion(uid, guestFavorites) {
      const guest = checkedFavorites(guestFavorites);
      return sdk.runTransaction(db, async transaction => {
        const userReference = reference(uid);
        const snapshot = await transaction.get(userReference);
        const remote = snapshot.exists() ? checkedFavorites(snapshot.data().favorites) : [];
        const merged = checkedFavorites([...guest, ...remote]);
        transaction.set(userReference, { favorites: merged, updatedAt: sdk.serverTimestamp() });
        return merged;
      });
    },
    async add(uid, slug) {
      await sdk.setDoc(reference(uid), {
        favorites: sdk.arrayUnion(slug),
        updatedAt: sdk.serverTimestamp(),
      }, { merge: true });
    },
    async remove(uid, slug) {
      await sdk.setDoc(reference(uid), {
        favorites: sdk.arrayRemove(slug),
        updatedAt: sdk.serverTimestamp(),
      }, { merge: true });
    },
    watch(uid, next, error) {
      return sdk.onSnapshot(reference(uid), { includeMetadataChanges: true }, snapshot => {
        next(snapshot.exists() ? snapshot.data().favorites : [], snapshot.metadata.hasPendingWrites);
      }, error);
    },
  };
}

const AUTH_ERROR_KEYS = {
  "auth/popup-blocked": "account.err.popupBlocked",
  "auth/popup-closed-by-user": "account.err.popupClosed",
  "auth/cancelled-popup-request": "account.err.cancelledPopup",
  "auth/network-request-failed": "account.err.network",
  "auth/unauthorized-domain": "account.err.unauthorizedDomain",
  "auth/internal-error": "account.err.internal",
};

export function authErrorMessage(error, tOption) {
  const key = AUTH_ERROR_KEYS[error?.code] || "account.err.generic";
  return tr(tOption, key);
}

export function syncModeLabel(user, tOption) {
  return tr(tOption, user ? "account.modeGoogle" : "account.modeBrowser");
}

export function setSyncStatus(element, user, detail = "", tone = "normal", tOption) {
  if (!element) return;
  const label = syncModeLabel(user, tOption);
  element.textContent = detail && tone !== "normal" ? detail : label;
  element.title = detail || label;
  element.setAttribute?.("aria-label", detail ? `${label}. ${detail}` : label);
  if (element.dataset) element.dataset.tone = tone;
}

export function validateFirebaseConfig(config) {
  if (config?.projectId !== "github-trending-nowwcastle") throw new Error("unexpected Firebase project");
  if (config?.authDomain !== "github-trending-nowwcastle.firebaseapp.com") throw new Error("unexpected Firebase auth domain");
  if (typeof config.appCheckSiteKey !== "string" || !config.appCheckSiteKey.trim()) {
    throw new Error("missing App Check site key");
  }
  return config;
}

function rememberAccount(storage) {
  try {
    storage.setItem(ACCOUNT_MARKER_KEY, "1");
  } catch {}
}

function forgetAccount(storage) {
  try {
    if (storage.getItem(ACCOUNT_MARKER_KEY) !== null) storage.removeItem(ACCOUNT_MARKER_KEY);
  } catch {}
}

let bootstrapGeneration = 0;
let activeSignIn = null;

function defaultSdk() {
  return {
    initializeApp,
    initializeAppCheck,
    ReCaptchaEnterpriseProvider,
    browserLocalPersistence,
    getAuth,
    GoogleAuthProvider,
    onAuthStateChanged,
    setPersistence,
    signInWithPopup,
    signOut,
    arrayRemove,
    arrayUnion,
    doc,
    getDoc,
    getFirestore,
    onSnapshot,
    runTransaction,
    serverTimestamp,
    setDoc,
  };
}

export async function initAuthClient(options = {}) {
  const documentRef = options.document ?? globalThis.document;
  const storage = options.storage ?? globalThis.localStorage;
  const target = options.target ?? globalThis;
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const tOption = options.t;
  const sdk = { ...defaultSdk(), ...(options.sdk || {}) };
  const lifecycleFactory = options.authLifecycle ?? { create: createAuthLifecycle };
  const createController = options.createController ?? createFavoriteController;
  const applyState = options.applyFavoriteState ?? globalThis.applyFavoriteState;
  const getController = options.getFavoriteController ?? (() => globalThis.favoriteController);
  const setController = options.setFavoriteController ?? (value => { globalThis.favoriteController = value; });

  const status = documentRef?.getElementById("syncStatus");
  const login = documentRef?.getElementById("loginBtn");
  const logout = documentRef?.getElementById("logoutBtn");
  if (!status || !login || !logout) return false;

  const generation = ++bootstrapGeneration;

  const retainGuestMode = messageKey => {
    login.hidden = true;
    login.disabled = true;
    logout.hidden = true;
    logout.disabled = true;
    setSyncStatus(status, null, tr(tOption, messageKey), "error", tOption);
    const currentController = getController();
    applyState?.({ favorites: currentController ? currentController.favorites() : [], busy: false });
  };

  if (typeof lifecycleFactory?.create !== "function") {
    retainGuestMode("account.initError");
    return false;
  }

  login.hidden = false;
  login.disabled = true;
  logout.hidden = true;
  logout.disabled = true;
  setSyncStatus(status, null, tr(tOption, "account.preparing"), "notice", tOption);

  if (!getController() || typeof applyState !== "function") {
    retainGuestMode("account.initError");
    return false;
  }

  let app;
  let auth;
  let db;
  try {
    const configUrl = options.configUrl ?? new URL("../firebase-config.json", import.meta.url);
    const response = await fetchImpl(configUrl, { cache: "no-store" });
    if (!response.ok) throw new Error("Firebase configuration is unavailable");
    const config = validateFirebaseConfig(await response.json());
    app = sdk.initializeApp(config);
    await sdk.initializeAppCheck(app, {
      provider: new sdk.ReCaptchaEnterpriseProvider(config.appCheckSiteKey),
      isTokenAutoRefreshEnabled: true,
    });
  } catch {
    if (generation === bootstrapGeneration) retainGuestMode("account.securityError");
    return false;
  }

  try {
    db = sdk.getFirestore(app);
  } catch {
    if (generation === bootstrapGeneration) retainGuestMode("account.initError");
    return false;
  }

  try {
    auth = sdk.getAuth(app);
  } catch {
    if (generation === bootstrapGeneration) retainGuestMode("account.initError");
    return false;
  }

  try {
    await sdk.setPersistence(auth, sdk.browserLocalPersistence);
  } catch {
    if (generation === bootstrapGeneration) retainGuestMode("account.persistenceError");
    return false;
  }

  let busy = false;
  let authGeneration = 0;
  let controller;
  let stopAuth = () => {};
  let bundle;
  let lifecycle;
  let pendingUser;
  let hasPendingUser = false;
  const signoutSignalKey = "gh-auth-signout";

  const applyAuthState = async user => {
    if (!bundle.published || bundle.disposed) {
      pendingUser = user;
      hasPendingUser = true;
      return;
    }
    const capturedGeneration = ++authGeneration;
    login.hidden = Boolean(user);
    logout.hidden = !user;
    login.disabled = true;
    logout.disabled = true;
    try {
      await controller.setUser(user ? { uid: user.uid } : null);
      if (capturedGeneration !== authGeneration || bundle.disposed) return;
      setSyncStatus(status, user, "", "normal", tOption);
    } catch {
      if (capturedGeneration === authGeneration && !bundle.disposed) {
        setSyncStatus(status, user, tr(tOption, "account.syncStartError"), "error", tOption);
      }
    } finally {
      if (capturedGeneration === authGeneration && !bundle.disposed) {
        login.disabled = Boolean(user);
        logout.disabled = !user;
      }
    }
  };

  const onLogin = async () => {
    login.disabled = true;
    login.textContent = tr(tOption, "account.signingIn");
    setSyncStatus(status, null, tr(tOption, "account.openingPopup"), "notice", tOption);
    try {
      await sdk.signInWithPopup(auth, bundle.provider);
    } catch (error) {
      setSyncStatus(status, null, authErrorMessage(error, tOption), "error", tOption);
    } finally {
      login.textContent = tr(tOption, "account.login");
      if (!auth.currentUser && !bundle.disposed) login.disabled = false;
    }
  };

  const onLogout = async () => {
    logout.disabled = true;
    try {
      await sdk.signOut(auth);
      forgetAccount(storage);
      try {
        storage.setItem(signoutSignalKey, "1");
        storage.removeItem(signoutSignalKey);
      } catch {}
    } catch {
      setSyncStatus(status, auth.currentUser, tr(tOption, "account.logoutError"), "error", tOption);
      if (!bundle.disposed) logout.disabled = false;
    }
  };

  const onPeerSignout = event => {
    if (event?.key !== signoutSignalKey || event.newValue !== "1" || !auth.currentUser || bundle.disposed) return;
    forgetAccount(storage);
    void sdk.signOut(auth).catch(() => {
      if (!bundle.disposed) {
        setSyncStatus(status, auth.currentUser, tr(tOption, "account.logoutError"), "error", tOption);
      }
    });
  };

  const restorePublishedState = () => {
    if (!bundle.published || bundle.disposed) return;
    const user = auth.currentUser;
    login.hidden = Boolean(user);
    logout.hidden = !user;
    login.disabled = Boolean(user);
    logout.disabled = !user;
    setSyncStatus(status, user, "", "normal", tOption);
    applyState({ favorites: controller.favorites(), busy });
  };

  bundle = {
    disposed: false,
    published: false,
    provider: null,
    dispose() {
      if (this.disposed) return;
      authGeneration += 1;
      this.disposed = true;
      stopAuth();
      controller?.dispose();
      login.removeEventListener("click", onLogin);
      if (activeSignIn === onLogin) activeSignIn = null;
      logout.removeEventListener("click", onLogout);
      target.removeEventListener("storage", onPeerSignout);
      lifecycle?.stop();
    },
  };

  try {
    const cloud = createCloudAdapter(db, sdk);
    bundle.provider = new sdk.GoogleAuthProvider();
    controller = createController({
      storage,
      cloud,
      t: tOption,
      onState: favorites => applyState({ favorites, busy }),
      onBusy: value => {
        busy = value;
        applyState({ favorites: controller.favorites(), busy });
      },
      onMessage: message => {
        setSyncStatus(status, auth.currentUser, message, "notice", tOption);
      },
    });
    stopAuth = sdk.onAuthStateChanged(auth, user => {
      if (user) rememberAccount(storage);
      else forgetAccount(storage);
      void applyAuthState(user);
    });
    login.addEventListener("click", onLogin);
    activeSignIn = onLogin;
    logout.addEventListener("click", onLogout);
    target.addEventListener("storage", onPeerSignout);
    lifecycle = lifecycleFactory.create({
      target,
      onDiscard: () => {
        bundle.dispose();
      },
      onRestore: restorePublishedState,
    });
    lifecycle.start();
  } catch {
    bundle.dispose();
    if (generation === bootstrapGeneration) retainGuestMode("account.initError");
    return false;
  }

  if (generation !== bootstrapGeneration) {
    bundle.dispose();
    return false;
  }

  const previous = getController();
  previous?.dispose?.();
  setController(controller);
  bundle.published = true;
  restorePublishedState();
  if (hasPendingUser) void applyAuthState(pendingUser);
  return true;
}

export const ready = typeof document !== "undefined" && document.getElementById("loginBtn")
  ? initAuthClient()
  : Promise.resolve(false);

export async function signIn() {
  if (typeof activeSignIn !== "function") return false;
  await activeSignIn();
  return true;
}
