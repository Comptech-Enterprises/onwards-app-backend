const path = require("path");
const { Bill, User } = require("../models");
const { uploadToR2, deleteFromR2 } = require("../config/r2");
const { broadcast } = require("../ws");
const { resolveUserHierarchy } = require("../services/hierarchyService");

/**
 * Format Bill response for frontend & manager dashboard consumers
 */
function formatBill(row) {
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id || row.employee_id,
    employeeId: row.user_id || row.employee_id,
    employeeName: row.employee_name,
    employeeCode: row.employee_code,
    designation: row.designation || "supervisor",
    location: row.location,

    // Centre Manager & Cluster Details
    cmId: row.cm_id,
    cm_id: row.cm_id,
    cmName: row.cm_name,
    cm_name: row.cm_name,
    clusterManagerId: row.cluster_manager_id,
    cluster_manager_id: row.cluster_manager_id,
    clusterManagerName: row.cluster_manager_name,
    cluster_manager_name: row.cluster_manager_name,

    // Item & Expense
    itemName: row.item_name,
    item_name: row.item_name,
    remark: row.remark || "",
    remarks: row.remark || "",
    amount: row.amount ?? null,

    // Uploaded Document / Images (multi-page support)
    fileUrl: row.file_url || (row.file_urls && row.file_urls[0]) || null,
    file_url: row.file_url || (row.file_urls && row.file_urls[0]) || null,
    uploadUrl: row.file_url || (row.file_urls && row.file_urls[0]) || null,
    fileUrls: Array.isArray(row.file_urls) && row.file_urls.length > 0 ? row.file_urls : (row.file_url ? [row.file_url] : []),
    file_urls: Array.isArray(row.file_urls) && row.file_urls.length > 0 ? row.file_urls : (row.file_url ? [row.file_url] : []),
    pageCount: Array.isArray(row.file_urls) && row.file_urls.length > 0 ? row.file_urls.length : (row.file_url ? 1 : 0),
    fileType: "image",
    file_type: "image",
    fileName: row.file_name,
    file_name: row.file_name,
    fileSize: row.file_size,

    // Status
    status: row.status || "Pending",
    statusRemark: row.status_remark,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at,

    // Edit tracking
    amountEditCount: row.amount_edit_count || 0,
    amount_edit_count: row.amount_edit_count || 0,

    // Payment
    paymentStatus: row.payment_status || "Not Paid",
    payment_status: row.payment_status || "Not Paid",
    paymentUpdatedBy: row.payment_updated_by,
    paymentUpdatedAt: row.payment_updated_at,

    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Centres a CM handles bills for: their own, their supervisors' and any extra ones. */
async function centresOfCM(cm) {
  const team = await User.find({ supervisor_id: cm.id, is_active: { $ne: false } }).select("location").lean();
  return [...new Set([cm.location, ...team.map((t) => t.location), ...(cm.bill_locations || [])].filter(Boolean))];
}

/**
 * POST /api/bills
 * Upload a bill with item name, remark, and connected CM/location/person information
 * Supports uploading multiple photos for multi-page receipts (PDFs rejected)
 */
async function createBill(req, res) {
  try {
    const itemName = (req.body.item_name || req.body.itemName || req.body.item || "").trim();
    const remark = (req.body.remark || req.body.remarks || req.body.notes || "").trim();
    const rawAmount = req.body.amount;
    const amount = rawAmount !== undefined && rawAmount !== null && rawAmount !== "" ? Number(rawAmount) : null;
    const userId = req.user.id;

    if (!itemName) {
      return res.status(400).json({ error: "Item name (item_name) is required." });
    }

    const filesToUpload = req.files && req.files.length > 0
      ? req.files
      : (req.file ? [req.file] : []);

    if (filesToUpload.length === 0) {
      return res.status(400).json({ error: "Please upload at least one photo of the bill/receipt." });
    }

    // Verify all files are images (strictly reject PDFs)
    for (const f of filesToUpload) {
      const ext = path.extname(f.originalname || "").toLowerCase();
      const mime = (f.mimetype || "").toLowerCase();
      if (ext === ".pdf" || mime.includes("pdf")) {
        return res.status(400).json({ error: "PDF uploads are not supported. Please upload photos/images only." });
      }
    }

    // Auto-resolve or connect user hierarchy (person, designation, location, CM, Cluster Manager)
    const hierarchy = await resolveUserHierarchy(userId, req.body);

    // If CM: upload allowed only for their own centre or a centre of one of their supervisors
    const me = await User.findOne({ id: userId }).lean();
    if (me?.designation === "cm") {
      const allowed = await centresOfCM(me);
      const requested = (req.body.location || "").trim();
      hierarchy.location = allowed.includes(requested) ? requested : me.location;
      hierarchy.cmId = me.id;
      hierarchy.cmName = me.name;
    } else if (me?.designation === "supervisor" && me.location) {
      hierarchy.location = me.location;
    }

    // Upload all images to Cloudflare R2 under 'bills' folder
    const uploaded = await Promise.all(
      filesToUpload.map(async (f) => {
        const fileUrl = await uploadToR2(f.buffer, f.originalname, f.mimetype, "bills");
        return {
          fileUrl,
          fileName: f.originalname || null,
          fileSize: f.size || null,
        };
      })
    );

    const fileUrls = uploaded.map((u) => u.fileUrl);
    const primary = uploaded[0];

    const id = `bill-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
    const now = new Date().toISOString();

    const bill = await Bill.create({
      id,
      user_id: userId,
      employee_id: userId,
      employee_name: hierarchy.employeeName,
      employee_code: hierarchy.employeeCode,
      designation: hierarchy.designation,
      location: hierarchy.location,
      cm_id: hierarchy.cmId,
      cm_name: hierarchy.cmName,
      cluster_manager_id: hierarchy.clusterManagerId,
      cluster_manager_name: hierarchy.clusterManagerName,
      item_name: itemName,
      remark,
      amount: Number.isNaN(amount) ? null : amount,
      file_url: primary.fileUrl,
      file_urls: fileUrls,
      file_type: "image",
      file_name: primary.fileName,
      file_size: primary.fileSize,
      status: "Pending",
      created_at: now,
      updated_at: null,
    });

    const formatted = formatBill(bill);
    broadcast("bill_created", formatted);

    return res.status(201).json({
      success: true,
      message: "Bill uploaded successfully.",
      bill: formatted,
    });
  } catch (err) {
    console.error("[BILLS] Error creating bill:", err);
    return res.status(500).json({ error: err.message || "Failed to create bill." });
  }
}

/**
 * Build MongoDB filter query from request query params
 */
function buildBillFilter(query, user, centres = []) {
  const filter = {};
  const {
    location,
    userId,
    employeeId,
    cmId,
    cm_id,
    cmName,
    clusterManagerId,
    status,
    search,
    startDate,
    endDate,
    designation,
    all,
  } = query;

  // Filter by user / employee
  const targetUser = userId || employeeId;
  if (targetUser) {
    filter.user_id = targetUser;
  } else if (user.role === "employee" && user.designation !== "cm" && all !== "true" && !location && !cmId && !cm_id) {
    // If regular supervisor views without filters, default to own bills
    filter.user_id = user.id;
  }

  // Filter by CM
  const targetCm = cmId || cm_id;
  if (targetCm && targetCm !== "All") {
    filter.cm_id = targetCm;
  }
  if (cmName && cmName !== "All") {
    filter.cm_name = new RegExp(cmName.trim(), "i");
  }

  // Filter by Cluster Manager
  if (clusterManagerId && clusterManagerId !== "All") {
    filter.cluster_manager_id = clusterManagerId;
  }

  // Filter by location
  if (user?.designation === "cm") {
    // CM sees bills from their own centre, their own uploads, and every supervisor reporting to them
    filter.$and = [{ $or: [{ cm_id: user.id }, { user_id: user.id }, ...(centres.length > 0 ? [{ location: { $in: centres } }] : [])] }];
  } else if (location && location !== "All" && location !== "All centres") {
    filter.location = location;
  }

  // Filter by designation
  if (designation && designation !== "All") {
    filter.designation = designation;
  }

  // Filter by status (Pending, Approved, Rejected)
  if (status && status !== "All") {
    filter.status = status;
  }

  // Filter by payment status (Paid, Not Paid)
  const paymentStatus = query.paymentStatus || query.payment_status;
  if (paymentStatus && paymentStatus !== "All") {
    filter.payment_status = paymentStatus;
  }

  // Filter by date range
  if (startDate || endDate) {
    filter.created_at = {};
    if (startDate) filter.created_at.$gte = new Date(startDate).toISOString();
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      filter.created_at.$lte = end.toISOString();
    }
  }

  // Text search on item_name, employee_name, cm_name, remark, or location
  if (search && search.trim()) {
    const searchRegex = new RegExp(search.trim(), "i");
    filter.$or = [
      { item_name: searchRegex },
      { employee_name: searchRegex },
      { cm_name: searchRegex },
      { remark: searchRegex },
      { location: searchRegex },
    ];
  }

  return filter;
}

/**
 * GET /api/bills
 * List bills with filter criteria
 */
async function listBills(req, res) {
  try {
    const me = (await User.findOne({ id: req.user.id }).lean()) || req.user;
    const viewer = { ...req.user, role: me.role, designation: me.designation, location: me.location };
    const centres = viewer.designation === "cm" ? await centresOfCM(me) : [];
    const filter = buildBillFilter(req.query, viewer, centres);
    const bills = await Bill.find(filter).sort({ created_at: -1 }).lean();
    return res.json(bills.map(formatBill));
  } catch (err) {
    console.error("[BILLS] Error listing bills:", err);
    return res.status(500).json({ error: err.message || "Failed to fetch bills." });
  }
}

/**
 * GET /api/bills/manager
 * Manager & Leadership Dashboard View:
 * Full list of bills with hierarchical breakdown (by person, by CM, by centre location, and overall totals)
 */
async function getManagerBillsView(req, res) {
  try {
    if (req.user?.role !== "manager") {
      return res.status(403).json({ error: "Only managers can access cross-centre manager bills view." });
    }

    // For manager view, allow viewing all by default unless specific filters applied
    const query = { all: "true", ...req.query };
    const filter = buildBillFilter(query, req.user);

    const bills = await Bill.find(filter).sort({ created_at: -1 }).lean();
    const formattedBills = bills.map(formatBill);

    // Compute aggregated summary
    let totalAmount = 0;
    let pendingCount = 0;
    let approvedCount = 0;
    let rejectedCount = 0;

    const byLocation = {};
    const byCM = {};
    const byPerson = {};

    formattedBills.forEach((b) => {
      const amt = Number(b.amount) || 0;
      totalAmount += amt;

      if (b.status === "Approved") approvedCount++;
      else if (b.status === "Rejected") rejectedCount++;
      else pendingCount++;

      // Group by Centre Location
      const loc = b.location || "Unknown Centre";
      if (!byLocation[loc]) {
        byLocation[loc] = { location: loc, count: 0, totalAmount: 0, pending: 0, approved: 0, rejected: 0 };
      }
      byLocation[loc].count++;
      byLocation[loc].totalAmount += amt;
      if (b.status === "Approved") byLocation[loc].approved++;
      else if (b.status === "Rejected") byLocation[loc].rejected++;
      else byLocation[loc].pending++;

      // Group by CM
      const cmKey = b.cmName || "Unassigned CM";
      if (!byCM[cmKey]) {
        byCM[cmKey] = { cmId: b.cmId, cmName: cmKey, count: 0, totalAmount: 0, pending: 0, approved: 0, rejected: 0 };
      }
      byCM[cmKey].count++;
      byCM[cmKey].totalAmount += amt;
      if (b.status === "Approved") byCM[cmKey].approved++;
      else if (b.status === "Rejected") byCM[cmKey].rejected++;
      else byCM[cmKey].pending++;

      // Group by Person (Employee / Submitter)
      const personKey = b.employeeName || b.userId || "Unknown";
      if (!byPerson[personKey]) {
        byPerson[personKey] = {
          userId: b.userId,
          employeeName: b.employeeName,
          employeeCode: b.employeeCode,
          designation: b.designation,
          location: b.location,
          cmName: b.cmName,
          count: 0,
          totalAmount: 0,
          pending: 0,
          approved: 0,
          rejected: 0,
        };
      }
      byPerson[personKey].count++;
      byPerson[personKey].totalAmount += amt;
      if (b.status === "Approved") byPerson[personKey].approved++;
      else if (b.status === "Rejected") byPerson[personKey].rejected++;
      else byPerson[personKey].pending++;
    });

    return res.json({
      success: true,
      totalBills: formattedBills.length,
      summary: {
        totalBills: formattedBills.length,
        totalAmount,
        pending: pendingCount,
        approved: approvedCount,
        rejected: rejectedCount,
        byLocation: Object.values(byLocation),
        byCM: Object.values(byCM),
        byPerson: Object.values(byPerson),
      },
      bills: formattedBills,
    });
  } catch (err) {
    console.error("[BILLS] Error in manager bills view:", err);
    return res.status(500).json({ error: err.message || "Failed to fetch manager bills view." });
  }
}

/**
 * GET /api/bills/:billId
 * Get bill details by ID
 */
async function getBillById(req, res) {
  try {
    const { billId } = req.params;
    const bill = await Bill.findOne({ id: billId }).lean();
    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }
    return res.json(formatBill(bill));
  } catch (err) {
    console.error("[BILLS] Error fetching bill:", err);
    return res.status(500).json({ error: err.message || "Failed to fetch bill." });
  }
}

/**
 * PATCH /api/bills/:billId/status
 * Update approval status of a bill (Pending, Approved, Rejected)
 */
async function updateBillStatus(req, res) {
  try {
    if (req.user?.role !== "manager") {
      return res.status(403).json({ error: "Only managers can update bill approval status." });
    }

    const { billId } = req.params;
    const { status, status_remark, statusRemark, remark } = req.body;

    const validStatuses = ["Pending", "Approved", "Rejected"];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${validStatuses.join(", ")}` });
    }

    const bill = await Bill.findOne({ id: billId });
    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const now = new Date().toISOString();
    bill.status = status;
    bill.status_remark = (status_remark || statusRemark || remark || "").trim() || bill.status_remark;
    bill.reviewed_by = req.user.name || req.user.id;
    bill.reviewed_at = now;
    bill.updated_at = now;

    await bill.save();

    const formatted = formatBill(bill);
    broadcast("bill_updated", formatted);

    return res.json({
      success: true,
      message: `Bill status updated to ${status}.`,
      bill: formatted,
    });
  } catch (err) {
    console.error("[BILLS] Error updating bill status:", err);
    return res.status(500).json({ error: err.message || "Failed to update bill status." });
  }
}

/**
 * DELETE /api/bills/:billId
 * Delete a bill
 */
async function deleteBill(req, res) {
  try {
    const { billId } = req.params;
    const bill = await Bill.findOne({ id: billId });

    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const isManager = req.user?.role === "manager";
    const isCM = req.user?.designation === "cm" || (await User.findOne({ id: req.user.id, designation: "cm" }).lean());

    if (!isManager && !isCM) {
      return res.status(403).json({ error: "Only managers and CMs can delete bills." });
    }

    const allUrls = Array.isArray(bill.file_urls) && bill.file_urls.length > 0
      ? bill.file_urls
      : (bill.file_url ? [bill.file_url] : []);

    for (const u of allUrls) {
      try {
        await deleteFromR2(u);
      } catch (r2Err) {
        console.warn("[BILLS] Non-fatal R2 file deletion error:", r2Err.message);
      }
    }

    await Bill.deleteOne({ id: billId });
    broadcast("bill_deleted", { id: billId });

    return res.json({ success: true, message: "Bill deleted successfully." });
  } catch (err) {
    console.error("[BILLS] Error deleting bill:", err);
    return res.status(500).json({ error: err.message || "Failed to delete bill." });
  }
}

/**
 * PATCH /api/bills/:billId/amount
 * CM or Manager can edit amount (CM limited to 2 edits)
 */
async function editBillAmount(req, res) {
  try {
    const { billId } = req.params;
    const rawAmount = req.body.amount;
    const amount = rawAmount !== undefined && rawAmount !== null && rawAmount !== "" ? Number(rawAmount) : null;

    if (amount === null || Number.isNaN(amount)) {
      return res.status(400).json({ error: "Please provide a valid amount." });
    }

    const bill = await Bill.findOne({ id: billId });
    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const isManager = req.user?.role === "manager";
    const isCM = req.user?.designation === "cm" || (await User.findOne({ id: req.user.id, designation: "cm" }).lean());

    if (!isManager && !isCM) {
      return res.status(403).json({ error: "Only CMs or Managers can edit bill amount." });
    }

    if (!isManager && (bill.amount_edit_count || 0) >= 2) {
      return res.status(400).json({ error: "Edit limit reached. CMs can only edit amount 2 times. Contact a manager for further changes." });
    }

    const now = new Date().toISOString();
    const prevAmount = bill.amount;
    bill.amount = amount;
    bill.amount_edit_count = (bill.amount_edit_count || 0) + (isManager ? 0 : 1);
    bill.amount_edit_history = [
      ...(bill.amount_edit_history || []),
      { amount: prevAmount, edited_by: req.user.name || req.user.id, edited_at: now },
    ];
    bill.updated_at = now;

    await bill.save();

    const formatted = formatBill(bill);
    broadcast("bill_updated", formatted);

    const editsLeft = isManager ? "unlimited" : (2 - bill.amount_edit_count);
    return res.json({
      success: true,
      message: `Amount updated to ₹${amount}.${!isManager ? ` ${editsLeft} edit${editsLeft === 1 ? '' : 's'} remaining.` : ''}`,
      bill: formatted,
    });
  } catch (err) {
    console.error("[BILLS] Error editing amount:", err);
    return res.status(500).json({ error: err.message || "Failed to edit amount." });
  }
}

/**
 * DELETE /api/bills/:billId/page/:pageIndex
 * CM or Manager can remove a page (image) from multi-page bill
 */
async function deleteBillPage(req, res) {
  try {
    const { billId, pageIndex } = req.params;
    const idx = parseInt(pageIndex, 10);

    const bill = await Bill.findOne({ id: billId });
    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const isManager = req.user?.role === "manager";
    const isCM = req.user?.designation === "cm" || (await User.findOne({ id: req.user.id, designation: "cm" }).lean());

    if (!isManager && !isCM) {
      return res.status(403).json({ error: "Only CMs or Managers can delete bill pages." });
    }

    const urls = Array.isArray(bill.file_urls) && bill.file_urls.length > 0
      ? bill.file_urls
      : (bill.file_url ? [bill.file_url] : []);

    if (idx < 0 || idx >= urls.length) {
      return res.status(400).json({ error: "Invalid page index." });
    }

    if (urls.length <= 1) {
      return res.status(400).json({ error: "Cannot delete the last page. Delete the entire bill instead." });
    }

    const removedUrl = urls[idx];
    try { await deleteFromR2(removedUrl); } catch (e) { console.warn("[BILLS] R2 page delete:", e.message); }

    const newUrls = urls.filter((_, i) => i !== idx);
    bill.file_urls = newUrls;
    bill.file_url = newUrls[0] || null;
    bill.updated_at = new Date().toISOString();

    await bill.save();

    const formatted = formatBill(bill);
    broadcast("bill_updated", formatted);

    return res.json({
      success: true,
      message: `Page ${idx + 1} removed. ${newUrls.length} page${newUrls.length > 1 ? 's' : ''} remaining.`,
      bill: formatted,
    });
  } catch (err) {
    console.error("[BILLS] Error deleting page:", err);
    return res.status(500).json({ error: err.message || "Failed to delete page." });
  }
}

/**
 * PATCH /api/bills/:billId/payment
 * Update payment status (Paid / Not Paid). CM or Manager can do this.
 */
async function updateBillPayment(req, res) {
  try {
    const { billId } = req.params;
    const { payment_status, paymentStatus } = req.body;
    const status = payment_status || paymentStatus;

    if (!["Paid", "Not Paid"].includes(status)) {
      return res.status(400).json({ error: 'Invalid payment status. Must be "Paid" or "Not Paid".' });
    }

    const bill = await Bill.findOne({ id: billId });
    if (!bill) {
      return res.status(404).json({ error: "Bill not found." });
    }

    const now = new Date().toISOString();
    bill.payment_status = status;
    bill.payment_updated_by = req.user.name || req.user.id;
    bill.payment_updated_at = now;
    bill.updated_at = now;

    await bill.save();

    const formatted = formatBill(bill);
    broadcast("bill_updated", formatted);

    return res.json({
      success: true,
      message: `Payment status updated to ${status}.`,
      bill: formatted,
    });
  } catch (err) {
    console.error("[BILLS] Error updating payment status:", err);
    return res.status(500).json({ error: err.message || "Failed to update payment status." });
  }
}

module.exports = {
  createBill,
  listBills,
  getManagerBillsView,
  getBillById,
  updateBillStatus,
  updateBillPayment,
  editBillAmount,
  deleteBillPage,
  deleteBill,
  formatBill,
};
