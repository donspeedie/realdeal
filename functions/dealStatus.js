const VALID_TRANSITIONS = Object.freeze({
  opportunity: Object.freeze(["reviewing"]),
  reviewing: Object.freeze(["go", "pass"]),
  pass: Object.freeze(["opportunity"]),
});

function isAuthorizedStaff(auth) {
  return auth?.token?.realdealStaff === true;
}

function createUpdateDealStatusHandler({
  admin,
  HttpsError,
  createFluidCMProject,
  logger = console,
}) {
  return async (request) => {
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Must be authenticated to update deal status",
      );
    }
    if (!isAuthorizedStaff(request.auth)) {
      throw new HttpsError(
        "permission-denied",
        "Authorized staff access is required to update deal status",
      );
    }

    const {dealId, newStatus} = request.data || {};
    const validDealId = typeof dealId === "string" &&
      dealId.length > 0 &&
      !dealId.includes("/") &&
      !/^\.+$/.test(dealId);
    if (!validDealId ||
        typeof newStatus !== "string" || !newStatus) {
      throw new HttpsError(
        "invalid-argument",
        "dealId and newStatus are required",
      );
    }

    const db = admin.firestore();
    const docRef = db.collection("dealAlerts").doc(dealId);
    const transition = await db.runTransaction(async (transaction) => {
      const doc = await transaction.get(docRef);
      if (!doc.exists) {
        throw new HttpsError(
          "not-found",
          `Deal alert ${dealId} not found`,
        );
      }

      const dealData = doc.data();
      const currentStatus = dealData.status || "opportunity";
      const allowed = VALID_TRANSITIONS[currentStatus];
      if (!allowed || !allowed.includes(newStatus)) {
        throw new HttpsError(
          "failed-precondition",
          `Cannot transition from "${currentStatus}" to "${newStatus}". ` +
          `Allowed: ${(allowed || []).join(", ") || "none"}`,
        );
      }

      const updateData = {
        status: newStatus,
        statusUpdatedAt: admin.firestore.FieldValue.serverTimestamp(),
        statusUpdatedBy: request.auth.uid,
      };
      if (newStatus === "go") {
        updateData.approvedAt = admin.firestore.FieldValue.serverTimestamp();
        updateData.approvedBy = request.auth.uid;
      }
      transaction.update(docRef, updateData);
      return {currentStatus, dealData};
    });

    logger.log(
      `[DealStatus] ${dealId}: ${transition.currentStatus} ` +
      `→ ${newStatus} by ${request.auth.uid}`,
    );

    if (newStatus === "go") {
      try {
        const result = await createFluidCMProject(transition.dealData, dealId);
        if (result?.projectId) {
          await docRef.update({
            fluidcm_project_id: result.projectId,
            fluidcm_project_code: result.projectCode,
            fluidcm_handoff_at: admin.firestore.FieldValue.serverTimestamp(),
          });
          logger.log(
            `[FluidCM] Project ${result.projectCode} created for deal ${dealId}`,
          );
        }
      } catch (error) {
        logger.error(`[FluidCM] Handoff failed for deal ${dealId}:`, error.message);
      }
    }

    return {
      success: true,
      dealId,
      previousStatus: transition.currentStatus,
      newStatus,
    };
  };
}

module.exports = {
  VALID_TRANSITIONS,
  createUpdateDealStatusHandler,
  isAuthorizedStaff,
};
