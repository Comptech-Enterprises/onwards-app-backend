const { Router } = require("express");
const { getDailySummary, getCentreChecklists, getMonthlySummary, getMonthlyTrendSummary, sendSummaryEmail } = require("../controllers/summaryController");
const { authenticate, requireManager } = require("../middleware/auth");

const router = Router();

router.get("/", authenticate, getDailySummary);
router.get("/centres", authenticate, requireManager, getCentreChecklists);
router.get("/monthly", authenticate, getMonthlySummary);
router.get("/monthly/trend", authenticate, getMonthlyTrendSummary);
router.post("/email", authenticate, requireManager, sendSummaryEmail);

module.exports = router;
