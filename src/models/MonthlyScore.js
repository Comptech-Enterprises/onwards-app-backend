const mongoose = require("mongoose");

// A finished month's scores, kept after the completions behind them are purged.
const monthlyScoreSchema = new mongoose.Schema(
  {
    month: { type: String, required: true, unique: true, index: true },
    daysCounted: { type: Number, required: true },
    rows: { type: [mongoose.Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, collection: "monthly_scores" }
);

module.exports = mongoose.models.MonthlyScore || mongoose.model("MonthlyScore", monthlyScoreSchema);
