const {
  createUpdateDealStatusHandler,
  isAuthorizedStaff,
} = require("../dealStatus");

class TestHttpsError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function harness({exists = true, status = "opportunity"} = {}) {
  const transaction = {
    get: jest.fn(async () => ({
      exists,
      data: () => ({status, marker: "synthetic"}),
    })),
    update: jest.fn(),
  };
  const docRef = {update: jest.fn()};
  const db = {
    collection: jest.fn(() => ({doc: jest.fn(() => docRef)})),
    runTransaction: jest.fn(async (callback) => callback(transaction)),
  };
  const firestore = jest.fn(() => db);
  firestore.FieldValue = {serverTimestamp: jest.fn(() => "SERVER_TIME")};
  const createFluidCMProject = jest.fn(async () => null);
  const logger = {log: jest.fn(), error: jest.fn()};
  const handler = createUpdateDealStatusHandler({
    admin: {firestore},
    HttpsError: TestHttpsError,
    createFluidCMProject,
    logger,
  });
  return {handler, transaction, docRef, db, createFluidCMProject};
}

describe("updateDealStatus Admin SDK authorization", () => {
  test("recognizes only the explicit server-issued custom claim", () => {
    expect(isAuthorizedStaff({token: {realdealStaff: true}})).toBe(true);
    expect(isAuthorizedStaff({token: {realdealStaff: false}})).toBe(false);
    expect(isAuthorizedStaff({token: {realdealStaff: "true"}})).toBe(false);
    expect(isAuthorizedStaff({token: {role: "staff"}})).toBe(false);
    expect(isAuthorizedStaff(null)).toBe(false);
  });

  test("rejects unauthenticated and non-staff callers before database access", async () => {
    const first = harness();
    await expect(first.handler({data: {dealId: "deal", newStatus: "reviewing"}}))
      .rejects.toHaveProperty("code", "unauthenticated");
    expect(first.db.runTransaction).not.toHaveBeenCalled();

    const second = harness();
    await expect(second.handler({
      auth: {uid: "user", token: {role: "staff"}},
      data: {dealId: "deal", newStatus: "reviewing"},
    })).rejects.toHaveProperty("code", "permission-denied");
    expect(second.db.runTransaction).not.toHaveBeenCalled();
  });

  test.each(["", "nested/deal", ".", "..", "..."])(
    "rejects malformed deal ID %p before database access",
    async (dealId) => {
      const test = harness();
      await expect(test.handler({
        auth: {uid: "staff", token: {realdealStaff: true}},
        data: {dealId, newStatus: "reviewing"},
      })).rejects.toHaveProperty("code", "invalid-argument");
      expect(test.db.collection).not.toHaveBeenCalled();
      expect(test.db.runTransaction).not.toHaveBeenCalled();
    },
  );

  test("performs validation and actor stamping inside a transaction", async () => {
    const test = harness();
    await expect(test.handler({
      auth: {uid: "staff", token: {realdealStaff: true}},
      data: {dealId: "deal", newStatus: "reviewing"},
    })).resolves.toMatchObject({previousStatus: "opportunity", newStatus: "reviewing"});
    expect(test.db.runTransaction).toHaveBeenCalledTimes(1);
    expect(test.transaction.get).toHaveBeenCalledTimes(1);
    expect(test.transaction.update).toHaveBeenCalledWith(test.docRef, {
      status: "reviewing",
      statusUpdatedAt: "SERVER_TIME",
      statusUpdatedBy: "staff",
    });
  });

  test("rejects missing documents and invalid transitions", async () => {
    const missing = harness({exists: false});
    await expect(missing.handler({
      auth: {uid: "staff", token: {realdealStaff: true}},
      data: {dealId: "missing", newStatus: "reviewing"},
    })).rejects.toHaveProperty("code", "not-found");

    const invalid = harness({status: "opportunity"});
    await expect(invalid.handler({
      auth: {uid: "staff", token: {realdealStaff: true}},
      data: {dealId: "deal", newStatus: "go"},
    })).rejects.toHaveProperty("code", "failed-precondition");
    expect(invalid.transaction.update).not.toHaveBeenCalled();
  });

  test("stamps approval actor and invokes handoff only after a go commit", async () => {
    const test = harness({status: "reviewing"});
    test.createFluidCMProject.mockResolvedValue({projectId: "p1", projectCode: "P-1"});
    await test.handler({
      auth: {uid: "staff", token: {realdealStaff: true}},
      data: {dealId: "deal", newStatus: "go"},
    });
    expect(test.transaction.update).toHaveBeenCalledWith(test.docRef, {
      status: "go",
      statusUpdatedAt: "SERVER_TIME",
      statusUpdatedBy: "staff",
      approvedAt: "SERVER_TIME",
      approvedBy: "staff",
    });
    expect(test.createFluidCMProject).toHaveBeenCalledWith(
      {status: "reviewing", marker: "synthetic"},
      "deal",
    );
    expect(test.docRef.update).toHaveBeenCalledWith(expect.objectContaining({
      fluidcm_project_id: "p1",
      fluidcm_project_code: "P-1",
    }));
  });
});
