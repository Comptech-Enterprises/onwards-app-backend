const BILLS_ONLY_DESIGNATIONS = ["bills-only", "ifm", "assistant-cm"];

function buildPermissions(user) {
  const role = user.role;
  const designation = user.designation;
  const isManager = role === "manager";
  const isCM = designation === "cm";
  const isClusterManager = designation === "cluster-manager";
  const isBillsOnly = BILLS_ONLY_DESIGNATIONS.includes(designation);

  return {
    billsOnly: isBillsOnly,
    bills: {
      canAdd: true,
      canEditAmount: isManager || isCM || isBillsOnly,
      canDelete: isManager || isCM,
      canDeletePage: isManager || isCM,
      canTogglePayment: isManager || isCM,
      canUpdateStatus: isManager,
      canViewAllCentres: isManager,
      canViewEmployeeHeader: isManager || isCM,
    },
    issues: {
      canCreate: !isBillsOnly,
      canDelete: isManager,
      canUpdateStatus: isManager || isCM,
    },
    users: {
      canCreate: isManager,
      canDelete: isManager,
    },
    dashboard: {
      canView: isManager || isClusterManager,
    },
    reports: {
      canSend: isManager,
    },
  };
}

module.exports = { buildPermissions };
