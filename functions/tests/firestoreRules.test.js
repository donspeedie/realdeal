const fs = require("node:fs");
const path = require("node:path");
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require("@firebase/rules-unit-testing");
const {
  Timestamp,
  collection,
  deleteDoc,
  deleteField,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} = require("firebase/firestore");

const PROJECT_ID = "demo-realdeal-rules";
const RULES_PATH = path.resolve(__dirname, "../../app/firebase/firestore.rules");

let testEnv;

function dbFor(uid, claims = {}) {
  return testEnv.authenticatedContext(uid, claims).firestore();
}

function unauthenticatedDb() {
  return testEnv.unauthenticatedContext().firestore();
}

function profileRef(db, uid) {
  return doc(db, "UserData", uid);
}

async function seed(seedFn) {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    await seedFn(context.firestore());
  });
}

beforeAll(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: PROJECT_ID,
    firestore: {rules: fs.readFileSync(RULES_PATH, "utf8")},
  });
});

afterEach(async () => {
  await testEnv.clearFirestore();
});

afterAll(async () => {
  await testEnv.cleanup();
});

describe("private UserData profiles", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(profileRef(db, "owner"), {uid: "owner", private: "owner-only"});
      await setDoc(profileRef(db, "other"), {uid: "other", private: "other-only"});
      await setDoc(profileRef(db, "legacy-victim"), {
        uid: "owner",
        private: "must-not-follow-forged-uid",
      });
    });
  });

  test("allows only the owner to get, update, and delete a profile", async () => {
    const owner = dbFor("owner");
    const other = dbFor("other");
    await assertSucceeds(getDoc(profileRef(owner, "owner")));
    await assertFails(getDoc(profileRef(other, "owner")));
    await assertFails(getDoc(profileRef(unauthenticatedDb(), "owner")));
    await assertSucceeds(updateDoc(profileRef(owner, "owner"), {private: "updated"}));
    await assertFails(updateDoc(profileRef(other, "owner"), {private: "stolen"}));
    await assertSucceeds(deleteDoc(profileRef(owner, "owner")));
  });

  test("supports the document-id client query and rejects broad queries", async () => {
    const owner = dbFor("owner");
    const ownQuery = query(
      collection(owner, "UserData"),
      where(documentId(), "==", profileRef(owner, "owner")),
    );
    await expect(assertSucceeds(getDocs(ownQuery))).resolves.toHaveProperty("size", 1);
    await assertFails(getDocs(collection(owner, "UserData")));
    const otherPathQuery = query(
      collection(owner, "UserData"),
      where(documentId(), "==", profileRef(owner, "legacy-victim")),
    );
    await assertFails(getDocs(otherPathQuery));
    const legacyUidQuery = query(
      collection(owner, "UserData"),
      where("uid", "==", "owner"),
    );
    await assertFails(getDocs(legacyUidQuery));
  });

  test("requires the caller uid in both document path and profile data", async () => {
    const owner = dbFor("owner");
    const newOwner = dbFor("new-owner");
    await assertSucceeds(setDoc(profileRef(newOwner, "new-owner"), {uid: "new-owner"}));
    await assertFails(setDoc(profileRef(owner, "forged-path"), {uid: "victim"}));
    await assertFails(setDoc(profileRef(unauthenticatedDb(), "anon"), {uid: "anon"}));
    await assertFails(updateDoc(profileRef(owner, "new-owner"), {uid: "victim"}));
  });
});

describe("private savedProperties ownership", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "savedProperties", "owned"), {
        userRef: profileRef(db, "owner"),
        label: "owned",
      });
      await setDoc(doc(db, "savedProperties", "foreign"), {
        userRef: profileRef(db, "other"),
        label: "foreign",
      });
    });
  });

  test("allows owner CRUD and rejects unauthenticated and cross-user access", async () => {
    const owner = dbFor("owner");
    const other = dbFor("other");
    const owned = doc(owner, "savedProperties", "owned");
    await assertSucceeds(getDoc(owned));
    await assertFails(getDoc(doc(other, "savedProperties", "owned")));
    await assertFails(getDoc(doc(unauthenticatedDb(), "savedProperties", "owned")));
    await assertSucceeds(updateDoc(owned, {label: "updated"}));
    await assertFails(updateDoc(doc(other, "savedProperties", "owned"), {label: "stolen"}));
    await assertSucceeds(deleteDoc(owned));
  });

  test("requires ownership-filtered queries matching the Flutter client", async () => {
    const owner = dbFor("owner");
    const ownQuery = query(
      collection(owner, "savedProperties"),
      where("userRef", "==", profileRef(owner, "owner")),
    );
    await expect(assertSucceeds(getDocs(ownQuery))).resolves.toHaveProperty("size", 1);
    await assertFails(getDocs(collection(owner, "savedProperties")));
  });

  test("rejects forged, changed, or deleted ownership", async () => {
    const owner = dbFor("owner");
    await assertSucceeds(setDoc(doc(owner, "savedProperties", "created"), {
      userRef: profileRef(owner, "owner"),
      label: "created",
    }));
    await assertFails(setDoc(doc(owner, "savedProperties", "forged"), {
      userRef: profileRef(owner, "other"),
    }));
    await assertFails(updateDoc(doc(owner, "savedProperties", "owned"), {
      userRef: profileRef(owner, "other"),
    }));
    await assertFails(updateDoc(doc(owner, "savedProperties", "owned"), {
      userRef: deleteField(),
    }));
  });

  test("enforces ownership atomically in batches and transactions", async () => {
    const owner = dbFor("owner");
    const batch = writeBatch(owner);
    batch.update(doc(owner, "savedProperties", "owned"), {label: "batch-owner"});
    batch.update(doc(owner, "savedProperties", "foreign"), {label: "batch-foreign"});
    await assertFails(batch.commit());

    await assertSucceeds(runTransaction(owner, async (transaction) => {
      const ref = doc(owner, "savedProperties", "owned");
      await transaction.get(ref);
      transaction.update(ref, {label: "transaction-owner"});
    }));

    const other = dbFor("other");
    await assertFails(runTransaction(other, async (transaction) => {
      const ref = doc(other, "savedProperties", "owned");
      await transaction.get(ref);
      transaction.update(ref, {label: "transaction-other"});
    }));
  });
});

describe("shared dealAlerts with staff-only status mutation", () => {
  beforeEach(async () => {
    await seed(async (db) => {
      await setDoc(doc(db, "dealAlerts", "deal"), {
        status: "opportunity",
        statusUpdatedAt: Timestamp.fromMillis(0),
        statusUpdatedBy: "pipeline",
        note: "immutable-by-client",
      });
    });
  });

  test("allows every signed-in user, including anonymous auth, to read", async () => {
    await assertSucceeds(getDoc(doc(dbFor("user"), "dealAlerts", "deal")));
    const anonymousAuth = dbFor("anonymous-user", {
      firebase: {sign_in_provider: "anonymous"},
    });
    await assertSucceeds(getDocs(collection(anonymousAuth, "dealAlerts")));
    await assertFails(getDoc(doc(unauthenticatedDb(), "dealAlerts", "deal")));
  });

  test("rejects create/delete and non-staff status changes", async () => {
    const user = dbFor("user");
    const staff = dbFor("staff", {realdealStaff: true});
    await assertFails(setDoc(doc(staff, "dealAlerts", "client-created"), {status: "opportunity"}));
    await assertFails(deleteDoc(doc(staff, "dealAlerts", "deal")));
    await assertFails(updateDoc(doc(user, "dealAlerts", "deal"), {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "user",
    }));
  });

  test("allows an authorized staff transition with server time and actor", async () => {
    const staff = dbFor("staff", {realdealStaff: true});
    await assertSucceeds(updateDoc(doc(staff, "dealAlerts", "deal"), {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "staff",
    }));
  });

  test("rejects forged actor/time, invalid transitions, and field additions/deletions", async () => {
    const staff = dbFor("staff", {realdealStaff: true});
    const deal = doc(staff, "dealAlerts", "deal");
    await assertFails(updateDoc(deal, {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "someone-else",
    }));
    await assertFails(updateDoc(deal, {
      status: "reviewing",
      statusUpdatedAt: Timestamp.fromMillis(1),
      statusUpdatedBy: "staff",
    }));
    await assertFails(updateDoc(deal, {
      status: "go",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "staff",
    }));
    await assertFails(updateDoc(deal, {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "staff",
      injected: true,
    }));
    await assertFails(updateDoc(deal, {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "staff",
      note: deleteField(),
    }));
  });

  test("re-evaluates staff authority on every request and in batch writes", async () => {
    const noClaim = dbFor("same-user");
    const falseClaim = dbFor("same-user", {realdealStaff: false});
    const stringClaim = dbFor("same-user", {realdealStaff: "true"});
    const withClaim = dbFor("same-user", {realdealStaff: true});
    const update = {
      status: "reviewing",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "same-user",
    };
    await assertFails(updateDoc(doc(noClaim, "dealAlerts", "deal"), update));
    await assertFails(updateDoc(doc(falseClaim, "dealAlerts", "deal"), update));
    await assertFails(updateDoc(doc(stringClaim, "dealAlerts", "deal"), update));
    const batch = writeBatch(withClaim);
    batch.update(doc(withClaim, "dealAlerts", "deal"), update);
    await assertSucceeds(batch.commit());
    // A refreshed token after claim removal no longer authorizes the next write.
    await assertFails(updateDoc(doc(noClaim, "dealAlerts", "deal"), {
      status: "go",
      statusUpdatedAt: serverTimestamp(),
      statusUpdatedBy: "same-user",
    }));
  });
});
