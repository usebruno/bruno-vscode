import * as vscode from 'vscode';
import { isDeepStrictEqual } from 'node:util';
import { uuid, safeStringifyJSON, safeParseJSON } from '../utils/common';
import { encryptStringSafe, decryptStringSafe } from '../utils/encryption';

interface Credential {
  url: string;
  data: string;
  credentialsId: string;
}

interface OAuth2DataForCollection {
  collectionUid: string;
  sessionId?: string;
  credentials?: Credential[];
}

const STORAGE_KEY = 'oauth2.collections';
type StorageState = { context: vscode.ExtensionContext; snapshot?: OAuth2DataForCollection[];
  staged?: OAuth2DataForCollection[]; rejected?: OAuth2DataForCollection[]; tail?: Promise<void> };
let storage: StorageState | undefined;
const readMemento = (state: StorageState): OAuth2DataForCollection[] => {
  const data = state.context.globalState.get<OAuth2DataForCollection[]>(STORAGE_KEY, []);
  return Array.isArray(data) ? data : [];
};
const readSnapshot = (state: StorageState): OAuth2DataForCollection[] => {
  const current = readMemento(state);
  // Do not mistake our own staged or rejected write for an external change.
  // Otherwise accept the latest value delivered by VS Code across windows.
  if (state.snapshot && (current === state.staged || current === state.rejected)) {
    return state.snapshot;
  }
  state.snapshot = current;
  state.rejected = undefined;
  return current;
};
// Memento persists the entire value, not individual credentials. Serialize
// mutations and build each write from the last acknowledged snapshot.
type MutationResult = boolean | 'superseded';
const mutate = (state: StorageState, change: (current: OAuth2DataForCollection[]) => OAuth2DataForCollection[] | undefined,
  verify?: (observed: OAuth2DataForCollection[], previous: OAuth2DataForCollection[]) => boolean,
  replaced?: (observed: OAuth2DataForCollection[], previous: OAuth2DataForCollection[]) => boolean): Promise<MutationResult> => {
  const run = async (): Promise<MutationResult> => {
    try {
      const previous = readSnapshot(state);
      const next = change(previous);
      if (!next) return 'superseded';
      if (next === previous) return true;
      // VS Code may JSON-clone a value on update. Capture the actual local
      // cache object, not the argument. External notifications replace it.
      const expected = JSON.parse(JSON.stringify(next)) as OAuth2DataForCollection[];
      let local: OAuth2DataForCollection[] | undefined;
      try {
        const writing = state.context.globalState.update(STORAGE_KEY, next);
        const staged = readMemento(state);
        if (isDeepStrictEqual(JSON.parse(JSON.stringify(staged)), expected)) {
          local = staged;
          state.staged = staged;
        }
        await writing;
        const observed = readMemento(state);
        state.snapshot = observed;
        state.rejected = undefined;
        // An external notification can replace the value before the flush.
        // Acknowledgement alone does not prove this mutation was applied.
        const applied = verify ? verify(observed, previous) : isDeepStrictEqual(JSON.parse(JSON.stringify(observed)), expected);
        return applied ? true : 'superseded';
      } catch {
        const observed = readMemento(state);
        if (local && observed === local) {
          state.rejected = local;
          try {
            const restoring = state.context.globalState.update(STORAGE_KEY, previous);
            state.staged = readMemento(state);
            await restoring;
            state.rejected = undefined;
          } catch {
            // A second rejection cannot make the original candidate valid.
          }
        } else {
          state.snapshot = observed;
          state.rejected = undefined;
          if (local && (replaced ? replaced(observed, previous) : !isDeepStrictEqual(observed, previous))) {
            return 'superseded';
          }
        }
        return false;
      } finally {
        state.staged = undefined;
      }
    } catch {
      return false;
    }
  };
  const operation = state.tail ? state.tail.then(run) : run();
  const tail = operation.then(() => {});
  state.tail = tail;
  void tail.then(() => { if (state.tail === tail) state.tail = undefined; });
  return operation;
};

export function setExtensionContext(context: vscode.ExtensionContext | null): void {
  storage = context ? { context } : undefined;
}

class Oauth2Store {
  getAllOauth2Data(): OAuth2DataForCollection[] {
    return storage ? readSnapshot(storage) : [];
  }

  getOauth2DataOfCollection({ collectionUid }: { collectionUid: string; url?: string }): OAuth2DataForCollection {
    const oauth2Data = this.getAllOauth2Data();
    return oauth2Data.find((d) => d?.collectionUid === collectionUid) ?? { collectionUid };
  }

  updateOauth2DataOfCollection({ collectionUid, data }: { collectionUid: string; url?: string; data: OAuth2DataForCollection }): void {
    if (!storage) return;
    void mutate(storage, (collections) => [...collections.filter((d) => d.collectionUid !== collectionUid), { ...data }]);
  }

  createNewOauth2SessionIdForCollection({ collectionUid, url }: { collectionUid: string; url?: string }): OAuth2DataForCollection {
    const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });
    const newSessionId = uuid();
    const newOauth2DataForCollection: OAuth2DataForCollection = {
      ...oauth2DataForCollection,
      sessionId: newSessionId
    };
    this.updateOauth2DataOfCollection({ collectionUid, data: newOauth2DataForCollection });
    return newOauth2DataForCollection;
  }

  getSessionIdOfCollection({ collectionUid, url }: { collectionUid: string; url?: string }): string | undefined {
    try {
      const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });

      if (oauth2DataForCollection?.sessionId && typeof oauth2DataForCollection.sessionId === 'string') {
        return oauth2DataForCollection.sessionId;
      }

      const newOauth2DataForCollection = this.createNewOauth2SessionIdForCollection({ collectionUid, url });
      return newOauth2DataForCollection?.sessionId;
    } catch (err) {
      console.error('error retrieving session id from cache', err);
      return undefined;
    }
  }

  clearSessionIdOfCollection({ collectionUid, url }: { collectionUid: string; url?: string }): void {
    try {
      if (!storage) return;
      void mutate(storage, (collections) => [...collections.filter((d) => d.collectionUid !== collectionUid), { collectionUid }]);
    } catch (err) {
      console.error('error while clearing the oauth2 session cache', err);
    }
  }

  getCredentialsForCollection({ collectionUid, url, credentialsId }: { collectionUid: string; url: string; credentialsId: string }): unknown | null {
    try {
      const oauth2DataForCollection = this.getOauth2DataOfCollection({ collectionUid, url });
      const credentials = oauth2DataForCollection?.credentials?.find((c) => c?.url === url && c?.credentialsId === credentialsId);
      if (!credentials?.data) return null;
      const decryptionResult = decryptStringSafe(credentials?.data);
      const decryptedCredentialsData = safeParseJSON(decryptionResult.value);
      return decryptedCredentialsData;
    } catch (err) {
      console.error('error retrieving oauth2 credentials from cache', err);
      return null;
    }
  }

  updateCredentialsForCollection({ collectionUid, url, credentialsId, credentials = {}, expected }: {
    collectionUid: string;
    url: string;
    credentialsId: string;
    credentials?: Record<string, unknown>;
    expected?: Record<string, unknown> | null;
  }): (OAuth2DataForCollection & { persistence?: Promise<MutationResult> }) | undefined {
    if (!storage) return undefined;
    try {
      const serialized = safeStringifyJSON(credentials);
      if (!serialized) {
        return undefined;
      }
      const encryptionResult = encryptStringSafe(serialized);
      if (!encryptionResult.success || !encryptionResult.value) {
        return undefined;
      }
      const entry = { url, data: encryptionResult.value, credentialsId };
      const persistence = mutate(storage, (collections) => {
        const current = collections.find((item) => item.collectionUid === collectionUid) ?? { collectionUid };
        // Recheck the exact grant at mutation time, not when the queued
        // refresh first completed its exchange.
        if (expected !== undefined) {
          const previous = current.credentials?.find((item) => item.url === url && item.credentialsId === credentialsId);
          if (previous) {
            const decoded = decryptStringSafe(previous.data);
            if (!decoded.success || !isDeepStrictEqual(safeParseJSON(decoded.value), expected)) {
              return undefined;
            }
          } else if (expected !== null) {
            return undefined;
          }
        }
        const credentials = (current.credentials ?? []).filter((c) => c.url !== url || c.credentialsId !== credentialsId);
        return [...collections.filter((item) => item.collectionUid !== collectionUid),
          { ...current, credentials: [...credentials, entry] }];
      }, (observed) => {
        const current = observed.find((item) => item.collectionUid === collectionUid)?.credentials
          ?.find((item) => item.url === url && item.credentialsId === credentialsId);
        return isDeepStrictEqual(current, entry);
      }, (observed, previous) => {
        const target = (collections: OAuth2DataForCollection[]) => collections.find((item) => item.collectionUid === collectionUid)
          ?.credentials?.find((item) => item.url === url && item.credentialsId === credentialsId);
        const current = target(observed);
        // A change to an unrelated grant, or a clone of our rejected entry,
        // is not evidence that the target was superseded.
        return !isDeepStrictEqual(current, target(previous)) && !isDeepStrictEqual(current, entry);
      });
      return { collectionUid, persistence };
    } catch (err) {
      console.error('error updating oauth2 credentials from cache', err);
      return undefined;
    }
  }

  // Memento can update its readable cache before the persistence promise
  // settles. A failed read must never be interpreted as an empty cache.
  credentialUrls(collectionUid: string, credentialsId: string): Set<string> | undefined {
    try {
      if (!storage) return undefined;
      const collections = readSnapshot(storage);
      const entries = collections.find((entry) => entry.collectionUid === collectionUid)?.credentials ?? [];

      return new Set(entries.filter((entry) => entry.credentialsId === credentialsId).map((entry) => entry.url));
    } catch {
      return undefined;
    }
  }

  /** Without a url, clears every entry for the credentialsId (bru.resetOauth2Credential). */
  async clearCredentialsForCollection({ collectionUid, url, credentialsId, expected }: {
    collectionUid: string;
    url?: string;
    credentialsId: string;
    expected?: Record<string, unknown> | null;
  }): Promise<OAuth2DataForCollection | undefined> {
    const state = storage;
    if (!state) return undefined;
    try {
      const remove = (collections: OAuth2DataForCollection[]): OAuth2DataForCollection[] | undefined => {
        const current = collections.find((entry) => entry.collectionUid === collectionUid);
        if (expected !== undefined) {
          const entry = current?.credentials?.find((item) => item.url === url && item.credentialsId === credentialsId);
          if (!entry) return expected === null ? collections : undefined;
          const decoded = decryptStringSafe(entry.data);
          if (!decoded.success || !isDeepStrictEqual(safeParseJSON(decoded.value), expected)) return undefined;
        }
        const cleared = { ...current, collectionUid, credentials: current?.credentials?.filter((entry) =>
          entry.credentialsId !== credentialsId || (url !== undefined && entry.url !== url)) };
        return [...collections.filter((entry) => entry.collectionUid !== collectionUid), cleared];
      };
      // A reset is successful if none of the original targeted entries
      // survives. An independently issued replacement must not be erased.
      const targeted = (collections: OAuth2DataForCollection[]) =>
        (collections.find((entry) => entry.collectionUid === collectionUid)?.credentials ?? [])
          .filter((entry) => entry.credentialsId === credentialsId && (url === undefined || entry.url === url));
      const success = await mutate(state, remove, (observed, previous) => {
        const remaining = targeted(observed);
        // Automatic renewal may proceed only after removing its own baseline
        // and observing an empty slot, not a concurrently issued grant.
        if (expected !== undefined) return remaining.length === 0;
        return targeted(previous).every((original) => !remaining.some((entry) => isDeepStrictEqual(entry, original)));
      });
      return success === true ? { collectionUid } : undefined;
    } catch (err) {
      console.error('error clearing oauth2 credentials from cache', err);
      return undefined;
    }
  }
}

export default Oauth2Store;
export { Oauth2Store };
