"use client";

import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import { 
  signInWithPopup, 
  GoogleAuthProvider, 
  signOut, 
  onAuthStateChanged,
  type User as FirebaseUser
} from "firebase/auth";
import { auth, db } from "./firebase";
import { clearPendingInvite, readPendingInvite } from "./invite";
import { clearIndexedDbPersistence, doc, getDoc, onSnapshot, terminate } from "firebase/firestore";
import {
  getUserDoc,
  fetchUserDoc,
  createUserDoc,
  restoreGroupMemberships,
  migrateOwnPrivateData,
  joinGroup,
  privateDocRef,
  publishProfileToGroups,
  type PrivateProfile,
  getGroupMembers,
  backfillGroupMembers,
  type UserDoc,
  type GroupDoc
} from "./db";
import Cookies from "js-cookie";
import { useRouter } from "next/navigation";

interface AuthContextType {
  user: UserDoc | null;
  loading: boolean;
  loginWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  refreshUser: () => Promise<void>;
  activeGroupId: string;
  setActiveGroupId: (id: string) => void;
  // Live doc of the active group (null while loading or when there is none)
  activeGroup: GroupDoc | null;
  // False until the active group's doc has been fetched at least once
  activeGroupLoaded: boolean;
  // Listed in admins/{uid}; can only be granted from the Firebase Console
  isSuperAdmin: boolean;
  // Local development only: the owner/admin sees the app the way an ordinary member does
  previewAsMember: boolean;
  setPreviewAsMember: (on: boolean) => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<UserDoc | null>(null);
  // Name / email live in users/{uid}/private/profile; merged into the user object for the UI
  const [privateProfile, setPrivateProfile] = useState<PrivateProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeGroupId, setActiveGroupIdState] = useState<string>("");
  const [activeGroup, setActiveGroup] = useState<GroupDoc | null>(null);
  const [activeGroupLoaded, setActiveGroupLoaded] = useState(false);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const router = useRouter();

  useEffect(() => {
    setActiveGroup(null);
    if (!user || !activeGroupId || activeGroupId === "default") {
      setActiveGroupLoaded(true);
      return;
    }
    setActiveGroupLoaded(false);
    const unsub = onSnapshot(doc(db, "groups", activeGroupId), (snap) => {
      setActiveGroup(snap.exists() ? ({ id: snap.id, ...snap.data() } as GroupDoc) : null);
      setActiveGroupLoaded(true);
    }, (err) => {
      console.error("Error in active group listener:", err);
      setActiveGroup(null);
      setActiveGroupLoaded(true);
    });
    return () => unsub();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, activeGroupId]);

  useEffect(() => {
    setPrivateProfile(null);
    if (!user?.uid) return;
    const unsub = onSnapshot(privateDocRef(user.uid), (snap) => {
      setPrivateProfile(snap.exists() ? (snap.data() as PrivateProfile) : {});
    }, (err) => console.error("Error loading private profile:", err));
    return () => unsub();
  }, [user?.uid]);

  const mergedUser = useMemo<UserDoc | null>(() => {
    if (!user) return null;
    if (!privateProfile) return user;
    return {
      ...user,
      name: privateProfile.name || user.name,
      firstName: privateProfile.firstName || user.firstName,
      lastName: privateProfile.lastName || user.lastName,
      email: privateProfile.email || user.email,
    };
  }, [user, privateProfile]);

  useEffect(() => {
    if (!user?.uid) {
      setIsSuperAdmin(false);
      return;
    }
    getDoc(doc(db, "admins", user.uid))
      .then((snap) => setIsSuperAdmin(snap.exists()))
      .catch(() => setIsSuperAdmin(false));
  }, [user?.uid]);

  useEffect(() => {
    if (user) {
      const stored = localStorage.getItem(`activeGroupId_${user.uid}`);
      const userGroups = (user.groupIds || []).filter(id => id !== "default");
      const fallback = (user.groupId && user.groupId !== "default") 
        ? user.groupId 
        : (userGroups[0] || "");
      // Ignore a remembered group the user no longer belongs to
      setActiveGroupIdState(stored && userGroups.includes(stored) ? stored : fallback);
    }
  }, [user]);

  const setActiveGroupId = (id: string) => {
    if (user) {
      localStorage.setItem(`activeGroupId_${user.uid}`, id);
    }
    setActiveGroupIdState(id);
  };

  const getInviteGroupId = (): string => readPendingInvite();

  const syncUserInvite = async (firebaseUser: FirebaseUser, userDoc: UserDoc, inviteGroupId: string): Promise<UserDoc> => {
    if (!inviteGroupId) return userDoc;
    const hasGroupInIds = userDoc.groupIds?.includes(inviteGroupId);
    const needsActiveGroupIdUpdate = !userDoc.groupId || userDoc.groupId === "default" || !userDoc.isOnboarded;
    
    if (!hasGroupInIds) {
      await joinGroup(userDoc, inviteGroupId);
      // Handled: a member removed later must not be re-requested on their next sign-in
      clearPendingInvite();
      return (await getUserDoc(firebaseUser.uid)) || userDoc;
    }
    clearPendingInvite();
    if (needsActiveGroupIdUpdate && userDoc.groupId !== inviteGroupId) {
      const { doc: fsDoc, updateDoc } = await import("firebase/firestore");
      await updateDoc(fsDoc(db, "users", firebaseUser.uid), { groupId: inviteGroupId });
      return (await getUserDoc(firebaseUser.uid)) || userDoc;
    }
    return userDoc;
  };

  // Read the user doc, retrying transient errors (a freshly opened home-screen app is often
  // still offline). A read error must never be treated as "new user".
  const fetchUserDocWithRetry = async (uid: string): Promise<UserDoc | null> => {
    let lastError: unknown;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await fetchUserDoc(uid);
      } catch (err) {
        lastError = err;
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
    throw lastError;
  };

  // Get or create the user doc and apply a pending invite
  const loadOrCreateUser = async (firebaseUser: FirebaseUser): Promise<UserDoc> => {
    const userDoc = await fetchUserDocWithRetry(firebaseUser.uid);
    const inviteGroupId = getInviteGroupId();
    if (!userDoc) {
      return createUserDoc(
        firebaseUser.uid,
        firebaseUser.displayName || "",
        firebaseUser.email || "",
        firebaseUser.photoURL || "",
        inviteGroupId
      );
    }
    return syncUserInvite(firebaseUser, userDoc, inviteGroupId);
  };

  // Housekeeping after the app is shown. Never awaited by the start-up: a write's promise only
  // settles once the server confirms it, so on a weak connection awaiting these kept the app on
  // its loading screen until it was closed. The user doc listener picks up whatever changes.
  const maintainUser = (userDoc: UserDoc) => {
    (async () => {
      let current = userDoc;
      try {
        current = await restoreGroupMemberships(current);
      } catch (err) {
        console.error("Error restoring group memberships:", err);
      }
      try {
        await migrateOwnPrivateData(current);
        const priv = await getDoc(privateDocRef(current.uid));
        const name = (priv.exists() ? priv.data().name : "") || current.name || "";
        await publishProfileToGroups(current.uid, name, current.groupIds || []);
      } catch (err) {
        console.error("Error moving private data:", err);
      }
    })();
  };

  useEffect(() => {
    let unsubscribeDoc: (() => void) | null = null;

    const unsubscribeAuth = onAuthStateChanged(auth, async (firebaseUser) => {
      try {
        if (unsubscribeDoc) {
          unsubscribeDoc();
          unsubscribeDoc = null;
        }

        if (firebaseUser) {
          // Get or create user document in Firestore first (one-off check on login)
          const userDoc = await loadOrCreateUser(firebaseUser);

          // Set initial user state
          setUser(userDoc);
          maintainUser(userDoc);
          Cookies.set("khatm_uid", firebaseUser.uid, { expires: 30, path: "/" });

          const userDocRef = doc(db, "users", firebaseUser.uid);
          unsubscribeDoc = onSnapshot(userDocRef, (docSnap) => {
            if (docSnap.exists()) {
              const data = docSnap.data();
              const totalCompletedPages = data.totalCompletedPages !== undefined
                ? data.totalCompletedPages
                : ((data.completedPages?.length || 0) + (data.previousCompletedPages?.length || 0));
              const updatedDoc = { uid: firebaseUser.uid, ...data, totalCompletedPages } as UserDoc;

              setUser(updatedDoc);
              Cookies.set("khatm_uid", firebaseUser.uid, { expires: 30, path: "/" });
            }
          }, (err) => {
            console.error("Error in user doc real-time listener:", err);
          });
        } else {
          setUser(null);
          Cookies.remove("khatm_uid", { path: "/" });
        }
      } catch (error) {
        console.error("Error in auth state change listener:", error);
        setUser(null);
        Cookies.remove("khatm_uid", { path: "/" });
      } finally {
        setLoading(false);
      }
    });

    return () => {
      unsubscribeAuth();
      if (unsubscribeDoc) {
        unsubscribeDoc();
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (typeof window !== "undefined" && "serviceWorker" in navigator) {
      const handleRegister = () => {
        navigator.serviceWorker.register("/sw.js")
          .then((reg) => {
            console.log("Service Worker registered successfully:", reg.scope);
          })
          .catch((err) => {
            console.error("Service Worker registration failed:", err);
          });
      };

      if (document.readyState === "complete") {
        handleRegister();
      } else {
        window.addEventListener("load", handleRegister);
        return () => window.removeEventListener("load", handleRegister);
      }
    }
  }, []);

  // Self-heal groups this user owns: make sure they are linked on the user doc
  // and that their members map is filled in (groups created before it existed).
  useEffect(() => {
    if (!user) return;

    const healOwnedGroups = async () => {
      try {
        const { collection, getDocsFromServer, query, where, doc: fsDoc, updateDoc, arrayUnion } = await import("firebase/firestore");
        const q = query(collection(db, "groups"), where("createdBy", "==", user.uid));
        // Server only: a deleted group still saved on the device must not be linked again
        const snap = await getDocsFromServer(q);
        const ownedGroups = snap.docs.map((d) => ({ id: d.id, ...d.data() } as GroupDoc));
        if (ownedGroups.length === 0) return;

        const currentGroupIds = user.groupIds || [];
        const missingGroupIds = ownedGroups.map((g) => g.id).filter((id) => !currentGroupIds.includes(id));
        if (missingGroupIds.length > 0) {
          console.log("Self-healing missing groups for owner:", missingGroupIds);
          // Rules allow one group's data per write
          for (const id of missingGroupIds) {
            await updateDoc(fsDoc(db, "users", user.uid), {
              groupIds: arrayUnion(id),
              [`groupData.${id}.approved`]: true,
              selfEditedGroup: id
            });
          }
        }

        for (const group of ownedGroups) {
          if (group.membersBackfilled) continue;
          await backfillGroupMembers(group, await getGroupMembers(group.id));
        }
      } catch (err) {
        console.error("Error in self-healing owned groups:", err);
      }
    };

    healOwnedGroups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  const loginWithGoogle = async () => {
    setLoading(true);
    const provider = new GoogleAuthProvider();
    try {
      const result = await signInWithPopup(auth, provider);
      // The auth listener loads the user, keeps it live and ends the loading state; setting the
      // user here as well could overwrite its newer copy with an older one.
      Cookies.set("khatm_uid", result.user.uid, { expires: 30, path: "/" });
      if (typeof window !== "undefined") {
        router.push("/dashboard" + window.location.search);
      } else {
        router.push("/dashboard");
      }
    } catch (error) {
      console.error("Google sign in error:", error);
      setLoading(false);
      throw error;
    }
  };

  const logout = async () => {
    setLoading(true);
    try {
      await signOut(auth);
      setUser(null);
      Cookies.remove("khatm_uid", { path: "/" });
      // Wipe the Firestore data saved on the device (private profile, messages) so the next
      // person on a shared phone cannot read it, then start clean.
      try {
        await terminate(db);
        await clearIndexedDbPersistence(db);
      } catch (err) {
        console.error("Error clearing saved data:", err);
      }
      window.location.assign("/");
    } catch (error) {
      console.error("Logout error:", error);
      setLoading(false);
      throw error;
    }
  };

  const refreshUser = async () => {
    if (firebaseUserActive()) {
      const uid = auth.currentUser?.uid;
      if (uid) {
        const updated = await getUserDoc(uid);
        if (updated) {
          setUser(updated);
        }
      }
    }
  };

  function firebaseUserActive(): boolean {
    return !!auth.currentUser;
  }

  // "İştirakçı kimi bax": never on the live site (production build ignores it). The group is shown
  // as if someone else created it and this user were a plain approved member, and super-admin
  // rights are hidden. Firestore still checks the real account, so this only changes what is drawn.
  const [previewAsMember, setPreviewState] = useState(false);
  useEffect(() => {
    if (process.env.NODE_ENV !== "development") return;
    setPreviewState(sessionStorage.getItem("xetm:asMember") === "1");
  }, []);
  const setPreviewAsMember = (on: boolean) => {
    if (process.env.NODE_ENV !== "development") return;
    if (on) sessionStorage.setItem("xetm:asMember", "1");
    else sessionStorage.removeItem("xetm:asMember");
    setPreviewState(on);
  };
  const shownGroup = useMemo<GroupDoc | null>(() => {
    if (!previewAsMember || !activeGroup || !mergedUser) return activeGroup;
    return {
      ...activeGroup,
      createdBy: activeGroup.createdBy === mergedUser.uid ? "__preview-owner__" : activeGroup.createdBy,
      members: { ...(activeGroup.members || {}), [mergedUser.uid]: "member" },
    };
  }, [previewAsMember, activeGroup, mergedUser]);

  return (
    <AuthContext.Provider value={{
      user: mergedUser, loading, loginWithGoogle, logout, refreshUser, activeGroupId, setActiveGroupId,
      activeGroup: shownGroup, activeGroupLoaded, isSuperAdmin: previewAsMember ? false : isSuperAdmin,
      previewAsMember, setPreviewAsMember,
    }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
