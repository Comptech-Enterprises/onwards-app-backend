const BILLS_ONLY_DESIGNATIONS = ["bills-only", "ifm", "assistant-cm"];
const BILLS_ONLY_LOCATIONS = ["41, Okhla Phase 3", "Noida Sector 132"];

// Takes part in the daily checklists: works at a centre that has them.
function hasChecklist(user) {
  return user.role === "employee"
    && !!user.location
    && user.location !== "All centres"
    && !BILLS_ONLY_DESIGNATIONS.includes(user.designation)
    && !BILLS_ONLY_LOCATIONS.includes(user.location);
}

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
      extraCentres: isCM ? user.bill_locations || [] : [],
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

module.exports = { buildPermissions, hasChecklist };
