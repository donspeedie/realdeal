const {
  bearerToken,
  requireFirebaseUser,
} = require("../../app/firebase/custom_cloud_functions/firebase_user_auth");

function response() {
  return {
    status: jest.fn().mockReturnThis(),
    send: jest.fn().mockReturnThis(),
  };
}

describe("legacy Admin SDK Firebase user authorization", () => {
  test("parses only bearer authorization", () => {
    expect(bearerToken({get: () => "Bearer token-value"})).toBe("token-value");
    expect(bearerToken({get: () => "Basic token-value"})).toBeNull();
    expect(bearerToken({get: () => undefined})).toBeNull();
  });

  test("rejects missing or invalid Firebase tokens", async () => {
    const verifyIdToken = jest.fn();
    const admin = {auth: () => ({verifyIdToken})};
    const missingResponse = response();
    await expect(requireFirebaseUser(
      admin,
      {get: () => undefined},
      missingResponse,
    )).resolves.toBeNull();
    expect(missingResponse.status).toHaveBeenCalledWith(401);
    expect(verifyIdToken).not.toHaveBeenCalled();

    verifyIdToken.mockRejectedValueOnce(new Error("invalid"));
    const invalidResponse = response();
    await expect(requireFirebaseUser(
      admin,
      {get: () => "Bearer invalid-token"},
      invalidResponse,
    )).resolves.toBeNull();
    expect(invalidResponse.status).toHaveBeenCalledWith(401);
  });

  test("returns only the identity from a verified Firebase token", async () => {
    const identity = {uid: "owner", email: "owner@example.test"};
    const verifyIdToken = jest.fn().mockResolvedValue(identity);
    const admin = {auth: () => ({verifyIdToken})};
    await expect(requireFirebaseUser(
      admin,
      {get: () => "Bearer valid-token"},
      response(),
    )).resolves.toEqual(identity);
    expect(verifyIdToken).toHaveBeenCalledWith("valid-token");
  });
});
